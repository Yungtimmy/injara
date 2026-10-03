# Chargeback runbook

Card payments are off until an admin unlocks a user. A chargeback still freezes that user, holds the NGN on the ledger, and pages an admin. The page goes to `ADMIN_ALERT_CHAT_ID` when that chat is set. When it is empty, or the group send fails, Injara DMs each id in `ADMIN_TELEGRAM_IDS`. Deadline warnings (halfway, 2 hours, 30 minutes) use the same path.

## Before this works in production

1. Run the migration (`npm run db:migrate`). The folder is `20261004000000_chargebacks_and_card_access`. It adds chargeback columns, `users.card_enabled` (default false), `orders.card_allowed`, and three ledger accounts. It sorts after the payout-retry migration.
2. Deploy the worker before the app. An old worker would mark a chargeback job done without booking it.
3. In the Flutterwave dashboard, turn **off** "Enable Dashboard Payment Options" (the Standard docs call the same switch "Disable preferred payment methods"). If it stays on, Flutterwave ignores `payment_options` and can still show card. Do **not** turn card off globally in the dashboard — unlocked users need it.
4. Email `hi@flutterwavego.com` and ask them to enable chargeback webhooks (and refund webhooks) on the live account.
5. Confirm `payment_type` in sandbox before deploying. Steps are in the next section. If verify and the stored webhook both omit it, every buy is held in `MANUAL_REVIEW` and no INJ is sent.
6. New env vars have defaults. See `.env.example`. `CHARGEBACK_POLL_SEC` defaults to `0` (webhooks only). Set it to `86400` or higher for one Flutterwave list call a day, and only when `FLW_ENV=live`. The worker still re-pages deadlines from the database while the poll is off.
7. On worker start, Injara fills `orders.flw_ref` and `payment_type` from `charge.completed` rows already in `webhook_events`. That match does not call Flutterwave. A dispute that still does not match an order is stored as unmatched and paged. Use `/cb_link`. Nothing is guessed.

## Sandbox check for bank transfer and USSD

Do this on a sandbox key before the code goes live.

1. Dashboard: "Enable Dashboard Payment Options" is off. Card stays available as a method for later, but it is not forced onto every link.
2. Start a normal buy (the user is not card-unlocked). The payment link is created with `payment_options` = `banktransfer, ussd`.
3. Open the link. The card tab should be hidden. Pay it with a sandbox bank transfer. If the sandbox offers USSD, pay a second no-card link with USSD.
4. Look at the `charge.completed` body in `webhook_events.payload` and at the verify response Injara already requested (`GET /v3/transactions/verify_by_reference?tx_ref=...`). `data.payment_type` should be `banktransfer` or `bank_transfer` for the transfer, and `ussd` for USSD.
5. Do not deploy until those values show up. Injara reads `payment_type` from that verify body and, if it is missing there, from the stored webhook. It does not call Flutterwave a second time to hunt for the field. Repeating verify would spend a Fixie request on every payment, and it would not fill in a field the first response left out.
6. If both copies omit `payment_type`, the buy is held: NGN is booked, INJ is not sent, and an admin is paged. That is the safe side. A missing method must not be treated as a bank transfer, because a stolen card would then ship INJ. The cost is that a missing field holds every buy until someone looks.

## When an alert arrives

Times in the alert are WAT. Respond before `due_date`.

- `/cb_accept <flwId>` then `/cb_accept confirm` (plus the authenticator code when `REQUIRE_ADMIN_2FA=true`). This asks Flutterwave to refund from the held funds. Do not also refund the charge.
- `/cb_decline <flwId> <https proof url>` then confirm. One file, under 8 MB. Injara does not build the PDF; send the evidence pack yourself and paste the URL.
- `/cb_unfreeze <flwId>` lets them buy, sell, and withdraw again. Card stays off until you enable it. The +100 risk score from the chargeback stays, so they do not pop back onto the card-candidate list.
- `/cb_link <flwId> <order-id>` for a chargeback that did not match an order. `/cb_add <flwId>` pulls one you only saw by email. The pull requires an exact id match.
- The Chargebacks button in `/admin` lists open rows, soonest deadline first.

A completed buy stays `COMPLETED`. The orders list shows `COMPLETED (disputed)` while the chargeback is open.

## Card unlock

`/card <telegram id or @username>` shows the trust card. `/card <user> on <reason>` then `/card confirm`. The user needs a real email (not `user@injara.app`). Suggested criteria are not a hard block.

New users only see bank transfer and USSD. After unlock, card buys in the first 30 days are capped (default ₦20,000 and 3 card buys per day). Open card checkouts that are still awaiting payment count toward that cap. The INJ stays on hold (default 72 hours, then 24).
