/**
 * HomeTrust event writer. Instead of every service writing score rows by hand, events are derived from the
 * records that already describe what happened (invoices, leases, tickets, repair bills, disputes, deposits,
 * takedowns), once each reaches an outcome that can no longer change. Rows are unique per
 * (user, sourceTable, sourceId, category), so deriving again posts nothing new: the same code is the live
 * writer (called after each change), the nightly job and the one-off backfill.
 *
 * Outcome mapping hts-1.0 (docs/PHASES.md 4.2, D4.1).
 */
import type { Prisma, Role } from "../../generated/prisma/client";
import { disputeNo, expenseNo, formatINR, ticketNo, type ScoreCategory } from "../../contracts";
import { addDays, daysBetween, istToday } from "../../lib/dates";
import { prisma } from "../../lib/prisma";
import { trustEvents } from "./trust-events";

export interface DerivedEvent {
  userId: string;
  role: Role;
  category: ScoreCategory;
  outcome: number;
  weight?: number;
  occurredAt: Date;
  sourceTable: string;
  sourceId: string;
  reason: string;
}

const DAY = 86_400_000;
const monthLabel = (d: Date) => d.toLocaleString("en-IN", { month: "short", year: "numeric", timeZone: "UTC" });
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Rent invoice → payment reliability. */
export function invoiceOutcome(dueDate: Date, paidAt: Date | null, graceDays: number, paidByDueShare: number, now = new Date()) {
  if (!paidAt) {
    const late = daysBetween(dueDate, istToday(now));
    return late > 30 ? { outcome: 0, late, unpaid: true } : null;
  }
  const late = daysBetween(dueDate, istToday(paidAt));
  let outcome = late <= 0 ? 1 : late <= graceDays ? 0.9 : late <= 7 ? 0.7 : late <= 30 ? 0.4 : 0;
  // Partly paid by the due date counts at least 0.5.
  if (late > 0 && paidByDueShare >= 0.5) outcome = Math.max(outcome, 0.5);
  return { outcome, late, unpaid: false };
}

/** Response-time outcome: within the promise 1.0, within twice it 0.5, later 0. */
const slaOutcome = (elapsedMs: number, slaMs: number) => (elapsedMs <= slaMs ? 1 : elapsedMs <= 2 * slaMs ? 0.5 : 0);

async function tenantEvents(userId: string, now: Date): Promise<DerivedEvent[]> {
  const out: DerivedEvent[] = [];
  const role: Role = "TENANT";
  const today = istToday(now);

  // Payment reliability: one event per rent invoice, once paid or 30+ days overdue. VOID invoices don't count,
  // nor do backdated ones (rent due before the tenant accepted the lease: history we didn't see).
  const invoices = await prisma.rentInvoice.findMany({
    where: { kind: "RENT", backdated: false, lease: { tenantId: userId }, OR: [{ status: "PAID" }, { status: { in: ["ISSUED", "PARTLY_PAID"] }, dueDate: { lt: addDays(today, -30) } }] },
    select: {
      id: true, dueDate: true, periodStart: true, paidAt: true, totalPaise: true, status: true,
      lease: { select: { lateFeeGraceDays: true } },
      payments: { where: { status: { in: ["CAPTURED", "CONFIRMED"] } }, select: { channel: true, amountPaise: true, paidAt: true } },
    },
  });
  for (const inv of invoices) {
    const dueEnd = addDays(inv.dueDate, 1).getTime() - 330 * 60_000; // end of the due day, India time
    const byDue = inv.payments.filter((p) => p.paidAt && p.paidAt.getTime() < dueEnd).reduce((a, p) => a + p.amountPaise, 0);
    const r = invoiceOutcome(inv.dueDate, inv.status === "PAID" ? (inv.paidAt ?? now) : null, inv.lease.lateFeeGraceDays, inv.totalPaise ? byDue / inv.totalPaise : 0, now);
    if (!r) continue;
    // D4.5: direct payments the owner confirmed count a little less than gateway-verified ones.
    const offline = inv.payments.some((p) => p.channel === "OFFLINE");
    const m = monthLabel(inv.periodStart);
    out.push({
      userId, role, category: "PAYMENT_RELIABILITY", outcome: r.outcome, weight: offline ? 0.9 : 1,
      occurredAt: r.unpaid ? addDays(inv.dueDate, 31) : (inv.paidAt ?? now),
      // An "unpaid" event is replaced if the invoice is paid later (service.voidUndone voids it).
      sourceTable: "rent_invoices", sourceId: r.unpaid ? `${inv.id}:unpaid` : inv.id,
      reason: r.unpaid ? `Rent for ${m} not paid 30 days after the due date` : r.late <= 0 ? `Rent for ${m} paid on time` : `Rent for ${m} paid ${plural(r.late, "day")} late`,
    });
  }

  // Tenancy stability: lease completed / ended early, plus one event per full year in a home.
  const leases = await prisma.lease.findMany({
    where: { tenantId: userId, status: { in: ["ACTIVE", "NOTICE", "ENDED"] } },
    select: { id: true, status: true, ownerId: true, startDate: true, endDate: true, moveOutDate: true, endedAt: true, noticeGivenAt: true, noticeGivenById: true, noticePeriodDays: true, property: { select: { title: true } } },
  });
  for (const l of leases) {
    const endRef = l.status === "ENDED" ? (l.moveOutDate ?? l.endedAt ?? now) : now;
    if (l.status === "ENDED") {
      if (endRef.getTime() >= l.endDate.getTime() - 7 * DAY) {
        out.push({ userId, role, category: "TENANCY_STABILITY", outcome: 1, occurredAt: endRef, sourceTable: "leases", sourceId: `${l.id}:end`, reason: `Lease at ${l.property.title} completed` });
      } else if (l.noticeGivenById === userId && l.noticeGivenAt) {
        const full = l.noticeGivenAt.getTime() + l.noticePeriodDays * DAY <= endRef.getTime() + DAY;
        out.push({
          userId, role, category: "TENANCY_STABILITY", outcome: full ? 0.8 : 0.2, occurredAt: endRef, sourceTable: "leases", sourceId: `${l.id}:end`,
          reason: full ? `Left ${l.property.title} early with full notice` : `Left ${l.property.title} early without serving the ${l.noticePeriodDays}-day notice`,
        });
      }
    }
    for (let y = 1; ; y++) {
      const at = new Date(Date.UTC(l.startDate.getUTCFullYear() + y, l.startDate.getUTCMonth(), l.startDate.getUTCDate()));
      if (at > endRef || at > now) break;
      out.push({ userId, role, category: "TENANCY_STABILITY", outcome: 1, occurredAt: at, sourceTable: "leases", sourceId: `${l.id}:year${y}`, reason: `${plural(y * 12, "month")} at ${l.property.title}` });
    }
  }

  // Property care: deposit deductions at move-out, and approved repair bills.
  const settlements = await prisma.depositSettlement.findMany({
    where: { lease: { tenantId: userId }, status: { in: ["AGREED", "REFUNDED"] } },
    select: { id: true, depositPaise: true, deductionsPaise: true, agreedAt: true, lease: { select: { property: { select: { title: true } } } } },
  });
  for (const s of settlements) {
    const share = s.depositPaise > 0 ? Math.min(1, s.deductionsPaise / s.depositPaise) : 0;
    out.push({
      userId, role, category: "PROPERTY_CARE", outcome: Math.round((1 - share) * 1000) / 1000, occurredAt: s.agreedAt ?? now, sourceTable: "deposit_settlements", sourceId: s.id,
      reason: s.deductionsPaise > 0 ? `Move-out at ${s.lease.property.title}: ${formatINR(s.deductionsPaise)} of ${formatINR(s.depositPaise)} deposit deducted` : `Move-out at ${s.lease.property.title}: no deductions`,
    });
  }
  const bills = await prisma.repairExpense.findMany({
    where: { tenantId: userId, status: { in: ["APPROVED", "PARTLY_APPROVED"] } },
    select: { id: true, seq: true, description: true, reviewedAt: true },
  });
  for (const b of bills) {
    out.push({ userId, role, category: "PROPERTY_CARE", outcome: 0.8, occurredAt: b.reviewedAt ?? now, sourceTable: "repair_expenses", sourceId: b.id, reason: `Repair logged and approved (${expenseNo(b.seq)} ${b.description.slice(0, 60)})` });
  }

  // Conduct: disputes raised against the tenant, once decided (withdrawn ones don't count).
  const disputes = await prisma.dispute.findMany({ where: { againstId: userId, status: "RESOLVED", outcome: { not: null } }, select: { id: true, seq: true, subjectLabel: true, outcome: true, resolvedAt: true } });
  for (const d of disputes) {
    const outcome = d.outcome === "OWNER" ? 0 : d.outcome === "SPLIT" ? 0.5 : 1;
    const verdict = d.outcome === "OWNER" ? "decided against you" : d.outcome === "SPLIT" ? "split" : "decided in your favour";
    out.push({ userId, role, category: "CONDUCT", outcome, occurredAt: d.resolvedAt ?? now, sourceTable: "disputes", sourceId: d.id, reason: `Dispute ${disputeNo(d.seq)} (${d.subjectLabel}) ${verdict}` });
  }
  return out;
}

async function ownerEvents(userId: string, now: Date): Promise<DerivedEvent[]> {
  const out: DerivedEvent[] = [];
  const role: Role = "OWNER";
  const today = istToday(now);

  // Maintenance response: acknowledge and fix times against the promise, and reopened tickets.
  const tickets = await prisma.ticket.findMany({
    where: { lease: { ownerId: userId } },
    select: {
      id: true, seq: true, title: true, status: true, createdAt: true, ackDueAt: true, resolveDueAt: true, acknowledgedAt: true, fixedAt: true, cancelledAt: true, reopenedCount: true,
      events: { where: { kind: "REOPENED" }, orderBy: { createdAt: "asc" }, take: 1, select: { createdAt: true } },
    },
  });
  for (const t of tickets) {
    const no = ticketNo(t.seq);
    const created = t.createdAt.getTime();
    const stop = t.cancelledAt?.getTime() ?? now.getTime();
    const ackSla = Math.max(1, t.ackDueAt.getTime() - created);
    const fixSla = Math.max(1, t.resolveDueAt.getTime() - created);
    const hrs = (ms: number) => (ms < 48 * 3_600_000 ? plural(Math.round(ms / 3_600_000), "hour") : plural(Math.round(ms / DAY), "day"));
    if (t.acknowledgedAt) {
      const el = t.acknowledgedAt.getTime() - created;
      const o = slaOutcome(el, ackSla);
      out.push({ userId, role, category: "MAINTENANCE_RESPONSE", outcome: o, occurredAt: t.acknowledgedAt, sourceTable: "tickets", sourceId: `${t.id}:ack`, reason: `${no} acknowledged in ${hrs(el)}${o === 1 ? " (in time)" : ` (promise was ${hrs(ackSla)})`}` });
    } else if (stop - created > 2 * ackSla) {
      out.push({ userId, role, category: "MAINTENANCE_RESPONSE", outcome: 0, occurredAt: new Date(created + 2 * ackSla), sourceTable: "tickets", sourceId: `${t.id}:ack`, reason: `${no} not acknowledged within twice the promised ${hrs(ackSla)}` });
    }
    if (t.fixedAt) {
      const el = t.fixedAt.getTime() - created;
      const o = slaOutcome(el, fixSla);
      out.push({ userId, role, category: "MAINTENANCE_RESPONSE", outcome: o, occurredAt: t.fixedAt, sourceTable: "tickets", sourceId: `${t.id}:fix`, reason: `${no} fixed in ${hrs(el)}${o === 1 ? " (by the due time)" : ` (due in ${hrs(fixSla)})`}` });
    } else if (t.status !== "CANCELLED" && now.getTime() - created > 2 * fixSla) {
      out.push({ userId, role, category: "MAINTENANCE_RESPONSE", outcome: 0, occurredAt: new Date(created + 2 * fixSla), sourceTable: "tickets", sourceId: `${t.id}:fix`, reason: `${no} not fixed within twice the ${hrs(fixSla)} allowed` });
    }
    if (t.reopenedCount > 0) {
      out.push({ userId, role, category: "MAINTENANCE_RESPONSE", outcome: 0.3, occurredAt: t.events[0]?.createdAt ?? now, sourceTable: "tickets", sourceId: `${t.id}:reopen`, reason: `${no} reopened by the tenant after it was marked fixed` });
    }
  }

  // Expense reimbursement: reviewing tenants' repair bills.
  const bills = await prisma.repairExpense.findMany({
    where: { lease: { ownerId: userId }, reviewedAt: { not: null }, status: { not: "WITHDRAWN" } },
    select: { id: true, seq: true, createdAt: true, reviewedAt: true, autoApproved: true },
  });
  for (const b of bills) {
    const days = Math.max(0, Math.round((b.reviewedAt!.getTime() - b.createdAt.getTime()) / DAY));
    out.push({
      userId, role, category: "EXPENSE_REIMBURSEMENT", outcome: b.autoApproved ? 0.3 : 1, occurredAt: b.reviewedAt!, sourceTable: "repair_expenses", sourceId: b.id,
      reason: b.autoApproved ? `${expenseNo(b.seq)} approved automatically: not reviewed within 7 days` : `${expenseNo(b.seq)} reviewed in ${plural(days, "day")}`,
    });
  }

  // Disputes on the owner's leases, once decided: the category follows what was disputed.
  const disputes = await prisma.dispute.findMany({
    where: { lease: { ownerId: userId }, status: "RESOLVED", outcome: { not: null }, kind: { in: ["REPAIR_EXPENSE", "DEPOSIT_DEDUCTION", "TICKET"] } },
    select: { id: true, seq: true, kind: true, subjectLabel: true, outcome: true, resolvedAt: true },
  });
  for (const d of disputes) {
    const category: ScoreCategory = d.kind === "REPAIR_EXPENSE" ? "EXPENSE_REIMBURSEMENT" : d.kind === "DEPOSIT_DEDUCTION" ? "DEPOSIT_RETURN" : "MAINTENANCE_RESPONSE";
    const lost = d.kind === "DEPOSIT_DEDUCTION" ? 0.2 : 0;
    const outcome = d.outcome === "OWNER" ? 1 : d.outcome === "SPLIT" ? (lost + 1) / 2 : lost;
    const verdict = d.outcome === "OWNER" ? "decided in your favour" : d.outcome === "SPLIT" ? "split" : "decided against you";
    out.push({ userId, role, category, outcome, occurredAt: d.resolvedAt ?? now, sourceTable: "disputes", sourceId: d.id, reason: `Dispute ${disputeNo(d.seq)} (${d.subjectLabel}) ${verdict}` });
  }

  // Listing honesty: takedowns (voided again if an admin restores the listing) and signed move-in inspections.
  const takedowns = await prisma.listing.findMany({ where: { property: { ownerId: userId }, takenDownAt: { not: null } }, select: { id: true, title: true, takenDownAt: true } });
  for (const l of takedowns) {
    out.push({ userId, role, category: "LISTING_HONESTY", outcome: 0, occurredAt: l.takenDownAt!, sourceTable: "listings", sourceId: `${l.id}:takedown:${l.takenDownAt!.getTime()}`, reason: `Listing "${l.title}" taken down by HomeLedger` });
  }
  const inspections = await prisma.inspection.findMany({
    where: { kind: "MOVE_IN", lease: { ownerId: userId }, ownerSignedAt: { not: null }, tenantSignedAt: { not: null } },
    select: { id: true, ownerSignedAt: true, tenantSignedAt: true, lease: { select: { property: { select: { title: true } } } } },
  });
  for (const i of inspections) {
    const at = i.ownerSignedAt! > i.tenantSignedAt! ? i.ownerSignedAt! : i.tenantSignedAt!;
    out.push({ userId, role, category: "LISTING_HONESTY", outcome: 1, occurredAt: at, sourceTable: "inspections", sourceId: i.id, reason: `Move-in inspection at ${i.lease.property.title} signed by you and the tenant` });
  }

  // Deposit return: refunded by the due date 1.0, up to 15 days late 0.5, later (or still unpaid 15 days after) 0.
  const settlements = await prisma.depositSettlement.findMany({
    where: { lease: { ownerId: userId }, OR: [{ status: "REFUNDED" }, { dueBy: { lt: addDays(today, -15) } }] },
    select: { id: true, status: true, dueBy: true, refundedAt: true, lease: { select: { property: { select: { title: true } } } } },
  });
  for (const s of settlements) {
    const where = s.lease.property.title;
    if (s.status === "REFUNDED" && s.refundedAt) {
      const late = daysBetween(s.dueBy, istToday(s.refundedAt));
      out.push({
        userId, role, category: "DEPOSIT_RETURN", outcome: late <= 0 ? 1 : late <= 15 ? 0.5 : 0, occurredAt: s.refundedAt, sourceTable: "deposit_settlements", sourceId: s.id,
        reason: late <= 0 ? `Deposit for ${where} refunded on time` : `Deposit for ${where} refunded ${plural(late, "day")} late`,
      });
    } else {
      out.push({ userId, role, category: "DEPOSIT_RETURN", outcome: 0, occurredAt: addDays(s.dueBy, 16), sourceTable: "deposit_settlements", sourceId: s.id, reason: `Deposit for ${where} not refunded 15 days after it was due` });
    }
  }

  // Tenant retention: the same tenant signing again (renewal), or the owner ending a lease early.
  const ended = await prisma.lease.findMany({
    where: { ownerId: userId, status: "ENDED" },
    select: { id: true, tenantId: true, propertyId: true, endDate: true, moveOutDate: true, endedAt: true, noticeGivenById: true, property: { select: { title: true } } },
  });
  for (const l of ended) {
    const endRef = l.moveOutDate ?? l.endedAt ?? l.endDate;
    const renewal = await prisma.lease.findFirst({
      where: { ownerId: userId, tenantId: l.tenantId, propertyId: l.propertyId, id: { not: l.id }, status: { in: ["ACTIVE", "NOTICE", "ENDED"] }, startDate: { gte: addDays(endRef, -31), lte: addDays(endRef, 31) } },
      select: { id: true, startDate: true },
    });
    if (renewal) {
      out.push({ userId, role, category: "TENANT_RETENTION", outcome: 1, occurredAt: renewal.startDate, sourceTable: "leases", sourceId: `${renewal.id}:renewal`, reason: `Tenant renewed at ${l.property.title}` });
    } else if (l.noticeGivenById === userId && endRef.getTime() < l.endDate.getTime() - 7 * DAY) {
      out.push({ userId, role, category: "TENANT_RETENTION", outcome: 0.3, occurredAt: endRef, sourceTable: "leases", sourceId: `${l.id}:owner-ended`, reason: `You ended the lease at ${l.property.title} before its end date` });
    }
  }
  return out;
}

export async function deriveEvents(userId: string, role: Role, now = new Date()) {
  const base = role === "TENANT" ? await tenantEvents(userId, now) : await ownerEvents(userId, now);
  // Phase 5: verification, affordability, references, KYC compliance and ratings.
  return [...base, ...(await trustEvents(userId, role, now))];
}

/** Writes any events not already recorded. Returns how many were new. */
export async function syncUserEvents(userId: string, role: Role, now = new Date(), tx: Prisma.TransactionClient | typeof prisma = prisma) {
  const events = await deriveEvents(userId, role, now);
  if (!events.length) return 0;
  const r = await tx.scoreEvent.createMany({
    data: events.map((e) => ({ ...e, weight: e.weight ?? 1, reason: e.reason.slice(0, 300) })),
    skipDuplicates: true,
  });
  return r.count;
}
