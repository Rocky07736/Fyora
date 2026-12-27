const { createHmac, timingSafeEqual } = require("node:crypto");

// PHP http_build_query defaults to RFC 1738 encoding, including %2A for *.
function encode(value) {
  return encodeURIComponent(value)
    .replace(/[!'()*~]/g, char => "%" + char.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, "+");
}

function verifyPayqWebhook(rawBody, secret, order) {
  if (!Buffer.isBuffer(rawBody) || !secret || !order?.id ||
      !Number.isSafeInteger(order.amount) || order.amount < 100) return false;

  // Keep the incoming order and include legacy result[...] fields.
  const fields = new URLSearchParams(rawBody.toString("utf8"));
  const seen = new Set();
  const pairs = [];
  for (const [key, value] of fields) {
    if (seen.has(key)) return false;
    seen.add(key);
    if (key !== "hash") pairs.push(encode(key) + "=" + encode(value));
  }
  const hash = fields.get("hash");
  if (!hash || !/^[a-fA-F0-9]{64}$/.test(hash)) return false;
  const expected = createHmac("sha256", secret).update(pairs.join("&")).digest();
  if (!timingSafeEqual(expected, Buffer.from(hash, "hex"))) return false;

  const amount = fields.get("amount");
  if (!amount || !/^\d{1,14}(\.\d{1,2})?$/.test(amount)) return false;
  const [rupees, fraction = ""] = amount.split(".");
  const paise = Number(rupees + fraction.padEnd(2, "0"));
  return fields.get("status") === "SUCCESS" &&
    fields.get("order_id") === order.id && paise === order.amount &&
    Boolean(fields.get("utr")?.trim());
}

module.exports = { verifyPayqWebhook };
