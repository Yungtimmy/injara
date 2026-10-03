import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DOCUMENTED_CHARGEBACK_WEBHOOK_EVENTS,
  LEGACY_CHARGEBACK_WEBHOOK_EVENTS,
  chargebackBlocksFulfillment,
  chargebackStatusAdvances,
  deadlinePageLevel,
  outboxKindForFlwEvent,
  parseChargebackAmountKobo,
} from "../../src/domain/chargeback.js";

describe("Flutterwave chargeback event mapping", () => {
  it("routes every event documented on the v3 chargebacks page", () => {
    // Samples fetched 3 Oct 2026 from
    // https://developer.flutterwave.com/v3.0/docs/chargebacks
    expect([...DOCUMENTED_CHARGEBACK_WEBHOOK_EVENTS]).toEqual([
      "chargeback.initiated",
      "chargeback.accepted",
      "chargeback.declined",
      "chargeback.lost",
    ]);
    for (const event of DOCUMENTED_CHARGEBACK_WEBHOOK_EVENTS) {
      expect(outboxKindForFlwEvent(event, "initiated")).toBe("process-flw-chargeback");
    }
    const route = readFileSync("src/http/routes/webhooks/flutterwave.ts", "utf8");
    expect(route).toContain("outboxKindForFlwEvent");
    expect(route).not.toContain('payload.event === "chargeback.created"');
  });

  it("still routes the legacy created/updated names the old handler expected", () => {
    for (const event of LEGACY_CHARGEBACK_WEBHOOK_EVENTS) {
      expect(outboxKindForFlwEvent(event, "initiated")).toBe("process-flw-chargeback");
    }
  });

  it("routes undocumented chargeback.* statuses by prefix, and leaves other events alone", () => {
    // won/reversed are in the status table but have no webhook sample.
    expect(outboxKindForFlwEvent("chargeback.won", "won")).toBe("process-flw-chargeback");
    expect(outboxKindForFlwEvent("chargeback.reversed", "reversed")).toBe("process-flw-chargeback");
    expect(outboxKindForFlwEvent("charge.completed", "successful")).toBe("process-flw-charge");
    expect(outboxKindForFlwEvent("charge.completed", "failed")).toBe("ignore-flw-charge-attempt");
    expect(outboxKindForFlwEvent("transfer.completed", "SUCCESSFUL")).toBe("process-flw-transfer");
    expect(outboxKindForFlwEvent("some.other", "ok")).toBe("ignore-flw-unknown");
  });

  it("moves status forward, ignores a step backward, and re-opens on a new stage", () => {
    expect(
      chargebackStatusAdvances(null, { status: "initiated", stage: "new" }),
    ).toBe("apply");
    expect(
      chargebackStatusAdvances(
        { status: "lost", stage: "new" },
        { status: "initiated", stage: "new" },
      ),
    ).toBe("ignore");
    expect(
      chargebackStatusAdvances(
        { status: "initiated", stage: "new" },
        { status: "Pending", stage: "new" },
      ),
    ).toBe("apply");
    expect(
      chargebackStatusAdvances(
        { status: "declined", stage: "new" },
        { status: "won", stage: "new" },
      ),
    ).toBe("apply");
    expect(
      chargebackStatusAdvances(
        { status: "lost", stage: "new" },
        { status: "initiated", stage: "second" },
      ),
    ).toBe("reopen");
    expect(
      chargebackStatusAdvances(
        { status: "won", stage: "second" },
        { status: "pending", stage: "Pre-Arbitration" },
      ),
    ).toBe("reopen");
  });

  it("treats an open dispute as a block on sending INJ, and a won dispute as clear", () => {
    expect(chargebackBlocksFulfillment("initiated")).toBe(true);
    expect(chargebackBlocksFulfillment("accepted")).toBe(true);
    expect(chargebackBlocksFulfillment("declined")).toBe(true);
    expect(chargebackBlocksFulfillment("won")).toBe(false);
    expect(chargebackBlocksFulfillment("lost")).toBe(false);
    expect(chargebackBlocksFulfillment("reversed")).toBe(false);
  });

  it("reads the documented naira amount as kobo", () => {
    expect(parseChargebackAmountKobo(500)).toBe(50_000n);
    expect(parseChargebackAmountKobo(12928.68)).toBe(1_292_868n);
    expect(parseChargebackAmountKobo("180")).toBe(18_000n);
  });

  it("pages halfway, under two hours, and as a last call under 30 minutes", () => {
    const opened = new Date("2026-10-03T08:00:00.000Z");
    const due = new Date("2026-10-03T18:00:00.000Z");
    expect(
      deadlinePageLevel({ now: new Date("2026-10-03T12:00:00.000Z"), dueAt: due, openedAt: opened }),
    ).toBe(null);
    expect(
      deadlinePageLevel({ now: new Date("2026-10-03T14:00:00.000Z"), dueAt: due, openedAt: opened }),
    ).toBe("50");
    expect(
      deadlinePageLevel({ now: new Date("2026-10-03T16:30:00.000Z"), dueAt: due, openedAt: opened }),
    ).toBe("2h");
    expect(
      deadlinePageLevel({ now: new Date("2026-10-03T17:40:00.000Z"), dueAt: due, openedAt: opened }),
    ).toBe("30m");
  });
});
