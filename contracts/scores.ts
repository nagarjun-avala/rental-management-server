/**
 * Phase 4 contracts: HomeTrust score (300-900). The model constants live here so every app shows the same
 * weights; the engine itself is server-side (modules/scores/engine.ts). Keep enums in sync with prisma/schema.prisma.
 */
import { z } from "zod";
import type { Role } from "./enums";

export const SCORE_CATEGORIES = [
  "PAYMENT_RELIABILITY",
  "PROPERTY_CARE",
  "TENANCY_STABILITY",
  "CONDUCT",
  "AFFORDABILITY",
  "VERIFICATION",
  "OWNER_RATINGS",
  "MAINTENANCE_RESPONSE",
  "EXPENSE_REIMBURSEMENT",
  "LISTING_HONESTY",
  "DEPOSIT_RETURN",
  "TENANT_RATINGS",
  "COMPLIANCE_KYC",
  "TENANT_RETENTION",
  "SERIOUS",
] as const;
export type ScoreCategory = (typeof SCORE_CATEGORIES)[number];
export const SCORE_APPEAL_STATUSES = ["OPEN", "UPHELD", "REJECTED"] as const;
export type ScoreAppealStatus = (typeof SCORE_APPEAL_STATUSES)[number];

export interface CategoryModel {
  category: ScoreCategory;
  label: string;
  /** Share of the score, 0..1. Weights per role add up to 1. */
  weight: number;
  /** Phase that first feeds it. Phase 5 categories sit at the neutral prior until reviews and KYC ship. */
  readyInPhase: number;
  /** Shown under the bar when the category is weak. */
  tip: string;
}

/** Whiteboard weights. D4.1: the outcome mapping is versioned as hts-1.0 and tuned after 3 months of data. */
export const HTS_MODEL = {
  version: "hts-1.0",
  /** Event weight halves every 12 months. */
  halfLifeMonths: 12,
  /** Bayesian prior: k phantom events at 0.60. */
  priorK: 3,
  prior: 0.6,
  /** conf = 1 - e^(-Σw / confidenceScale) */
  confidenceScale: 6,
  lowConfidence: 0.4,
  /** raw = blendA·A + (1 - blendA)·G */
  blendA: 0.7,
  geoFloor: 0.02,
  /** Serious events: penalty halves every 36 months, capped at 50%. */
  seriousHalfLifeMonths: 36,
  seriousCap: 0.5,
  /** trend = clamp(trendGain · (A_last3 − A_prev9), ±trendCap) */
  trendGain: 40,
  trendCap: 20,
  roles: {
    TENANT: [
      { category: "PAYMENT_RELIABILITY", label: "Payment reliability", weight: 0.3, readyInPhase: 2, tip: "Pay rent on or before the due date. This carries 30% of the score." },
      { category: "PROPERTY_CARE", label: "Property care", weight: 0.15, readyInPhase: 3, tip: "Leave the home as you found it; get repairs logged and approved." },
      { category: "TENANCY_STABILITY", label: "Tenancy stability", weight: 0.15, readyInPhase: 1, tip: "Complete your lease term, and give full notice if you leave early." },
      { category: "CONDUCT", label: "Conduct and disputes", weight: 0.1, readyInPhase: 3, tip: "Settle disagreements directly; disputes decided against you lower this." },
      { category: "AFFORDABILITY", label: "Affordability", weight: 0.1, readyInPhase: 5, tip: "Verify your income in Verification; rent at or under 30% of income scores best." },
      { category: "VERIFICATION", label: "Verification", weight: 0.1, readyInPhase: 5, tip: "Verify your ID and add up to 2 references in Verification." },
      { category: "OWNER_RATINGS", label: "Owner ratings", weight: 0.1, readyInPhase: 5, tip: "Owners rate you after each tenancy and ticket; good ratings from high-score owners count more." },
    ],
    OWNER: [
      { category: "MAINTENANCE_RESPONSE", label: "Maintenance response", weight: 0.25, readyInPhase: 3, tip: "Acknowledge tickets within the promised time and fix them by the due date." },
      { category: "EXPENSE_REIMBURSEMENT", label: "Expense reimbursement", weight: 0.15, readyInPhase: 3, tip: "Review tenants' repair bills within 7 days instead of letting them auto-approve." },
      { category: "LISTING_HONESTY", label: "Listing honesty", weight: 0.15, readyInPhase: 1, tip: "Keep listings accurate; sign the move-in inspection with your tenant." },
      { category: "DEPOSIT_RETURN", label: "Deposit return", weight: 0.15, readyInPhase: 3, tip: "Refund deposits by the due date with fair, agreed deductions." },
      { category: "TENANT_RATINGS", label: "Tenant ratings", weight: 0.15, readyInPhase: 5, tip: "Tenants rate you after each tenancy and repair; answer tickets and settle deposits fairly." },
      { category: "COMPLIANCE_KYC", label: "Compliance and KYC", weight: 0.1, readyInPhase: 5, tip: "Verify your PAN and ownership documents in Verification." },
      { category: "TENANT_RETENTION", label: "Tenant retention", weight: 0.05, readyInPhase: 1, tip: "Renew good tenants; ending leases early lowers this." },
    ],
  } satisfies Record<Role, CategoryModel[]>,
} as const;

export const SCORE_BANDS = [
  { band: "Rebuilding", min: 300, max: 499 },
  { band: "Fair", min: 500, max: 649 },
  { band: "Good", min: 650, max: 749 },
  { band: "Excellent", min: 750, max: 900 },
] as const;
export type ScoreBand = (typeof SCORE_BANDS)[number]["band"];
export const scoreBandOf = (score: number): ScoreBand => (SCORE_BANDS.find((b) => score <= b.max) ?? SCORE_BANDS[3]).band;

export const categoryLabel = (c: ScoreCategory) =>
  c === "SERIOUS" ? "Serious event" : ([...HTS_MODEL.roles.TENANT, ...HTS_MODEL.roles.OWNER] as CategoryModel[]).find((m) => m.category === c)?.label ?? c;

/** Serious events an admin can record (super admin only, audited). Suggested severities. */
export const SERIOUS_EVENT_KINDS = {
  EVICTION: { label: "Court-ordered eviction", severity: 0.3 },
  FRAUD: { label: "Fraud or forged documents", severity: 0.3 },
  UNPAID_COURT_DUES: { label: "Unpaid court-ordered dues", severity: 0.2 },
  UNSAFE_HOUSING: { label: "Repeated unsafe-housing findings", severity: 0.2 },
} as const;
export type SeriousEventKind = keyof typeof SERIOUS_EVENT_KINDS;

export const appealNo = (seq: number) => `APL-${String(seq).padStart(6, "0")}`;

// ---------- Inputs ----------
export const scoreAppealInputSchema = z.object({
  eventId: z.string().min(1).max(64),
  statement: z.string().trim().min(20, "Tell us what's wrong in at least 20 characters").max(2000),
});
export const scoreAppealDecideSchema = z.object({
  decision: z.enum(["UPHOLD", "REJECT"]),
  /**
   * Upheld only. REMOVE voids the event. CORRECT voids it and records the best outcome instead (e.g. "paid 1 day
   * late" becomes "paid on time"). Default: CORRECT when the event was still better than neutral (removing it would
   * lower the score), REMOVE otherwise.
   */
  correction: z.enum(["REMOVE", "CORRECT"]).optional(),
  note: z.string().trim().min(5).max(1000),
});
/** Which correction an upheld appeal applies by default (see scoreAppealDecideSchema). */
export const defaultCorrection = (outcome: number) => (outcome >= HTS_MODEL.prior ? "CORRECT" : "REMOVE");
export const seriousEventInputSchema = z.object({
  kind: z.enum(Object.keys(SERIOUS_EVENT_KINDS) as [SeriousEventKind, ...SeriousEventKind[]]),
  severity: z.number().min(0.05).max(0.3),
  occurredOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD"),
  reason: z.string().trim().min(10).max(1000),
});
export const scoreEventsQuerySchema = z.object({
  category: z.enum(SCORE_CATEGORIES).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

// ---------- DTOs ----------
export interface ScoreCategoryDTO {
  category: ScoreCategory;
  label: string;
  /** Share of the score, 0..100. */
  weightPct: number;
  /** Category score s_c as 0..100. */
  value: number;
  /** Σ of decayed event weights, and how many live events feed it. */
  weightSum: number;
  events: number;
  /** False for categories whose data arrives in a later phase (they sit at the neutral 60). */
  ready: boolean;
  readyInPhase: number;
  tip: string;
}

export interface ScoreDTO {
  userId: string;
  role: Role;
  score: number;
  band: ScoreBand;
  /** 0..1; below HTS_MODEL.lowConfidence the apps show "Building history". */
  confidence: number;
  lowConfidence: boolean;
  /** Trend points included in the score (−20..+20). */
  trend: number;
  /** Serious-event penalty share, 0..0.5. */
  seriousPenalty: number;
  /** Score change against the latest snapshot at least 90 days old (null if none). */
  change3m: number | null;
  categories: ScoreCategoryDTO[];
  modelVersion: string;
  computedAt: string;
}

export interface ScoreHistoryDTO {
  /** One point per month, oldest first, for the last 12 months (score at that month's end, or now for the current month). */
  points: { month: string; score: number | null }[];
}

export interface ScoreEventDTO {
  id: string;
  category: ScoreCategory;
  categoryLabel: string;
  outcome: number;
  weight: number;
  severity: number | null;
  occurredAt: string;
  reason: string;
  /** Points this event adds to (or takes off) today's score. */
  impact: number;
  voidedAt: string | null;
  voidReason: string | null;
  appeal: { id: string; no: string; status: ScoreAppealStatus } | null;
}

export interface ScoreAppealDTO {
  id: string;
  no: string;
  status: ScoreAppealStatus;
  statement: string;
  decisionNote: string | null;
  createdAt: string;
  decidedAt: string | null;
  event: Pick<ScoreEventDTO, "id" | "category" | "categoryLabel" | "reason" | "occurredAt" | "outcome">;
  user?: { id: string; name: string; email: string; role: Role };
  decidedBy?: { id: string; name: string } | null;
}

/** What an owner sees about an applicant who shared their score, or about a current tenant. */
export interface ApplicantScoreDTO {
  tenant: { id: string; name: string };
  score: ScoreDTO;
  history: { leases: number; monthsRented: number; invoicesPaid: number; onTimePct: number | null };
  /** "enquiry" (shared for this enquiry) or "lease" (current tenant). */
  via: "enquiry" | "lease";
}

/** Owner score as tenants see it on a listing. */
export interface PublicOwnerScoreDTO {
  score: number;
  band: ScoreBand;
  lowConfidence: boolean;
}

export interface AdminScoreStatsDTO {
  roles: {
    role: Role;
    users: number;
    scored: number;
    average: number | null;
    lowConfidence: number;
    bands: { band: ScoreBand; count: number }[];
    /** Histogram, 50-point buckets from 300. */
    buckets: { from: number; count: number }[];
  }[];
  openAppeals: number;
  seriousEvents90d: number;
  events30d: number;
  model: typeof HTS_MODEL;
}

export interface AdminScoreMovementDTO {
  user: { id: string; name: string; role: Role };
  from: number;
  to: number;
  delta: number;
  at: string;
  /** The event with the biggest effect in the window, if any. */
  topReason: string | null;
}

export interface AdminUserScoresDTO {
  score: ScoreDTO | null;
  history: ScoreHistoryDTO;
  events: ScoreEventDTO[];
  appeals: ScoreAppealDTO[];
}
