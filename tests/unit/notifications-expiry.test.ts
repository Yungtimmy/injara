import { afterEach, describe, expect, it, vi } from "vitest";
import { notifyOrderExpired, setBot } from "../../src/services/notifications.js";

afterEach(() => {
  setBot(null);
});

describe("notifyOrderExpired", () => {
  it("sends the expiry message to the order user's telegram id", async () => {
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    setBot({ api: { sendMessage } });

    await notifyOrderExpired({
      id: "order_1",
      publicId: "BUY-20261003-AAAA",
      user: { telegramId: "1345395637" },
    });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(
      "1345395637",
      expect.stringContaining("Order: BUY-20261003-AAAA"),
      undefined,
    );
  });

  it("does not throw when the user relation was not loaded", async () => {
    const sendMessage = vi.fn();
    setBot({ api: { sendMessage } });

    await expect(
      notifyOrderExpired({ id: "order_1", publicId: "BUY-20261003-AAAA" }),
    ).resolves.toBeUndefined();

    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("does not throw when the loaded user has no telegram id", async () => {
    const sendMessage = vi.fn();
    setBot({ api: { sendMessage } });

    await expect(
      notifyOrderExpired({
        id: "order_1",
        publicId: "BUY-20261003-AAAA",
        user: { telegramId: null },
      }),
    ).resolves.toBeUndefined();

    expect(sendMessage).not.toHaveBeenCalled();
  });
});
