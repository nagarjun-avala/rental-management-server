/**
 * Shared helpers for Phase 3 routes: who may see a lease, ticket and expense DTOs.
 * Access rule everywhere: a lease's owner and tenant see its tickets, bills, credit, inspections,
 * deposit and disputes; everyone else gets 404 (not 403, so ids don't leak).
 */
import crypto from "node:crypto";
import type { Prisma } from "../../generated/prisma/client";
import { expenseNo, ticketNo, TICKET_CONFIRM_DAYS, TICKET_SLA, type ExpenseDTO, type TicketDTO, type TicketUrgency } from "../../contracts";
import { conflict, notFound } from "../../lib/errors";
import { prisma } from "../../lib/prisma";
import { storage } from "../../lib/storage";

export const leasePartyInclude = {
  property: { select: { id: true, title: true, locality: true, city: true } },
  owner: { select: { id: true, name: true } },
  tenant: { select: { id: true, name: true } },
} satisfies Prisma.LeaseInclude;
export type PartyLease = Prisma.LeaseGetPayload<{ include: typeof leasePartyInclude }>;

/** Loads a lease the user is a party to, or throws 404. Tenants never see unsent drafts. */
export async function leaseForParty(userId: string, leaseId: string) {
  const l = await prisma.lease.findUnique({ where: { id: leaseId }, include: leasePartyInclude });
  if (!l) throw notFound("Lease");
  const isOwner = l.ownerId === userId;
  const isTenant = l.tenantId === userId;
  if (!isOwner && !isTenant) throw notFound("Lease");
  if (isTenant && l.status === "DRAFT") throw notFound("Lease");
  return { lease: l, isOwner, isTenant };
}

export const LIVE_LEASE = ["ACTIVE", "NOTICE"] as const;
export function requireLiveLease(l: { status: string }, what = "This") {
  if (!(LIVE_LEASE as readonly string[]).includes(l.status)) throw conflict(`${what} needs an active lease (this one is ${l.status.toLowerCase().replace("_", " ")})`);
}

/** Where an uploaded file goes: <prefix>/<scope>/<uuid>.<ext>. */
export function newKey(prefix: string, scope: string, contentType: string) {
  const ext = contentType === "application/pdf" ? "pdf" : contentType.split("/")[1]!.replace("jpeg", "jpg");
  return `${prefix}/${scope}/${crypto.randomUUID()}.${ext}`;
}

/** Hours to acknowledge and resolve, from the urgency and the lease's response promise. */
export function slaFor(urgency: TicketUrgency, lease: { ackHoursUrgent: number; ackHoursNormal: number }) {
  const base = TICKET_SLA[urgency];
  const ackHours = urgency === "URGENT" ? lease.ackHoursUrgent : urgency === "NORMAL" ? lease.ackHoursNormal : base.ackHours;
  return { ackHours, resolveHours: Math.max(base.resolveHours, ackHours) };
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const HOUR = 3_600_000;

export const ticketInclude = {
  lease: { select: { ownerId: true, tenantId: true, ...leasePartyInclude } },
  vendor: { select: { id: true, name: true, trade: true, phone: true } },
  photos: { where: { status: "READY" }, orderBy: { createdAt: "asc" } },
  expenses: { select: { id: true } },
} satisfies Prisma.TicketInclude;
export type TicketRow = Prisma.TicketGetPayload<{ include: typeof ticketInclude }>;

export async function ticketDto(t: TicketRow, withEvents = false): Promise<TicketDTO> {
  const now = new Date();
  const events = withEvents ? await prisma.ticketEvent.findMany({ where: { ticketId: t.id }, orderBy: { createdAt: "asc" } }) : [];
  const names = new Map([
    [t.lease.owner.id, t.lease.owner],
    [t.lease.tenant.id, t.lease.tenant],
  ]);
  const open = ["OPEN", "ACKNOWLEDGED", "SCHEDULED", "REOPENED"].includes(t.status);
  return {
    id: t.id,
    number: ticketNo(t.seq),
    leaseId: t.leaseId,
    category: t.category,
    urgency: t.urgency,
    title: t.title,
    description: t.description,
    status: t.status,
    vendor: t.vendor,
    scheduledAt: iso(t.scheduledAt),
    ackDueAt: t.ackDueAt.toISOString(),
    resolveDueAt: t.resolveDueAt.toISOString(),
    acknowledgedAt: iso(t.acknowledgedAt),
    fixedAt: iso(t.fixedAt),
    confirmedAt: iso(t.confirmedAt),
    autoConfirmed: t.autoConfirmed,
    reopenedCount: t.reopenedCount,
    cancelledAt: iso(t.cancelledAt),
    cancelReason: t.cancelReason,
    // Breached = the job flagged it, or the time has passed and the step still isn't done (between job runs).
    ackBreached: !!t.ackBreachedAt || (!t.acknowledgedAt && open && t.ackDueAt < now),
    resolveBreached: !!t.resolveBreachedAt || (open && t.resolveDueAt < now),
    reopenUntil: t.status === "FIXED" && t.fixedAt ? new Date(t.fixedAt.getTime() + TICKET_CONFIRM_DAYS * 24 * HOUR).toISOString() : null,
    property: t.lease.property,
    tenant: t.lease.tenant,
    owner: t.lease.owner,
    photos: await Promise.all(t.photos.map(async (p) => ({ id: p.id, url: await storage.privateUrl(p.storageKey) }))),
    events: events.map((e) => ({ id: e.id, kind: e.kind, body: e.body, actor: e.actorId ? (names.get(e.actorId) ?? null) : null, createdAt: e.createdAt.toISOString() })),
    expenseIds: t.expenses.map((e) => e.id),
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

export const expenseInclude = {
  lease: { select: { ownerId: true, tenantId: true, property: { select: { id: true, title: true } } } },
  tenant: { select: { id: true, name: true } },
  ticket: { select: { seq: true, urgency: true } },
} satisfies Prisma.RepairExpenseInclude;
export type ExpenseRow = Prisma.RepairExpenseGetPayload<{ include: typeof expenseInclude }>;

export async function expenseDto(e: ExpenseRow, disputeId: string | null = null): Promise<ExpenseDTO> {
  return {
    id: e.id,
    number: expenseNo(e.seq),
    leaseId: e.leaseId,
    ticketId: e.ticketId,
    ticketNumber: e.ticket ? ticketNo(e.ticket.seq) : null,
    description: e.description,
    vendorName: e.vendorName,
    paidOn: e.paidOn.toISOString().slice(0, 10),
    amountPaise: e.amountPaise,
    approvedPaise: e.approvedPaise,
    billUrl: await storage.privateUrl(e.billKey),
    billContentType: e.billContentType,
    status: e.status,
    reviewDueAt: e.reviewDueAt.toISOString(),
    reviewedAt: iso(e.reviewedAt),
    reviewNote: e.reviewNote,
    autoApproved: e.autoApproved,
    // D3.3: no minimum and a ticket is optional, but a bill with no ticket behind it is flagged to the owner.
    noTicketWarning: !e.ticketId,
    disputeId,
    property: e.lease.property,
    tenant: e.tenant,
    createdAt: e.createdAt.toISOString(),
  };
}

/** Latest dispute id per subject, for DTOs that link to their dispute. */
export async function disputeIdsFor(subjectIds: string[]) {
  if (!subjectIds.length) return new Map<string, string>();
  const rows = await prisma.dispute.findMany({ where: { subjectId: { in: subjectIds } }, orderBy: { createdAt: "asc" }, select: { id: true, subjectId: true } });
  return new Map(rows.map((r) => [r.subjectId, r.id]));
}
