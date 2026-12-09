/**
 * Admin stage 2: payments and ledger. Read needs payments.read (super admin, finance, support);
 * refunds, voiding invoices, linking payout accounts and running billing need payments.manage
 * (super admin, finance). Every write is audited in the same transaction.
 */
import { Router } from "express";
import type { Prisma } from "../../generated/prisma/client";
import {
  adminLedgerQuerySchema,
  adminPaymentsQuerySchema,
  adminPayoutAccountSchema,
  adminRefundSchema,
  invoiceNo,
  LEDGER_ACCOUNTS,
  PAYOUT_ACCOUNT_STATUSES,
  voidInvoiceSchema,
  type AdminLedgerListDTO,
  type AdminPaymentListDTO,
  type AdminPaymentRowDTO,
  type AdminPaymentStatsDTO,
  type AdminPayoutAccountRowDTO,
} from "../../contracts";
import { z } from "zod";
import { istToday, monthStart, ym } from "../../lib/dates";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { gateway } from "../billing/gateway";
import { lastBillingRunAt, recordRefund, runBilling, voidInvoice } from "../billing/service";
import { invoiceDto, invoiceInclude, paymentDto, payoutAccountDto } from "../billing/serialize";
import { recordAudit } from "./audit";
import { requirePermission } from "./guard";

export const adminPaymentsRouter = Router();
const manage = requirePermission("payments.manage");

const rowInclude = {
  invoice: { select: { seq: true } },
  payer: { select: { id: true, name: true, email: true } },
  lease: { select: { ownerId: true, tenantId: true, owner: { select: { id: true, name: true } }, property: { select: { id: true, title: true } } } },
} satisfies Prisma.PaymentInclude;
type Row = Prisma.PaymentGetPayload<{ include: typeof rowInclude }>;

const rowDto = (p: Row): AdminPaymentRowDTO => ({
  ...paymentDto(p, p.lease),
  invoiceNumber: invoiceNo(p.invoice.seq),
  payer: p.payer,
  owner: p.lease.owner,
  property: p.lease.property,
});

// IST month start as an instant (00:00 IST = 18:30 UTC the day before).
const istInstant = (d: Date) => new Date(d.getTime() - 330 * 60_000);

adminPaymentsRouter.get("/", async (req, res) => {
  const { status, channel, q, page, pageSize } = parse(adminPaymentsQuerySchema, req.query);
  const seq = q?.match(/^INV-?0*(\d+)$/i)?.[1];
  const where: Prisma.PaymentWhereInput = {
    ...(status ? { status } : {}),
    ...(channel ? { channel } : {}),
    ...(q
      ? {
          OR: [
            { id: q },
            { gatewayPaymentId: { contains: q } },
            { gatewayOrderId: { contains: q } },
            { reference: { contains: q, mode: "insensitive" } },
            { payer: { name: { contains: q, mode: "insensitive" } } },
            { payer: { email: { contains: q, mode: "insensitive" } } },
            { lease: { owner: { name: { contains: q, mode: "insensitive" } } } },
            ...(seq ? [{ invoice: { seq: Number(seq) } }] : []),
          ],
        }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.payment.findMany({ where, include: rowInclude, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
    prisma.payment.count({ where }),
  ]);
  const body: AdminPaymentListDTO = { items: rows.map(rowDto), total, page, pageSize };
  res.json(body);
});

adminPaymentsRouter.get("/stats", async (_req, res) => {
  const today = istToday();
  const from = istInstant(monthStart(today));
  const thisMonth = monthStart(today);
  const [byChannel, invoicesThisMonth, paidInvoicesThisMonth, open, failed, refunded, pending, balances, capturedSum, onlineLedger, invoiceSum, receivableLedger, tPending, tFailed, payoutsPending, creditSum] =
    await Promise.all([
      prisma.payment.groupBy({ by: ["channel"], where: { status: { in: ["CAPTURED", "CONFIRMED"] }, paidAt: { gte: from } }, _sum: { amountPaise: true }, _count: { _all: true } }),
      prisma.rentInvoice.count({ where: { status: { not: "VOID" }, periodStart: { gte: thisMonth } , kind: "RENT" } }),
      prisma.rentInvoice.count({ where: { status: "PAID", periodStart: { gte: thisMonth }, kind: "RENT" } }),
      prisma.rentInvoice.findMany({ where: { status: { in: ["ISSUED", "PARTLY_PAID"] } }, select: { dueDate: true, totalPaise: true, paidPaise: true } }),
      prisma.payment.count({ where: { status: "FAILED", createdAt: { gte: from } } }),
      prisma.payment.aggregate({ where: { status: "REFUNDED", refundedAt: { gte: from } }, _sum: { amountPaise: true } }),
      prisma.payment.count({ where: { status: "PENDING_CONFIRMATION" } }),
      prisma.ledgerEntry.groupBy({ by: ["account"], _sum: { amountPaise: true } }),
      // Self-checks: what the payments table says vs what the ledger says.
      prisma.payment.aggregate({ where: { channel: "ONLINE", status: { in: ["CAPTURED", "REFUNDED"] } }, _sum: { amountPaise: true, convenienceFeePaise: true } }),
      prisma.ledgerEntry.aggregate({ where: { account: "GATEWAY_CLEARING", transaction: { kind: "PAYMENT_ONLINE" } }, _sum: { amountPaise: true } }),
      prisma.rentInvoice.aggregate({ where: { status: { not: "VOID" } }, _sum: { totalPaise: true, paidPaise: true } }),
      prisma.ledgerEntry.aggregate({ where: { account: "TENANT_RECEIVABLE" }, _sum: { amountPaise: true } }),
      prisma.payment.count({ where: { transferStatus: "PENDING" } }),
      prisma.payment.count({ where: { transferStatus: "FAILED" } }),
      prisma.payoutAccount.count({ where: { status: "PENDING" } }),
      prisma.repairCredit.aggregate({ _sum: { amountPaise: true, appliedPaise: true, settledPaise: true } }),
    ]);
  const ch = (c: "ONLINE" | "OFFLINE") => byChannel.find((b) => b.channel === c);
  const overdue = open.filter((o) => o.dueDate < today);
  const outstandingByInvoices = (invoiceSum._sum.totalPaise ?? 0) - (invoiceSum._sum.paidPaise ?? 0);
  const receivable = receivableLedger._sum.amountPaise ?? 0;
  const body: AdminPaymentStatsDTO = {
    month: ym(thisMonth),
    gateway: gateway().name,
    collectedPaise: (ch("ONLINE")?._sum.amountPaise ?? 0) + (ch("OFFLINE")?._sum.amountPaise ?? 0),
    collectedCount: (ch("ONLINE")?._count._all ?? 0) + (ch("OFFLINE")?._count._all ?? 0),
    onlinePaise: ch("ONLINE")?._sum.amountPaise ?? 0,
    offlinePaise: ch("OFFLINE")?._sum.amountPaise ?? 0,
    invoicesThisMonth,
    paidInvoicesThisMonth,
    duePaise: open.filter((o) => o.dueDate >= today).reduce((s, o) => s + o.totalPaise - o.paidPaise, 0),
    overduePaise: overdue.reduce((s, o) => s + o.totalPaise - o.paidPaise, 0),
    overdueCount: overdue.length,
    failedThisMonth: failed,
    refundedThisMonthPaise: refunded._sum.amountPaise ?? 0,
    pendingConfirmationCount: pending,
    accounts: LEDGER_ACCOUNTS.map((a) => ({ account: a, balancePaise: balances.find((b) => b.account === a)?._sum.amountPaise ?? 0 })),
    checks: [
      (() => {
        // What the gateway charged: the invoice amount plus the convenience fee.
        const charged = (capturedSum._sum.amountPaise ?? 0) + (capturedSum._sum.convenienceFeePaise ?? 0);
        const ledger = onlineLedger._sum.amountPaise ?? 0;
        return { name: "Online payments match the ledger", ok: charged === ledger, detail: `Payments ${charged} paise, ledger ${ledger} paise` };
      })(),
      {
        name: "Invoices match tenant receivables",
        ok: outstandingByInvoices === receivable,
        detail: `Invoices outstanding ${outstandingByInvoices} paise, ledger ${receivable} paise`,
      },
      (() => {
        // Phase 3: credit granted minus credit used must equal what the REPAIR_CREDIT account still owes tenants.
        const owed = (creditSum._sum.amountPaise ?? 0) - (creditSum._sum.appliedPaise ?? 0) - (creditSum._sum.settledPaise ?? 0);
        const ledger = -(balances.find((b) => b.account === "REPAIR_CREDIT")?._sum.amountPaise ?? 0);
        return { name: "Repair credits match the ledger", ok: owed === ledger, detail: `Credits unused ${owed} paise, ledger ${ledger} paise` };
      })(),
      {
        name: "Ledger balances to zero",
        ok: balances.reduce((s, b) => s + (b._sum.amountPaise ?? 0), 0) === 0,
        detail: "Sum of every ledger entry",
      },
    ],
    lastBillingRunAt: lastBillingRunAt()?.toISOString() ?? null,
    transfersPending: tPending,
    transfersFailed: tFailed,
    payoutAccountsPending: payoutsPending,
  };
  res.json(body);
});

adminPaymentsRouter.get("/ledger", async (req, res) => {
  const { leaseId, account, page, pageSize } = parse(adminLedgerQuerySchema, req.query);
  const where: Prisma.LedgerEntryWhereInput = { ...(leaseId ? { leaseId } : {}), ...(account ? { account } : {}) };
  const [rows, total] = await Promise.all([
    prisma.ledgerEntry.findMany({
      where,
      include: { transaction: { include: { lease: { select: { property: { select: { title: true } } } } } } },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.ledgerEntry.count({ where }),
  ]);
  const body: AdminLedgerListDTO = {
    items: rows.map((e) => ({
      id: e.id,
      transactionId: e.transactionId,
      kind: e.transaction.kind,
      memo: e.transaction.memo,
      account: e.account,
      amountPaise: e.amountPaise,
      leaseId: e.leaseId,
      property: e.transaction.lease.property.title,
      occurredAt: e.transaction.occurredAt.toISOString(),
    })),
    total,
    page,
    pageSize,
  };
  res.json(body);
});

adminPaymentsRouter.get("/payout-accounts", async (req, res) => {
  const { status } = parse(z.object({ status: z.enum(PAYOUT_ACCOUNT_STATUSES).optional() }), req.query);
  const rows = await prisma.payoutAccount.findMany({
    where: status ? { status } : {},
    include: { user: { select: { id: true, name: true, email: true } } },
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
    take: 200,
  });
  const items: AdminPayoutAccountRowDTO[] = rows.map((r) => ({ id: r.id, owner: r.user, ...payoutAccountDto(r) }));
  res.json({ items });
});

adminPaymentsRouter.get("/invoices/:id", async (req, res) => {
  const inv = await prisma.rentInvoice.findUnique({ where: { id: param(req, "id") }, include: invoiceInclude });
  if (!inv) throw notFound("Invoice");
  res.json(invoiceDto(inv));
});

// ---------- Writes (payments.manage) ----------

/** Full refund of a captured online payment. A routed payment's transfer is reversed first. */
adminPaymentsRouter.post("/:id/refund", manage, async (req, res) => {
  const { reason } = parse(adminRefundSchema, req.body);
  const p = await prisma.payment.findUnique({ where: { id: param(req, "id") }, include: rowInclude });
  if (!p) throw notFound("Payment");
  if (p.status !== "CAPTURED" || p.channel !== "ONLINE" || !p.gatewayPaymentId) throw conflict("Only captured online payments can be refunded");
  const g = gateway();
  try {
    if (p.transferStatus === "PROCESSED" && p.transferId) await g.reverseTransfer(p.transferId, p.amountPaise);
    if (p.transferStatus === "PENDING") throw conflict("The transfer to the owner is still in progress. Try again once it settles.");
    const { refundId } = await g.refund(p.gatewayPaymentId, p.amountPaise, { invoice: invoiceNo(p.invoice.seq), reason: reason.slice(0, 200) });
    const ok = await recordRefund(p, refundId, reason);
    if (!ok) throw conflict("This payment changed. Refresh and try again.");
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, "GATEWAY_ERROR", `The gateway refused the refund: ${(e as Error).message}`);
  }
  await recordAudit(prisma, req, {
    action: "payment.refund",
    targetType: "payment",
    targetId: p.id,
    targetLabel: `${p.gatewayPaymentId} · ${invoiceNo(p.invoice.seq)} · ${p.payer.name}`,
    reason,
  });
  res.json(rowDto(await prisma.payment.findUniqueOrThrow({ where: { id: p.id }, include: rowInclude })));
});

adminPaymentsRouter.post("/invoices/:id/void", manage, async (req, res) => {
  const { reason } = parse(voidInvoiceSchema, req.body);
  const inv = await prisma.rentInvoice.findUnique({ where: { id: param(req, "id") }, include: invoiceInclude });
  if (!inv) throw notFound("Invoice");
  if (inv.status !== "ISSUED" || inv.paidPaise > 0) throw conflict("Only unpaid invoices can be voided");
  if (inv.payments.some((p) => p.status === "PENDING_CONFIRMATION" || p.status === "CREATED")) throw conflict("This invoice has a payment in progress");
  await prisma.$transaction(async (tx) => {
    if (!(await voidInvoice(tx, inv, reason))) throw conflict("This invoice changed. Refresh and try again.");
    await recordAudit(tx, req, { action: "invoice.void", targetType: "invoice", targetId: inv.id, targetLabel: `${invoiceNo(inv.seq)} · ${inv.lease.property.title}`, reason });
  });
  res.json(invoiceDto(await prisma.rentInvoice.findUniqueOrThrow({ where: { id: inv.id }, include: invoiceInclude })));
});

adminPaymentsRouter.post("/payout-accounts/:id", manage, async (req, res) => {
  const input = parse(adminPayoutAccountSchema, req.body);
  const a = await prisma.payoutAccount.findUnique({ where: { id: param(req, "id") }, include: { user: { select: { name: true, email: true } } } });
  if (!a) throw notFound("Payout account");
  const updated = await prisma.$transaction(async (tx) => {
    const u =
      input.action === "activate"
        ? await tx.payoutAccount.update({ where: { id: a.id }, data: { status: "ACTIVE", linkedAccountId: input.linkedAccountId, activatedAt: new Date(), suspendedReason: null } })
        : await tx.payoutAccount.update({ where: { id: a.id }, data: { status: "SUSPENDED", suspendedReason: input.reason } });
    await recordAudit(tx, req, {
      action: input.action === "activate" ? "payout.activate" : "payout.suspend",
      targetType: "payout_account",
      targetId: a.userId,
      targetLabel: `${a.user.name} (${a.user.email})`,
      reason: input.action === "suspend" ? input.reason : null,
      note: input.action === "activate" ? input.linkedAccountId : null,
    });
    return u;
  }).catch((e) => {
    if ((e as { code?: string }).code === "P2002") throw conflict("That linked account is already used by another owner");
    throw e;
  });
  res.json({ id: updated.id, owner: { id: a.userId, name: a.user.name, email: a.user.email }, ...payoutAccountDto(updated) });
});

/** Runs the daily billing job now (it is idempotent). */
adminPaymentsRouter.post("/billing/run", manage, async (req, res) => {
  const result = await runBilling();
  await recordAudit(prisma, req, {
    action: "billing.run",
    targetType: "billing",
    targetId: result.asOf,
    targetLabel: `Billing for ${result.asOf}`,
    note: `${result.invoicesCreated} invoices, ${result.lateFeesPosted} late fees, ${result.leasesEnded} leases ended`,
  });
  res.json(result);
});
