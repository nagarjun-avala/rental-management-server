/**
 * Billing: issuing invoices from the rent schedule, late fees, voiding, ending finished leases,
 * and the money movements on an invoice (payments in, refunds out). Every money movement posts
 * to the double-entry ledger in the same database transaction as the invoice/payment change.
 */
import { Prisma, type Lease, type Payment, type PaymentMethod, type RentInvoice } from "../../generated/prisma/client";
import { invalidateListings } from "../listings/cache";
import { billingLabel, invoiceNo, lateFeeCapFor, type BillingRunResultDTO } from "../../contracts";
import { config } from "../../config";
import { addDays, istToday, ymd } from "../../lib/dates";
import { post } from "../../lib/ledger";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { lateFeeFor, planInvoices } from "./schedule";
import { lockLease, planForInvoice, recordCreditUse, restoreCredits } from "../maintenance/credit";
import { runDailyMaintenance } from "../maintenance/jobs";
import { attachPending, pendingFor } from "./utilities";
import { queueScoreRefresh } from "../scores/hooks";
import { notifyInvoicesIssued, notifyPaymentCaptured, sendRentReminders } from "./notifications";

type Tx = Prisma.TransactionClient;

const monthName = (d: Date) => d.toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
export const invoiceMemo = (i: Pick<RentInvoice, "kind" | "periodStart" | "seq">) =>
  i.kind === "DEPOSIT" ? `Security deposit · ${invoiceNo(i.seq)}` : `Rent, ${monthName(i.periodStart)} · ${invoiceNo(i.seq)}`;

const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

// ---------- Issuing ----------

/** Issues every invoice that is due to exist for this lease by `asOf`. Safe to run repeatedly. */
export async function billLease(lease: Lease, asOf = istToday(), opts: { backdate?: boolean } = {}): Promise<number> {
  if (lease.status !== "ACTIVE" && lease.status !== "NOTICE") return 0;
  const acceptedOn = istToday(lease.tenantAcceptedAt ?? lease.createdAt);
  // A renewal that carries the earlier deposit bills only the increase.
  let depositPaise = lease.depositPaise;
  if (lease.depositCarried && lease.renewedFromId) {
    const from = await prisma.lease.findUniqueOrThrow({ where: { id: lease.renewedFromId }, select: { depositPaise: true } });
    depositPaise = Math.max(0, depositPaise - from.depositPaise);
  }
  const plan = planInvoices(
    {
      startDate: lease.startDate,
      endDate: lease.endDate,
      moveOutDate: lease.moveOutDate,
      rentPaise: lease.rentPaise,
      maintenancePaise: lease.maintenancePaise,
      depositPaise,
      rentDueDay: lease.rentDueDay,
      escalationBps: lease.escalationBps,
      acceptedOn,
    },
    config.INVOICE_LEAD_DAYS,
  ).filter((p) => p.issueOn <= asOf);
  if (!plan.length) return 0;

  const existing = await prisma.rentInvoice.findMany({ where: { leaseId: lease.id }, select: { kind: true, periodStart: true } });
  const have = new Set(existing.map((e) => `${e.kind}:${ymd(e.periodStart)}`));
  let created = 0;
  const toNotify: string[] = [];
  for (const p of plan) {
    if (have.has(`${p.kind}:${ymd(p.periodStart)}`)) continue;
    const gross = p.rentPaise + p.maintenancePaise + p.depositPaise;
    try {
      await prisma.$transaction(async (tx) => {
        // Phase 3: approved repair credit comes off rent invoices (capped, oldest credit first).
        let uses: { creditId: string; amountPaise: number }[] = [];
        // Utility bills the owner left waiting for the next rent invoice.
        let bills: Awaited<ReturnType<typeof pendingFor>> = [];
        if (p.kind === "RENT") {
          await lockLease(tx, lease.id);
          uses = await planForInvoice(tx, lease, p.periodStart, gross);
          bills = await pendingFor(tx, lease.id);
        }
        const credit = uses.reduce((s, u) => s + u.amountPaise, 0);
        const utilities = bills.reduce((s, b) => s + b.amountPaise, 0);
        const total = gross + utilities - credit;
        const issuedAt = opts.backdate ? p.issueOn : new Date();
        const inv = await tx.rentInvoice.create({
          data: {
            leaseId: lease.id,
            kind: p.kind,
            periodStart: p.periodStart,
            periodEnd: p.periodEnd,
            dueDate: p.dueDate,
            rentPaise: p.rentPaise,
            maintenancePaise: p.maintenancePaise,
            depositPaise: p.depositPaise,
            creditPaise: credit,
            utilitiesPaise: utilities,
            totalPaise: total,
            billedDays: p.billedDays,
            monthDays: p.monthDays,
            backdated: p.backdated,
            // Credit can cover a whole invoice (cap 100%, no maintenance): nothing left to pay.
            ...(total === 0 ? { status: "PAID" as const, paidAt: issuedAt } : {}),
            // Seed/demo only: pretend it was issued on schedule.
            ...(opts.backdate ? { issuedAt } : {}),
          },
        });
        await post(tx, {
          idemKey: `invoice:${inv.id}:issue`,
          kind: "INVOICE_ISSUED",
          leaseId: lease.id,
          invoiceId: inv.id,
          memo: invoiceMemo(inv),
          occurredAt: inv.issuedAt,
          lines:
            p.kind === "DEPOSIT"
              ? [["TENANT_RECEIVABLE", gross], ["DEPOSIT_HELD", -gross]]
              : [["TENANT_RECEIVABLE", gross], ["OWNER_RENT", -gross]],
        });
        await recordCreditUse(tx, inv, uses);
        await attachPending(tx, bills, inv);
        // Backdated months come in a batch at acceptance and are already listed there; seed runs notify no one.
        if (!opts.backdate && !p.backdated && total > 0) toNotify.push(inv.id);
      });
      created++;
    } catch (e) {
      if (!isUnique(e)) throw e; // another run issued it first
    }
  }
  await notifyInvoicesIssued(toNotify);
  return created;
}

/**
 * Accrues late fees on unpaid rent invoices up to `asOf`. Returns how many invoices changed.
 * Backdated invoices (rent that fell due before the tenant accepted the lease) never accrue late fees.
 */
export async function accrueLateFees(asOf = istToday()): Promise<number> {
  const open = await prisma.rentInvoice.findMany({
    where: { kind: "RENT", backdated: false, status: { in: ["ISSUED", "PARTLY_PAID"] }, dueDate: { lt: asOf }, lease: { lateFeePerDayPaise: { gt: 0 } } },
    include: { lease: { select: { lateFeeGraceDays: true, lateFeePerDayPaise: true, lateFeeCapType: true, lateFeeCapBps: true, lateFeeCapPaise: true } } },
  });
  let changed = 0;
  for (const inv of open) {
    const cap = lateFeeCapFor(inv.lease, inv.rentPaise);
    const target = lateFeeFor(inv.dueDate, asOf, inv.lease.lateFeeGraceDays, inv.lease.lateFeePerDayPaise, cap);
    const delta = target - inv.lateFeePaise;
    if (delta <= 0) continue;
    const done = await prisma.$transaction(async (tx) => {
      // Guarded on the fee we read, so two runs can't both add it.
      const r = await tx.rentInvoice.updateMany({
        where: { id: inv.id, lateFeePaise: inv.lateFeePaise, status: { in: ["ISSUED", "PARTLY_PAID"] } },
        data: { lateFeePaise: target, totalPaise: { increment: delta } },
      });
      if (!r.count) return false;
      return post(tx, {
        idemKey: `invoice:${inv.id}:latefee:${target}`,
        kind: "LATE_FEE",
        leaseId: inv.leaseId,
        invoiceId: inv.id,
        memo: `Late fee to ${ymd(asOf)} · ${invoiceNo(inv.seq)}`,
        lines: [["TENANT_RECEIVABLE", delta], ["OWNER_RENT", -delta]],
      });
    });
    if (done) changed++;
  }
  return changed;
}

/** Voids an unpaid invoice and reverses it in the ledger. */
export async function voidInvoice(tx: Tx, inv: RentInvoice, reason: string) {
  const r = await tx.rentInvoice.updateMany({
    where: { id: inv.id, status: "ISSUED", paidPaise: 0 },
    data: { status: "VOID", voidedAt: new Date(), voidReason: reason },
  });
  if (!r.count) return false;
  const pending = await tx.payment.count({ where: { invoiceId: inv.id, status: { in: ["PENDING_CONFIRMATION", "CREATED"] } } });
  if (pending) throw new Error("PENDING_PAYMENTS");
  const fresh = await tx.rentInvoice.findUniqueOrThrow({ where: { id: inv.id } });
  // Phase 3: repair credit used by this invoice goes back to the tenant's balance for the next invoice.
  const credit = fresh.creditPaise > 0 ? await restoreCredits(tx, inv.id) : 0;
  await post(tx, {
    idemKey: `invoice:${inv.id}:void`,
    kind: "INVOICE_VOID",
    leaseId: inv.leaseId,
    invoiceId: inv.id,
    memo: `Voided ${invoiceNo(inv.seq)}: ${reason}`,
    lines:
      inv.kind === "DEPOSIT"
        ? [["DEPOSIT_HELD", fresh.totalPaise], ["TENANT_RECEIVABLE", -fresh.totalPaise]]
        : [["OWNER_RENT", fresh.totalPaise + credit], ["TENANT_RECEIVABLE", -fresh.totalPaise], ["REPAIR_CREDIT", -credit]],
  });
  return true;
}

/** After notice or an early end: void unpaid rent invoices for months that start after the tenancy ends. */
export async function voidInvoicesAfter(leaseId: string, lastDay: Date, reason: string) {
  const later = await prisma.rentInvoice.findMany({ where: { leaseId, kind: "RENT", status: "ISSUED", paidPaise: 0, periodStart: { gt: lastDay } } });
  for (const inv of later) {
    await prisma.$transaction((tx) => voidInvoice(tx, inv, reason)).catch(() => undefined);
  }
  return later.length;
}

/** Leases whose move-out or end date has passed become ENDED, and their LET listing is retired. */
export async function endFinishedLeases(asOf = istToday()): Promise<number> {
  const due = await prisma.lease.findMany({
    where: { OR: [{ status: "NOTICE", moveOutDate: { lt: asOf } }, { status: "ACTIVE", endDate: { lt: asOf } }] },
    select: { id: true, status: true, listingId: true, renewedAt: true },
  });
  let n = 0;
  for (const l of due) {
    const r = await prisma.lease.updateMany({ where: { id: l.id, status: l.status }, data: { status: "ENDED", endedAt: new Date() } });
    if (r.count) {
      n++;
      // A renewed lease hands over to its renewal: the home stays let.
      if (l.renewedAt) continue;
      await prisma.listing.updateMany({ where: { id: l.listingId, status: "LET" }, data: { status: "ARCHIVED" } });
      await invalidateListings();
    }
  }
  return n;
}

/** Online checkouts nobody finished are marked failed so a new one can start. A late capture still lands (see capture()). */
export async function expireStaleCheckouts(now = new Date()): Promise<number> {
  const r = await prisma.payment.updateMany({
    where: { status: "CREATED", createdAt: { lt: new Date(now.getTime() - config.CHECKOUT_TTL_MINUTES * 60_000) } },
    data: { status: "FAILED", failureReason: "Checkout not completed" },
  });
  return r.count;
}

let lastRunAt: Date | null = null;
export const lastBillingRunAt = () => lastRunAt;

/**
 * The daily job: end finished leases, Phase 3 maintenance (auto-approve repair bills first so their credit
 * lands on today's invoices), issue invoices, accrue late fees, expire stale checkouts.
 */
export async function runBilling(asOf = istToday()): Promise<BillingRunResultDTO> {
  const leasesEnded = await endFinishedLeases(asOf);
  const maintenance = await runDailyMaintenance(asOf);
  const leases = await prisma.lease.findMany({ where: { status: { in: ["ACTIVE", "NOTICE"] } } });
  let invoicesCreated = 0;
  for (const l of leases) invoicesCreated += await billLease(l, asOf);
  const lateFeesPosted = await accrueLateFees(asOf);
  const staleCheckoutsExpired = await expireStaleCheckouts();
  // Rent due in 3 days / overdue reminders (in-app + email), each once per invoice.
  await sendRentReminders(asOf).catch((err) => logger.warn({ err }, "Rent reminders failed"));
  lastRunAt = new Date();
  return { asOf: ymd(asOf), invoicesCreated, lateFeesPosted, leasesEnded, staleCheckoutsExpired, ...maintenance };
}

// ---------- Money in and out ----------

export async function applyToInvoice(tx: Tx, invoiceId: string, amount: number, paidAt: Date) {
  const inv = await tx.rentInvoice.update({ where: { id: invoiceId }, data: { paidPaise: { increment: amount } } });
  const paid = inv.paidPaise >= inv.totalPaise;
  const status = inv.status === "VOID" ? "VOID" : paid ? "PAID" : inv.paidPaise > 0 ? "PARTLY_PAID" : "ISSUED";
  await tx.rentInvoice.update({ where: { id: invoiceId }, data: { status, paidAt: paid ? (inv.paidAt ?? paidAt) : null } });
  return inv;
}

/**
 * Records a successful online payment. Idempotent: the browser callback and the webhook can both arrive.
 * Allowed from CREATED or FAILED (a capture can land after we gave up on the checkout).
 */
export async function capture(payment: Payment, g: { gatewayPaymentId: string; method: PaymentMethod | null; amountPaise: number; feePaise: number; at?: Date }) {
  const at = g.at ?? new Date();
  // The gateway charged the invoice amount plus our convenience fee; only the invoice amount pays the invoice.
  const conv = payment.convenienceFeePaise;
  const toInvoice = g.amountPaise - conv;
  const ok = await prisma.$transaction(async (tx) => {
    const r = await tx.payment.updateMany({
      where: { id: payment.id, status: { in: ["CREATED", "FAILED"] } },
      data: {
        status: "CAPTURED",
        gatewayPaymentId: g.gatewayPaymentId,
        method: g.method,
        amountPaise: toInvoice,
        feePaise: g.feePaise,
        paidAt: at,
        failureReason: null,
        transferStatus: payment.transferAccount ? "PENDING" : null,
      },
    });
    if (!r.count) return false; // already captured (or refunded)
    const inv = await applyToInvoice(tx, payment.invoiceId, toInvoice, at);
    await post(tx, {
      idemKey: `payment:${payment.id}:capture`,
      occurredAt: at,
      kind: "PAYMENT_ONLINE",
      leaseId: payment.leaseId,
      invoiceId: payment.invoiceId,
      paymentId: payment.id,
      memo: `Paid online · ${invoiceNo(inv.seq)} · ${g.gatewayPaymentId}`,
      lines: conv > 0
        ? [["GATEWAY_CLEARING", g.amountPaise], ["TENANT_RECEIVABLE", -toInvoice], ["CONVENIENCE_FEES", -conv]]
        : [["GATEWAY_CLEARING", g.amountPaise], ["TENANT_RECEIVABLE", -toInvoice]],
    });
    if (g.feePaise > 0) {
      await post(tx, {
        idemKey: `payment:${payment.id}:fee`,
        occurredAt: at,
        kind: "GATEWAY_FEE",
        leaseId: payment.leaseId,
        invoiceId: payment.invoiceId,
        paymentId: payment.id,
        memo: `Gateway fee · ${g.gatewayPaymentId}`,
        lines: [["GATEWAY_FEES", g.feePaise], ["GATEWAY_CLEARING", -g.feePaise]],
      });
    }
    return true;
  });
  // Phase 4: a paid invoice is a Payment reliability event (also reached from the webhook, which has no hook).
  if (ok) {
    queueScoreRefresh(payment.payerId);
    await notifyPaymentCaptured(payment.id);
  }
  return ok;
}

/** Route: the captured money reached the owner's linked account. Idempotent. */
export async function settle(payment: Payment, transferId: string, transferFeePaise = 0, at = new Date()) {
  return prisma.$transaction(async (tx) => {
    const r = await tx.payment.updateMany({
      where: { id: payment.id, status: "CAPTURED", OR: [{ transferStatus: null }, { transferStatus: { in: ["PENDING", "FAILED"] } }] },
      data: { transferId, transferStatus: "PROCESSED", settledAt: at, transferFeePaise },
    });
    if (!r.count) return false;
    await post(tx, {
      idemKey: `payment:${payment.id}:settle`,
      kind: "SETTLEMENT",
      leaseId: payment.leaseId,
      invoiceId: payment.invoiceId,
      paymentId: payment.id,
      memo: `Settled to owner · ${transferId}`,
      occurredAt: at,
      lines: [["OWNER_RECEIVED", payment.amountPaise], ["GATEWAY_CLEARING", -payment.amountPaise]],
    });
    if (transferFeePaise > 0) {
      await post(tx, {
        idemKey: `payment:${payment.id}:transfer-fee`,
        kind: "GATEWAY_FEE",
        leaseId: payment.leaseId,
        invoiceId: payment.invoiceId,
        paymentId: payment.id,
        memo: `Route transfer fee · ${transferId}`,
        occurredAt: at,
        lines: [["GATEWAY_FEES", transferFeePaise], ["GATEWAY_CLEARING", -transferFeePaise]],
      });
    }
    return true;
  });
}

export async function transferFailed(payment: Payment, transferId: string, reason: string) {
  await prisma.payment.updateMany({
    where: { id: payment.id, status: "CAPTURED", transferStatus: { in: ["PENDING"] } },
    data: { transferId, transferStatus: "FAILED", failureReason: `Transfer to owner failed: ${reason}`.slice(0, 300) },
  });
}

export async function markFailed(payment: Payment, reason: string, gatewayPaymentId?: string) {
  await prisma.payment.updateMany({
    where: { id: payment.id, status: "CREATED" },
    data: { status: "FAILED", failureReason: reason.slice(0, 300), gatewayPaymentId: gatewayPaymentId ?? undefined },
  });
}

/** Owner confirms a payment made to them outside the app (or records one themselves). */
export async function confirmOffline(tx: Tx, payment: Payment) {
  const r = await tx.payment.updateMany({ where: { id: payment.id, status: "PENDING_CONFIRMATION" }, data: { status: "CONFIRMED", confirmedAt: new Date() } });
  if (!r.count) return false;
  const inv = await applyToInvoice(tx, payment.invoiceId, payment.amountPaise, payment.paidAt ?? new Date());
  await post(tx, {
    idemKey: `payment:${payment.id}:confirm`,
    kind: "PAYMENT_OFFLINE",
    leaseId: payment.leaseId,
    invoiceId: payment.invoiceId,
    paymentId: payment.id,
    memo: `Paid to owner${payment.method ? ` by ${billingLabel(payment.method)}` : ""} · ${invoiceNo(inv.seq)}${payment.reference ? ` · ref ${payment.reference}` : ""}`,
    occurredAt: payment.paidAt ?? new Date(),
    lines: [["OWNER_RECEIVED", payment.amountPaise], ["TENANT_RECEIVABLE", -payment.amountPaise]],
  });
  return true;
}

/** Refund of a captured online payment (admin). The gateway calls (transfer reversal, refund) happen before this. */
export async function recordRefund(payment: Payment, refundId: string, reason: string) {
  return prisma.$transaction(async (tx) => {
    const wasSettled = payment.transferStatus === "PROCESSED";
    const r = await tx.payment.updateMany({
      where: { id: payment.id, status: "CAPTURED" },
      data: { status: "REFUNDED", refundedAt: new Date(), refundReason: reason, gatewayRefundId: refundId, transferStatus: wasSettled ? "REVERSED" : undefined },
    });
    if (!r.count) return false;
    if (wasSettled) {
      await post(tx, {
        idemKey: `payment:${payment.id}:reversal`,
        kind: "SETTLEMENT_REVERSAL",
        leaseId: payment.leaseId,
        invoiceId: payment.invoiceId,
        paymentId: payment.id,
        memo: `Pulled back from owner for refund · ${payment.transferId}`,
        lines: [["GATEWAY_CLEARING", payment.amountPaise], ["OWNER_RECEIVED", -payment.amountPaise]],
      });
    }
    const inv = await applyToInvoice(tx, payment.invoiceId, -payment.amountPaise, new Date());
    await post(tx, {
      idemKey: `payment:${payment.id}:refund`,
      kind: "REFUND",
      leaseId: payment.leaseId,
      invoiceId: payment.invoiceId,
      paymentId: payment.id,
      memo: `Refunded · ${invoiceNo(inv.seq)} · ${reason}`,
      lines: [["TENANT_RECEIVABLE", payment.amountPaise], ["GATEWAY_CLEARING", -payment.amountPaise]],
    });
    return true;
  });
}

export const dueSoon = (asOf = istToday()) => addDays(asOf, config.INVOICE_LEAD_DAYS);
