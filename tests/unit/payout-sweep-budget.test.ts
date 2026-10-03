import { describe, expect, it } from "vitest";
import { InMemorySweepBudget, sweepBudgetAlertDue } from "../../src/services/payout-sweep-budget.js";

const NOW = new Date("2026-10-03T15:10:00.000Z");
const NEXT_HOUR = new Date("2026-10-03T16:00:00.000Z");
const LIMITS = { hourly: 6, daily: 24, monthly: 50 };

describe("sweep Fixie budget", () => {
  it("alerts at 80% of whatever limit is configured", () => {
    expect(sweepBudgetAlertDue(3, 5)).toBe(false);
    expect(sweepBudgetAlertDue(4, 5)).toBe(true);
    expect(sweepBudgetAlertDue(19, 24)).toBe(false);
    expect(sweepBudgetAlertDue(20, 24)).toBe(true);
    expect(sweepBudgetAlertDue(39, 50)).toBe(false);
    expect(sweepBudgetAlertDue(40, 50)).toBe(true);
    expect(sweepBudgetAlertDue(1, 0)).toBe(false);
    expect(sweepBudgetAlertDue(1, -5)).toBe(false);
  });

  it("lets two workers share one cap and keeps it after the call returns", async () => {
    const budget = new InMemorySweepBudget();
    expect((await budget.reserve(NOW, 5, LIMITS)).ok).toBe(true);

    const [first, second] = await Promise.all([
      budget.reserve(NOW, 1, LIMITS),
      budget.reserve(NOW, 1, LIMITS),
    ]);
    expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1);
    expect(budget.count("hour", NOW)).toBe(6);

    expect((await budget.reserve(NOW, 1, LIMITS)).ok).toBe(false);
    expect((await budget.reserve(NEXT_HOUR, 1, LIMITS)).ok).toBe(true);
    expect(budget.count("hour", NEXT_HOUR)).toBe(1);
    expect(budget.count("day", NEXT_HOUR)).toBe(7);
  });

  it("refuses a reservation that would pass any window, and refunds a claim that was not used", async () => {
    const budget = new InMemorySweepBudget();
    expect((await budget.reserve(NOW, 5, LIMITS)).ok).toBe(true);
    expect((await budget.reserve(NOW, 2, LIMITS)).ok).toBe(false);
    expect(budget.count("hour", NOW)).toBe(5);

    const tight = { hourly: 1, daily: 1, monthly: 1 };
    const small = new InMemorySweepBudget();
    expect((await small.reserve(NOW, 1, tight)).ok).toBe(true);
    expect((await small.reserve(NOW, 1, tight)).ok).toBe(false);
    await small.refund(NOW, 1);
    expect((await small.reserve(NOW, 1, tight)).ok).toBe(true);
  });

  it("claims each 80% alert once per window", async () => {
    const budget = new InMemorySweepBudget();
    expect(await budget.claimAlert("day", NOW)).toBe(true);
    expect(await budget.claimAlert("day", NOW)).toBe(false);
    expect(await budget.claimAlert("month", NOW)).toBe(true);
    expect(await budget.claimAlert("month", NEXT_HOUR)).toBe(false);
    expect(await budget.claimAlert("day", new Date("2026-10-04T15:10:00.000Z"))).toBe(true);
  });

  it("does not treat a non-positive cap as unlimited", async () => {
    const budget = new InMemorySweepBudget();
    expect((await budget.reserve(NOW, 1, { hourly: 0, daily: 24, monthly: 50 })).ok).toBe(false);
    expect((await budget.reserve(NOW, 1, { hourly: 6, daily: -1, monthly: 50 })).ok).toBe(false);
    expect(budget.count("hour", NOW)).toBe(0);
  });
});
