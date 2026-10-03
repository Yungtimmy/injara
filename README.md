# injara

## Flutterwave static IP

PXXL's outbound address changes. Flutterwave rejects payouts unless the caller is on the account IP allowlist, so Flutterwave API calls can go out through an HTTP proxy (Fixie or similar). Telegram, CoinGecko, the database, and Redis stay direct.

Set one of these on **both** the `injara` app and the `injaraworker` worker:

- `FLW_PROXY_URL` — preferred. `http://user:pass@host:port`
- `FIXIE_URL` — Fixie's own variable, used only when `FLW_PROXY_URL` is unset

Leave both unset and Flutterwave is called directly, as before.

Startup logs whether the proxy is on, and the proxy host only (never the username or password). After whitelisting the proxy's egress addresses in Flutterwave, confirm with:

```
curl -H "x-ops-token: $OPS_TOKEN" https://<your-host>/ops/egress-ip
```

`egressIp` is the direct address. `flutterwaveProxy.egressIp` is the address Flutterwave sees. `flutterwaveProxy.host` is the proxy hostname.