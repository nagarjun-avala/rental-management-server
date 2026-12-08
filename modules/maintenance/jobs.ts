/**
 * Phase 3 background work.
 *  - runTicketSla: every 15 minutes (worker "ticket-sla"). Stamps tickets whose acknowledge / resolve time passed.
 *  - runDailyMaintenance: inside the daily billing run, before invoices are issued, so new credit lands on them:
 *    auto-approve unanswered repair bills (D3.2), auto-confirm tickets left FIXED for 7 days, flag late deposit refunds.
 */
import { formatINR, TICKET_CONFIRM_DAYS, ticketNo } from "../../contracts";
import { istToday } from "../../lib/dates";
import { notify } from "../../lib/notify";
import { prisma } from "../../lib/prisma";
import { autoApproveExpenses } from "./expenses";

const DAY = 86_400_000;
const OPEN = ["OPEN", "ACKNOWLEDGED", "SCHEDULED", "REOPENED"] as const;
const leaseSel = { select: { ownerId: true, tenantId: true, property: { select: { title: true } } } } as const;

export async function runTicketSla(now = new Date()) {
  let ack = 0;
  let resolve = 0;
  const lateAck = await prisma.ticket.findMany({
    where: { status: { in: ["OPEN", "REOPENED"] }, acknowledgedAt: null, ackDueAt: { lt: now }, ackBreachedAt: null },
    include: { lease: leaseSel },
  });
  for (const t of lateAck) {
    const r = await prisma.$transaction(async (tx) => {
      const u = await tx.ticket.updateMany({ where: { id: t.id, ackBreachedAt: null, acknowledgedAt: null }, data: { ackBreachedAt: now } });
      if (u.count) await tx.ticketEvent.create({ data: { ticketId: t.id, kind: "SLA_BREACHED", body: "Not acknowledged in time" } });
      return u.count;
    });
    if (!r) continue;
    ack++;
    await notify([
      { userId: t.lease.ownerId, type: "ticket.sla", title: `${ticketNo(t.seq)} is waiting for you`, body: `${t.title} at ${t.lease.property.title} wasn't acknowledged in time.`, link: `/maintenance/${t.id}` },
      { userId: t.lease.tenantId, type: "ticket.sla", title: `${ticketNo(t.seq)}: the owner hasn't responded yet`, body: "We've reminded them. You can escalate to HomeLedger from the ticket.", link: `/maintenance/${t.id}` },
    ]);
  }
  const lateFix = await prisma.ticket.findMany({ where: { status: { in: [...OPEN] }, resolveDueAt: { lt: now }, resolveBreachedAt: null }, include: { lease: leaseSel } });
  for (const t of lateFix) {
    const r = await prisma.$transaction(async (tx) => {
      const u = await tx.ticket.updateMany({ where: { id: t.id, resolveBreachedAt: null, status: { in: [...OPEN] } }, data: { resolveBreachedAt: now } });
      if (u.count) await tx.ticketEvent.create({ data: { ticketId: t.id, kind: "SLA_BREACHED", body: "Not fixed in time" } });
      return u.count;
    });
    if (!r) continue;
    resolve++;
    await notify({ userId: t.lease.ownerId, type: "ticket.sla", title: `${ticketNo(t.seq)} is past its fix-by time`, body: t.title, link: `/maintenance/${t.id}` });
  }
  return { ackBreached: ack, resolveBreached: resolve };
}

export async function autoConfirmTickets(now = new Date()) {
  const due = await prisma.ticket.findMany({ where: { status: "FIXED", fixedAt: { lt: new Date(now.getTime() - TICKET_CONFIRM_DAYS * DAY) } }, select: { id: true, seq: true, title: true, lease: leaseSel } });
  let n = 0;
  for (const t of due) {
    const ok = await prisma.$transaction(async (tx) => {
      const u = await tx.ticket.updateMany({ where: { id: t.id, status: "FIXED" }, data: { status: "CONFIRMED", confirmedAt: now, autoConfirmed: true } });
      if (u.count) await tx.ticketEvent.create({ data: { ticketId: t.id, kind: "CONFIRMED", body: `Closed automatically: no reply within ${TICKET_CONFIRM_DAYS} days of the fix` } });
      return u.count > 0;
    });
    if (ok) {
      n++;
      await notify({ userId: t.lease.ownerId, type: "ticket.confirmed", title: `${ticketNo(t.seq)} closed`, body: `${t.title}: the tenant didn't reopen it within ${TICKET_CONFIRM_DAYS} days.`, link: `/maintenance/${t.id}` });
    }
  }
  return n;
}

export async function flagOverdueDeposits(today = istToday()) {
  const due = await prisma.depositSettlement.findMany({
    where: { status: { in: ["PROPOSED", "AGREED"] }, dueBy: { lt: today }, overdueAt: null },
    include: { lease: { select: { id: true, ownerId: true, tenantId: true, property: { select: { title: true } } } } },
  });
  let n = 0;
  for (const s of due) {
    const u = await prisma.depositSettlement.updateMany({ where: { id: s.id, overdueAt: null }, data: { overdueAt: new Date() } });
    if (!u.count) continue;
    n++;
    await notify([
      { userId: s.lease.ownerId, type: "deposit.overdue", title: `Deposit refund overdue: ${s.lease.property.title}`, body: `${formatINR(s.refundPaise)} was due back. Late refunds count against your Deposit return score.`, link: `/leases/${s.lease.id}` },
      { userId: s.lease.tenantId, type: "deposit.overdue", title: "Your deposit refund is late", body: "You can ask HomeLedger to step in from your lease page.", link: `/leases/${s.lease.id}` },
    ]);
  }
  return n;
}

export async function runDailyMaintenance(asOf = istToday()) {
  const expensesAutoApproved = await autoApproveExpenses();
  const ticketsAutoConfirmed = await autoConfirmTickets();
  const depositsOverdue = await flagOverdueDeposits(asOf);
  return { expensesAutoApproved, ticketsAutoConfirmed, depositsOverdue };
}
