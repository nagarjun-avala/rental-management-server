/**
 * Phase 3 contracts: tickets, vendors, tenant-paid repairs and rent credit, move-out inspections,
 * deposit settlement, disputes and in-app notifications. Keep enums in sync with prisma/schema.prisma.
 */
import { z } from "zod";

export const TICKET_CATEGORIES = ["PLUMBING", "ELECTRICAL", "APPLIANCE", "CARPENTRY", "PAINTING", "PEST", "SECURITY", "OTHER"] as const;
export type TicketCategory = (typeof TICKET_CATEGORIES)[number];
export const TICKET_URGENCIES = ["URGENT", "HIGH", "NORMAL", "LOW"] as const;
export type TicketUrgency = (typeof TICKET_URGENCIES)[number];
export const TICKET_STATUSES = ["OPEN", "ACKNOWLEDGED", "SCHEDULED", "FIXED", "CONFIRMED", "REOPENED", "CANCELLED"] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];
/** Statuses where the owner still has work to do. */
export const OPEN_TICKET_STATUSES = ["OPEN", "ACKNOWLEDGED", "SCHEDULED", "REOPENED"] as const;

export const EXPENSE_STATUSES = ["PENDING", "APPROVED", "PARTLY_APPROVED", "DISPUTED", "REJECTED", "WITHDRAWN"] as const;
export type ExpenseStatus = (typeof EXPENSE_STATUSES)[number];
export const INSPECTION_KINDS = ["MOVE_IN", "MOVE_OUT"] as const;
export type InspectionKind = (typeof INSPECTION_KINDS)[number];
export const ITEM_CONDITIONS = ["GOOD", "FAIR", "DAMAGED", "MISSING"] as const;
export type ItemCondition = (typeof ITEM_CONDITIONS)[number];
export const DEPOSIT_STATUSES = ["PROPOSED", "DISPUTED", "AGREED", "REFUNDED"] as const;
export type DepositStatus = (typeof DEPOSIT_STATUSES)[number];
/** UNPAID_RENT settles the lease's open rent invoices (oldest first) instead of being kept as an extra charge. */
export const DEDUCTION_CATEGORIES = ["UNPAID_RENT", "DAMAGE", "CLEANING", "PAINTING", "UNPAID_BILLS", "MISSING_ITEMS", "OTHER"] as const;
export type DeductionCategory = (typeof DEDUCTION_CATEGORIES)[number];

export const DISPUTE_KINDS = ["REPAIR_EXPENSE", "DEPOSIT_DEDUCTION", "TICKET", "RENT_CHARGE"] as const;
export type DisputeKind = (typeof DISPUTE_KINDS)[number];
export const DISPUTE_STATUSES = ["OPEN", "UNDER_REVIEW", "RESOLVED", "WITHDRAWN"] as const;
export type DisputeStatus = (typeof DISPUTE_STATUSES)[number];
export const DISPUTE_OUTCOMES = ["OWNER", "TENANT", "SPLIT"] as const;
export type DisputeOutcome = (typeof DISPUTE_OUTCOMES)[number];

/**
 * Ticket SLA (decision D3.x proposal): hours to acknowledge and to resolve, calendar time.
 * URGENT and NORMAL acknowledge times come from the lease's response promise (ackHoursUrgent / ackHoursNormal).
 */
export const TICKET_SLA: Record<TicketUrgency, { ackHours: number; resolveHours: number; examples: string }> = {
  URGENT: { ackHours: 4, resolveHours: 48, examples: "No water, no power, gas smell, lock broken, flooding" },
  HIGH: { ackHours: 24, resolveHours: 5 * 24, examples: "Geyser, fridge supplied by the owner, AC in summer" },
  NORMAL: { ackHours: 48, resolveHours: 14 * 24, examples: "Leaking tap, loose fittings" },
  LOW: { ackHours: 72, resolveHours: 30 * 24, examples: "Cosmetic" },
};
/** Days the owner has to review a tenant-paid repair before it's approved automatically (D3.2). */
export const EXPENSE_REVIEW_DAYS = 7;
/** Days after "fixed" the tenant can reopen; after that the ticket confirms itself. */
export const TICKET_CONFIRM_DAYS = 7;
export const MAX_TICKET_PHOTOS = 6;
export const MAX_INSPECTION_PHOTOS = 6;

/**
 * Largest repair credit one rent invoice can carry: capBps of one month's rent, rounded down to the rupee.
 * D3.1 (2026-12-08): capBps is the platform setting (admins, default 30%) or the property's override (owner); the rest carries forward.
 */
export const creditCapPaise = (monthlyRentPaise: number, capBps: number) => Math.floor((monthlyRentPaise * capBps) / 10_000 / 100) * 100;

export const ticketNo = (seq: number) => `TKT-${String(seq).padStart(6, "0")}`;
export const expenseNo = (seq: number) => `EXP-${String(seq).padStart(6, "0")}`;
export const disputeNo = (seq: number) => `DSP-${String(seq).padStart(6, "0")}`;

export const MAINTENANCE_LABELS: Record<string, string> = {
  PLUMBING: "Plumbing",
  ELECTRICAL: "Electrical",
  APPLIANCE: "Appliance",
  CARPENTRY: "Carpentry",
  PAINTING: "Painting",
  PEST: "Pest control",
  SECURITY: "Locks and security",
  OTHER: "Other",
  URGENT: "Urgent",
  HIGH: "High",
  NORMAL: "Normal",
  LOW: "Low",
  OPEN: "New",
  ACKNOWLEDGED: "Acknowledged",
  SCHEDULED: "Visit scheduled",
  FIXED: "Fixed",
  CONFIRMED: "Closed",
  REOPENED: "Reopened",
  CANCELLED: "Cancelled",
  PENDING: "Waiting for owner",
  APPROVED: "Approved",
  PARTLY_APPROVED: "Partly approved",
  DISPUTED: "Disputed",
  REJECTED: "Rejected",
  WITHDRAWN: "Withdrawn",
  MOVE_IN: "Move-in",
  MOVE_OUT: "Move-out",
  GOOD: "Good",
  FAIR: "Fair, normal wear",
  DAMAGED: "Damaged",
  MISSING: "Missing",
  PROPOSED: "Waiting for tenant",
  AGREED: "Agreed",
  REFUNDED: "Refunded",
  DAMAGE: "Damage",
  CLEANING: "Cleaning",
  UNPAID_RENT: "Unpaid rent",
  UNPAID_BILLS: "Unpaid utility bills",
  MISSING_ITEMS: "Missing items",
  REPAIR_EXPENSE: "Repair bill",
  DEPOSIT_DEDUCTION: "Deposit deduction",
  TICKET: "Ticket",
  RENT_CHARGE: "Rent or late fee",
  UNDER_REVIEW: "Under review",
  RESOLVED: "Resolved",
  OWNER: "Upheld owner",
  TENANT: "Upheld tenant",
  SPLIT: "Split",
  COMMENT: "Comment",
  RAISED: "Raised",
  SLA_BREACHED: "Response time missed",
  REPAIR_CREDIT: "Repair credits owed to tenants",
  OWNER_DEDUCTIONS: "Deposit deductions kept by owners",
  REPAIR_CREDIT_GRANTED: "Repair credit granted",
  REPAIR_CREDIT_APPLIED: "Repair credit",
  REPAIR_CREDIT_RESTORED: "Repair credit restored",
  DEPOSIT_DEDUCTION_POSTED: "Deposit deduction",
  DEPOSIT_CREDIT_SETTLED: "Repair credit returned with deposit",
  DEPOSIT_REFUND: "Deposit refunded",
  DEPOSIT_TO_RENT: "Rent paid from deposit",
};
export const maintenanceLabel = (v: string) => MAINTENANCE_LABELS[v] ?? v;

// ---------- Inputs ----------
const id = z.string().min(1).max(40);
const money = z.number().int().positive().max(2_147_483_647);
const note = (min = 0, max = 1000) => z.string().trim().min(min).max(max);

export const ticketInputSchema = z.object({
  leaseId: id,
  category: z.enum(TICKET_CATEGORIES),
  urgency: z.enum(TICKET_URGENCIES),
  title: note(3, 120),
  description: note(0, 2000).default(""),
});
export type TicketInput = z.infer<typeof ticketInputSchema>;

export const ticketListQuerySchema = z.object({
  leaseId: id.optional(),
  propertyId: id.optional(),
  status: z.enum(TICKET_STATUSES).optional(),
  open: z.enum(["true", "false"]).optional(),
});

export const ticketCommentSchema = z.object({ body: note(1, 2000) });
export const ticketScheduleSchema = z.object({ vendorId: id.nullable().optional(), scheduledAt: z.coerce.date() });
export const ticketFixedSchema = z.object({ note: note(0, 1000).default("") });
export const ticketReasonSchema = z.object({ reason: note(3, 500) });

export const vendorInputSchema = z.object({
  name: note(2, 120),
  trade: note(2, 60),
  phone: z.string().trim().max(20).optional().transform((v) => v || undefined),
  notes: note(0, 1000).default(""),
});
export const vendorUpdateSchema = vendorInputSchema.partial().extend({ archived: z.boolean().optional() });

export const billUploadRequestSchema = z.object({
  leaseId: id,
  contentType: z.enum(["image/jpeg", "image/png", "image/webp", "application/pdf"]),
  sizeBytes: z.number().int().positive().max(10 * 1024 * 1024, "Max 10 MB per bill"),
});

export const expenseInputSchema = z.object({
  leaseId: id,
  ticketId: id.optional(),
  description: note(3, 300),
  vendorName: note(0, 120).default(""),
  paidOn: z.coerce.date(),
  amountPaise: money,
  billKey: z.string().min(1).max(300),
});
export type ExpenseInput = z.infer<typeof expenseInputSchema>;

export const expenseListQuerySchema = z.object({ leaseId: id.optional(), status: z.enum(EXPENSE_STATUSES).optional() });

export const expenseReviewSchema = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("approve"), note: note(0, 500).default("") }),
  z.object({ decision: z.literal("partly"), amountPaise: money, note: note(3, 500) }),
  z.object({ decision: z.literal("dispute"), note: note(10, 2000) }),
  z.object({ decision: z.literal("reject"), note: note(3, 500) }),
]);
export type ExpenseReviewInput = z.infer<typeof expenseReviewSchema>;

export const inspectionItemSchema = z.object({
  room: note(1, 60),
  item: note(1, 80),
  condition: z.enum(ITEM_CONDITIONS),
  note: note(0, 500).default(""),
  photoKeys: z.array(z.string().min(1).max(300)).max(MAX_INSPECTION_PHOTOS).default([]),
});
export type InspectionItem = z.infer<typeof inspectionItemSchema>;
export const inspectionInputSchema = z.object({ items: z.array(inspectionItemSchema).max(120) });
export const inspectionPhotoRequestSchema = z.object({
  contentType: z.enum(["image/jpeg", "image/png", "image/webp"]),
  sizeBytes: z.number().int().positive().max(10 * 1024 * 1024, "Max 10 MB per photo"),
});

export const depositDeductionSchema = z.object({
  category: z.enum(DEDUCTION_CATEGORIES),
  label: note(2, 120),
  amountPaise: money,
  note: note(0, 500).default(""),
});
export type DepositDeduction = z.infer<typeof depositDeductionSchema>;
export const depositProposeSchema = z.object({ deductions: z.array(depositDeductionSchema).max(20) });
export const depositRefundedSchema = z.object({
  method: z.enum(["UPI", "BANK_TRANSFER", "CASH", "CHEQUE", "OTHER"]),
  reference: z.string().trim().max(80).optional().transform((v) => v || undefined),
});

export const disputeInputSchema = z.object({
  kind: z.enum(DISPUTE_KINDS),
  /** The expense, deposit settlement, ticket or invoice id. */
  subjectId: id,
  statement: note(10, 2000),
});
export type DisputeInput = z.infer<typeof disputeInputSchema>;
export const disputeEventSchema = z.object({ body: note(1, 2000) });

export const adminDisputesQuerySchema = z.object({
  status: z.enum(DISPUTE_STATUSES).optional(),
  kind: z.enum(DISPUTE_KINDS).optional(),
  /** "me", "none", or an admin id. */
  assignee: z.string().max(40).optional(),
  open: z.enum(["true", "false"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export const adminDisputeAssignSchema = z.object({ adminId: id.nullable() });
export const adminDisputeResolveSchema = z
  .object({
    outcome: z.enum(DISPUTE_OUTCOMES),
    /** SPLIT only: repair disputes = credit the tenant gets in total; deposit disputes = deductions the owner keeps. */
    amountPaise: z.number().int().nonnegative().max(2_147_483_647).optional(),
    note: note(10, 2000),
  })
  .refine((v) => v.outcome !== "SPLIT" || v.amountPaise !== undefined, { message: "Enter the split amount", path: ["amountPaise"] });
export type AdminDisputeResolveInput = z.infer<typeof adminDisputeResolveSchema>;
export const adminTicketsQuerySchema = z.object({ breached: z.enum(["true", "false"]).optional(), userId: id.optional() });

export const notificationsReadSchema = z.object({ ids: z.array(id).max(100).optional(), all: z.boolean().optional() });

// ---------- DTOs ----------
export interface PartyDTO {
  id: string;
  name: string;
}

export interface TicketEventDTO {
  id: string;
  kind: string;
  body: string;
  actor: PartyDTO | null;
  createdAt: string;
}

export interface VendorDTO {
  id: string;
  name: string;
  trade: string;
  phone: string | null;
  notes: string;
  archived: boolean;
  openJobs: number;
  createdAt: string;
}

export interface TicketDTO {
  id: string;
  number: string;
  leaseId: string;
  category: TicketCategory;
  urgency: TicketUrgency;
  title: string;
  description: string;
  status: TicketStatus;
  vendor: { id: string; name: string; trade: string; phone: string | null } | null;
  scheduledAt: string | null;
  ackDueAt: string;
  resolveDueAt: string;
  acknowledgedAt: string | null;
  fixedAt: string | null;
  confirmedAt: string | null;
  autoConfirmed: boolean;
  reopenedCount: number;
  cancelledAt: string | null;
  cancelReason: string | null;
  ackBreached: boolean;
  resolveBreached: boolean;
  /** Last day the tenant can reopen a FIXED ticket. */
  reopenUntil: string | null;
  property: { id: string; title: string; locality: string; city: string };
  tenant: PartyDTO;
  owner: PartyDTO;
  photos: { id: string; url: string }[];
  events: TicketEventDTO[];
  /** Repair bills the tenant linked to this ticket. */
  expenseIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ExpenseDTO {
  id: string;
  number: string;
  leaseId: string;
  ticketId: string | null;
  ticketNumber: string | null;
  description: string;
  vendorName: string;
  paidOn: string;
  amountPaise: number;
  approvedPaise: number;
  billUrl: string;
  billContentType: string;
  status: ExpenseStatus;
  reviewDueAt: string;
  reviewedAt: string | null;
  reviewNote: string | null;
  autoApproved: boolean;
  /** Urgent repair without a linked ticket: shown to the owner as a warning (D3.3). */
  noTicketWarning: boolean;
  disputeId: string | null;
  property: { id: string; title: string };
  tenant: PartyDTO;
  createdAt: string;
}

export interface CreditLineDTO {
  id: string;
  memo: string;
  amountPaise: number;
  appliedPaise: number;
  settledPaise: number;
  remainingPaise: number;
  expenseId: string | null;
  createdAt: string;
  invoices: { invoiceId: string; number: string; amountPaise: number; periodStart: string }[];
}

export interface LeaseCreditDTO {
  leaseId: string;
  capBps: number;
  /** PLATFORM = the admins' default; PROPERTY = the owner's override for this property. */
  capSource: "PLATFORM" | "PROPERTY";
  /** Most credit one rent invoice can take. */
  capPaise: number;
  grantedPaise: number;
  appliedPaise: number;
  settledPaise: number;
  remainingPaise: number;
  /** What the next rent invoice will be reduced by (capped). */
  nextInvoiceCreditPaise: number;
  pendingClaimsPaise: number;
  credits: CreditLineDTO[];
}

export interface InspectionItemDTO {
  room: string;
  item: string;
  condition: ItemCondition;
  note: string;
  photoKeys: string[];
  photos: { key: string; url: string }[];
}
export interface InspectionDTO {
  leaseId: string;
  kind: InspectionKind;
  exists: boolean;
  items: InspectionItemDTO[];
  ownerSignedAt: string | null;
  tenantSignedAt: string | null;
  updatedAt: string | null;
}

export interface DepositSettlementDTO {
  /** Settlement id (the subject of a deposit dispute); null until the owner proposes. */
  id: string | null;
  leaseId: string;
  exists: boolean;
  status: DepositStatus | null;
  /** Deposit the tenant paid. */
  depositPaise: number;
  /** Deposit billed but still unpaid (not refundable). */
  depositUnpaidPaise: number;
  deductions: DepositDeduction[];
  deductionsPaise: number;
  /** Rent still owed on the lease's open rent invoices (less payments awaiting confirmation): the most "Unpaid rent" deductions can be. */
  unpaidRentPaise: number;
  /** Of the agreed deductions, the part that paid open rent invoices (0 until agreed). */
  rentSettledPaise: number;
  creditsPaise: number;
  refundPaise: number;
  proposedAt: string | null;
  agreedAt: string | null;
  agreedBy: "TENANT" | "ADMIN" | null;
  refundedAt: string | null;
  refundMethod: string | null;
  refundReference: string | null;
  dueBy: string | null;
  overdue: boolean;
  disputeId: string | null;
  /** Whether the owner can propose now (lease in notice or ended). */
  canPropose: boolean;
}

export interface DisputeEventDTO {
  id: string;
  actorType: "USER" | "ADMIN" | "SYSTEM";
  actorName: string;
  body: string;
  attachments: { key: string; url: string }[];
  createdAt: string;
}

export interface DisputeDTO {
  id: string;
  number: string;
  kind: DisputeKind;
  status: DisputeStatus;
  leaseId: string;
  subjectId: string;
  subjectLabel: string;
  amountPaise: number | null;
  statement: string;
  raisedBy: PartyDTO & { role: "OWNER" | "TENANT" };
  against: PartyDTO & { role: "OWNER" | "TENANT" };
  property: { id: string; title: string };
  assignedAdmin: PartyDTO | null;
  outcome: DisputeOutcome | null;
  outcomeAmountPaise: number | null;
  outcomeNote: string | null;
  resolvedAt: string | null;
  createdAt: string;
  events: DisputeEventDTO[];
}

export interface AdminDisputeListDTO {
  items: Omit<DisputeDTO, "events">[];
  total: number;
  page: number;
  pageSize: number;
  counts: { open: number; unassigned: number; mine: number; resolvedLast30Days: number; moneyInDisputePaise: number };
  admins: PartyDTO[];
}

/** Admin dispute detail: the dispute plus the evidence for its subject. */
export interface AdminDisputeDetailDTO extends DisputeDTO {
  expense: ExpenseDTO | null;
  ticket: TicketDTO | null;
  deposit: DepositSettlementDTO | null;
  lease: { id: string; rentPaise: number; depositPaise: number; repairCreditCapBps: number; startDate: string; endDate: string; status: string };
}

export interface AdminTicketRowDTO {
  id: string;
  number: string;
  title: string;
  urgency: TicketUrgency;
  status: TicketStatus;
  property: string;
  owner: PartyDTO;
  tenant: PartyDTO;
  ackDueAt: string;
  resolveDueAt: string;
  ackBreached: boolean;
  resolveBreached: boolean;
  createdAt: string;
}

export interface NotificationDTO {
  id: string;
  type: string;
  title: string;
  body: string;
  link: string | null;
  readAt: string | null;
  createdAt: string;
}
export interface NotificationListDTO {
  items: NotificationDTO[];
  unread: number;
}

/** Owner dashboard and board header. */
export interface MaintenanceSummaryDTO {
  openTickets: number;
  urgentOpen: number;
  breached: number;
  expensesAwaitingReview: number;
  /** Median hours to first acknowledgement over the last 90 days, null if none. */
  medianAckHours: number | null;
}

// ---------- Repair credit cap settings ----------
const capBps = z.number().int().min(0).max(10_000);
/** Admin: the platform default. */
export const platformSettingsSchema = z.object({ repairCreditCapBps: capBps });
export interface PlatformSettingsDTO {
  repairCreditCapBps: number;
  updatedAt: string | null;
  updatedBy: { id: string; name: string } | null;
  /** How many properties override the default. */
  propertyOverrides: number;
}
/** Owner: override for one property, or null to use the platform default. */
export const propertyCapSchema = z.object({ repairCreditCapBps: capBps.nullable() });
export interface PropertyCapDTO {
  propertyId: string;
  overrideBps: number | null;
  platformBps: number;
  effectiveBps: number;
}
