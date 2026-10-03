import type { User, Order } from "@prisma/client";
import { koboToNgnString, injBaseToHuman, sellPayoutFromOrder } from "../domain/money.js";
import { FLW_PAYOUT_FEE_KOBO } from "../config/constants.js";
import { childLogger } from "../utils/logger.js";

const log = childLogger({ service: "notifications" });

let _bot: any = null;

export function setBot(bot: any) {
  _bot = bot;
}

export interface AdminAlertOptions {
  reply_markup?: {
    inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>>;
  };
}

async function sendMessage(chatId: string, text: string, options?: AdminAlertOptions): Promise<boolean> {
  if (!_bot) {
    log.warn("Bot not set, cannot send message");
    return false;
  }
  try {
    await _bot.api.sendMessage(chatId, text, options);
    return true;
  } catch (err) {
    log.error({ err, chatId }, "Failed to send Telegram message");
    return false;
  }
}

export function adminAlertDestinations(source: NodeJS.ProcessEnv = process.env): {
  chatId: string | null;
  adminIds: string[];
} {
  const chatId = (source.ADMIN_ALERT_CHAT_ID ?? "").trim() || null;
  const adminIds = (source.ADMIN_TELEGRAM_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  return { chatId, adminIds };
}

/** Boot log so a missing alert chat is obvious on both the app and the worker. */
export function warnIfAdminAlertsUnrouted(logger: {
  warn: (obj: object, msg: string) => void;
  error: (obj: object, msg: string) => void;
}): void {
  const { chatId, adminIds } = adminAlertDestinations();
  if (!chatId && adminIds.length === 0) {
    logger.error(
      {},
      "admin alerts have no destination: set ADMIN_ALERT_CHAT_ID or ADMIN_TELEGRAM_IDS",
    );
    return;
  }
  if (!chatId) {
    logger.warn({}, "admin alerts will DM ADMIN_TELEGRAM_IDS");
  }
}

export async function notifyBuyComplete(order: Order & { user: User }): Promise<void> {
  const injHuman = injBaseToHuman(order.injAmountBase);
  const ngnHuman = koboToNgnString(order.ngnAmountKobo);
  const feeHuman = koboToNgnString(order.feeKobo);

  const msg = [
    `Buy Order Completed`,
    ``,
    `Order: ${order.publicId}`,
    `INJ Amount: ${injHuman} INJ`,
    `NGN Paid: NGN ${ngnHuman}`,
    `Fee: NGN ${feeHuman}`,
    order.txHash ? `Tx Hash: ${order.txHash}` : ``,
    ``,
    `Your INJ has been sent to:`,
    `${order.injAddress}`,
  ]
    .filter(Boolean)
    .join("\n");

  await sendMessage(order.user.telegramId, msg);
}

export async function notifySellComplete(order: Order & { user: User }): Promise<void> {
  const injHuman = injBaseToHuman(order.injAmountBase);
  // What actually landed in the user's bank account (net of fees).
  const ngnHuman = koboToNgnString(
    sellPayoutFromOrder(order, FLW_PAYOUT_FEE_KOBO),
  );

  const msg = [
    `Sell Order Completed`,
    ``,
    `Order: ${order.publicId}`,
    `INJ Sold: ${injHuman} INJ`,
    `NGN Received: NGN ${ngnHuman}`,
    ``,
    `Payment has been sent to your bank account.`,
  ]
    .filter(Boolean)
    .join("\n");

  await sendMessage(order.user.telegramId, msg);
}

export async function notifyOrderExpired(
  order: Pick<Order, "publicId"> & {
    id?: string;
    user?: { telegramId?: string | null } | null;
  },
): Promise<void> {
  const telegramId = order.user?.telegramId;
  if (!telegramId) {
    log.warn(
      { orderId: order.id, publicId: order.publicId },
      "Skipping expiry notification; order user is missing",
    );
    return;
  }

  const msg = [
    `Order Expired`,
    ``,
    `Order: ${order.publicId}`,
    ``,
    `Your order has expired. If you were debited, please contact support.`,
  ].join("\n");

  await sendMessage(telegramId, msg);
}

export async function notifyPaymentReceived(order: Order & { user: User }): Promise<void> {
  const msg = [
    `Payment Received`,
    ``,
    `Order: ${order.publicId}`,
    ``,
    `We've received your payment. Processing your order...`,
  ].join("\n");

  await sendMessage(order.user.telegramId, msg);
}

export async function notifySendInstructions(
  order: Order & { user: User },
  memo: string,
  treasuryAddress: string,
): Promise<void> {
  const injHuman = injBaseToHuman(order.injAmountBase);

  const msg = [
    `Send INJ Instructions`,
    ``,
    `Order: ${order.publicId}`,
    `Amount: ${injHuman} INJ`,
    ``,
    `Send exactly ${injHuman} INJ to:`,
    `${treasuryAddress}`,
    ``,
    `IMPORTANT: Include this memo exactly:`,
    `${memo}`,
    ``,
    `Without the correct memo, your deposit may not be processed.`,
    ``,
    `You have 15 minutes to complete the deposit.`,
  ].join("\n");

  await sendMessage(order.user.telegramId, msg);
}

/**
 * Deliver an admin alert. Uses ADMIN_ALERT_CHAT_ID when it is set. When it
 * is missing, or the group send fails, DM every id in ADMIN_TELEGRAM_IDS.
 * Never drops an alert on the floor just because the group chat is unset.
 */
export async function notifyAdmin(message: string, options?: AdminAlertOptions): Promise<void> {
  const { chatId, adminIds } = adminAlertDestinations();
  const text = `Admin Alert\n\n${message}`;

  if (!chatId && adminIds.length === 0) {
    log.error("admin alerts have no destination");
    return;
  }

  if (chatId) {
    const delivered = await sendMessage(chatId, text, options);
    if (delivered) return;
    if (adminIds.length === 0) return;
    log.warn({ chatId }, "Alert chat send failed; falling back to admin DMs");
  }

  for (const id of adminIds) {
    await sendMessage(id, text, options);
  }
}

export async function notifyUserText(telegramId: string, text: string): Promise<void> {
  await sendMessage(telegramId, text);
}

function adminDmIds(source: NodeJS.ProcessEnv = process.env): string[] {
  return (source.ADMIN_TELEGRAM_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

/**
 * Group chat when ADMIN_ALERT_CHAT_ID is set, otherwise each
 * ADMIN_TELEGRAM_IDS. A failed group send also falls back to those DMs.
 * Chargeback pages use this directly so they still arrive before the payout
 * PR's notifyAdmin rewrite is merged. notifyAdmin itself is unchanged.
 */
async function deliverAdminText(
  text: string,
  options?: { reply_markup?: unknown; parse_mode?: "HTML" },
): Promise<void> {
  const chatId = (process.env.ADMIN_ALERT_CHAT_ID ?? "").trim();
  const adminIds = adminDmIds();
  if (!chatId && adminIds.length === 0) {
    log.error("admin alert has no destination");
    return;
  }

  const extra =
    options && (options.reply_markup || options.parse_mode) ? options : undefined;

  if (chatId) {
    const delivered = await trySend(chatId, text, extra);
    if (delivered) return;
    if (adminIds.length === 0) return;
    log.warn({ chatId }, "Alert chat send failed; falling back to admin DMs");
  }

  for (const id of adminIds) {
    await trySend(id, text, extra);
  }
}

async function trySend(
  chatId: string,
  text: string,
  options?: { reply_markup?: unknown; parse_mode?: "HTML" },
): Promise<boolean> {
  if (!_bot) {
    log.warn("Bot not set, cannot send message");
    return false;
  }
  try {
    await _bot.api.sendMessage(chatId, text, options);
    return true;
  } catch (err) {
    log.error({ err, chatId }, "Failed to send Telegram message");
    return false;
  }
}

/** Same "Admin Alert" wording as notifyAdmin, with the DM fallback above. */
export async function notifyAdminReachable(message: string): Promise<void> {
  await deliverAdminText(`Admin Alert\n\n${message}`);
}

/** Chargeback pages keep their own wording. They do not go through notifyAdmin. */
export async function notifyChargebackAdmin(
  message: string,
  options?: { replyMarkup?: unknown; parseMode?: "HTML" },
): Promise<void> {
  await deliverAdminText(message, {
    reply_markup: options?.replyMarkup,
    parse_mode: options?.parseMode,
  });
}
