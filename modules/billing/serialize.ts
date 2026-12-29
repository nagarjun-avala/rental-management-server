import type { Prisma } from "../../generated/prisma/client";
import { invoiceNo, lateFeeCapFor, type InvoiceDTO, type PaymentDTO, type PayoutAccountDTO } from "../../contracts";
import { config } from "../../config";
import { daysBetween, istToday, ymd } from "../../lib/dates";
import { utilityDto } from "./utilities";

export const invoiceInclude = {
  lease: {
    select: {
      ownerId: true,
      tenantId: true,
      lateFeeCapType: true,
      lateFeeCapBps: true,
      lateFeeCapPaise: true,
      property: { select: { id: true, title: true, locality: true, city: true } },
      owner: { select: { id: true, name: true, rentUpiId: true, payoutAccount: { select: { status: true } } } },
      tenant: { select: { id: true, name: true } },
    },
  },
  payments: { orderBy: { createdAt: "desc" } },
  utilityCharges: { orderBy: { createdAt: "asc" } },
} satisfies Prisma.RentInvoiceInclude;
export type InvoiceRow = Prisma.RentInvoiceGetPayload<{ include: typeof invoiceInclude }>;
type PaymentRow = Prisma.PaymentGetPayload<object>;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function payoutAccountDto(a: Prisma.PayoutAccountGetPayload<object>): PayoutAccountDTO {
  return {
    status: a.status,
    beneficiaryName: a.beneficiaryName,
    bankAccountLast4: a.bankAccountLast4,
    ifsc: a.ifsc,
    linkedAccountId: a.linkedAccountId,
    activatedAt: iso(a.activatedAt),
    suspendedReason: a.suspendedReason,
    createdAt: a.createdAt.toISOString(),
  };
}

export function paymentDto(p: PaymentRow, lease?: { ownerId: string; tenantId: string }): PaymentDTO {
  return {
    id: p.id,
    invoiceId: p.invoiceId,
    leaseId: p.leaseId,
    channel: p.channel,
    method: p.method,
    status: p.status,
    amountPaise: p.amountPaise,
    feePaise: p.feePaise,
    convenienceFeePaise: p.convenienceFeePaise,
    transferFeePaise: p.transferFeePaise,
    gateway: p.gateway,
    gatewayPaymentId: p.gatewayPaymentId,
    reference: p.reference,
    hasProof: Boolean(p.proofKey),
    recordedBy: !p.recordedById || !lease ? null : p.recordedById === lease.ownerId ? "OWNER" : "TENANT",
    paidAt: iso(p.paidAt),
    confirmedAt: iso(p.confirmedAt),
    failureReason: p.failureReason,
    rejectReason: p.rejectReason,
    refundedAt: iso(p.refundedAt),
    transferStatus: p.transferStatus,
    settledAt: iso(p.settledAt),
    createdAt: p.createdAt.toISOString(),
  };
}

/** Successful payments that count toward the invoice. */
export const COUNTED = ["CAPTURED", "CONFIRMED"] as const;

export function invoiceDto(i: InvoiceRow, today = istToday()): InvoiceDTO {
  const open = i.status === "ISSUED" || i.status === "PARTLY_PAID";
  const daysLate = open ? Math.max(0, daysBetween(i.dueDate, today)) : 0;
  const lastPaid = i.payments
    .filter((p) => (COUNTED as readonly string[]).includes(p.status) && p.paidAt)
    .map((p) => p.paidAt!)
    .sort((a, b) => b.getTime() - a.getTime())[0];
  // On time = fully paid by the end of the due date (India time).
  const paidOnTime = !i.backdated && i.status === "PAID" && lastPaid ? daysBetween(i.dueDate, istToday(lastPaid)) <= 0 : null;
  return {
    id: i.id,
    number: invoiceNo(i.seq),
    leaseId: i.leaseId,
    kind: i.kind,
    periodStart: ymd(i.periodStart),
    periodEnd: ymd(i.periodEnd),
    dueDate: ymd(i.dueDate),
    rentPaise: i.rentPaise,
    maintenancePaise: i.maintenancePaise,
    depositPaise: i.depositPaise,
    creditPaise: i.creditPaise,
    lateFeePaise: i.lateFeePaise,
    utilitiesPaise: i.utilitiesPaise,
    utilities: i.utilityCharges.map((c) => utilityDto(c, i)),
    lateFeeCapPaise: i.kind === "RENT" ? lateFeeCapFor(i.lease, i.rentPaise) : null,
    totalPaise: i.totalPaise,
    paidPaise: i.paidPaise,
    outstandingPaise: i.status === "VOID" ? 0 : Math.max(0, i.totalPaise - i.paidPaise),
    pendingPaise: i.payments.filter((p) => p.status === "PENDING_CONFIRMATION").reduce((s, p) => s + p.amountPaise, 0),
    status: i.status,
    displayStatus: open && daysLate > 0 ? "OVERDUE" : i.status,
    daysLate,
    billedDays: i.billedDays,
    monthDays: i.monthDays,
    issuedAt: i.issuedAt.toISOString(),
    paidAt: iso(i.paidAt),
    paidOnTime,
    backdated: i.backdated,
    voidReason: i.voidReason,
    property: i.lease.property,
    tenant: i.lease.tenant,
    owner: { id: i.lease.owner.id, name: i.lease.owner.name },
    payments: i.payments.map((p) => paymentDto(p, i.lease)),
    onlinePayable: open && config.PAYMENT_GATEWAY !== "none" && i.lease.owner.payoutAccount?.status === "ACTIVE" && i.totalPaise - i.paidPaise > 0,
    upi: open && i.lease.owner.rentUpiId && i.totalPaise - i.paidPaise > 0 ? { payeeId: i.lease.owner.rentUpiId, payeeName: i.lease.owner.name } : null,
  };
}
