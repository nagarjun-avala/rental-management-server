/**
 * Tenant-paid repairs ("expenses"): the tenant pays a vendor, uploads the bill, the owner reviews within 7 days.
 *   PENDING --approve--> APPROVED            (credit = full bill)
 *           --partly--> PARTLY_APPROVED      (credit = owner's amount; tenant may escalate)
 *           --dispute--> DISPUTED            (opens a HomeLedger dispute right away)
 *           --reject--> REJECTED             (tenant may escalate)
 *           --withdraw (tenant)--> WITHDRAWN (frees the bill to be sent again)
 *   No answer in 7 days: approved automatically (D3.2, jobs.ts).
 * A bill photo is required and the same file can't be claimed twice (SHA-256, DB partial unique index).
 */
import crypto from "node:crypto";
import { Router } from "express";
import { Prisma } from "../../generated/prisma/client";
import {
  billUploadRequestSchema,
  EXPENSE_REVIEW_DAYS,
  expenseInputSchema,
  expenseListQuerySchema,
  expenseNo,
  expenseReviewSchema,
  formatINR,
} from "../../contracts";
import { istToday } from "../../lib/dates";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { notify } from "../../lib/notify";
import { prisma } from "../../lib/prisma";
import { uploadLimiter } from "../../lib/rate-limit";
import { storage } from "../../lib/storage";
import { authUser, requireAuth, requireRole } from "../../middleware/auth";
import { grantCredit, lockLease } from "./credit";
import { openDispute } from "./disputes";
import { disputeIdsFor, expenseDto, expenseInclude, leaseForParty, newKey, requireLiveLease } from "./shared";

export const expensesRouter = Router();
expensesRouter.use(requireAuth);

const DAY = 86_400_000;

async function load(userId: string, id: string) {
  const e = await prisma.repairExpense.findUnique({ where: { id }, include: expenseInclude });
  if (!e) throw notFound("Repair bill");
  const isOwner = e.lease.ownerId === userId;
  const isTenant = e.lease.tenantId === userId;
  if (!isOwner && !isTenant) throw notFound("Repair bill");
  return { e, isOwner, isTenant };
}

async function withDispute(id: string) {
  const e = await prisma.repairExpense.findUniqueOrThrow({ where: { id }, include: expenseInclude });
  return expenseDto(e, (await disputeIdsFor([e.id])).get(e.id) ?? null);
}

expensesRouter.get("/", async (req, res) => {
  const me = authUser(req);
  const q = parse(expenseListQuerySchema, req.query);
  const rows = await prisma.repairExpense.findMany({
    where: { lease: me.role === "OWNER" ? { ownerId: me.sub } : { tenantId: me.sub }, ...(q.leaseId ? { leaseId: q.leaseId } : {}), ...(q.status ? { status: q.status } : {}) },
    include: expenseInclude,
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  const disputes = await disputeIdsFor(rows.map((r) => r.id));
  res.json({ items: await Promise.all(rows.map((e) => expenseDto(e, disputes.get(e.id) ?? null))) });
});

expensesRouter.get("/:id", async (req, res) => {
  const { e } = await load(authUser(req).sub, param(req, "id"));
  res.json(await withDispute(e.id));
});

// ---------- Tenant ----------
expensesRouter.post("/bill-upload-url", requireRole("TENANT"), uploadLimiter, async (req, res) => {
  const me = authUser(req);
  const input = parse(billUploadRequestSchema, req.body);
  const { lease, isTenant } = await leaseForParty(me.sub, input.leaseId);
  if (!isTenant) throw forbidden();
  requireLiveLease(lease, "Logging a repair");
  const key = newKey("bills", lease.id, input.contentType);
  res.status(201).json({ key, upload: await storage.createUploadUrl(key, input.contentType, input.sizeBytes) });
});

expensesRouter.post("/", requireRole("TENANT"), async (req, res) => {
  const me = authUser(req);
  const input = parse(expenseInputSchema, req.body);
  const { lease, isTenant } = await leaseForParty(me.sub, input.leaseId);
  if (!isTenant) throw forbidden();
  requireLiveLease(lease, "Logging a repair");
  if (!input.billKey.startsWith(`bills/${lease.id}/`)) throw badRequest("Upload the bill for this lease first");
  if (input.paidOn > istToday()) throw badRequest("The payment date can't be in the future");
  if (input.ticketId) {
    const t = await prisma.ticket.findFirst({ where: { id: input.ticketId, leaseId: lease.id } });
    if (!t) throw badRequest("That ticket isn't on this lease");
  }
  const file = await storage.read(input.billKey);
  if (!file) throw badRequest("Bill not found. Upload it before sending.");
  const sha = crypto.createHash("sha256").update(file).digest("hex");
  const ext = input.billKey.split(".").pop();
  const contentType = ext === "pdf" ? "application/pdf" : ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
  const dupe = await prisma.repairExpense.findFirst({ where: { billSha256: sha, status: { not: "WITHDRAWN" } }, select: { seq: true } });
  if (dupe) throw conflict(`This bill was already sent as ${expenseNo(dupe.seq)}`);
  let e;
  try {
    e = await prisma.repairExpense.create({
      data: {
        leaseId: lease.id,
        ticketId: input.ticketId,
        tenantId: me.sub,
        description: input.description,
        vendorName: input.vendorName,
        paidOn: input.paidOn,
        amountPaise: input.amountPaise,
        billKey: input.billKey,
        billContentType: contentType,
        billSha256: sha,
        reviewDueAt: new Date(Date.now() + EXPENSE_REVIEW_DAYS * DAY),
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw conflict("This bill was already sent");
    throw err;
  }
  await notify({
    userId: lease.ownerId,
    type: "expense.submitted",
    title: `${lease.tenant.name} sent a repair bill: ${formatINR(input.amountPaise)}`,
    body: `${input.description}. Review it within ${EXPENSE_REVIEW_DAYS} days or it's approved automatically.`,
    link: `/maintenance?bill=${e.id}`,
  });
  res.status(201).json(await withDispute(e.id));
});

expensesRouter.post("/:id/withdraw", requireRole("TENANT"), async (req, res) => {
  const { e, isTenant } = await load(authUser(req).sub, param(req, "id"));
  if (!isTenant) throw forbidden();
  const r = await prisma.repairExpense.updateMany({ where: { id: e.id, status: "PENDING" }, data: { status: "WITHDRAWN" } });
  if (!r.count) throw conflict("Only a bill still waiting for the owner can be withdrawn");
  res.json(await withDispute(e.id));
});

// ---------- Owner ----------
expensesRouter.post("/:id/review", requireRole("OWNER"), async (req, res) => {
  const me = authUser(req);
  const { e, isOwner } = await load(me.sub, param(req, "id"));
  if (!isOwner) throw forbidden();
  const input = parse(expenseReviewSchema, req.body);
  if (input.decision === "partly" && input.amountPaise >= e.amountPaise) throw badRequest("A partial approval must be less than the bill. Use Approve for the full amount.");
  const lease = await prisma.lease.findUniqueOrThrow({ where: { id: e.leaseId }, include: { owner: { select: { name: true } } } });
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await lockLease(tx, e.leaseId);
    const approved = input.decision === "approve" ? e.amountPaise : input.decision === "partly" ? input.amountPaise : 0;
    const status = { approve: "APPROVED", partly: "PARTLY_APPROVED", dispute: "DISPUTED", reject: "REJECTED" }[input.decision] as "APPROVED" | "PARTLY_APPROVED" | "DISPUTED" | "REJECTED";
    const r = await tx.repairExpense.updateMany({ where: { id: e.id, status: "PENDING" }, data: { status, approvedPaise: approved, reviewedAt: now, reviewNote: input.note || null } });
    if (!r.count) throw conflict("This bill was already reviewed");
    await grantCredit(tx, { leaseId: e.leaseId, amountPaise: approved, memo: `${expenseNo(e.seq)} ${e.description}`, idemKey: `expense:${e.id}:credit`, expenseId: e.id });
    if (input.decision === "dispute") {
      await openDispute(tx, {
        kind: "REPAIR_EXPENSE",
        leaseId: e.leaseId,
        subjectId: e.id,
        subjectLabel: `${expenseNo(e.seq)} ${e.description}`,
        raisedById: me.sub,
        againstId: e.tenantId,
        amountPaise: e.amountPaise,
        statement: input.note,
        actorName: lease.owner.name,
      });
    }
  });
  const text = {
    approve: `approved ${formatINR(e.amountPaise)}. It comes off your next rent.`,
    partly: `approved ${formatINR(input.decision === "partly" ? input.amountPaise : 0)} of ${formatINR(e.amountPaise)}. You can ask HomeLedger to review.`,
    dispute: "disputed it and asked HomeLedger to decide.",
    reject: "rejected it. You can ask HomeLedger to review.",
  }[input.decision];
  await notify({ userId: e.tenantId, type: `expense.${input.decision}`, title: `${expenseNo(e.seq)}: ${lease.owner.name} ${text}`, body: input.note ?? "", link: `/maintenance?bill=${e.id}` });
  res.json(await withDispute(e.id));
});

/** Used by the daily job: approve bills the owner didn't answer in time. */
export async function autoApproveExpenses(now = new Date()) {
  const due = await prisma.repairExpense.findMany({ where: { status: "PENDING", reviewDueAt: { lt: now } }, select: { id: true, seq: true, leaseId: true, amountPaise: true, description: true, tenantId: true, lease: { select: { ownerId: true } } } });
  let n = 0;
  for (const e of due) {
    const ok = await prisma.$transaction(async (tx) => {
      await lockLease(tx, e.leaseId);
      const r = await tx.repairExpense.updateMany({
        where: { id: e.id, status: "PENDING" },
        data: { status: "APPROVED", approvedPaise: e.amountPaise, reviewedAt: now, autoApproved: true, reviewNote: `Approved automatically: no answer within ${EXPENSE_REVIEW_DAYS} days` },
      });
      if (!r.count) return false;
      await grantCredit(tx, { leaseId: e.leaseId, amountPaise: e.amountPaise, memo: `${expenseNo(e.seq)} ${e.description} (auto-approved)`, idemKey: `expense:${e.id}:credit`, expenseId: e.id });
      return true;
    });
    if (!ok) continue;
    n++;
    await notify([
      { userId: e.tenantId, type: "expense.auto_approved", title: `${expenseNo(e.seq)} approved: ${formatINR(e.amountPaise)}`, body: "The owner didn't answer in time, so it was approved automatically.", link: `/maintenance?bill=${e.id}` },
      { userId: e.lease.ownerId, type: "expense.auto_approved", title: `${expenseNo(e.seq)} was approved automatically`, body: `You didn't review it within ${EXPENSE_REVIEW_DAYS} days. ${formatINR(e.amountPaise)} comes off the next rent.`, link: `/maintenance?bill=${e.id}` },
    ]);
  }
  return n;
}

