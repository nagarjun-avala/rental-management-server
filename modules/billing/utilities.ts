/**
 * Utility bills on rent invoices: electricity, water, society charges, gas and other bills the owner passes on.
 *
 * - The owner adds a bill to an open rent invoice that isn't past its due date (so a late addition can't make the
 *   tenant miss the due date), or leaves it waiting; waiting bills join the next rent invoice when it is issued.
 * - The owner can remove a bill while it waits, or while its invoice is open and the bill isn't already paid for.
 * - Utility bills are not rent: rent receipts and the HRA statement leave them out, the owner's income report lists them
 *   on their own line, and the late fee cap is still a share of rent only.
 *
 * Ledger: added   Dr TENANT_RECEIVABLE / Cr OWNER_RENT   ("utility:<id>:<invoiceId>:add")
 *         removed Dr OWNER_RENT / Cr TENANT_RECEIVABLE   ("utility:<id>:<invoiceId>:remove")
 * A voided invoice reverses its whole total, utility bills included (see voidInvoice).
 */
import { Router, type Request } from "express";
import type { Prisma, RentInvoice, UtilityCharge } from "../../generated/prisma/client";
import {
  formatINR,
  invoiceNo,
  utilityChargeInputSchema,
  utilityChargeListQuerySchema,
  utilityLabel,
  type UtilityChargeDTO,
  type UtilityChargeListDTO,
} from "../../contracts";
import { istToday } from "../../lib/dates";
import { conflict, notFound } from "../../lib/errors";
import { post } from "../../lib/ledger";
import { notify } from "../../lib/notify";
import { param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { authUser, requireAuth, requireRole } from "../../middleware/auth";
import { lockLease } from "../maintenance/credit";
import { leaseChain } from "../leases/renewal";
import { queueScoreRefresh } from "../scores/hooks";

type Tx = Prisma.TransactionClient;
type InvoiceBits = Pick<RentInvoice, "id" | "seq" | "status" | "totalPaise" | "paidPaise">;
type ChargeRow = UtilityCharge & { invoice: InvoiceBits | null };

const OPEN = ["ISSUED", "PARTLY_PAID"] as const;
const isOpen = (s: string) => (OPEN as readonly string[]).includes(s);

/** A waiting bill can always go; one on an invoice only while the invoice is open and still owes at least this much. */
export const canRemove = (c: { amountPaise: number }, inv: Pick<RentInvoice, "status" | "totalPaise" | "paidPaise"> | null) =>
  !inv || (isOpen(inv.status) && inv.totalPaise - c.amountPaise >= inv.paidPaise);

export function utilityDto(c: UtilityCharge, inv: InvoiceBits | null): UtilityChargeDTO {
  return {
    id: c.id,
    leaseId: c.leaseId,
    invoiceId: c.invoiceId,
    invoiceNumber: inv ? invoiceNo(inv.seq) : null,
    kind: c.kind,
    note: c.note,
    label: utilityLabel(c),
    amountPaise: c.amountPaise,
    createdAt: c.createdAt.toISOString(),
    removable: canRemove(c, inv),
  };
}

const memoFor = (c: Pick<UtilityCharge, "kind" | "note">, seq: number) => `${utilityLabel(c)} · ${invoiceNo(seq)}`;

async function postAdd(tx: Tx, c: UtilityCharge, inv: Pick<RentInvoice, "id" | "seq" | "leaseId">, occurredAt?: Date) {
  await post(tx, {
    idemKey: `utility:${c.id}:${inv.id}:add`,
    kind: "UTILITY_CHARGE",
    leaseId: inv.leaseId,
    invoiceId: inv.id,
    memo: memoFor(c, inv.seq),
    occurredAt,
    lines: [["TENANT_RECEIVABLE", c.amountPaise], ["OWNER_RENT", -c.amountPaise]],
  });
}

/**
 * Billing: bills waiting on this lease (or the lease it renews) for a new rent invoice. Call after lockLease,
 * inside the transaction that creates the invoice; then call attachPending with the new invoice.
 */
export async function pendingFor(tx: Tx, leaseId: string) {
  return tx.utilityCharge.findMany({ where: { leaseId: { in: await leaseChain(tx, leaseId) }, invoiceId: null }, orderBy: { createdAt: "asc" } });
}

/** Moves the waiting bills onto the invoice (its utilitiesPaise already includes them) and posts them. */
export async function attachPending(tx: Tx, charges: UtilityCharge[], inv: Pick<RentInvoice, "id" | "seq" | "leaseId" | "issuedAt">) {
  for (const c of charges) {
    const r = await tx.utilityCharge.updateMany({ where: { id: c.id, invoiceId: null }, data: { invoiceId: inv.id, leaseId: inv.leaseId } });
    if (!r.count) throw new Error("UTILITY_CHANGED"); // the lease lock should make this impossible
    await postAdd(tx, c, inv, inv.issuedAt);
  }
}

// ---------- Routes ----------
export const utilityChargesRouter = Router();
utilityChargesRouter.use(requireAuth);

async function leaseFor(req: Request, leaseId: string) {
  const me = authUser(req);
  const lease = await prisma.lease.findUnique({
    where: { id: leaseId },
    select: { id: true, ownerId: true, tenantId: true, status: true, property: { select: { title: true } } },
  });
  if (!lease || (lease.ownerId !== me.sub && lease.tenantId !== me.sub)) throw notFound("Lease");
  return { lease, isOwner: lease.ownerId === me.sub, me };
}

const withInvoice = { invoice: { select: { id: true, seq: true, status: true, totalPaise: true, paidPaise: true } } } as const;

/** Lease's utility bills, newest first: the waiting ones and those already on invoices. */
utilityChargesRouter.get("/", async (req, res) => {
  const q = parse(utilityChargeListQuerySchema, req.query);
  await leaseFor(req, q.leaseId);
  const rows: ChargeRow[] = await prisma.utilityCharge.findMany({ where: { leaseId: q.leaseId }, include: withInvoice, orderBy: { createdAt: "desc" } });
  const out: UtilityChargeListDTO = {
    items: rows.map((c) => utilityDto(c, c.invoice)),
    pendingPaise: rows.filter((c) => !c.invoiceId).reduce((s, c) => s + c.amountPaise, 0),
  };
  res.json(out);
});

/** Owner adds a bill to an open rent invoice, or to the next one. */
utilityChargesRouter.post("/", requireRole("OWNER"), async (req, res) => {
  const input = parse(utilityChargeInputSchema, req.body);
  const { lease, isOwner, me } = await leaseFor(req, input.leaseId);
  if (!isOwner) throw notFound("Lease");
  if (lease.status !== "ACTIVE" && lease.status !== "NOTICE") throw conflict("Bills can only be added to a running lease");
  const today = istToday();

  const out = await prisma.$transaction(async (tx) => {
    await lockLease(tx, lease.id);
    let inv: RentInvoice | null = null;
    if (input.invoiceId) {
      inv = await tx.rentInvoice.findUnique({ where: { id: input.invoiceId } });
      if (!inv || inv.leaseId !== lease.id) throw notFound("Invoice");
      if (inv.kind !== "RENT") throw conflict("Bills can only go on rent invoices");
      if (!isOpen(inv.status)) throw conflict("This invoice is already paid or void. Add the bill to the next invoice instead.");
      if (inv.dueDate < today) throw conflict("This invoice is past its due date. Add the bill to the next invoice instead.");
    }
    const c = await tx.utilityCharge.create({
      data: { leaseId: lease.id, invoiceId: inv?.id ?? null, kind: input.kind, note: input.note, amountPaise: input.amountPaise, createdById: me.sub },
    });
    if (!inv) return { c, inv: null };
    const r = await tx.rentInvoice.updateMany({
      where: { id: inv.id, status: { in: [...OPEN] } },
      data: { utilitiesPaise: { increment: c.amountPaise }, totalPaise: { increment: c.amountPaise } },
    });
    if (!r.count) throw conflict("This invoice changed. Refresh and try again.");
    await postAdd(tx, c, inv);
    const fresh = await tx.rentInvoice.findUniqueOrThrow({ where: { id: inv.id } });
    return { c, inv: fresh };
  });

  const amount = formatINR(out.c.amountPaise);
  await notify({
    userId: lease.tenantId,
    type: "invoice.utility_added",
    title: out.inv ? `${utilityLabel(out.c)} bill added: ${amount}` : `${utilityLabel(out.c)} bill: ${amount} on your next rent invoice`,
    body: out.inv
      ? `${lease.property.title} · added to ${invoiceNo(out.inv.seq)}. You now owe ${formatINR(out.inv.totalPaise - out.inv.paidPaise)} on it.`
      : `${lease.property.title}. It will be added to your next rent invoice.`,
    link: "/payments",
  });
  req.log.info({ leaseId: lease.id, invoiceId: out.inv?.id ?? null, kind: out.c.kind }, "Utility bill added");
  res.status(201).json(utilityDto(out.c, out.inv));
});

/** Owner removes a bill: a waiting one, or one on an open invoice that still owes at least that much. */
utilityChargesRouter.delete("/:id", requireRole("OWNER"), async (req, res) => {
  const me = authUser(req);
  const found = await prisma.utilityCharge.findUnique({ where: { id: param(req, "id") }, include: { lease: { select: { ownerId: true, tenantId: true } } } });
  if (!found || found.lease.ownerId !== me.sub) throw notFound("Bill");

  await prisma.$transaction(async (tx) => {
    await lockLease(tx, found.leaseId);
    const c = await tx.utilityCharge.findUnique({ where: { id: found.id } });
    if (!c) throw notFound("Bill");
    if (!c.invoiceId) {
      await tx.utilityCharge.delete({ where: { id: c.id } });
      return;
    }
    const inv = await tx.rentInvoice.findUniqueOrThrow({ where: { id: c.invoiceId } });
    if (!canRemove(c, inv)) {
      throw conflict(isOpen(inv.status) ? "The tenant has already paid part of this bill, so it can't be removed" : "This invoice is already paid or void, so the bill can't be removed");
    }
    const r = await tx.rentInvoice.updateMany({
      where: { id: inv.id, totalPaise: inv.totalPaise, paidPaise: inv.paidPaise, status: { in: [...OPEN] } },
      data: { utilitiesPaise: { decrement: c.amountPaise }, totalPaise: { decrement: c.amountPaise } },
    });
    if (!r.count) throw conflict("This invoice changed. Refresh and try again.");
    await tx.utilityCharge.delete({ where: { id: c.id } });
    await post(tx, {
      idemKey: `utility:${c.id}:${inv.id}:remove`,
      kind: "UTILITY_REMOVED",
      leaseId: inv.leaseId,
      invoiceId: inv.id,
      memo: `Removed: ${memoFor(c, inv.seq)}`,
      lines: [["OWNER_RENT", c.amountPaise], ["TENANT_RECEIVABLE", -c.amountPaise]],
    });
    // What's already paid may now cover the whole invoice.
    const after = inv.totalPaise - c.amountPaise;
    if (inv.paidPaise > 0 && inv.paidPaise >= after) {
      // Paid when the last counted payment landed, so HomeTrust sees the real date.
      const last = await tx.payment.findFirst({ where: { invoiceId: inv.id, status: { in: ["CAPTURED", "CONFIRMED"] } }, orderBy: { paidAt: "desc" }, select: { paidAt: true } });
      await tx.rentInvoice.update({ where: { id: inv.id }, data: { status: "PAID", paidAt: last?.paidAt ?? new Date() } });
    }
  });
  queueScoreRefresh(found.lease.tenantId, found.lease.ownerId);
  req.log.info({ leaseId: found.leaseId, invoiceId: found.invoiceId }, "Utility bill removed");
  res.status(204).end();
});
