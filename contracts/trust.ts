/**
 * Phase 5 contracts: two-way reviews, KYC and verification, references, receipts and reports.
 * Keep enums in sync with prisma/schema.prisma.
 */
import { z } from "zod";
import type { Role } from "./enums";

const iso = z.iso.date();

// ============================================================================================
// Reviews
// ============================================================================================
export const REVIEW_KINDS = ["TENANCY", "TICKET"] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];
/** Days both sides have to rate after a lease ends / after a ticket is confirmed. */
export const REVIEW_WINDOW_DAYS = { TENANCY: 30, TICKET: 14 } as const;
/** TICKET ratings count at half the weight of a whole tenancy. */
export const TICKET_REVIEW_WEIGHT = 0.5;

export interface ReviewQuestion {
  key: string;
  label: string;
}
/** Category questions, by who is rating (raterRole) and kind. */
export const REVIEW_QUESTIONS: Record<ReviewKind, Record<Role, ReviewQuestion[]>> = {
  TENANCY: {
    TENANT: [
      { key: "maintenance", label: "Repairs and maintenance" },
      { key: "honesty", label: "Listing matched the home" },
      { key: "deposit", label: "Deposit handled fairly" },
    ],
    OWNER: [
      { key: "payments", label: "Paid rent on time" },
      { key: "care", label: "Took care of the home" },
      { key: "conduct", label: "Easy to deal with" },
    ],
  },
  TICKET: {
    TENANT: [
      { key: "quality", label: "Quality of the fix" },
      { key: "speed", label: "Speed" },
    ],
    OWNER: [{ key: "cooperation", label: "Gave access and kept you informed" }],
  },
};

/** Tenants also rate the home itself at the end of a tenancy (the home's rating shows on listing cards). */
export const HOME_QUESTIONS: ReviewQuestion[] = [
  { key: "condition", label: "Condition of the home" },
  { key: "utilities", label: "Water and power" },
  { key: "area", label: "Neighbourhood and safety" },
];

export const reviewInputSchema = z
  .object({
    kind: z.enum(REVIEW_KINDS),
    leaseId: z.string().min(1).max(64),
    ticketId: z.string().min(1).max(64).optional(),
    rating: z.number().int().min(1).max(5),
    answers: z.record(z.string().max(32), z.number().int().min(1).max(5)).default({}),
    comment: z.string().trim().max(1000).optional(),
    /** Tenants, TENANCY only: rating of the home itself. */
    homeRating: z.number().int().min(1).max(5).optional(),
    homeAnswers: z.record(z.string().max(32), z.number().int().min(1).max(5)).default({}),
  })
  .refine((v) => (v.kind === "TICKET") === !!v.ticketId, { message: "Ticket ratings need a ticketId (and only they do)", path: ["ticketId"] })
  .refine((v) => v.kind === "TENANCY" || (v.homeRating == null && !Object.keys(v.homeAnswers).length), { message: "Only tenancy ratings rate the home", path: ["homeRating"] });
export type ReviewInput = z.infer<typeof reviewInputSchema>;

export const reviewReportSchema = z.object({ reason: z.string().trim().min(10, "Tell us what's wrong in at least 10 characters").max(1000) });
export const reviewHideSchema = z.object({ reason: z.string().trim().min(5).max(500) });

export interface PendingReviewDTO {
  kind: ReviewKind;
  leaseId: string;
  ticketId: string | null;
  /** "Lease at Lake View 2BHK" or "TKT-000012 Geyser not heating". */
  subject: string;
  ratee: { id: string; name: string; role: Role };
  closesAt: string;
  /** The other side already rated you (you still can't see it until you rate or the window closes). */
  otherSideDone: boolean;
  questions: ReviewQuestion[];
  /** Tenants rating a tenancy also rate the home: these questions, plus an overall home rating. */
  homeQuestions?: ReviewQuestion[];
  property?: { id: string; title: string };
}

export interface ReviewDTO {
  id: string;
  kind: ReviewKind;
  leaseId: string;
  ticketId: string | null;
  subject: string;
  rating: number;
  answers: Record<string, number>;
  /** Tenants' TENANCY reviews only: rating of the home itself. */
  homeRating: number | null;
  homeAnswers: Record<string, number>;
  property: { id: string; title: string };
  /** Null when hidden by an admin, or when the viewer may not see this person's reviews (D5.2). */
  comment: string | null;
  hasComment: boolean;
  hidden: boolean;
  hiddenReason?: string | null;
  rater: { id: string; name: string; role: Role };
  ratee: { id: string; name: string; role: Role };
  submittedAt: string;
  /** Null while the review is still sealed (double-blind). */
  visibleAt: string | null;
  windowClosesAt: string;
  reported?: boolean;
}

export interface RatingSummaryDTO {
  userId: string;
  name: string;
  role: Role;
  average: number | null;
  count: number;
  /** Average per category question (tenancy reviews). */
  questions: { key: string; label: string; average: number }[];
  /**
   * D5.2 (Advaith, 2026-12-09): an owner's ratings and comments are public to all tenants. A tenant's ratings and
   * comments are visible only to the tenant, owners who have leased to them, and owners they have an open enquiry or a
   * new lease with. When false, average/count/questions/items are empty: other people see nothing, not even stars.
   */
  ratingsVisible: boolean;
  /** Same as ratingsVisible (kept for older clients). */
  commentsVisible: boolean;
  /** Why the viewer can see a tenant's ratings: "self", "lease", "enquiry" or "public" (owners). Null when hidden. */
  access: "self" | "public" | "lease" | "enquiry" | null;
  items: ReviewDTO[];
}

/** A home's star rating, from its past tenants (reviews.homeRating). Null average = no reviews yet ("New"). */
export interface HomeRatingDTO {
  average: number | null;
  count: number;
}

/** GET /listings/:id/reviews: reviews of the home behind a listing, by tenants who leased it. Public. */
export interface HomeReviewsDTO {
  propertyId: string;
  title: string;
  average: number | null;
  count: number;
  /** Rating breakdown, 5 stars first: [count of 5s, 4s, 3s, 2s, 1s]. */
  distribution: number[];
  questions: { key: string; label: string; average: number }[];
  items: ReviewDTO[];
}

export interface MyReviewsDTO {
  pending: PendingReviewDTO[];
  given: ReviewDTO[];
  received: ReviewDTO[];
  summary: { average: number | null; count: number };
}

// ============================================================================================
// KYC and verification
// ============================================================================================
export const KYC_DOC_TYPES = ["ID_AADHAAR", "ID_PAN", "ID_PASSPORT", "INCOME_PROOF", "EMPLOYER_LETTER", "OWNERSHIP_PROOF", "POWER_OF_ATTORNEY"] as const;
export type KycDocType = (typeof KYC_DOC_TYPES)[number];
export const KYC_DOC_STATUSES = ["PENDING", "APPROVED", "REJECTED", "EXPIRED", "REPLACED"] as const;
export type KycDocStatus = (typeof KYC_DOC_STATUSES)[number];

export const KYC_DOC_INFO: Record<KycDocType, { label: string; hint: string; roles: Role[]; group: "ID" | "INCOME" | "OWNERSHIP" }> = {
  ID_AADHAAR: { label: "Aadhaar (masked)", hint: "Upload the masked Aadhaar (only the last 4 digits visible). We store the last 4 digits only.", roles: ["TENANT", "OWNER"], group: "ID" },
  ID_PAN: { label: "PAN card", hint: "Your PAN card. Owners need it for HRA rent receipts and payouts.", roles: ["TENANT", "OWNER"], group: "ID" },
  ID_PASSPORT: { label: "Passport", hint: "The photo page.", roles: ["TENANT", "OWNER"], group: "ID" },
  INCOME_PROOF: { label: "Income proof", hint: "A recent salary slip, ITR acknowledgement or bank statement.", roles: ["TENANT"], group: "INCOME" },
  EMPLOYER_LETTER: { label: "Employer or offer letter", hint: "On company letterhead, showing your monthly pay.", roles: ["TENANT"], group: "INCOME" },
  OWNERSHIP_PROOF: { label: "Ownership proof", hint: "Sale deed, property tax receipt or electricity bill in your name.", roles: ["OWNER"], group: "OWNERSHIP" },
  POWER_OF_ATTORNEY: { label: "Power of attorney", hint: "If you manage the home for its owner.", roles: ["OWNER"], group: "OWNERSHIP" },
};
export const kycDocLabel = (t: KycDocType) => KYC_DOC_INFO[t].label;
export const kycNo = (seq: number) => `KYC-${String(seq).padStart(6, "0")}`;
export const KYC_CONTENT_TYPES = ["image/jpeg", "image/png", "image/webp", "application/pdf"] as const;
export const KYC_MAX_BYTES = 10 * 1024 * 1024;
export const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
/** HRA rules: the landlord's PAN goes on rent receipts when annual rent is over ₹1 lakh. */
export const HRA_PAN_THRESHOLD_PAISE = 1_00_000_00;

export const kycUploadRequestSchema = z.object({
  type: z.enum(KYC_DOC_TYPES),
  contentType: z.enum(KYC_CONTENT_TYPES),
  sizeBytes: z.number().int().positive().max(KYC_MAX_BYTES, "Files can be up to 10 MB"),
});

export const kycDocumentInputSchema = z
  .object({
    type: z.enum(KYC_DOC_TYPES),
    key: z.string().min(1).max(300),
    /** PAN only: the full PAN (needed on receipts and for payouts). */
    pan: z.string().trim().toUpperCase().regex(PAN_RE, "Enter a valid PAN, e.g. ABCDE1234F").optional(),
    /** Aadhaar and passport: the last 4 characters. Never send the full Aadhaar number. */
    last4: z.string().trim().toUpperCase().regex(/^[0-9A-Z]{4}$/, "Enter the last 4 characters").optional(),
    /** Income documents. */
    monthlyIncomePaise: z.number().int().positive().max(1_00_00_000_00).optional(),
    employer: z.string().trim().max(120).optional(),
    /** Ownership documents: which property it is for. */
    propertyId: z.string().max(64).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.type === "ID_PAN" && !v.pan) ctx.addIssue({ code: "custom", path: ["pan"], message: "Enter your PAN" });
    if ((v.type === "ID_AADHAAR" || v.type === "ID_PASSPORT") && !v.last4) ctx.addIssue({ code: "custom", path: ["last4"], message: "Enter the last 4 characters" });
    if ((v.type === "INCOME_PROOF" || v.type === "EMPLOYER_LETTER") && !v.monthlyIncomePaise) ctx.addIssue({ code: "custom", path: ["monthlyIncomePaise"], message: "Enter your monthly income" });
  });
export type KycDocumentInput = z.infer<typeof kycDocumentInputSchema>;

export const VERIFICATION_BADGES = ["ID_VERIFIED", "INCOME_VERIFIED", "OWNERSHIP_VERIFIED", "PAN_VERIFIED", "REFERENCES"] as const;
export type VerificationBadge = (typeof VERIFICATION_BADGES)[number];
export const BADGE_LABELS: Record<VerificationBadge, string> = {
  ID_VERIFIED: "ID verified",
  INCOME_VERIFIED: "Income verified",
  OWNERSHIP_VERIFIED: "Ownership verified",
  PAN_VERIFIED: "PAN verified",
  REFERENCES: "References confirmed",
};

export interface KycDocumentDTO {
  id: string;
  no: string;
  type: KycDocType;
  label: string;
  status: KycDocStatus;
  last4: string | null;
  details: { monthlyIncomePaise?: number; employer?: string; propertyId?: string; propertyTitle?: string; note?: string; panMasked?: string };
  rejectReason: string | null;
  expiresAt: string | null;
  reviewedAt: string | null;
  createdAt: string;
  /** Short-lived link to the file (the owner of the document and admins only). */
  fileUrl?: string;
}

export interface ReferenceDTO {
  id: string;
  name: string;
  relation: string;
  phone: string | null;
  email: string | null;
  status: "WAITING" | "CONFIRMED" | "DECLINED";
  confirmedAt: string | null;
  createdAt: string;
  /** Only in the response that creates it: the link to send to the reference (email/SMS delivery comes later). */
  confirmUrl?: string;
}

export interface KycStepDTO {
  key: "ID" | "INCOME" | "OWNERSHIP" | "PAN" | "REFERENCES";
  label: string;
  status: "TODO" | "PENDING" | "DONE" | "REJECTED";
  note: string | null;
}

export interface KycMeDTO {
  role: Role;
  badges: VerificationBadge[];
  steps: KycStepDTO[];
  documents: KycDocumentDTO[];
  references: ReferenceDTO[];
  profile: { legalName: string | null; panMasked: string | null; monthlyIncomePaise: number | null };
}

/** Public: what a reference sees when they open their link. */
export interface ReferenceRequestDTO {
  tenantName: string;
  name: string;
  relation: string;
  status: ReferenceDTO["status"];
}
export const referenceInputSchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    relation: z.string().trim().min(2).max(60),
    phone: z.string().trim().regex(/^[+0-9 -]{8,16}$/, "Enter a valid phone number").optional(),
    email: z.email().max(160).optional(),
  })
  .refine((v) => v.phone || v.email, { message: "Add a phone number or an email", path: ["phone"] });
export const referenceAnswerSchema = z.object({ decision: z.enum(["CONFIRM", "DECLINE"]), note: z.string().trim().max(500).optional() });
export const MAX_REFERENCES = 2;

/** Badges for another user (listing pages, enquiries). */
export interface TrustBadgesDTO {
  badges: VerificationBadge[];
  /** Null when the viewer may not see this person's ratings (a tenant's ratings, D5.2). */
  rating: { average: number | null; count: number } | null;
}

// ---------- Admin KYC ----------
export const adminKycQuerySchema = z.object({
  status: z.enum(KYC_DOC_STATUSES).optional(),
  type: z.enum(KYC_DOC_TYPES).optional(),
  role: z.enum(["OWNER", "TENANT"]).optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export const kycDecideSchema = z
  .object({
    decision: z.enum(["APPROVE", "REJECT"]),
    reason: z.string().trim().max(500).optional(),
    /** Approve: name as it appears on the ID (kept on the KYC profile). */
    legalName: z.string().trim().max(120).optional(),
    /** Approve: when the document stops counting (e.g. passport expiry, income proof after 12 months). */
    expiresAt: iso.optional(),
    /** Approve, income documents: the monthly income the admin read off the document, if it differs. */
    monthlyIncomePaise: z.number().int().positive().optional(),
  })
  .refine((v) => v.decision === "APPROVE" || (v.reason && v.reason.length >= 5), { message: "Tell the user why (at least 5 characters)", path: ["reason"] });

export interface AdminKycItemDTO extends KycDocumentDTO {
  user: { id: string; name: string; email: string; role: Role };
  waitingHours: number;
  verifiedBy: string | null;
  reviewedBy: { id: string; name: string } | null;
  /** Another live document with the same file hash, or the same PAN on another account. */
  flags: string[];
}
export interface AdminKycListDTO {
  items: AdminKycItemDTO[];
  page: number;
  pageSize: number;
  total: number;
  stats: { pending: number; oldestWaitingHours: number; approved7d: number; rejected7d: number; verifiedUsers: number };
}
export interface AdminKycUserDTO {
  user: { id: string; name: string; email: string; role: Role };
  badges: VerificationBadge[];
  profile: KycMeDTO["profile"] & { idVerifiedAt: string | null; incomeVerifiedAt: string | null; ownershipVerifiedAt: string | null; panVerifiedAt: string | null };
  documents: AdminKycItemDTO[];
  references: ReferenceDTO[];
}

// ============================================================================================
// Receipts, agreement, owner reports
// ============================================================================================
export const receiptsQuerySchema = z.object({ leaseId: z.string().max(64).optional(), fy: z.coerce.number().int().min(2000).max(2100).optional() });
export interface ReceiptDTO {
  invoiceId: string;
  no: string;
  leaseId: string;
  periodStart: string;
  periodEnd: string;
  /** Rent + maintenance received for the month (deposit and late fees are not rent). */
  amountPaise: number;
  paidAt: string;
  tenantName: string;
  ownerName: string;
  propertyTitle: string;
}
export interface ReceiptListDTO {
  fy: number;
  fyLabel: string;
  items: ReceiptDTO[];
  totalPaise: number;
  /** Annual rent over ₹1 lakh: the owner's PAN must be on the receipts. */
  panRequired: boolean;
  /** The owner has a verified PAN to print. */
  panAvailable: boolean;
}
/** Indian financial year that contains a date: FY 2026 = 1 Apr 2026 to 31 Mar 2027. */
export const fyOf = (d: Date) => (d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1);
export const fyLabel = (fy: number) => `FY ${fy}-${String((fy + 1) % 100).padStart(2, "0")}`;
export const fyRange = (fy: number) => ({ from: `${fy}-04-01`, to: `${fy + 1}-03-31` });

export const ownerReportQuerySchema = z.object({
  fy: z.coerce.number().int().min(2000).max(2100).optional(),
  propertyId: z.string().max(64).optional(),
  format: z.enum(["json", "csv", "pdf"]).default("json"),
});
export interface OwnerIncomeRow {
  propertyId: string;
  title: string;
  rentBilledPaise: number;
  maintenanceBilledPaise: number;
  /** Utility bills (electricity, water, society...) added to rent invoices. */
  utilitiesBilledPaise: number;
  receivedPaise: number;
  creditsPaise: number;
  lateFeesPaise: number;
  depositDeductionsPaise: number;
  outstandingPaise: number;
  occupiedDays: number;
  vacantDays: number;
}
export interface OwnerIncomeReportDTO {
  fy: number;
  fyLabel: string;
  from: string;
  to: string;
  rows: OwnerIncomeRow[];
  totals: Omit<OwnerIncomeRow, "propertyId" | "title">;
  generatedAt: string;
}

// ============================================================================================
// Admin reports
// ============================================================================================
export const ADMIN_REPORT_KEYS = ["collections", "occupancy", "kyc_funnel", "disputes", "score_fairness", "growth"] as const;
export type AdminReportKey = (typeof ADMIN_REPORT_KEYS)[number];
export const ADMIN_REPORTS: Record<AdminReportKey, { label: string; description: string }> = {
  collections: { label: "Monthly collections", description: "Rent billed per month, rent received per month (online and direct, deposits excluded), overdue" },
  occupancy: { label: "Occupancy and vacancy", description: "Live listings, active leases and vacancy by city" },
  kyc_funnel: { label: "KYC funnel", description: "Users who started, submitted and finished verification" },
  disputes: { label: "Disputes summary", description: "Disputes opened and decided per month, by kind and outcome" },
  score_fairness: { label: "Score fairness audit", description: "HomeTrust distribution by role, city and history length" },
  growth: { label: "Growth and retention", description: "Sign-ups per month and how many are still active" },
};
export const REPORT_FREQUENCIES = ["DAILY", "WEEKLY", "MONTHLY"] as const;
export type ReportFrequency = (typeof REPORT_FREQUENCIES)[number];

export const adminReportRunSchema = z.object({ months: z.coerce.number().int().min(1).max(24).default(6) });
export const reportScheduleInputSchema = z.object({
  key: z.enum(ADMIN_REPORT_KEYS),
  frequency: z.enum(REPORT_FREQUENCIES),
  recipients: z.array(z.email()).min(1, "Add at least one email").max(10),
  enabled: z.boolean().default(true),
});
export const reportScheduleUpdateSchema = reportScheduleInputSchema.partial();

export type ReportColumnKind = "text" | "number" | "money" | "pct";
export interface ReportTableDTO {
  key: AdminReportKey;
  label: string;
  description: string;
  columns: { key: string; label: string; kind: ReportColumnKind }[];
  rows: Record<string, string | number | null>[];
  /** One-line takeaways shown above the table. */
  highlights: { label: string; value: string }[];
  generatedAt: string;
  params: { months: number };
}
export interface ReportRunDTO {
  id: string;
  key: AdminReportKey;
  label: string;
  status: "QUEUED" | "DONE" | "FAILED";
  rowCount: number | null;
  requestedBy: string;
  scheduleId: string | null;
  createdAt: string;
  finishedAt: string | null;
  error: string | null;
  downloadUrl: string | null;
}
export interface ReportScheduleDTO {
  id: string;
  key: AdminReportKey;
  label: string;
  frequency: ReportFrequency;
  recipients: string[];
  enabled: boolean;
  nextRunAt: string;
  lastRunAt: string | null;
  createdBy: { id: string; name: string } | null;
}
export interface CityPerformanceRow {
  city: string;
  liveListings: number;
  activeLeases: number;
  avgRentPaise: number | null;
  collectedPaise: number;
  overdueInvoices: number;
  openDisputes: number;
}
export interface AdminReportsOverviewDTO {
  reports: { key: AdminReportKey; label: string; description: string; lastRun: ReportRunDTO | null }[];
  cities: CityPerformanceRow[];
  schedules: ReportScheduleDTO[];
  runs: ReportRunDTO[];
  /** Scheduled reports are saved here; email delivery needs the notifications work (PHASES.md). */
  emailDelivery: boolean;
}

// ---------- Admin review moderation ----------
export const adminReviewsQuerySchema = z.object({
  filter: z.enum(["reported", "hidden", "all"]).default("reported"),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export interface AdminReviewDTO extends ReviewDTO {
  reports: { id: string; reason: string; status: "OPEN" | "ACTIONED" | "DISMISSED"; createdAt: string; reporter: { id: string; name: string } }[];
}
export interface AdminReviewListDTO {
  items: AdminReviewDTO[];
  page: number;
  pageSize: number;
  total: number;
  openReports: number;
}
