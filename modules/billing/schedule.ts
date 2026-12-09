/**
 * Pure rent schedule: which invoices a lease should have, and for how much. No database access.
 *
 * - Rent is billed per calendar month, in advance, due on the lease's rentDueDay.
 * - The first and last months are prorated by day (rounded to the rupee). If the due day falls before
 *   the lease starts that month, the first invoice is due on the start date.
 * - Rent rises by escalationBps on every lease anniversary, compounding, rounded to the rupee.
 *   Maintenance does not escalate.
 * - Invoices are issued `leadDays` before they are due (never before the tenant accepted).
 * - A one-off DEPOSIT invoice is due on the start date (or acceptance, if later).
 * - Backdated leases: a month whose rent fell due before the tenant accepted is still billed (the owner may be
 *   owed it, or records that it was paid / voids it), but it is due on the acceptance day and marked `backdated`:
 *   no late fees and no HomeTrust score event for it. The tenant can't have been late on a lease they hadn't agreed to.
 */
import { addDays, addMonths, daysBetween, daysInMonth, fullYears, maxDate, minDate, monthEnd, monthStart, utcDay } from "../../lib/dates";

export interface ScheduleTerms {
  startDate: Date;
  endDate: Date;
  moveOutDate: Date | null;
  rentPaise: number;
  maintenancePaise: number;
  depositPaise: number;
  rentDueDay: number;
  escalationBps: number;
  /** Day the tenant accepted (invoices are never issued before this). */
  acceptedOn: Date;
}

export interface PlannedInvoice {
  kind: "RENT" | "DEPOSIT";
  periodStart: Date;
  periodEnd: Date;
  dueDate: Date;
  issueOn: Date;
  rentPaise: number;
  maintenancePaise: number;
  depositPaise: number;
  billedDays: number;
  monthDays: number;
  /** RENT whose scheduled due date was before acceptance (see above). */
  backdated: boolean;
}

const toRupee = (paise: number) => Math.round(paise / 100) * 100;

/** Monthly rent in force on `on`, after anniversary escalations. */
export function escalatedRent(base: number, bps: number, startDate: Date, on: Date): number {
  let r = base;
  const years = fullYears(startDate, on);
  for (let i = 0; i < years; i++) r = toRupee((r * (10_000 + bps)) / 10_000);
  return r;
}

export function prorate(amount: number, days: number, monthDays: number): number {
  return days >= monthDays ? amount : toRupee((amount * days) / monthDays);
}

/** Last day of the tenancy: the move-out date if notice was given, else the lease end. */
export const tenancyEnd = (t: Pick<ScheduleTerms, "endDate" | "moveOutDate">) => (t.moveOutDate ? minDate(t.moveOutDate, t.endDate) : t.endDate);

export function planInvoices(t: ScheduleTerms, leadDays: number): PlannedInvoice[] {
  const out: PlannedInvoice[] = [];
  const end = tenancyEnd(t);
  if (end < t.startDate) return out;

  if (t.depositPaise > 0) {
    const due = maxDate(t.startDate, t.acceptedOn);
    out.push({
      kind: "DEPOSIT",
      periodStart: t.startDate,
      periodEnd: t.startDate,
      dueDate: due,
      issueOn: t.acceptedOn,
      rentPaise: 0,
      maintenancePaise: 0,
      depositPaise: t.depositPaise,
      billedDays: 1,
      monthDays: 1,
      backdated: false,
    });
  }

  for (let m = monthStart(t.startDate); m <= end; m = addMonths(m, 1)) {
    const periodStart = maxDate(m, t.startDate);
    const periodEnd = minDate(monthEnd(m), end);
    const monthDays = daysInMonth(m);
    const billedDays = daysBetween(periodStart, periodEnd) + 1;
    let due = utcDay(m.getUTCFullYear(), m.getUTCMonth(), t.rentDueDay);
    if (due < periodStart) due = periodStart;
    if (due > periodEnd) due = periodEnd;
    const backdated = due < t.acceptedOn;
    if (backdated) due = t.acceptedOn;
    const issueOn = maxDate(addDays(due, -leadDays), t.acceptedOn);
    out.push({
      kind: "RENT",
      periodStart,
      periodEnd,
      dueDate: due,
      issueOn,
      rentPaise: prorate(escalatedRent(t.rentPaise, t.escalationBps, t.startDate, periodStart), billedDays, monthDays),
      maintenancePaise: prorate(t.maintenancePaise, billedDays, monthDays),
      depositPaise: 0,
      billedDays,
      monthDays,
      backdated,
    });
  }
  return out;
}

/**
 * Late fee owed on `asOf` for an unpaid invoice: per-day fee for each day after the grace period,
 * never more than `capPaise` (the owner's cap for this invoice; null = no cap).
 */
export function lateFeeFor(dueDate: Date, asOf: Date, graceDays: number, perDayPaise: number, capPaise: number | null = null): number {
  if (perDayPaise <= 0) return 0;
  const days = daysBetween(addDays(dueDate, graceDays), asOf);
  const fee = days > 0 ? days * perDayPaise : 0;
  return capPaise == null ? fee : Math.min(fee, Math.max(0, capPaise));
}
