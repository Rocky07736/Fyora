const { randomUUID } = require("node:crypto");
const path = require("node:path");
const express = require("express");
const { verifyPayqWebhook } = require("../lib/payq-webhook");

module.exports = function payq(env, request = global.fetch) {
  const router = express.Router();
  const token = env.PAYQ_USER_TOKEN;
  const secret = env.PAYQ_WEBHOOK_SECRET;
  const origin = env.PAYQ_ORIGIN?.replace(/\/$/, "");
  const enabled = env.PAYQ_ENABLED === "true";
  if (!enabled) return { router };
  if (!token || !secret || !origin?.startsWith("https://") ||
      new URL(origin).origin !== origin)
    throw Error("Configure PAYQ credentials and HTTPS origin");

  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(env.PAYQ_DB || path.join(__dirname, "../itemData/payq.sqlite"));
  db.exec(`CREATE TABLE IF NOT EXISTS payq_orders (
    id TEXT PRIMARY KEY, amount INTEGER NOT NULL, details TEXT NOT NULL,
    created INTEGER NOT NULL, state TEXT NOT NULL, utr TEXT UNIQUE,
    checked INTEGER DEFAULT 0)`);
  const find = id => db.prepare("SELECT * FROM payq_orders WHERE id=?").get(id);
  db.exec("CREATE TABLE IF NOT EXISTS payq_start_errors (id TEXT PRIMARY KEY, reason TEXT NOT NULL)");
  const markPaid = db.prepare("UPDATE payq_orders SET state='paid', utr=? WHERE id=? AND state='pending'");
  const form = express.urlencoded({extended:false, limit:"16kb"});
  const starts = [];
  const checks = [];
  function available(times, limit) {
    const now = Date.now();
    while (times.length && times[0] <= now - 60000) times.shift();
    if (times.length >= limit) return false;
    times.push(now);
    return true;
  }
  router.use((req,res,next) => {
    res.set({"Cache-Control":"no-store","Referrer-Policy":"no-referrer"});
    if (/^[a-f0-9]{40}$/i.test(env.RENDER_GIT_COMMIT || ""))
      res.set("X-Checkout-Revision", env.RENDER_GIT_COMMIT.slice(0, 12));
    next();
  });

  function draft(checkout, address) {
    const id = "ORD_" + randomUUID().replaceAll("-", "");
    const now = Date.now();
    db.prepare("DELETE FROM payq_orders WHERE state='draft' AND created<?").run(now-1800000);
    db.prepare("INSERT INTO payq_orders(id,amount,details,created,state) VALUES(?,?,?,?,'draft')")
      .run(id,checkout.amount,JSON.stringify({items:checkout.items,address}),now);
    return id;
  }

  async function post(endpoint, fields) {
    const response = await request("https://payq.cc/api/" + endpoint, {
      method:"POST", redirect:"error", signal:AbortSignal.timeout(10000),
      headers:{"Content-Type":"application/x-www-form-urlencoded"},
      body:new URLSearchParams({...fields,user_token:token})
    });
    if (!response.ok) throw Object.assign(Error("PAYQ unavailable"), {httpStatus:response.status});
    return response.json();
  }

  router.post("/start/:id", form, async (req,res) => {
    if (origin === "https://yourdomain.com" || new URL(origin).hostname.endsWith(".example") && env.NODE_ENV !== "test")
      return res.status(503).send("Payment setup incomplete. The store needs a public HTTPS return URL.");
    const order = find(req.params.id);
    if (!order) return res.sendStatus(404);
    const mobile = String(req.body?.mobile || "").trim();
    if (!/^\d{10}$/.test(mobile)) return res.status(400).send("Enter a 10-digit mobile number.");
    if (order.state !== "draft") return res.redirect(303,"/payq/status/"+order.id);
    if (order.created < Date.now()-1800000) return res.status(410).send("Checkout expired. Return to your cart.");
    if (!available(starts,30)) return res.set("Retry-After","60").sendStatus(429);
    const details = JSON.parse(order.details);
    details.address.mobile = mobile;
    const claimed = db.prepare("UPDATE payq_orders SET state='pending',details=? WHERE id=? AND state='draft'")
      .run(JSON.stringify(details),order.id);
    if (!claimed.changes) return res.sendStatus(409);
    let reason = "unexpected response";
    try {
      const data = await post("create-order", {
        order_id:order.id, customer_mobile:mobile, amount:(order.amount/100).toFixed(2),
        redirect_url:origin+"/payq/status/"+order.id
      });
      if (data.status === false) {
        db.prepare("UPDATE payq_orders SET state='failed' WHERE id=? AND state='pending'").run(order.id);
        return res.redirect(303,"/payq/status/"+order.id);
      }
      const result = data.result;
      if (!["true","1","success"].includes(String(data.status).toLowerCase())) {
        reason = "unrecognized creation status";
      } else if ((result?.orderId ?? result?.order_id) !== order.id) {
        reason = "order ID missing or mismatched";
      } else if (typeof result.payment_url !== "string" || !result.payment_url.trim()) {
        reason = "missing payment URL";
      } else {
        reason = "invalid payment URL";
        const url = new URL(result.payment_url, "https://payq.cc");
        // PAYQ's live instant-pay prefix can differ from the documented "payment".
        const hostedPath = /^\/[A-Za-z0-9._~-]+\/instant-pay\/[A-Za-z0-9._~-]+\/?$/;
        if (url.origin === "https://payq.cc" && !url.username && !url.password &&
            hostedPath.test(url.pathname)) return res.redirect(303,url.href);
        reason = "unexpected payment host or path";
      }
    } catch (error) {
      if (error.httpStatus) reason = "HTTP " + error.httpStatus;
      else if (error.name === "TimeoutError") reason = "timeout";
      else if (error instanceof SyntaxError) reason = "invalid JSON";
      else if (reason !== "invalid payment URL") reason = "request failed";
    }
    // PAYQ may have accepted the order even if the response was unusable.
    console.warn("PAYQ checkout redirect unavailable", order.id, reason);
    db.prepare("INSERT INTO payq_start_errors VALUES(?,?)").run(order.id,reason);
    res.redirect(303,"/payq/status/"+order.id);
  });

  router.post("/webhook", express.raw({type:"application/x-www-form-urlencoded",limit:"32kb"}), (req,res) => {
    if (!Buffer.isBuffer(req.body)) return res.sendStatus(415);
    const fields = new URLSearchParams(req.body.toString());
    const order = find(fields.get("order_id") || "");
    if (!verifyPayqWebhook(req.body,secret,order)) return res.sendStatus(401);
    const utr = fields.get("utr").trim();
    if (order.state === "pending") markPaid.run(utr,order.id);
    const saved = find(order.id);
    if (saved.state !== "paid" || saved.utr !== utr) return res.sendStatus(409);
    res.json({status:"success"});
  });

  router.get("/status/:id", async (req,res) => {
    const order = find(req.params.id);
    if (!order || order.state === "draft") return res.sendStatus(404);
    const now = Date.now();
    if (order.state === "pending" && db.prepare("UPDATE payq_orders SET checked=? WHERE id=? AND checked<?")
      .run(now,order.id,now-15000).changes && available(checks,60)) {
      try {
        const data = await post("check-order-status",{order_id:order.id});
        const result = data.result;
        if (data.status === "COMPLETED" && result?.txnStatus === "COMPLETED" &&
            result.orderId === order.id && /^\d{1,14}(\.\d{1,2})?$/.test(String(result.amount)) &&
            Math.round(Number(result.amount)*100) === order.amount &&
            typeof result.utr === "string" && result.utr.trim())
          markPaid.run(result.utr.trim(),order.id);
      } catch {
        // Wait for the signed webhook when the status endpoint is unavailable.
      }
    }
    const {id,state,amount} = find(order.id);
    const startError = !!db.prepare("SELECT 1 FROM payq_start_errors WHERE id=?").get(id);
    res.render("payq-status",{id,state,amount,startError});
  });
  return {router,draft};
};
