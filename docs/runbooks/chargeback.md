# Chargeback runbook

Card payments are off until an admin unlocks a user. A chargeback still freezes that user, holds the NGN on the ledger, and pages `ADMIN_ALERT_CHAT_ID`.

## Before this works in production

1. Run the migration (`npm run db:migrate`). It adds chargeback columns, `users.card_enabled` (default false), `orders.card_allowed`, and three ledger accounts.
2. In the Flutterwave dashboard, turn **off** "Enable Dashboard Payment Options" (the Standard docs call the same switch "Disable preferred payment methods"). If it stays on, Flutterwave ignores `payment_options` and can still show card. Do **not** turn card off globally in the dashboard — unlocked users need it.
3. Email `hi@flutterwavego.com` and ask them to enable chargeback webhooks (and refund webhooks) on the live account.
4. In sandbox, pay a no-card link and confirm the card tab is hidden, and that `payment_type` comes back on verify or on `charge.completed`. If it does not, every payment is held in `MANUAL_REVIEW` and no INJ is sent.
5. New env vars have defaults. Set them only to change behaviour. See `.env.example`. `CHARGEBACK_POLL_SEC` only runs when `FLW_ENV=live`.

## When an alert arrives

Times in the alert are WAT. Respond before `due_date`.

- `/cb_accept <flwId>` then `/cb_accept confirm` (plus the authenticator code when `REQUIRE_ADMIN_2FA=true`). This asks Flutterwave to refund from the held funds. Do not also refund the charge.
- `/cb_decline <flwId> <https proof url>` then confirm. One file, under 8 MB. Injara does not build the PDF; send the evidence pack yourself and paste the URL.
- `/cb_unfreeze <flwId>` lets them buy, sell, and withdraw again. Card stays off until you enable it.
- `/cb_link <flwId> <order-id>` for a chargeback that did not match an order. `/cb_add <flwId>` pulls one you only saw by email.
- The Chargebacks button in `/admin` lists open rows, soonest deadline first.

A completed buy stays `COMPLETED`. The orders list shows `COMPLETED (disputed)` while the chargeback is open.

## Card unlock

`/card <telegram id or @username>` shows the trust card. `/card <user> on <reason>` then `/card confirm`. The user needs a real email (not `user@injara.app`). Suggested criteria are not a hard block.

New users only see bank transfer and USSD. After unlock, card buys in the first 30 days are capped (default ₦20,000 and 3 card buys per day) and the INJ stays on hold (default 72 hours, then 24).
