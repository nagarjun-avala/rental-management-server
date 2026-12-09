/**
 * Admin stage 3: disputes queue and ticket response-time misses.
 * Read: disputes.read (super, trust and safety, support, finance). Assign, comment, decide: disputes.manage
 * (super, trust and safety, finance). Every write is audited in the same transaction.
 */
import { Router, type Request } from "express";
import type { Prisma } from "../../generated/prisma/client";
import {
  adminDisputeAssignSchema,
  adminDisputeResolveSchema,
  adminDisputesQuerySchema,
  adminTicketsQuerySchema,
  disputeEventSchema,
  disputeNo,
  formatINR,
  maintenanceLabel,
  ticketNo,
  type AdminDisputeDetailDTO,
  type AdminDisputeListDTO,
  type AdminTicketRowDTO,
  type DepositSettlementDTO,
  type DepositDeduction,
} from "../../contracts";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { notify } from "../../lib/notify";
import { prisma } from "../../lib/prisma";
import { adminCan } from "../../contracts";
import { disputeDto, disputeInclude, resolveDispute } from "../maintenance/disputes";
import { queueScoreRefresh } from "../scores/hooks";
import { expenseDto, expenseInclude, ticketDto, ticketInclude } from "../maintenance/shared";
import { effectiveCapBps } from "../maintenance/credit";
import { recordAudit } from "./audit";
import { currentAdmin, requirePermission } from "./guard";

export const adminDisputesRouter = Router();
export const adminTicketsRouter = Router();
const manage = requirePermission("disputes.manage");
const OPEN = ["OPEN", "UNDER_REVIEW"] as const;

adminDisputesRouter.get("/", async (req, res) => {
  const me = currentAdmin(req);
  const q = parse(adminDisputesQuerySchema, req.query);
  const where: Prisma.DisputeWhereInput = {
    ...(q.status ? { status: q.status } : q.open === "true" ? { status: { in: [...OPEN] } } : {}),
    ...(q.kind ? { kind: q.kind } : {}),
    ...(q.assignee === "me" ? { assignedAdminId: me.id } : q.assignee === "none" ? { assignedAdminId: null } : q.assignee ? { assignedAdminId: q.assignee } : {}),
  };
  const since = new Date(Date.now() - 30 * 86_400_000);
  const open = { status: { in: [...OPEN] } };
  const [rows, total, openN, unassigned, mine, resolved, money, admins] = await Promise.all([
    prisma.dispute.findMany({ where, include: disputeInclude, orderBy: [{ createdAt: "asc" }], skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    prisma.dispute.count({ where }),
    prisma.dispute.count({ where: open }),
    prisma.dispute.count({ where: { ...open, assignedAdminId: null } }),
    prisma.dispute.count({ where: { ...open, assignedAdminId: me.id } }),
    prisma.dispute.count({ where: { status: "RESOLVED", resolvedAt: { gte: since } } }),
    prisma.dispute.aggregate({ where: open, _sum: { amountPaise: true } }),
    prisma.admin.findMany({ where: { isActive: true }, select: { id: true, name: true, role: true }, orderBy: { name: "asc" } }),
  ]);
  const body: AdminDisputeListDTO = {
    items: await Promise.all(rows.map(async (d) => { const { events: _e, ...rest } = await disputeDto(d, false); return rest; })),
    total,
    page: q.page,
    pageSize: q.pageSize,
    counts: { open: openN, unassigned, mine, resolvedLast30Days: resolved, moneyInDisputePaise: money._sum.amountPaise ?? 0 },
    // Only admins who can decide disputes can be assigned one.
    admins: admins.filter((a) => adminCan(a.role, "disputes.manage")).map(({ id, name }) => ({ id, name })),
  };
  res.json(body);
});

async function detail(id: string): Promise<AdminDisputeDetailDTO> {
  const d = await prisma.dispute.findUnique({ where: { id }, include: disputeInclude });
  if (!d) throw notFound("Dispute");
  const lease = await prisma.lease.findUniqueOrThrow({ where: { id: d.leaseId } });
  const base = await disputeDto(d);
  let expense = null, ticket = null, deposit: DepositSettlementDTO | null = null;
  if (d.kind === "REPAIR_EXPENSE") {
    const e = await prisma.repairExpense.findUnique({ where: { id: d.subjectId }, include: expenseInclude });
    if (e) expense = await expenseDto(e, d.id);
  } else if (d.kind === "TICKET") {
    const t = await prisma.ticket.findUnique({ where: { id: d.subjectId }, include: ticketInclude });
    if (t) ticket = await ticketDto(t, true);
  } else if (d.kind === "DEPOSIT_DEDUCTION") {
    const s = await prisma.depositSettlement.findUnique({ where: { id: d.subjectId } });
    if (s)
      deposit = {
        id: s.id,
        leaseId: s.leaseId,
        exists: true,
        status: s.status,
        depositPaise: s.depositPaise,
        depositUnpaidPaise: 0,
        deductions: s.deductions as unknown as DepositDeduction[],
        deductionsPaise: s.deductionsPaise,
        unpaidRentPaise: 0,
        rentSettledPaise: s.rentSettledPaise,
        creditsPaise: s.creditsPaise,
        refundPaise: s.refundPaise,
        proposedAt: s.proposedAt.toISOString(),
        agreedAt: s.agreedAt?.toISOString() ?? null,
        agreedBy: (s.agreedBy as "TENANT" | "ADMIN" | null) ?? null,
        refundedAt: s.refundedAt?.toISOString() ?? null,
        refundMethod: s.refundMethod,
        refundReference: s.refundReference,
        dueBy: s.dueBy.toISOString().slice(0, 10),
        overdue: false,
        disputeId: d.id,
        canPropose: false,
      };
  }
  return {
    ...base,
    expense,
    ticket,
    deposit,
    lease: {
      id: lease.id,
      rentPaise: lease.rentPaise,
      depositPaise: lease.depositPaise,
      repairCreditCapBps: (await effectiveCapBps(prisma, lease.propertyId)).bps,
      startDate: lease.startDate.toISOString().slice(0, 10),
      endDate: lease.endDate.toISOString().slice(0, 10),
      status: lease.status,
    },
  };
}

adminDisputesRouter.get("/:id", async (req, res) => {
  res.json(await detail(param(req, "id")));
});

async function loadOpen(req: Request) {
  const d = await prisma.dispute.findUnique({ where: { id: param(req, "id") }, include: disputeInclude });
  if (!d) throw notFound("Dispute");
  if (d.status !== "OPEN" && d.status !== "UNDER_REVIEW") throw conflict("This dispute is closed");
  return d;
}

adminDisputesRouter.post("/:id/assign", manage, async (req, res) => {
  const me = currentAdmin(req);
  const d = await loadOpen(req);
  const { adminId } = parse(adminDisputeAssignSchema, req.body);
  let name = "nobody";
  if (adminId) {
    const a = await prisma.admin.findUnique({ where: { id: adminId } });
    if (!a || !a.isActive || !adminCan(a.role, "disputes.manage")) throw badRequest("Pick an active admin who can decide disputes");
    name = a.name;
  }
  await prisma.$transaction(async (tx) => {
    await tx.dispute.update({ where: { id: d.id }, data: { assignedAdminId: adminId, status: adminId ? "UNDER_REVIEW" : "OPEN" } });
    await tx.disputeEvent.create({ data: { disputeId: d.id, actorType: "SYSTEM", actorName: "HomeLedger", body: adminId ? `Assigned to ${name}` : "Unassigned" } });
    await recordAudit(tx, req, { action: "dispute.assign", targetType: "dispute", targetId: d.id, targetLabel: `${disputeNo(d.seq)} · ${d.subjectLabel}`, note: `Assigned to ${name} by ${me.name}` });
  });
  res.json(await detail(d.id));
});

/** An admin's message on the timeline (asks a party for evidence, explains a decision). */
adminDisputesRouter.post("/:id/events", manage, async (req, res) => {
  const me = currentAdmin(req);
  const d = await loadOpen(req);
  const { body } = parse(disputeEventSchema, req.body);
  await prisma.disputeEvent.create({ data: { disputeId: d.id, actorType: "ADMIN", actorId: me.id, actorName: `${me.name} (HomeLedger)`, body } });
  await notify(
    [d.lease.ownerId, d.lease.tenantId].map((userId) => ({ userId, type: "dispute.message", title: `HomeLedger wrote on ${disputeNo(d.seq)}`, body: body.slice(0, 160), link: `/disputes/${d.id}` })),
  );
  res.status(201).json(await detail(d.id));
});

adminDisputesRouter.post("/:id/resolve", manage, async (req, res) => {
  const me = currentAdmin(req);
  const d = await loadOpen(req);
  const input = parse(adminDisputeResolveSchema, req.body);
  const amount = await prisma.$transaction(async (tx) => {
    const a = await resolveDispute(tx, d, input, me);
    await recordAudit(tx, req, {
      action: "dispute.resolve",
      targetType: "dispute",
      targetId: d.id,
      targetLabel: `${disputeNo(d.seq)} · ${d.subjectLabel}`,
      reason: input.outcome,
      note: `${a !== null ? `${formatINR(a)} · ` : ""}${input.note}`.slice(0, 1000),
    });
    return a;
  });
  // A deposit decision can pay open rent invoices from the deposit ("Unpaid rent"): refresh the tenant's score.
  if (d.kind === "DEPOSIT_DEDUCTION") queueScoreRefresh(d.lease.tenantId);
  await notify(
    [d.lease.ownerId, d.lease.tenantId].map((userId) => ({
      userId,
      type: "dispute.resolved",
      title: `HomeLedger decided ${disputeNo(d.seq)}: ${maintenanceLabel(input.outcome).toLowerCase()}`,
      body: `${d.subjectLabel}${amount !== null && d.kind !== "TICKET" ? ` · ${formatINR(amount)}` : ""}`,
      link: `/disputes/${d.id}`,
    })),
  );
  res.json(await detail(d.id));
});

// ---------- Tickets lookup ----------
adminTicketsRouter.get("/", async (req, res) => {
  const q = parse(adminTicketsQuerySchema, req.query);
  const now = new Date();
  const openSt = { status: { in: ["OPEN", "ACKNOWLEDGED", "SCHEDULED", "REOPENED"] as ("OPEN" | "ACKNOWLEDGED" | "SCHEDULED" | "REOPENED")[] } };
  const where: Prisma.TicketWhereInput = {
    ...(q.userId ? { lease: { OR: [{ ownerId: q.userId }, { tenantId: q.userId }] } } : {}),
    ...(q.breached === "true"
      ? { OR: [{ ackBreachedAt: { not: null } }, { resolveBreachedAt: { not: null } }, { ...openSt, acknowledgedAt: null, ackDueAt: { lt: now } }, { ...openSt, resolveDueAt: { lt: now } }] }
      : {}),
  };
  const rows = await prisma.ticket.findMany({ where, include: ticketInclude, orderBy: { createdAt: "desc" }, take: 100 });
  const items: AdminTicketRowDTO[] = await Promise.all(
    rows.map(async (t) => {
      const d = await ticketDto(t);
      return {
        id: t.id,
        number: ticketNo(t.seq),
        title: t.title,
        urgency: t.urgency,
        status: t.status,
        property: t.lease.property.title,
        owner: t.lease.owner,
        tenant: t.lease.tenant,
        ackDueAt: d.ackDueAt,
        resolveDueAt: d.resolveDueAt,
        ackBreached: d.ackBreached,
        resolveBreached: d.resolveBreached,
        createdAt: d.createdAt,
      };
    }),
  );
  res.json({ items });
});
