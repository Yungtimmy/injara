import { afterEach, describe, expect, it, vi } from "vitest";
import { notifyAdmin, setBot, warnIfAdminAlertsUnrouted } from "../../src/services/notifications.js";

afterEach(() => {
  setBot(null);
  delete process.env.ADMIN_ALERT_CHAT_ID;
  delete process.env.ADMIN_TELEGRAM_IDS;
});

describe("notifyAdmin fallback", () => {
  it("DMs every admin when ADMIN_ALERT_CHAT_ID is unset", async () => {
    process.env.ADMIN_TELEGRAM_IDS = "111, 222";
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    setBot({ api: { sendMessage } });

    await notifyAdmin("payout gave up");

    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenNthCalledWith(
      1,
      "111",
      expect.stringContaining("payout gave up"),
      undefined,
    );
    expect(sendMessage).toHaveBeenNthCalledWith(
      2,
      "222",
      expect.stringContaining("Admin Alert"),
      undefined,
    );
  });

  it("uses the alert chat when it is set", async () => {
    process.env.ADMIN_ALERT_CHAT_ID = "-100999";
    process.env.ADMIN_TELEGRAM_IDS = "111";
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    setBot({ api: { sendMessage } });

    await notifyAdmin("hello", {
      reply_markup: { inline_keyboard: [[{ text: "Retry payout", callback_data: "a:retry:SELL-1" }]] },
    });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(
      "-100999",
      expect.stringContaining("hello"),
      expect.objectContaining({
        reply_markup: { inline_keyboard: [[{ text: "Retry payout", callback_data: "a:retry:SELL-1" }]] },
      }),
    );
  });

  it("falls back to admin DMs when the group send fails", async () => {
    process.env.ADMIN_ALERT_CHAT_ID = "-100999";
    process.env.ADMIN_TELEGRAM_IDS = "111";
    const sendMessage = vi.fn(async (chatId: string) => {
      if (chatId === "-100999") throw new Error("forbidden");
    });
    setBot({ api: { sendMessage } });

    await notifyAdmin("still delivered");

    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenLastCalledWith(
      "111",
      expect.stringContaining("still delivered"),
      undefined,
    );
  });

  it("does not send when both destinations are unset", async () => {
    const sendMessage = vi.fn();
    setBot({ api: { sendMessage } });
    const error = vi.fn();

    await notifyAdmin("nobody home");
    warnIfAdminAlertsUnrouted({ warn: vi.fn(), error });

    expect(sendMessage).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
  });

  it("warns at boot that alerts will DM admins when the chat is unset", () => {
    process.env.ADMIN_TELEGRAM_IDS = "111";
    const warn = vi.fn();
    warnIfAdminAlertsUnrouted({ warn, error: vi.fn() });
    expect(warn).toHaveBeenCalledWith({}, "admin alerts will DM ADMIN_TELEGRAM_IDS");
  });
});
