const test = require("node:test");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");

test("PAYQ hosted payment, webhook and status flow", async t => {
  Object.assign(process.env, {PAYQ_ENABLED:"true", PAYQ_DB:":memory:",
    PAYQ_ORIGIN:"https://store.example", PAYQ_WEBHOOK_SECRET:"test-secret",
    PAYQ_USER_TOKEN:"test-token",NODE_ENV:"test"});
  let starts = 0, mode = "pending";
  const hosted = "https://payq.cc/alternate/instant-pay/" + "a".repeat(64);
  const local = global.fetch;
  t.mock.method(global,"fetch",async (url,{body,headers}) => {
    assert.equal(headers["Content-Type"],"application/x-www-form-urlencoded");
    assert.equal(body.get("user_token"),"test-token");
    const orderId = body.get("order_id");
    if (url.endsWith("/create-order")) {
      starts++;
      assert.equal(body.get("amount"),amount);
      if (mode==="alternate") return Response.json({status:"SUCCESS",
        result:{order_id:orderId,payment_url:"/payment/instant-pay/test"}});
      if (mode==="mismatch") return Response.json({status:true,
        result:{orderId:"wrong",payment_url:"https://payq.cc/payment/instant-pay/test"}});
      const urls = {
        hosted,
        unsafe: hosted.replace("payq.cc","example.org"),
        wrongPath: "https://payq.cc/merchant/login",
        insecure: hosted.replace("https:", "http:"),
      };
      return Response.json({status:true,result:{orderId,
        payment_url:urls[mode] || "https://payq.cc/payment/instant-pay/test"}});
    }
    return Response.json(mode==="paid" ? {status:"COMPLETED",
      result:{orderId,txnStatus:"COMPLETED",amount,utr:"123456789013"}} : {});
  });
  const app = require("../app");
  const server = app.listen(0,"127.0.0.1");
  t.after(()=>server.close());
  await new Promise(resolve=>server.once("listening",resolve));
  const send = (path,data) => local("http://127.0.0.1:"+server.address().port+path,
    data ? {method:"POST",body:new URLSearchParams(data),redirect:"manual"} : {});
  const catalog = require("../catalog");
  const product = catalog.readProducts()[0];
  const item = {productId:product.id,variant:catalog.getSizing(product).availableSizes[0] || "",quantity:2};
  const amount = (catalog.normalizeItems([item],[product]).amount/100).toFixed(2);
  const address = {fullname:"Test",house:"A",pincode:"123456",mobile:"9999999999"};
  const summary = await send("/address/summary",{...item,...address});
  const summaryHtml = await summary.text();
  assert.match(summaryHtml,/name="mobile"/);
  assert.match(summaryHtml,/name="fullname" value="Test"/);
  const stale = await send("/address/payment",item);
  assert.equal(stale.status,400);
  const recovery = await stale.text();
  assert.match(recovery,/name="fullname"/);
  assert.match(recovery,/name="quantity" value="2"/);
  assert.match(recovery,/confirm your delivery address/);
  async function start(cart=false) {
    const response = cart ? await send("/cart/checkout",{...address,items:JSON.stringify([item])}) :
      await send("/address/payment",{...address,...item});
    const html = await response.text();
    assert.ok(!html.includes("test-token"));
    const id = html.match(/\/payq\/start\/(ORD_\w+)/)[1];
    const r = await send("/payq/start/"+id,{mobile:address.mobile,amount:"1"});
    assert.equal(r.status,303);
    const expected = ["unsafe","mismatch","wrongPath","insecure"].includes(mode)
      ? "/payq/status/"+id : mode==="hosted" ? hosted : "https://payq.cc/payment/instant-pay/test";
    assert.equal(r.headers.get("location"),expected);
    return id;
  }
  const id = await start();
  await send("/payq/start/"+id,address);
  assert.equal(starts,1);
  const status = async id => (await send("/payq/status/"+id+"?status=SUCCESS")).text();
  assert.match(await status(id),/Payment unconfirmed/);
  const payload = new URLSearchParams({status:"SUCCESS",order_id:id,amount,utr:"123456789012"});
  assert.equal((await send("/payq/webhook",payload)).status,401);
  payload.set("hash",createHmac("sha256","test-secret").update(payload.toString()).digest("hex"));
  for (let i=0;i<2;i++) assert.equal((await send("/payq/webhook",payload)).status,200);
  assert.match(await status(id),/Payment confirmed/);
  mode="paid";
  assert.match(await status(await start(true)),/Payment confirmed/);
  mode="alternate";
  await start();
  mode="hosted";
  await start();
  for (mode of ["unsafe","mismatch","wrongPath","insecure"]) {
    assert.match(await status(await start()),/Could not open PAYQ checkout/);
  }
});
