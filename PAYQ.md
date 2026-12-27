# Fyora PAYQ checkout

Use Node 24 and a single application instance with a persistent, private disk.
Run node --test before deployment. The tests use mocked gateway responses.

1. Rotate the merchant token exposed in the earlier screenshots. Store the replacement in PAYQ_USER_TOKEN and the signing key in PAYQ_WEBHOOK_SECRET using server environment variables. Keep local values in the ignored .env file.
2. Set PAYQ_ORIGIN to the public HTTPS origin without a path, for example https://store.example. Set PAYQ_DB to a SQLite file on the persistent disk outside public/. The default is itemData/payq.sqlite. Restrict access and backups because orders contain customer delivery details and phone numbers.
3. Configure the PAYQ dashboard callback to POST to https://store.example/payq/webhook using your actual domain. Set PAYQ_ENABLED=true and restart the server. With the flag off, checkout is a local simulation and PAYQ routes are disabled. Keep the webhook available while payments are outstanding.
4. Before opening checkout to customers, verify a controlled payment and check that the order is marked paid with the correct amount and UTR. Verify that duplicate callbacks leave one paid record. The status fallback assumes result.amount in INR and result.utr as a string. If these are absent, confirmation relies on the signed webhook.

The payment page redirects to PAYQ for app selection and QR scanning. A browser return alone never confirms payment. Orders are stored in the payq_orders table. Reconcile pending transactions against the merchant dashboard before attempting another payment or fulfilling an order. Abandoned drafts expire after 30 minutes and are removed on the next checkout. Set a retention policy for submitted orders.
