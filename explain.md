# Injara — Instant INJ ⇄ NGN on Telegram

**A proposal for the Injective team**

Injara is a custodial OGB (on-and-off-gateway) bot that lets anyone in Nigeria buy and sell INJ for Naira (NGN) directly inside Telegram — no website, no wallet setup, no KYC friction for small amounts. It is live on **Injective mainnet** today, with real custody, real NGN payouts through Flutterwave, and a fully supervised worker infrastructure.

---

## 1. Problem

- **Nigeria is one of the most active crypto markets in Africa**, yet getting into INJ specifically requires: a centralized exchange account (KYC delays, deactivation risk), a self-custody wallet (seed phrase friction), and a P2P counterparty (fraud risk, escrow wait).
- **P2PNGN on-ramps don't reach INJ.** Most African fiat rails list BTC/USDT/ETH; INJ liquidity on P2P is thin or absent.
- **Telegram is where Nigerian crypto already lives.** Signal groups, P2P escrow admins, alpha channels — the user behavior is already there. What's missing is a *trust-minimized, automated, instant* bot for INJ.

**Injara's thesis:** *Wherever Nigerians already are (Telegram), buying INJ should take under 60 seconds and two taps — and selling back to bank should be just as instant.*

---

## 2. What Injara Does (MVP — shipped and live)

### Buy INJ
1. User taps **BUY INJ** in the bot.
2. Enters amount (min **0.1 INJ**, enforced at the service layer).
3. Gets a live quote (CoinGecko NGN price + 2% platform fee), locked for 3 minutes.
4. Pays via **Flutterwave hosted checkout** — card, bank transfer, or USSD.
5. `charge.completed` webhook (hash-verified, fingerprint-deduplicated) confirms payment.
6. Treasury sends INJ to the user's **automatically generated custodial Injective deposit address**, with the transaction hash reported in-chat.

### Sell INJ
1. User taps **SELL INJ**, sees a highlighted live balance.
2. Enters amount, confirms the quote.
3. **Custodial auto-pull**: the bot broadcasts the transfer from the user's derived wallet to the treasury with an order-specific memo — the user does nothing manually.
4. The **deposit watcher** streams Injective blocks, matches memo-tagged transfers, confirms within a dust band, and enqueues the payout.
5. **Payout processor** initiates a Flutterwave NGN transfer to the user's pre-registered bank account (Moniepoint, GTBank, etc.).
6. `transfer.completed` webhook completes the order, balances the double-entry ledger, releases reservations, and notifies the user. Failed/reversed webhooks mark orders FAILED for admin retry.

### Withdraw INJ
- Users can withdraw their custodial balance to any external Injective address (0.01 INJ minimum, transparent 0.005 INJ network fee leg).

### The wallet experience (this is the killer UX detail)
- Every user gets an **HD-derived custodial Injective address automatically** on `/start` — derived from a master mnemonic with per-user index, using **cosmjs for private keys + Injective's SDK for ethereum-style keccak addressing** (a subtle but fatal derivation detail we solved: naive cosmjs addressing produces *unspendable* addresses on Injective).
- Address copy button built into the welcome screen.
- No seed phrase shown to the user = zero seed-phishing surface for small balances; withdrawal to self-custody available anytime.

---

## 3. Architecture (production-grade from day one)

| Layer | Choice | Why |
|---|---|---|
| Bot | grammY + conversations | first-class Telegram conversation flows |
| HTTP | Fastify | webhook endpoints with constant-time secret comparison |
| DB | **Supabase Postgres** (migrated from local Docker) | managed, survives reboots; Prisma ORM with `directUrl` for poolers |
| Queue | Postgres **outbox pattern** + Redis (Upstash) | exactly-once semantics, lease reclaim, exponential backoff, dead-lettering |
| Chain | @injectivelabs/sdk-ts + cosmjs | mainnet broadcasts, tx_search + LCD memo search (sentries don't index memos — we rewrote the search) |
| Fiat | Flutterwave live | NGN transfers + hosted checkout, IP-whitelisted, webhook-verified |
| Deploy | Pxxl (app + worker as separate services) | `PROCESS_ROLE` env switches runtime; healthz, security-scanned images |
| Identity | Telegram ID + allowlist gate + admin panel | private-beta → public flip is a single env var |

### Correctness engineering (the hard-won parts)
- **Double-entry ledger** for every inventory movement (treasury INJ/NGN, user clearing, fees, gas, unmatched suspense) with **position-indexed idempotency keys** — replay-safe.
- **Reservation model**: quotes reserve INJ/NGN up front; expiry sweepers release; completion releases exactly.
- **Outbox processors are idempotent** by design and **supervised**: a crashed loop restarts in 5s instead of killing the container — required for memory-capped PaaS runtimes (this bit us in production and is now fixed).
- **Webhook fingerprinting** (`provider:id:event:status`) + DB-level dedup — FLW retries can't double-complete orders.
- **Payout recovery**: transfer status is re-queried by reference on retry; a payout stuck PENDING while FLW was disabled recovered automatically once transfers were re-enabled (real incident, real recovery, zero loss).

---

## 4. Admin / Ops (in-bot)

- **Treasury panel**: on-chain/reserved/available INJ, gas buffer, FLW NGN + reserves, payout health.
- **Order panels**: all 7 in-flight statuses; failed orders (payment/send/payout/mismatch/manual-review).
- **Users panel**: totals, 24h/7d growth, wallet adoption, per-user cards with order counts, buy/sell split, completed count, **lifetime NGN volume**, risk flags, ban state.
- **Revenue panel**: platform fees 24h / 7d / all-time.
- **Kill switch**: runtime halt/resume of all trading, enforced in middleware for every message.
- Ops endpoint (token-gated) exposing runtime egress IP for exchange-side whitelisting.

---

## 5. Security Posture

- Custodial keys: master mnemonic in env only; per-user derivation paths; private keys **never** logged or returned.
- Bank account numbers encrypted at rest (AES-GCM, key-versioned, blind-index for dedup).
- Webhooks: constant-time hash compare; unknown/duplicate events neutralized.
- Transfers: FLW IP whitelisting enforced server-side by Flutterwave.
- Admin: ID-gated + TOTP-ready (feature-flagged); rate limiting 20 msg/min/user.
- Deployment: gVisor-sandboxed builds, image CVE scanning, health checks.

---

## 6. Why Injective Should Care

1. **A new fiat gateway for INJ in Africa's biggest crypto market** — Nigeria consistently ranks top-5 globally in crypto adoption. Every Injara buy is direct INJ demand; every sell is INJ utility (spendable to Naira in minutes).
2. **The Helix/INJ retail gap**: Injective has institutional-grade infra but almost no *retail fiat touchpoint* in emerging markets. Injara is that touchpoint — it doesn't compete with exchanges, it feeds them users.
3. **Provable execution**: this is not a deck. Mainnet custody, mainnet transfers, real NGN payouts, a working admin/ops layer — built and hardened through real production incidents.
4. **A template for every market**: the stack is fiat-agnostic (Flutterwave today; M-Pesa, Pix, UPI rails later). "Injara for Kenya/Ghana/India" is a config change, not a rewrite.

### What we'd do with support
- **Inj-hold incentives**: yield or fee rebates on custodial INJ balances (drives holding, not just transit).
- **Peggy/Ninja integration**: move on-ramp from centralized custody toward bridged/IBC flows as volume justifies.
- **INJ-denominated fee discounts** paying fees in INJ deepens token utility.
- **Grants track**: liquidity for the treasury book (tighter spreads), mobile-money rails expansion, and a public launch campaign with Nigerian KOL channels.

---

## 7. Roadmap

| Phase | Scope |
|---|---|
| **Now (live MVP)** | Telegram buy/sell/withdraw, custodial HD wallets, Flutterwave NGN rails, admin/ops, cloud infra |
| **Next** | Public launch (allowlist off), treasury liquidity top-up, referral codes, price-impact guard bands |
| **Then** | Non-custodial mode (session keys / solver flow), in-bot INJ staking view, USDT ⇄ INJ swap inside the bot |
| **Later** | Multi-rail (M-Pesa, Pix), multi-chain deposits via bridged assets, mobile web app on the same API |

---

## 8. Ask

- **Injective ecosystem grant** for treasury liquidity + market-maker integration.
- **Co-marketing** to Nigerian/ African communities (Injective Africa presence + Injara's Telegram-native funnel).
- **Technical liaison** for deeper Injective integration (exchange-module flows, iAssets for yield on balances).

---

*Live product. Real users. Working rails. Injara makes INJ the easiest token to enter and exit in Nigeria — from inside the app Nigerians already use all day.*
