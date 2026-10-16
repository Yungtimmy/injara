# injara

## Flutterwave static IP

PXXL's outbound address changes. Flutterwave rejects payouts unless the caller is on the account IP allowlist, so the calls that need that allow-list can go out through an HTTP proxy (Fixie or similar). Telegram, CoinGecko, the database, and Redis stay direct.

Set one of these on **both** the `injara` app and the `injaraworker` worker:

- `FLW_PROXY_URL` — preferred. `http://user:pass@host:port`
- `FIXIE_URL` — Fixie's own variable, used only when `FLW_PROXY_URL` is unset

`FLW_PROXY_SCOPE` chooses which Flutterwave calls use it:

- `transfers` (default) — payouts and other calls Flutterwave documents as IP-allowlisted: transfers (create and lookup), refunds, and bill payments, virtual cards, and BVN if those are ever called. Balance reads, charge verification, and payment links go direct.
- `all` — every Flutterwave call uses the proxy. That is the old behaviour and will exhaust Fixie's free 500-request plan.

Leave the proxy URLs unset and Flutterwave is called directly, as before.

The worker re-reads the NGN balance every `FLW_NGN_BALANCE_SYNC_SEC` seconds (default 1800), refreshes it once more immediately before a payout, and lowers the saved balance by the payout plus the transfer fee when a payout completes. Three balance-sync failures in a row alert the admin, then at most once every 6 hours while the failures continue. Unpaid buys are confirmed by webhook; the safety-net poll waits `CHARGE_VERIFY_FIRST_SEC` (default 120), then retries every `CHARGE_VERIFY_INTERVAL_SEC` (default 600), and stops when the payment window ends. Set either interval to `0` to turn that poll off.

Sell payouts that already reached Flutterwave and are still sending are re-checked the same way as Admin → Stuck Payouts → Sync: read the transfer, never create a new one. The worker waits until the payout has been in progress for 15 minutes, then asks again at most every 30 minutes, and stops after 6 unresolved checks. Those times and the attempt count are stored on the payout, so a restart does not reset them. A retried payout is looked up on every reference it has used. The sweep's Fixie budget is `PAYOUT_SWEEP_HOURLY_LIMIT`, `PAYOUT_SWEEP_DAILY_LIMIT`, and `PAYOUT_SWEEP_MONTHLY_LIMIT` (defaults 6, 24, and 50). A blank, non-numeric, zero, negative, or huge value uses that default and never means unlimited. A success completes the order and re-reads the NGN balance; a failure marks it failed and alerts an admin; a pending or unknown transfer is left as it is.

Startup logs whether the proxy is on, the scope, and the proxy host only (never the username or password). After whitelisting the proxy's egress addresses in Flutterwave, confirm with:

```
curl -H "x-ops-token: $OPS_TOKEN" https://<your-host>/ops/egress-ip
```

`egressIp` is the direct address. `flutterwaveProxy.egressIp` is the address Flutterwave sees for proxied calls. `flutterwaveProxy.host` is the proxy hostname. `flutterwaveProxy.scope` is `transfers` or `all`.
<!-- rebuild 2026-10-16 -->
