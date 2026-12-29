/**
 * Phase 2 contracts: invoices, payments, ledger. Keep enums in sync with prisma/schema.prisma.
 */
import { z } from "zod";
import type { LateFeeCapType } from "./enums";
import { formatINR } from "./money";

export const INVOICE_KINDS = ["RENT", "DEPOSIT"] as const;
export type InvoiceKind = (typeof INVOICE_KINDS)[number];

export const INVOICE_STATUSES = ["ISSUED", "PARTLY_PAID", "PAID", "VOID"] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];
/** What the apps show. OVERDUE = ISSUED or PARTLY_PAID past the due date (computed by the server). */
export type InvoiceDisplayStatus = InvoiceStatus | "OVERDUE";
export const INVOICE_FILTERS = ["ALL", "OPEN", "OVERDUE", "PAID", "VOID"] as const;
export type InvoiceFilter = (typeof INVOICE_FILTERS)[number];

export const PAYMENT_CHANNELS = ["ONLINE", "OFFLINE"] as const;
export type PaymentChannel = (typeof PAYMENT_CHANNELS)[number];
export const PAYMENT_METHODS = ["UPI", "CARD", "NETBANKING", "WALLET", "BANK_TRANSFER", "CASH", "CHEQUE", "OTHER"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
/** Methods someone can record for a payment made outside the app. */
export const OFFLINE_METHODS = ["UPI", "BANK_TRANSFER", "CASH", "CHEQUE", "OTHER"] as const;
export const PAYMENT_STATUSES = ["CREATED", "CAPTURED", "FAILED", "REFUNDED", "PENDING_CONFIRMATION", "CONFIRMED", "REJECTED"] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const TRANSFER_STATUSES = ["PENDING", "PROCESSED", "FAILED", "REVERSED"] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];
export const PAYOUT_ACCOUNT_STATUSES = ["PENDING", "ACTIVE", "SUSPENDED"] as const;
export type PayoutAccountStatus = (typeof PAYOUT_ACCOUNT_STATUSES)[number];

export const LEDGER_ACCOUNTS = ["TENANT_RECEIVABLE", "OWNER_RENT", "DEPOSIT_HELD", "OWNER_RECEIVED", "GATEWAY_CLEARING", "GATEWAY_FEES", "CONVENIENCE_FEES", "REPAIR_CREDIT", "OWNER_DEDUCTIONS"] as const;
export type LedgerAccount = (typeof LEDGER_ACCOUNTS)[number];

/** Utility bills an owner can pass on to the tenant on a rent invoice. Keep in sync with prisma UtilityKind. */
export const UTILITY_KINDS = ["ELECTRICITY", "WATER", "SOCIETY", "GAS", "OTHER"] as const;
export type UtilityKind = (typeof UTILITY_KINDS)[number];
export const UTILITY_LABELS: Record<UtilityKind, string> = {
  ELECTRICITY: "Electricity",
  WATER: "Water",
  SOCIETY: "Society charges",
  GAS: "Gas",
  OTHER: "Other bill",
};
/** "Electricity" or "Electricity · 1 to 30 Nov, 212 units". */
export const utilityLabel = (c: { kind: UtilityKind; note: string | null }) => (c.note ? `${UTILITY_LABELS[c.kind]} · ${c.note}` : UTILITY_LABELS[c.kind]);

export const BILLING_LABELS: Record<string, string> = {
  ISSUED: "Due",
  PARTLY_PAID: "Partly paid",
  PAID: "Paid",
  VOID: "Void",
  OVERDUE: "Overdue",
  RENT: "Rent",
  DEPOSIT: "Security deposit",
  ONLINE: "Online",
  OFFLINE: "Paid to owner",
  UPI: "UPI",
  CARD: "Card",
  NETBANKING: "Net banking",
  WALLET: "Wallet",
  BANK_TRANSFER: "Bank transfer",
  CASH: "Cash",
  CHEQUE: "Cheque",
  OTHER: "Other",
  CREATED: "Started",
  CAPTURED: "Captured",
  FAILED: "Failed",
  REFUNDED: "Refunded",
  PENDING_CONFIRMATION: "Waiting for owner",
  CONFIRMED: "Confirmed",
  REJECTED: "Rejected",
  TENANT_RECEIVABLE: "Tenant receivables",
  OWNER_RENT: "Rent billed for owners",
  DEPOSIT_HELD: "Deposits billed",
  OWNER_RECEIVED: "Received by owners",
  GATEWAY_CLEARING: "Gateway clearing",
  GATEWAY_FEES: "Gateway fees",
  CONVENIENCE_FEES: "Convenience fees",
  INVOICE_ISSUED: "Invoice",
  LATE_FEE: "Late fee",
  INVOICE_VOID: "Invoice voided",
  PAYMENT_OFFLINE: "Payment to owner",
  PAYMENT_ONLINE: "Online payment",
  GATEWAY_FEE: "Gateway fee",
  SETTLEMENT: "Settled to owner",
  SETTLEMENT_REVERSAL: "Pulled back from owner",
  PENDING: "Pending",
  PROCESSED: "Settled",
  REVERSED: "Reversed",
  SUSPENDED: "Suspended",
  REFUND: "Refund",
  REPAIR_CREDIT: "Repair credits owed to tenants",
  OWNER_DEDUCTIONS: "Deposit deductions kept by owners",
  REPAIR_CREDIT_GRANTED: "Repair credit granted",
  REPAIR_CREDIT_APPLIED: "Repair credit",
  REPAIR_CREDIT_RESTORED: "Repair credit restored",
  DEPOSIT_DEDUCTION: "Deposit deduction",
  DEPOSIT_CREDIT_SETTLED: "Repair credit returned with deposit",
  DEPOSIT_REFUND: "Deposit refunded",
  DEPOSIT_TO_RENT: "Rent paid from deposit",
  UTILITY_CHARGE: "Utility bill",
  UTILITY_REMOVED: "Utility bill removed",
};
export const billingLabel = (v: string) => BILLING_LABELS[v] ?? v;

/** Human invoice number. */
export const invoiceNo = (seq: number) => `INV-${String(seq).padStart(6, "0")}`;

// ---------- Inputs ----------
const day = z.coerce.date();

export const invoiceListQuerySchema = z.object({
  leaseId: z.string().min(1).max(40).optional(),
  filter: z.enum(INVOICE_FILTERS).default("ALL"),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});
export type InvoiceListQuery = z.infer<typeof invoiceListQuerySchema>;

/** Tenant reports, or owner records, a payment made outside the app. */
export const offlinePaymentSchema = z.object({
  amountPaise: z.number().int().positive().max(2_147_483_647),
  method: z.enum(OFFLINE_METHODS),
  reference: z.string().trim().max(80).optional().transform((v) => v || undefined),
  paidOn: day,
  /** Storage key from POST /invoices/:id/proof-upload-url. Tenants must attach one for UPI, bank transfer and cheque. */
  proofKey: z.string().trim().max(200).optional(),
});
/** Methods where a tenant's report needs a proof file (cash and other may not have one). */
export const PROOF_REQUIRED_METHODS = ["UPI", "BANK_TRANSFER", "CHEQUE"] as const;
export const proofUploadRequestSchema = z.object({
  contentType: z.enum(["image/jpeg", "image/png", "image/webp", "application/pdf"]),
  sizeBytes: z.number().int().positive().max(5 * 1024 * 1024, "Max 5 MB per proof"),
});
export type OfflinePaymentInput = z.infer<typeof offlinePaymentSchema>;

/** UPI IDs (VPAs) look like name@bank: letters, digits, dot, hyphen, underscore before the @. */
export const UPI_ID_RE = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9]{1,63}$/;
/** Owner: the UPI ID tenants pay rent to. null removes it. */
export const rentUpiInputSchema = z.object({
  upiId: z.union([z.string().trim().toLowerCase().regex(UPI_ID_RE, "UPI IDs look like name@okhdfcbank"), z.null()]),
});
export type RentUpiInput = z.infer<typeof rentUpiInputSchema>;
/** A UTR (UPI transaction reference) is 12 digits. */
export const UTR_RE = /^[0-9]{12}$/;

export const rejectPaymentSchema = z.object({ reason: z.string().trim().min(3).max(300) });
export const voidInvoiceSchema = z.object({ reason: z.string().trim().min(3).max(300) });

/**
 * Owner adds a utility bill. invoiceId = an open rent invoice of this lease that isn't past its due date;
 * leave it out (or null) to add the bill to the next rent invoice when it is issued.
 */
export const utilityChargeInputSchema = z
  .object({
    leaseId: z.string().min(1).max(40),
    invoiceId: z.string().min(1).max(40).nullish().transform((v) => v ?? null),
    kind: z.enum(UTILITY_KINDS),
    amountPaise: z.number().int().positive().max(10_000_000_00, "That's more than ₹1 crore"),
    note: z.string().trim().max(120).optional().nullable().transform((v) => v || null),
  })
  .refine((v) => v.kind !== "OTHER" || v.note, { message: "Say what the bill is for", path: ["note"] });
export type UtilityChargeInput = z.input<typeof utilityChargeInputSchema>;
export const utilityChargeListQuerySchema = z.object({ leaseId: z.string().min(1).max(40) });

/** Sent by the browser after Razorpay Checkout succeeds. */
export const verifyCheckoutSchema = z.object({
  razorpay_order_id: z.string().min(1).max(64),
  razorpay_payment_id: z.string().min(1).max(64),
  razorpay_signature: z.string().min(1).max(256),
});
export type VerifyCheckoutInput = z.infer<typeof verifyCheckoutSchema>;

/** Mock gateway only (development and tests): finish a checkout without a real gateway. */
export const mockCompleteSchema = z.object({
  outcome: z.enum(["success", "failure"]).default("success"),
  method: z.enum(["UPI", "CARD", "NETBANKING", "WALLET"]).default("UPI"),
});

export const adminPaymentsQuerySchema = z.object({
  status: z.enum(PAYMENT_STATUSES).optional(),
  channel: z.enum(PAYMENT_CHANNELS).optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export type AdminPaymentsQuery = z.infer<typeof adminPaymentsQuerySchema>;

export const adminLedgerQuerySchema = z.object({
  leaseId: z.string().min(1).max(40).optional(),
  account: z.enum(LEDGER_ACCOUNTS).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export type AdminLedgerQuery = z.infer<typeof adminLedgerQuerySchema>;

/** Owner: where online rent should be settled. The full account number is checked, then only the last 4 digits are kept. */
export const payoutAccountInputSchema = z
  .object({
    beneficiaryName: z.string().trim().min(2).max(120),
    accountNumber: z.string().trim().regex(/^[0-9]{9,18}$/, "Account numbers are 9 to 18 digits"),
    confirmAccountNumber: z.string().trim(),
    ifsc: z.string().trim().toUpperCase().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, "IFSC looks like HDFC0001234"),
  })
  .refine((v) => v.accountNumber === v.confirmAccountNumber, { message: "Account numbers don't match", path: ["confirmAccountNumber"] });
export type PayoutAccountInput = z.infer<typeof payoutAccountInputSchema>;

/** Admin (finance): link the Razorpay linked account created for this owner, or suspend/reactivate it. */
export const adminPayoutAccountSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("activate"), linkedAccountId: z.string().trim().regex(/^acc_[A-Za-z0-9]{6,30}$/, "Razorpay linked account ids look like acc_XXXXXXXXXXXXXX") }),
  z.object({ action: z.literal("suspend"), reason: z.string().trim().min(3).max(300) }),
]);
export type AdminPayoutAccountInput = z.infer<typeof adminPayoutAccountSchema>;

export const adminRefundSchema = z.object({ reason: z.string().trim().min(3).max(300) });

// ---------- DTOs ----------
export interface PaymentDTO {
  id: string;
  invoiceId: string;
  leaseId: string;
  channel: PaymentChannel;
  method: PaymentMethod | null;
  status: PaymentStatus;
  amountPaise: number;
  feePaise: number;
  /** Online only: convenience fee the tenant paid on top of amountPaise. */
  convenienceFeePaise: number;
  /** Online only: Route transfer fee. */
  transferFeePaise: number;
  gateway: string | null;
  gatewayPaymentId: string | null;
  reference: string | null;
  /** A proof file is attached (GET /payments/:id/proof for a short-lived link). */
  hasProof: boolean;
  recordedBy: "TENANT" | "OWNER" | null;
  paidAt: string | null;
  confirmedAt: string | null;
  failureReason: string | null;
  rejectReason: string | null;
  refundedAt: string | null;
  transferStatus: TransferStatus | null;
  settledAt: string | null;
  createdAt: string;
}

export interface PayoutAccountDTO {
  status: PayoutAccountStatus;
  beneficiaryName: string;
  bankAccountLast4: string;
  ifsc: string;
  linkedAccountId: string | null;
  activatedAt: string | null;
  suspendedReason: string | null;
  createdAt: string;
}

export interface InvoiceDTO {
  id: string;
  number: string;
  leaseId: string;
  kind: InvoiceKind;
  periodStart: string;
  periodEnd: string;
  dueDate: string;
  rentPaise: number;
  maintenancePaise: number;
  depositPaise: number;
  creditPaise: number;
  lateFeePaise: number;
  /** Utility bills (electricity, water, society...) the owner added to this invoice; listed in `utilities`. */
  utilitiesPaise: number;
  utilities: UtilityChargeDTO[];
  /** Most late fee this invoice can carry under the lease's cap; null when the lease has no cap (RENT invoices only). */
  lateFeeCapPaise: number | null;
  totalPaise: number;
  paidPaise: number;
  /** totalPaise - paidPaise, never below 0. */
  outstandingPaise: number;
  /** Paise awaiting the owner's confirmation (tenant-reported offline payments). */
  pendingPaise: number;
  status: InvoiceStatus;
  displayStatus: InvoiceDisplayStatus;
  /** Days past the due date (0 if not late). */
  daysLate: number;
  billedDays: number;
  monthDays: number;
  issuedAt: string;
  paidAt: string | null;
  /** Paid on or before the due date (what HomeTrust will count). Null while unpaid, and for backdated invoices. */
  paidOnTime: boolean | null;
  /** Rent that fell due before the tenant accepted a backdated lease: due on the acceptance day, no late fees, not scored. */
  backdated: boolean;
  voidReason: string | null;
  property: { id: string; title: string; locality: string; city: string };
  tenant: { id: string; name: string };
  owner: { id: string; name: string };
  payments: PaymentDTO[];
  /** Whether the tenant can pay this invoice online now (owner has an active payout account and something is outstanding). */
  onlinePayable: boolean;
  /** Set when the owner takes rent by UPI and something is outstanding: what the tenant's UPI app needs. */
  upi: { payeeId: string; payeeName: string } | null;
}

export interface UtilityChargeDTO {
  id: string;
  leaseId: string;
  /** null = waiting for the next rent invoice. */
  invoiceId: string | null;
  invoiceNumber: string | null;
  kind: UtilityKind;
  note: string | null;
  /** utilityLabel(): "Electricity · 1 to 30 Nov". */
  label: string;
  amountPaise: number;
  createdAt: string;
  /** Owner can still remove it: waiting, or on an unpaid-enough open invoice. */
  removable: boolean;
}

export interface UtilityChargeListDTO {
  items: UtilityChargeDTO[];
  /** Bills waiting for the next rent invoice. */
  pendingPaise: number;
}

export interface RentUpiDTO {
  upiId: string | null;
}

export interface InvoiceListDTO {
  items: InvoiceDTO[];
  total: number;
  page: number;
  pageSize: number;
  counts: Record<InvoiceFilter, number>;
}

export interface StatementLineDTO {
  id: string;
  date: string;
  kind: string;
  memo: string;
  invoiceId: string | null;
  paymentId: string | null;
  /** Positive = tenant owes more (invoice, late fee); negative = paid or reduced. */
  amountPaise: number;
  balancePaise: number;
}
export interface LeaseStatementDTO {
  leaseId: string;
  balancePaise: number;
  lines: StatementLineDTO[];
}

/** Owner's rent page and dashboard. */
export interface OwnerRentSummaryDTO {
  month: string; // YYYY-MM
  billedPaise: number;
  collectedPaise: number;
  duePaise: number;
  overduePaise: number;
  overdueCount: number;
  pendingConfirmationCount: number;
  receivedThisMonthPaise: number;
  /** Last 6 months, oldest first: share of billed rent collected (0-100), null when nothing billed. */
  collection: { month: string; billedPaise: number; collectedPaise: number; pct: number | null }[];
}

/** What the tenant app needs to open a checkout. */
export interface CheckoutDTO {
  paymentId: string;
  gateway: "RAZORPAY" | "MOCK";
  orderId: string;
  /** What the tenant is charged: invoiceAmountPaise + convenienceFeePaise. */
  amountPaise: number;
  /** What goes to the invoice (and to the owner). */
  invoiceAmountPaise: number;
  /** Covers the gateway's fees, so the owner receives the full invoice amount. */
  convenienceFeePaise: number;
  currency: "INR";
  /** Razorpay key id (public). Null for the mock gateway. */
  keyId: string | null;
  invoiceNumber: string;
  description: string;
  prefill: { name: string; email: string; contact: string | null };
}

export interface AdminPaymentRowDTO extends PaymentDTO {
  invoiceNumber: string;
  payer: { id: string; name: string; email: string };
  owner: { id: string; name: string };
  property: { id: string; title: string };
}
export interface AdminPaymentListDTO {
  items: AdminPaymentRowDTO[];
  total: number;
  page: number;
  pageSize: number;
}

export interface AdminLedgerLineDTO {
  id: string;
  transactionId: string;
  kind: string;
  memo: string;
  account: LedgerAccount;
  amountPaise: number;
  leaseId: string;
  property: string;
  occurredAt: string;
}
export interface AdminLedgerListDTO {
  items: AdminLedgerLineDTO[];
  total: number;
  page: number;
  pageSize: number;
}

export interface AdminPaymentStatsDTO {
  month: string;
  /** NONE: no online checkout (tenants pay owners directly, e.g. UPI to the owner's UPI ID). */
  gateway: "RAZORPAY" | "MOCK" | "NONE";
  collectedPaise: number;
  collectedCount: number;
  onlinePaise: number;
  offlinePaise: number;
  invoicesThisMonth: number;
  paidInvoicesThisMonth: number;
  duePaise: number;
  overduePaise: number;
  overdueCount: number;
  failedThisMonth: number;
  refundedThisMonthPaise: number;
  pendingConfirmationCount: number;
  /** Balance per ledger account (debits positive). */
  accounts: { account: LedgerAccount; balancePaise: number }[];
  /** Ledger self-checks: online captures vs ledger, invoices vs ledger. Empty = all good. */
  checks: { name: string; ok: boolean; detail: string }[];
  lastBillingRunAt: string | null;
  transfersPending: number;
  transfersFailed: number;
  payoutAccountsPending: number;
}

export interface AdminPayoutAccountRowDTO extends PayoutAccountDTO {
  id: string;
  owner: { id: string; name: string; email: string };
}

export interface BillingRunResultDTO {
  asOf: string;
  invoicesCreated: number;
  lateFeesPosted: number;
  leasesEnded: number;
  staleCheckoutsExpired: number;
  /** Phase 3 daily maintenance. */
  expensesAutoApproved?: number;
  ticketsAutoConfirmed?: number;
  depositsOverdue?: number;
}

// ---------- Late fee caps (owner's choice per lease) ----------

export interface LateFeeTerms {
  lateFeePerDayPaise: number;
  lateFeeGraceDays: number;
  lateFeeCapType: LateFeeCapType;
  /** PERCENT_OF_RENT only: basis points of the invoice's rent, e.g. 1000 = 10%. */
  lateFeeCapBps: number;
  /** FIXED only: most late fee one invoice can carry. */
  lateFeeCapPaise: number;
}

/** Most late fee an invoice with this rent can carry, or null when the lease has no cap. */
export function lateFeeCapFor(t: Pick<LateFeeTerms, "lateFeeCapType" | "lateFeeCapBps" | "lateFeeCapPaise">, invoiceRentPaise: number): number | null {
  if (t.lateFeeCapType === "PERCENT_OF_RENT") return Math.floor((invoiceRentPaise * t.lateFeeCapBps) / 10_000);
  if (t.lateFeeCapType === "FIXED") return t.lateFeeCapPaise;
  return null;
}

const pctText = (bps: number) => `${(bps / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}%`;

/** The cap in words, e.g. "10% of the month's rent" or "₹1,000". Null when there is no cap. */
export function lateFeeCapText(t: Pick<LateFeeTerms, "lateFeeCapType" | "lateFeeCapBps" | "lateFeeCapPaise">, money: (paise: number) => string = formatINR): string | null {
  if (t.lateFeeCapType === "PERCENT_OF_RENT") return `${pctText(t.lateFeeCapBps)} of the month's rent`;
  if (t.lateFeeCapType === "FIXED") return money(t.lateFeeCapPaise);
  return null;
}

/** e.g. "₹100 a day after 3 days' grace, capped at 10% of the month's rent per invoice". `money` formats paise (PDFs pass their own). */
export function lateFeeTermsText(t: LateFeeTerms, money: (paise: number) => string = formatINR): string {
  if (!t.lateFeePerDayPaise) return "None";
  const cap = lateFeeCapText(t, money);
  return `${money(t.lateFeePerDayPaise)} a day after ${t.lateFeeGraceDays} days' grace, ${cap ? `capped at ${cap} per invoice` : "no cap"}`;
}
