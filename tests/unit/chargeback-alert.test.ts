import { afterEach, describe, expect, it, vi } from "vitest";
import { notifyChargebackAdmin, setBot } from "../../src/services/notifications.js";

const ORIGINAL = {
  ADMIN_ALERT_CHAT_ID: process.env.ADMIN_ALERT_CHAT_ID,
  ADMIN_TELEGRAM_IDS: process.env.ADMIN_TELEGRAM_IDS,
};

afterEach(() => {
  setBot(null);
  if (ORIGINAL.ADMIN_ALERT_CHAT_ID === undefined) delete process.env.ADMIN_ALERT_CHAT_ID;
  else process.env.ADMIN_ALERT_CHAT_ID = ORIGINAL.ADMIN_ALERT_CHAT_ID;
  if (ORIGINAL.ADMIN_TELEGRAM_IDS === undefined) delete process.env.ADMIN_TELEGRAM_IDS;
  else process.env.ADMIN_TELEGRAM_IDS = ORIGINAL.ADMIN_TELEGRAM_IDS;
});

describe("notifyChargebackAdmin", () => {
  it("DMs each admin id when the alert chat is unset", async () => {
    delete process.env.ADMIN_ALERT_CHAT_ID;
    process.env.ADMIN_TELEGRAM_IDS = "111, 222";
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    setBot({ api: { sendMessage } });

    await notifyChargebackAdmin("Chargeback 55 opened");

    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenNthCalledWith(1, "111", "Chargeback 55 opened", undefined);
    expect(sendMessage).toHaveBeenNthCalledWith(2, "222", "Chargeback 55 opened", undefined);
  });

  it("uses the group chat when it is set", async () => {
    process.env.ADMIN_ALERT_CHAT_ID = "-10099";
    process.env.ADMIN_TELEGRAM_IDS = "111";
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    setBot({ api: { sendMessage } });

    await notifyChargebackAdmin("Chargeback 55 opened");

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith("-10099", "Chargeback 55 opened", undefined);
  });

  it("falls back to admin DMs when the group send fails", async () => {
    process.env.ADMIN_ALERT_CHAT_ID = "-10099";
    process.env.ADMIN_TELEGRAM_IDS = "111";
    const sendMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error("chat not found"))
      .mockResolvedValueOnce(undefined);
    setBot({ api: { sendMessage } });

    await notifyChargebackAdmin("LAST CALL");

    expect(sendMessage).toHaveBeenNthCalledWith(1, "-10099", "LAST CALL", undefined);
    expect(sendMessage).toHaveBeenNthCalledWith(2, "111", "LAST CALL", undefined);
  });
});
