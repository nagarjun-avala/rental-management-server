import { describe, expect, it } from "vitest";
import { escalatedRent, lateFeeFor, planInvoices, prorate } from "../modules/billing/schedule";
import { lateFeeCapFor, lateFeeTermsText } from "../contracts";

const d = (s: string) => new Date(`${s}T00:00:00Z`);
const ymd = (x: Date) => x.toISOString().slice(0, 10);

describe("rent schedule", () => {
  const base = {
    startDate: d("2026-01-15"),
    endDate: d("2027-01-14"),
    moveOutDate: null,
    rentPaise: 30_000_00,
    maintenancePaise: 2_000_00,
    depositPaise: 90_000_00,
    rentDueDay: 5,
    escalationBps: 500,
    acceptedOn: d("2026-01-02"),
  };

  it("bills a deposit and one invoice per calendar month, prorating the ends", () => {
    const plan = planInvoices(base, 7);
    expect(plan[0]).toMatchObject({ kind: "DEPOSIT", depositPaise: 90_000_00 });
    expect(ymd(plan[0].dueDate)).toBe("2026-01-15");
    const rent = plan.filter((p) => p.kind === "RENT");
    expect(rent).toHaveLength(13); // Jan 2026 .. Jan 2027
    // January: 15th-31st = 17 of 31 days, due on the start date (the 5th is before it)
    expect(rent[0]).toMatchObject({ billedDays: 17, monthDays: 31, rentPaise: prorate(30_000_00, 17, 31), maintenancePaise: prorate(2_000_00, 17, 31) });
    expect(rent[0].rentPaise % 100).toBe(0); // whole rupees
    expect(ymd(rent[0].dueDate)).toBe("2026-01-15");
    // February: full month, due on the 5th, issued 7 days before
    expect(rent[1]).toMatchObject({ billedDays: 28, rentPaise: 30_000_00 });
    expect(ymd(rent[1].dueDate)).toBe("2026-02-05");
    expect(ymd(rent[1].issueOn)).toBe("2026-01-29");
    // Last month: Jan 1-14 2027, after the first anniversary (15 Jan) so no escalation yet
    expect(rent[12]).toMatchObject({ billedDays: 14 });
    expect(rent[12].rentPaise).toBe(prorate(30_000_00, 14, 31));
  });

  it("escalates rent on each anniversary, compounding", () => {
    expect(escalatedRent(30_000_00, 500, d("2026-01-15"), d("2027-01-14"))).toBe(30_000_00);
    expect(escalatedRent(30_000_00, 500, d("2026-01-15"), d("2027-01-15"))).toBe(31_500_00);
    expect(escalatedRent(30_000_00, 500, d("2026-01-15"), d("2028-02-01"))).toBe(33_075_00);
  });

  it("stops at the move-out date after notice", () => {
    const plan = planInvoices({ ...base, moveOutDate: d("2026-04-10") }, 7).filter((p) => p.kind === "RENT");
    expect(plan.map((p) => ymd(p.periodStart))).toEqual(["2026-01-15", "2026-02-01", "2026-03-01", "2026-04-01"]);
    expect(plan[3]).toMatchObject({ billedDays: 10, monthDays: 30 });
    expect(ymd(plan[3].dueDate)).toBe("2026-04-05");
  });

  it("never issues before the tenant accepted", () => {
    const plan = planInvoices({ ...base, startDate: d("2025-11-01"), acceptedOn: d("2026-01-02") }, 7);
    expect(plan.every((p) => p.issueOn >= d("2026-01-02"))).toBe(true);
  });

  it("backdated lease: rent that fell due before acceptance is due on the acceptance day and marked backdated", () => {
    const plan = planInvoices({ ...base, startDate: d("2025-11-01"), acceptedOn: d("2026-01-02") }, 7).filter((p) => p.kind === "RENT");
    // Nov 5 and Dec 5 were due before acceptance; Jan 5 is after it.
    expect(plan.slice(0, 3).map((p) => [ymd(p.periodStart), ymd(p.dueDate), p.backdated])).toEqual([
      ["2025-11-01", "2026-01-02", true],
      ["2025-12-01", "2026-01-02", true],
      ["2026-01-01", "2026-01-05", false],
    ]);
    // Still billed in full: the owner may be owed it, or records it as paid / voids it.
    expect(plan[0]!.rentPaise).toBe(30_000_00);
    // A lease that starts after acceptance has nothing backdated
    expect(planInvoices(base, 7).some((p) => p.backdated)).toBe(false);
  });

  it("charges late fees per day after the grace period", () => {
    expect(lateFeeFor(d("2026-02-05"), d("2026-02-08"), 3, 100_00)).toBe(0);
    expect(lateFeeFor(d("2026-02-05"), d("2026-02-09"), 3, 100_00)).toBe(100_00);
    expect(lateFeeFor(d("2026-02-05"), d("2026-02-15"), 3, 100_00)).toBe(700_00);
    expect(lateFeeFor(d("2026-02-05"), d("2026-02-15"), 3, 0)).toBe(0);
  });

  it("never charges more late fee than the owner's cap", () => {
    expect(lateFeeFor(d("2026-02-05"), d("2026-02-15"), 3, 100_00, 500_00)).toBe(500_00);
    expect(lateFeeFor(d("2026-02-05"), d("2026-02-10"), 3, 100_00, 500_00)).toBe(200_00);
    expect(lateFeeFor(d("2026-02-05"), d("2026-02-15"), 3, 100_00, null)).toBe(700_00);
    expect(lateFeeFor(d("2026-02-05"), d("2026-02-15"), 3, 100_00, 0)).toBe(0);
  });

  it("works out the cap as a share of rent or a fixed amount", () => {
    expect(lateFeeCapFor({ lateFeeCapType: "PERCENT_OF_RENT", lateFeeCapBps: 1000, lateFeeCapPaise: 0 }, 25_000_00)).toBe(2_500_00);
    expect(lateFeeCapFor({ lateFeeCapType: "FIXED", lateFeeCapBps: 0, lateFeeCapPaise: 1_000_00 }, 25_000_00)).toBe(1_000_00);
    expect(lateFeeCapFor({ lateFeeCapType: "NONE", lateFeeCapBps: 1000, lateFeeCapPaise: 1_000_00 }, 25_000_00)).toBeNull();
    expect(lateFeeTermsText({ lateFeePerDayPaise: 100_00, lateFeeGraceDays: 3, lateFeeCapType: "PERCENT_OF_RENT", lateFeeCapBps: 1000, lateFeeCapPaise: 0 })).toBe(
      "₹100 a day after 3 days' grace, capped at 10% of the month's rent per invoice",
    );
    expect(lateFeeTermsText({ lateFeePerDayPaise: 0, lateFeeGraceDays: 3, lateFeeCapType: "FIXED", lateFeeCapBps: 0, lateFeeCapPaise: 100_00 })).toBe("None");
  });
});
