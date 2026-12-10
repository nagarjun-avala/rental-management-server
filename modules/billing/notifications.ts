/**
 * Rent and payment notifications (in-app + email): new invoices, rent due in 3 days, overdue rent, payments
 * received, payments waiting for the owner's confirmation, confirmed and rejected payments.
 * All of these run after the money change has committed and never throw.
 */
import type { Payment, RentInvoice } from "../../generated/prisma/client";
import { billingLabel, formatINR, invoiceNo } from "../../contracts";
import { addDays, istToday } from "../../lib/dates";
import { logger } from "../../lib/logger";
import { notify, type NotifyInput } from "../../lib/notify";
import { prisma } from "../../lib/prisma";

/** Days before the due date that the "rent due soon" reminder goes out. */
export const DUE_SOON_DAYS = 3;
/** Overdue reminders only go out for rent that fell due in the last week (so turning email on doesn't send a backlog). */
const OVERDUE_WINDOW_DAYS = 7;

const dayMonth = (d: Date) => d.toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
const monthYear = (d: Date) => d.toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
const what = (i: Pick<RentInvoice, "kind" | "periodStart">) => (i.kind === "DEPOSIT" ? "Security deposit" : `Rent for ${monthYear(i.periodStart)}`);
const whatLower = (i: Pick<RentInvoice, "kind" | "periodStart">) => (i.kind === "DEPOSIT" ? "the security deposit" : `${monthYear(i.periodStart)} rent`);

const leaseSelect = {
  id: true,
  ownerId: true,
  tenantId: true,
  owner: { select: { name: true } },
  tenant: { select: { name: true } },
  property: { select: { title: true } },
} as const;

async function safely(what: string, fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (err) {
    logger.warn({ err }, `Notification failed: ${what}`);
  }
}

/** Tenant: a new invoice was issued. */
export async function notifyInvoicesIssued(invoiceIds: string[]) {
  if (!invoiceIds.length) return;
  await safely("invoice.issued", async () => {
    const rows = await prisma.rentInvoice.findMany({ where: { id: { in: invoiceIds } }, include: { lease: { select: leaseSelect } } });
    await notify(
      rows
        .filter((i) => i.totalPaise > i.paidPaise && i.status !== "VOID")
        .map((i) => ({
          userId: i.lease.tenantId,
          type: "invoice.issued",
          title: `${what(i)}: ${formatINR(i.totalPaise - i.paidPaise)} due ${dayMonth(i.dueDate)}`,
          body: `${i.lease.property.title} · ${invoiceNo(i.seq)}. Pay ${i.lease.owner.name} and record the payment in HomeLedger so it counts toward your HomeTrust score.`,
          link: "/payments",
        })),
    );
  });
}

/** Daily (billing run): "rent due in 3 days" and "rent overdue" reminders, each once per invoice. */
export async function sendRentReminders(asOf = istToday()) {
  let sent = 0;
  const open = { status: { in: ["ISSUED", "PARTLY_PAID"] as ("ISSUED" | "PARTLY_PAID")[] }, lease: { status: { in: ["ACTIVE", "NOTICE"] as ("ACTIVE" | "NOTICE")[] } } };

  const soon = await prisma.rentInvoice.findMany({
    where: { ...open, dueSoonSentAt: null, dueDate: { gt: asOf, lte: addDays(asOf, DUE_SOON_DAYS) } },
    include: { lease: { select: leaseSelect } },
  });
  for (const i of soon) {
    const claimed = await prisma.rentInvoice.updateMany({ where: { id: i.id, dueSoonSentAt: null }, data: { dueSoonSentAt: new Date() } });
    if (!claimed.count) continue;
    const days = Math.round((i.dueDate.getTime() - asOf.getTime()) / 86_400_000);
    await notify({
      userId: i.lease.tenantId,
      type: "rent.due_soon",
      title: `${what(i)} is due ${days === 1 ? "tomorrow" : `in ${days} days`}: ${formatINR(i.totalPaise - i.paidPaise)}`,
      body: `Due ${dayMonth(i.dueDate)} · ${i.lease.property.title} · ${invoiceNo(i.seq)}. Paying on time raises your HomeTrust score.`,
      link: "/payments",
    });
    sent++;
  }

  const late = await prisma.rentInvoice.findMany({
    where: { ...open, overdueSentAt: null, dueDate: { lt: asOf, gte: addDays(asOf, -OVERDUE_WINDOW_DAYS) } },
    include: { lease: { select: { ...leaseSelect, lateFeeGraceDays: true, lateFeePerDayPaise: true } } },
  });
  for (const i of late) {
    const claimed = await prisma.rentInvoice.updateMany({ where: { id: i.id, overdueSentAt: null }, data: { overdueSentAt: new Date() } });
    if (!claimed.count) continue;
    const due = formatINR(i.totalPaise - i.paidPaise);
    const fees = i.kind === "RENT" && !i.backdated && i.lease.lateFeePerDayPaise > 0;
    await notify([
      {
        userId: i.lease.tenantId,
        type: "rent.overdue",
        title: `${what(i)} is overdue: ${due}`,
        body: `It was due ${dayMonth(i.dueDate)} · ${i.lease.property.title}.${fees ? ` Late fees start after ${i.lease.lateFeeGraceDays} grace day${i.lease.lateFeeGraceDays === 1 ? "" : "s"}.` : ""} If you've already paid, record the payment so ${i.lease.owner.name} can confirm it.`,
        link: "/payments",
      },
      {
        userId: i.lease.ownerId,
        type: "rent.overdue",
        title: `${i.lease.tenant.name} hasn't paid ${whatLower(i)} yet`,
        body: `${due} was due ${dayMonth(i.dueDate)} · ${i.lease.property.title}. We've reminded them.`,
        link: "/rent",
      },
    ]);
    sent++;
  }
  return sent;
}

async function loadPayment(paymentId: string) {
  return prisma.payment.findUnique({
    where: { id: paymentId },
    include: { invoice: { select: { kind: true, periodStart: true, seq: true } }, lease: { select: leaseSelect } },
  });
}

const amountOf = (p: Pick<Payment, "amountPaise">) => formatINR(p.amountPaise);

/** Online payment captured: receipt to the tenant, heads-up to the owner. */
export async function notifyPaymentCaptured(paymentId: string) {
  await safely("payment.received", async () => {
    const p = await loadPayment(paymentId);
    if (!p) return;
    await notify([
      {
        userId: p.lease.tenantId,
        type: "payment.received",
        title: `Payment received: ${amountOf(p)} for ${whatLower(p.invoice)}`,
        body: `${p.lease.property.title} · ${invoiceNo(p.invoice.seq)}${p.gatewayPaymentId ? ` · ${p.gatewayPaymentId}` : ""}. Your rent receipt is in Payments once the month is fully paid.`,
        link: "/payments",
      },
      {
        userId: p.lease.ownerId,
        type: "payment.received",
        title: `${p.lease.tenant.name} paid ${amountOf(p)} for ${whatLower(p.invoice)}`,
        body: `${p.lease.property.title} · ${invoiceNo(p.invoice.seq)}. Paid online.`,
        link: "/rent",
      },
    ]);
  });
}

/** Tenant reported a direct payment (UPI, cash, bank): the owner needs to confirm it. */
export async function notifyPaymentReported(paymentId: string) {
  await safely("payment.reported", async () => {
    const p = await loadPayment(paymentId);
    if (!p) return;
    const how = p.method ? ` by ${billingLabel(p.method)}` : "";
    await notify({
      userId: p.lease.ownerId,
      type: "payment.reported",
      title: `Confirm ${amountOf(p)} from ${p.lease.tenant.name}`,
      body: `They say they paid ${whatLower(p.invoice)}${how}${p.paidAt ? ` on ${dayMonth(p.paidAt)}` : ""}${p.reference ? ` (ref ${p.reference})` : ""}. Check it reached you${p.proofKey ? " and look at the receipt they attached" : ""}, then confirm or reject it.`,
      link: "/rent",
    });
  });
}

/** Owner confirmed a direct payment, or recorded one themselves: receipt to the tenant. */
export async function notifyPaymentConfirmed(paymentId: string, recordedByOwner = false) {
  await safely("payment.confirmed", async () => {
    const p = await loadPayment(paymentId);
    if (!p) return;
    await notify({
      userId: p.lease.tenantId,
      type: "payment.confirmed",
      title: recordedByOwner
        ? `${p.lease.owner.name} recorded your payment of ${amountOf(p)}`
        : `${p.lease.owner.name} confirmed your payment of ${amountOf(p)}`,
      body: `${what(p.invoice)} · ${p.lease.property.title} · ${invoiceNo(p.invoice.seq)}${p.method ? ` · ${billingLabel(p.method)}` : ""}. Your rent receipt is in Payments once the month is fully paid.`,
      link: "/payments",
    });
  });
}

/** Owner rejected a direct payment. */
export async function notifyPaymentRejected(paymentId: string) {
  await safely("payment.rejected", async () => {
    const p = await loadPayment(paymentId);
    if (!p) return;
    await notify({
      userId: p.lease.tenantId,
      type: "payment.rejected",
      title: `${p.lease.owner.name} didn't confirm your payment of ${amountOf(p)}`,
      body: `${p.rejectReason ? `Reason: ${p.rejectReason}. ` : ""}${what(p.invoice)} is still open. Check the details with them and record the payment again if needed.`,
      link: "/payments",
    });
  });
}
