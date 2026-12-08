/**
 * Move-in / move-out inspections and the deposit settlement (mounted under /leases/:id).
 *
 * Deposit (D3.4): the owner proposes deductions once notice is given or the lease ended; the tenant accepts or
 * disputes; on agreement unused repair credit is added and deductions are posted; the owner pays the refund
 * (outside the app) and records it. Due `depositRefundDays` after move-out, flagged when late.
 *
 * Ledger: deduction  Dr DEPOSIT_HELD / Cr OWNER_DEDUCTIONS
 *         credit     Dr REPAIR_CREDIT / Cr DEPOSIT_HELD
 *         refund     Dr DEPOSIT_HELD / Cr OWNER_RECEIVED (the owner paid it back out of what they received)
 */
import { Router, type Request } from "express";
import type { InspectionKind, Prisma } from "../../generated/prisma/client";
import {
  depositProposeSchema,
  depositRefundedSchema,
  formatINR,
  INSPECTION_KINDS,
  inspectionInputSchema,
  inspectionPhotoRequestSchema,
  maintenanceLabel,
  type DepositDeduction,
  type DepositSettlementDTO,
  type InspectionDTO,
  type InspectionItem,
} from "../../contracts";
import { addDays, istToday, ymd } from "../../lib/dates";
import { badRequest, conflict, forbidden } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { post } from "../../lib/ledger";
import { notify } from "../../lib/notify";
import { prisma } from "../../lib/prisma";
import { storage } from "../../lib/storage";
import { authUser, requireAuth } from "../../middleware/auth";
import { leaseCreditSummary, remainingCredit, settleRemainingCredits } from "./credit";
import { leaseForParty, newKey } from "./shared";

type Tx = Prisma.TransactionClient;

export const moveoutRouter = Router();
moveoutRouter.use(requireAuth);

const party = (req: Request) => leaseForParty(authUser(req).sub, param(req, "id"));

// ---------- Repair credit ----------
moveoutRouter.get("/:id/credit", async (req, res) => {
  const { lease } = await party(req);
  res.json(await leaseCreditSummary(await prisma.lease.findUniqueOrThrow({ where: { id: lease.id } })));
});

// ---------- Inspections ----------
function kindOf(req: Request): InspectionKind {
  const k = param(req, "kind").toUpperCase().replace("-", "_");
  if (!(INSPECTION_KINDS as readonly string[]).includes(k)) throw badRequest("Inspection kind is move-in or move-out");
  return k as InspectionKind;
}
const INSPECTABLE = ["ACTIVE", "NOTICE", "ENDED"];

async function inspectionDto(leaseId: string, kind: InspectionKind): Promise<InspectionDTO> {
  const i = await prisma.inspection.findUnique({ where: { leaseId_kind: { leaseId, kind } } });
  const items = ((i?.items ?? []) as unknown as InspectionItem[]).map((it) => ({ ...it, photoKeys: it.photoKeys ?? [] }));
  return {
    leaseId,
    kind,
    exists: !!i,
    items: await Promise.all(items.map(async (it) => ({ ...it, photos: await Promise.all(it.photoKeys.map(async (key) => ({ key, url: await storage.privateUrl(key) }))) }))),
    ownerSignedAt: i?.ownerSignedAt?.toISOString() ?? null,
    tenantSignedAt: i?.tenantSignedAt?.toISOString() ?? null,
    updatedAt: i?.updatedAt.toISOString() ?? null,
  };
}

moveoutRouter.get("/:id/inspections/:kind", async (req, res) => {
  const { lease } = await party(req);
  res.json(await inspectionDto(lease.id, kindOf(req)));
});

moveoutRouter.post("/:id/inspections/:kind/photo-url", async (req, res) => {
  const { lease } = await party(req);
  const kind = kindOf(req);
  if (!INSPECTABLE.includes(lease.status)) throw conflict("Inspections open once the lease is active");
  const input = parse(inspectionPhotoRequestSchema, req.body);
  const key = newKey("inspections", `${lease.id}/${kind.toLowerCase()}`, input.contentType);
  res.status(201).json({ key, upload: await storage.createUploadUrl(key, input.contentType, input.sizeBytes) });
});

/** Either side edits the checklist. Any change clears both signatures, so both sign the same version. */
moveoutRouter.put("/:id/inspections/:kind", async (req, res) => {
  const { lease } = await party(req);
  const kind = kindOf(req);
  if (!INSPECTABLE.includes(lease.status)) throw conflict("Inspections open once the lease is active");
  const { items } = parse(inspectionInputSchema, req.body);
  const prefix = `inspections/${lease.id}/`;
  if (items.some((it) => it.photoKeys.some((k) => !k.startsWith(prefix)))) throw badRequest("Upload photos through this inspection");
  const existing = await prisma.inspection.findUnique({ where: { leaseId_kind: { leaseId: lease.id, kind } } });
  if (existing?.ownerSignedAt && existing.tenantSignedAt) throw conflict("Both of you signed this inspection; it can't be changed");
  const changed = JSON.stringify(existing?.items ?? null) !== JSON.stringify(items);
  await prisma.inspection.upsert({
    where: { leaseId_kind: { leaseId: lease.id, kind } },
    create: { leaseId: lease.id, kind, items: items as unknown as Prisma.InputJsonValue },
    update: changed ? { items: items as unknown as Prisma.InputJsonValue, ownerSignedAt: null, tenantSignedAt: null } : {},
  });
  res.json(await inspectionDto(lease.id, kind));
});

moveoutRouter.post("/:id/inspections/:kind/sign", async (req, res) => {
  const { lease, isOwner } = await party(req);
  const kind = kindOf(req);
  const i = await prisma.inspection.findUnique({ where: { leaseId_kind: { leaseId: lease.id, kind } } });
  if (!i || !(i.items as unknown[]).length) throw conflict("Add at least one room or item before signing");
  await prisma.inspection.update({ where: { id: i.id }, data: isOwner ? { ownerSignedAt: i.ownerSignedAt ?? new Date() } : { tenantSignedAt: i.tenantSignedAt ?? new Date() } });
  const other = isOwner ? lease.tenantId : lease.ownerId;
  await notify({
    userId: other,
    type: "inspection.signed",
    title: `${isOwner ? lease.owner.name : lease.tenant.name} signed the ${maintenanceLabel(kind).toLowerCase()} inspection`,
    body: `${lease.property.title}. Check it and sign too.`,
    link: `/leases/${lease.id}`,
  });
  res.json(await inspectionDto(lease.id, kind));
});

// ---------- Deposit settlement ----------
async function depositPaid(leaseId: string) {
  const inv = await prisma.rentInvoice.findMany({ where: { leaseId, kind: "DEPOSIT", status: { not: "VOID" } }, select: { paidPaise: true, totalPaise: true } });
  return { paid: inv.reduce((s, i) => s + i.paidPaise, 0), unpaid: inv.reduce((s, i) => s + Math.max(0, i.totalPaise - i.paidPaise), 0) };
}

const lastDay = (l: { moveOutDate: Date | null; endedAt: Date | null; endDate: Date }) => l.moveOutDate ?? (l.endedAt ? istToday(l.endedAt) : l.endDate);

async function depositDto(leaseId: string, isOwner: boolean): Promise<DepositSettlementDTO> {
  const lease = await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } });
  const s = await prisma.depositSettlement.findUnique({ where: { leaseId } });
  const { paid, unpaid } = await depositPaid(leaseId);
  const dispute = s ? await prisma.dispute.findFirst({ where: { kind: "DEPOSIT_DEDUCTION", subjectId: s.id }, orderBy: { createdAt: "desc" }, select: { id: true } }) : null;
  const credits = s && (s.status === "AGREED" || s.status === "REFUNDED") ? s.creditsPaise : await remainingCredit(leaseId);
  const deductionsPaise = s?.deductionsPaise ?? 0;
  return {
    id: s?.id ?? null,
    leaseId,
    exists: !!s,
    status: s?.status ?? null,
    depositPaise: s?.depositPaise ?? paid,
    depositUnpaidPaise: unpaid,
    deductions: (s?.deductions ?? []) as unknown as DepositDeduction[],
    deductionsPaise,
    creditsPaise: credits,
    refundPaise: s && (s.status === "AGREED" || s.status === "REFUNDED") ? s.refundPaise : Math.max(0, (s?.depositPaise ?? paid) - deductionsPaise + credits),
    proposedAt: s?.proposedAt.toISOString() ?? null,
    agreedAt: s?.agreedAt?.toISOString() ?? null,
    agreedBy: (s?.agreedBy as "TENANT" | "ADMIN" | null) ?? null,
    refundedAt: s?.refundedAt?.toISOString() ?? null,
    refundMethod: s?.refundMethod ?? null,
    refundReference: s?.refundReference ?? null,
    dueBy: s ? ymd(s.dueBy) : ["NOTICE", "ENDED"].includes(lease.status) ? ymd(addDays(lastDay(lease), lease.depositRefundDays)) : null,
    overdue: !!s && s.status !== "REFUNDED" && s.dueBy < istToday(),
    disputeId: dispute?.id ?? null,
    canPropose: isOwner && ["NOTICE", "ENDED"].includes(lease.status) && (!s || s.status === "PROPOSED"),
  };
}

moveoutRouter.get("/:id/deposit", async (req, res) => {
  const { lease, isOwner } = await party(req);
  res.json(await depositDto(lease.id, isOwner));
});

moveoutRouter.post("/:id/deposit/propose", async (req, res) => {
  const { lease, isOwner } = await party(req);
  if (!isOwner) throw forbidden("Only the owner proposes deductions");
  if (!["NOTICE", "ENDED"].includes(lease.status)) throw conflict("Deposit settlement opens once notice is given or the lease has ended");
  const { deductions } = parse(depositProposeSchema, req.body);
  const { paid } = await depositPaid(lease.id);
  const credits = await remainingCredit(lease.id);
  const total = deductions.reduce((s, d) => s + d.amountPaise, 0);
  if (total > paid + credits) throw badRequest(`Deductions can't be more than the deposit paid plus repair credit (${formatINR(paid + credits)})`);
  const full = await prisma.lease.findUniqueOrThrow({ where: { id: lease.id } });
  const data = {
    depositPaise: paid,
    deductions: deductions as unknown as Prisma.InputJsonValue,
    deductionsPaise: total,
    creditsPaise: credits,
    refundPaise: paid - total + credits,
    proposedAt: new Date(),
    dueBy: addDays(lastDay(full), full.depositRefundDays),
  };
  const existing = await prisma.depositSettlement.findUnique({ where: { leaseId: lease.id } });
  if (existing && existing.status !== "PROPOSED") throw conflict(`This settlement is ${maintenanceLabel(existing.status).toLowerCase()}`);
  if (existing) {
    const r = await prisma.depositSettlement.updateMany({ where: { id: existing.id, status: "PROPOSED" }, data });
    if (!r.count) throw conflict("This settlement changed. Refresh and try again.");
  } else {
    await prisma.depositSettlement.create({ data: { ...data, leaseId: lease.id } });
  }
  await notify({
    userId: lease.tenantId,
    type: "deposit.proposed",
    title: `${lease.owner.name} proposed your deposit refund: ${formatINR(paid - total + credits)}`,
    body: total ? `Deductions of ${formatINR(total)}. Accept or dispute it.` : "No deductions. Accept to confirm.",
    link: `/leases/${lease.id}`,
  });
  res.json(await depositDto(lease.id, true));
});

/**
 * Fixes the settlement: unused repair credit is settled into the refund and deductions are posted.
 * `deductionsPaise` may be lower than proposed (an admin decision).
 */
export async function agreeSettlement(tx: Tx, settlementId: string, deductionsPaise: number, by: "TENANT" | "ADMIN") {
  const s = await tx.depositSettlement.findUniqueOrThrow({ where: { id: settlementId } });
  const credits = await settleRemainingCredits(tx, s.leaseId, s.id);
  const kept = Math.min(deductionsPaise, s.depositPaise + credits);
  const r = await tx.depositSettlement.updateMany({
    where: { id: s.id, status: { in: ["PROPOSED", "DISPUTED"] } },
    data: { status: "AGREED", agreedAt: new Date(), agreedBy: by, deductionsPaise: kept, creditsPaise: credits, refundPaise: s.depositPaise - kept + credits },
  });
  if (!r.count) throw conflict("This settlement changed. Refresh and try again.");
  await post(tx, {
    idemKey: `deposit:${s.id}:deductions`,
    kind: "DEPOSIT_DEDUCTION",
    leaseId: s.leaseId,
    memo: "Deposit deductions agreed at move-out",
    lines: [["DEPOSIT_HELD", kept], ["OWNER_DEDUCTIONS", -kept]],
  });
}

moveoutRouter.post("/:id/deposit/accept", async (req, res) => {
  const { lease, isTenant } = await party(req);
  if (!isTenant) throw forbidden("Only the tenant accepts the settlement");
  const s = await prisma.depositSettlement.findUnique({ where: { leaseId: lease.id } });
  if (!s || s.status !== "PROPOSED") throw conflict("There's no proposed settlement to accept");
  await prisma.$transaction((tx) => agreeSettlement(tx, s.id, s.deductionsPaise, "TENANT"));
  const out = await depositDto(lease.id, false);
  await notify({ userId: lease.ownerId, type: "deposit.agreed", title: `${lease.tenant.name} accepted the deposit settlement`, body: `Refund ${formatINR(out.refundPaise)} by ${out.dueBy}.`, link: `/leases/${lease.id}` });
  res.json(out);
});

moveoutRouter.post("/:id/deposit/refunded", async (req, res) => {
  const { lease, isOwner } = await party(req);
  if (!isOwner) throw forbidden("Only the owner records the refund");
  const input = parse(depositRefundedSchema, req.body);
  const s = await prisma.depositSettlement.findUnique({ where: { leaseId: lease.id } });
  if (!s || s.status !== "AGREED") throw conflict("Record the refund once the settlement is agreed");
  await prisma.$transaction(async (tx) => {
    const r = await tx.depositSettlement.updateMany({
      where: { id: s.id, status: "AGREED" },
      data: { status: "REFUNDED", refundedAt: new Date(), refundMethod: input.method, refundReference: input.reference ?? null },
    });
    if (!r.count) throw conflict("This settlement changed. Refresh and try again.");
    await post(tx, {
      idemKey: `deposit:${s.id}:refund`,
      kind: "DEPOSIT_REFUND",
      leaseId: s.leaseId,
      memo: `Deposit refunded to tenant${input.reference ? ` · ref ${input.reference}` : ""}`,
      lines: [["DEPOSIT_HELD", s.refundPaise], ["OWNER_RECEIVED", -s.refundPaise]],
    });
  });
  await notify({ userId: lease.tenantId, type: "deposit.refunded", title: `${lease.owner.name} says your deposit refund was paid`, body: `${formatINR(s.refundPaise)}${input.reference ? `, ref ${input.reference}` : ""}`, link: `/leases/${lease.id}` });
  res.json(await depositDto(lease.id, true));
});
