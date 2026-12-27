const test = require("node:test");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { verifyPayqWebhook } = require("../lib/payq-webhook");

const order = { id: "TEST_1", amount: 49900 };
const secret = "local-test-only";
const payload = "status=SUCCESS&order_id=TEST_1&amount=499.00&utr=123456789012" +
  "&message=Paid+%2A%7E&result%5Bstatus%5D=SUCCESS";
function signed(body) {
  const hash = createHmac("sha256", secret).update(body).digest("hex");
  return Buffer.from(body + "&hash=" + hash);
}

test("includes legacy fields and encodes spaces like PHP", () => {
  const body = Buffer.from(signed(payload).toString().replace("+", "%20"));
  assert.equal(verifyPayqWebhook(body, secret, order), true);
  const changed = Buffer.from(body.toString().replace("Paid", "Other"));
  assert.equal(verifyPayqWebhook(changed, secret, order), false);
});

test("rejects incorrect credentials, missing signatures and wrong orders", () => {
  assert.equal(verifyPayqWebhook(signed(payload), "wrong", order), false);
  assert.equal(verifyPayqWebhook(Buffer.from(payload), secret, order), false);
  assert.equal(verifyPayqWebhook(signed(payload), secret, { ...order, id: "OTHER" }), false);
});

test("rejects signed but inconsistent payment details", () => {
  for (const body of [payload.replace("499.00", "499.01"),
    payload.replace("SUCCESS", "PENDING"), payload + "&amount=499.00",
    payload.replace("123456789012", "")]) {
    assert.equal(verifyPayqWebhook(signed(body), secret, order), false);
  }
});
