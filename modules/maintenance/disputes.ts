/**
 * Disputes: either side escalates to HomeLedger; an admin decides (admin/disputes.ts).
 *
 * What a decision does to money:
 *  REPAIR_EXPENSE     the tenant's credit becomes: OWNER = what the owner approved, TENANT = the full bill,
 *                     SPLIT = the amount the admin sets (never less than what was already granted).
 *  DEPOSIT_DEDUCTION  the owner keeps: OWNER = the proposed deductions, TENANT = nothing, SPLIT = the amount set;
 *                     the settlement is then agreed and the refund fixed.
 *  TICKET, RENT_CHARGE no automatic money movement: the decision is recorded (finance voids or refunds invoices
 *                     from the payments console if the decision needs it).
 */
import { Router } from "express";
import { Prisma, type Dispute, type DisputeKind } from "../../generated/prisma/client";
import {
  disputeEventSchema,
  disputeInputSchema,
  disputeNo,
  expenseNo,
  invoiceNo,
  maintenanceLabel,
  ticketNo,
  type AdminDisputeResolveInput,
  type DisputeDTO,
} from "../../contracts";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { notify } from "../../lib/notify";
import { prisma } from "../../lib/prisma";
import { storage } from "../../lib/storage";
import { authUser, requireAuth } from "../../middleware/auth";
import { grantCredit, lockLease } from "./credit";
import { agreeSettlement } from "./moveout";
import { leaseForParty } from "./shared";

type Tx = Prisma.TransactionClient;

export const disputeInclude = {
  lease: {
    select: {
      ownerId: true,
      tenantId: true,
      property: { select: { id: true, title: true } },
      owner: { select: { id: true, name: true } },
      tenant: { select: { id: true, name: true } },
    },
  },
  events: { orderBy: { createdAt: "asc" } },
} satisfies Prisma.DisputeInclude;
export type DisputeRow = Prisma.DisputeGetPayload<{ include: typeof disputeInclude }>;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export async function disputeDto(d: DisputeRow, withEvents = true): Promise<DisputeDTO> {
  const party = (id: string) => (id === d.lease.ownerId ? { ...d.lease.owner, role: "OWNER" as const } : { ...d.lease.tenant, role: "TENANT" as const });
  const admin = d.assignedAdminId ? await prisma.admin.findUnique({ where: { id: d.assignedAdminId }, select: { id: true, name: true } }) : null;
  return {
    id: d.id,
    number: disputeNo(d.seq),
    kind: d.kind,
    status: d.status,
    leaseId: d.leaseId,
    subjectId: d.subjectId,
    subjectLabel: d.subjectLabel,
    amountPaise: d.amountPaise,
    statement: d.statement,
    raisedBy: party(d.raisedById),
    against: party(d.againstId),
    property: d.lease.property,
    assignedAdmin: admin,
    outcome: d.outcome,
    outcomeAmountPaise: d.outcomeAmountPaise,
    outcomeNote: d.outcomeNote,
    resolvedAt: iso(d.resolvedAt),
    createdAt: d.createdAt.toISOString(),
    events: withEvents
      ? await Promise.all(
          d.events.map(async (e) => ({
            id: e.id,
            actorType: e.actorType as "USER" | "ADMIN" | "SYSTEM",
            actorName: e.actorName,
            body: e.body,
            attachments: await Promise.all(e.attachments.map(async (key) => ({ key, url: await storage.privateUrl(key) }))),
            createdAt: e.createdAt.toISOString(),
          })),
        )
      : [],
  };
}

export interface OpenDisputeInput {
  kind: DisputeKind;
  leaseId: string;
  subjectId: string;
  subjectLabel: string;
  raisedById: string;
  againstId: string;
  amountPaise: number | null;
  statement: string;
  actorName: string;
}

/** Opens a dispute (one open dispute per subject; the database enforces it). */
export async function openDispute(tx: Tx, input: OpenDisputeInput) {
  try {
    return await tx.dispute.create({
      data: {
        kind: input.kind,
        leaseId: input.leaseId,
        subjectId: input.subjectId,
        subjectLabel: input.subjectLabel.slice(0, 200),
        raisedById: input.raisedById,
        againstId: input.againstId,
        amountPaise: input.amountPaise,
        statement: input.statement,
        events: { create: { actorType: "USER", actorId: input.raisedById, actorName: input.actorName, body: input.statement } },
      },
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw conflict("There's already an open dispute about this");
    throw e;
  }
}

export const disputesRouter = Router();
disputesRouter.use(requireAuth);

disputesRouter.post("/", async (req, res) => {
  const me = authUser(req);
  const input = parse(disputeInputSchema, req.body);
  const meIsTenant = me.role === "TENANT";

  // Find the subject, check the caller is a party and the subject can be disputed now.
  let leaseId: string, label: string, amount: number | null;
  let before: ((tx: Tx) => Promise<void>) | null = null;
  switch (input.kind) {
    case "REPAIR_EXPENSE": {
      const e = await prisma.repairExpense.findUnique({ where: { id: input.subjectId } });
      if (!e || e.tenantId !== me.sub) throw notFound("Repair bill");
      if (e.status !== "PARTLY_APPROVED" && e.status !== "REJECTED") throw conflict("You can escalate a bill once the owner has partly approved or rejected it");
      leaseId = e.leaseId;
      label = `${expenseNo(e.seq)} ${e.description}`;
      amount = e.amountPaise - e.approvedPaise;
      break;
    }
    case "DEPOSIT_DEDUCTION": {
      const s = await prisma.depositSettlement.findUnique({ where: { id: input.subjectId }, include: { lease: { select: { tenantId: true } } } });
      if (!s || s.lease.tenantId !== me.sub) throw notFound("Deposit settlement");
      if (s.status !== "PROPOSED") throw conflict("Only a proposed settlement can be disputed");
      leaseId = s.leaseId;
      label = "Deposit deductions at move-out";
      amount = s.deductionsPaise;
      before = async (tx) => {
        const r = await tx.depositSettlement.updateMany({ where: { id: s.id, status: "PROPOSED" }, data: { status: "DISPUTED" } });
        if (!r.count) throw conflict("This settlement changed. Refresh and try again.");
      };
      break;
    }
    case "TICKET": {
      const t = await prisma.ticket.findUnique({ where: { id: input.subjectId } });
      if (!t) throw notFound("Ticket");
      leaseId = t.leaseId;
      label = `${ticketNo(t.seq)} ${t.title}`;
      amount = null;
      break;
    }
    case "RENT_CHARGE": {
      if (!meIsTenant) throw forbidden("Only the tenant can dispute a charge");
      const i = await prisma.rentInvoice.findUnique({ where: { id: input.subjectId } });
      if (!i) throw notFound("Invoice");
      leaseId = i.leaseId;
      label = `${invoiceNo(i.seq)}${i.lateFeePaise ? " (incl. late fee)" : ""}`;
      amount = i.totalPaise;
      break;
    }
  }
  const { lease, isOwner } = await leaseForParty(me.sub, leaseId);
  const actorName = isOwner ? lease.owner.name : lease.tenant.name;
  const againstId = isOwner ? lease.tenantId : lease.ownerId;
  const d = await prisma.$transaction(async (tx) => {
    if (before) await before(tx);
    return openDispute(tx, { kind: input.kind, leaseId, subjectId: input.subjectId, subjectLabel: label, raisedById: me.sub, againstId, amountPaise: amount, statement: input.statement, actorName });
  });
  await notify({
    userId: againstId,
    type: "dispute.opened",
    title: `${actorName} asked HomeLedger to decide: ${maintenanceLabel(input.kind).toLowerCase()}`,
    body: `${disputeNo(d.seq)} · ${label}`,
    link: `/disputes/${d.id}`,
  });
  res.status(201).json(await disputeDto(await prisma.dispute.findUniqueOrThrow({ where: { id: d.id }, include: disputeInclude })));
});

disputesRouter.get("/", async (req, res) => {
  const me = authUser(req);
  const rows = await prisma.dispute.findMany({ where: { OR: [{ raisedById: me.sub }, { againstId: me.sub }] }, include: disputeInclude, orderBy: { createdAt: "desc" }, take: 100 });
  res.json({ items: await Promise.all(rows.map((d) => disputeDto(d, false))) });
});

async function loadForParty(userId: string, id: string) {
  const d = await prisma.dispute.findUnique({ where: { id }, include: disputeInclude });
  if (!d || (d.lease.ownerId !== userId && d.lease.tenantId !== userId)) throw notFound("Dispute");
  return d;
}

disputesRouter.get("/:id", async (req, res) => {
  res.json(await disputeDto(await loadForParty(authUser(req).sub, param(req, "id"))));
});

disputesRouter.post("/:id/events", async (req, res) => {
  const me = authUser(req);
  const d = await loadForParty(me.sub, param(req, "id"));
  if (d.status === "RESOLVED" || d.status === "WITHDRAWN") throw conflict("This dispute is closed");
  const { body } = parse(disputeEventSchema, req.body);
  const name = me.sub === d.lease.ownerId ? d.lease.owner.name : d.lease.tenant.name;
  await prisma.disputeEvent.create({ data: { disputeId: d.id, actorType: "USER", actorId: me.sub, actorName: name, body } });
  await notify({ userId: me.sub === d.lease.ownerId ? d.lease.tenantId : d.lease.ownerId, type: "dispute.message", title: `New message on ${disputeNo(d.seq)}`, body: `${name}: ${body.slice(0, 140)}`, link: `/disputes/${d.id}` });
  res.status(201).json(await disputeDto(await prisma.dispute.findUniqueOrThrow({ where: { id: d.id }, include: disputeInclude })));
});

disputesRouter.post("/:id/withdraw", async (req, res) => {
  const me = authUser(req);
  const d = await loadForParty(me.sub, param(req, "id"));
  if (d.raisedById !== me.sub) throw forbidden("Only the person who raised it can withdraw it");
  await prisma.$transaction(async (tx) => {
    const r = await tx.dispute.updateMany({ where: { id: d.id, status: { in: ["OPEN", "UNDER_REVIEW"] } }, data: { status: "WITHDRAWN", resolvedAt: new Date() } });
    if (!r.count) throw conflict("This dispute is already closed");
    await tx.disputeEvent.create({ data: { disputeId: d.id, actorType: "USER", actorId: me.sub, actorName: me.sub === d.lease.ownerId ? d.lease.owner.name : d.lease.tenant.name, body: "Withdrew the dispute" } });
    // Put the subject back where it was before the dispute.
    if (d.kind === "DEPOSIT_DEDUCTION") await tx.depositSettlement.updateMany({ where: { id: d.subjectId, status: "DISPUTED" }, data: { status: "PROPOSED" } });
    if (d.kind === "REPAIR_EXPENSE") await tx.repairExpense.updateMany({ where: { id: d.subjectId, status: "DISPUTED" }, data: { status: "PENDING", reviewedAt: null } });
  });
  await notify({ userId: d.againstId, type: "dispute.withdrawn", title: `${disputeNo(d.seq)} was withdrawn`, body: d.subjectLabel, link: `/disputes/${d.id}` });
  res.json(await disputeDto(await prisma.dispute.findUniqueOrThrow({ where: { id: d.id }, include: disputeInclude })));
});

/** Admin decision. Runs inside the caller's transaction (with the audit row). */
export async function resolveDispute(tx: Tx, d: Dispute, input: AdminDisputeResolveInput, admin: { id: string; name: string }) {
  let outcomeAmount: number | null = null;
  if (d.kind === "REPAIR_EXPENSE") {
    await lockLease(tx, d.leaseId);
    const e = await tx.repairExpense.findUniqueOrThrow({ where: { id: d.subjectId } });
    const target = input.outcome === "TENANT" ? e.amountPaise : input.outcome === "OWNER" ? e.approvedPaise : input.amountPaise!;
    if (target > e.amountPaise) throw badRequest(`The split can't be more than the bill (${e.amountPaise} paise)`);
    if (target < e.approvedPaise) throw badRequest(`The owner already approved ${e.approvedPaise} paise; the split can't be lower`);
    await grantCredit(tx, {
      leaseId: d.leaseId,
      amountPaise: target - e.approvedPaise,
      memo: `${expenseNo(e.seq)} · decided by HomeLedger (${disputeNo(d.seq)})`,
      idemKey: `dispute:${d.id}:credit`,
      expenseId: e.id,
      disputeId: d.id,
    });
    await tx.repairExpense.update({
      where: { id: e.id },
      data: { approvedPaise: target, status: target === e.amountPaise ? "APPROVED" : target > 0 ? "PARTLY_APPROVED" : "REJECTED", reviewedAt: e.reviewedAt ?? new Date() },
    });
    outcomeAmount = target;
  } else if (d.kind === "DEPOSIT_DEDUCTION") {
    const s = await tx.depositSettlement.findUniqueOrThrow({ where: { id: d.subjectId } });
    if (s.status !== "DISPUTED") throw conflict("This deposit settlement isn't waiting on this dispute");
    const kept = input.outcome === "OWNER" ? s.deductionsPaise : input.outcome === "TENANT" ? 0 : input.amountPaise!;
    if (kept > s.deductionsPaise) throw badRequest("The owner can't keep more than they asked for");
    await agreeSettlement(tx, s.id, kept, "ADMIN");
    outcomeAmount = kept;
  } else if (input.outcome === "SPLIT") {
    outcomeAmount = input.amountPaise ?? null;
  }
  const r = await tx.dispute.updateMany({
    where: { id: d.id, status: { in: ["OPEN", "UNDER_REVIEW"] } },
    data: { status: "RESOLVED", outcome: input.outcome, outcomeAmountPaise: outcomeAmount, outcomeNote: input.note, resolvedAt: new Date(), resolvedById: admin.id },
  });
  if (!r.count) throw conflict("This dispute is already closed");
  await tx.disputeEvent.create({
    data: { disputeId: d.id, actorType: "ADMIN", actorId: admin.id, actorName: `${admin.name} (HomeLedger)`, body: `Decision: ${maintenanceLabel(input.outcome)}. ${input.note}` },
  });
  return outcomeAmount;
}
