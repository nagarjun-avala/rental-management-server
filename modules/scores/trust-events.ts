/**
 * Phase 5 HomeTrust events, derived like the rest (see events.ts): verification, affordability, references,
 * KYC compliance and two-way ratings. A rating only counts once it is revealed (double-blind), and weighs
 * raterScore / 900 (half that for a ticket rating). Hidden comments keep their rating.
 */
import type { Role } from "../../generated/prisma/client";
import { kycDocLabel, MAX_REFERENCES, TICKET_REVIEW_WEIGHT, ticketNo } from "../../contracts";
import { prisma } from "../../lib/prisma";
import type { DerivedEvent } from "./events";

const r3 = (v: number) => Math.round(v * 1000) / 1000;
const DEFAULT_RATER_SCORE = 660;

/** Rent as a share of monthly income: ≤30% 1.0, ≤40% 0.8, ≤50% 0.5, more 0.2. */
export function affordabilityOutcome(rentPaise: number | null, incomePaise: number) {
  if (!rentPaise) return { outcome: 0.8, share: null };
  const share = rentPaise / incomePaise;
  return { outcome: share <= 0.3 ? 1 : share <= 0.4 ? 0.8 : share <= 0.5 ? 0.5 : 0.2, share };
}

async function ratingEvents(userId: string, role: Role): Promise<DerivedEvent[]> {
  const reviews = await prisma.review.findMany({
    where: { rateeId: userId, visibleAt: { not: null } },
    select: { id: true, kind: true, rating: true, raterScore: true, visibleAt: true, rater: { select: { name: true } }, ticket: { select: { seq: true } }, lease: { select: { property: { select: { title: true } } } } },
  });
  return reviews.map((r) => ({
    userId, role,
    category: role === "TENANT" ? "OWNER_RATINGS" : "TENANT_RATINGS",
    outcome: r3((r.rating - 1) / 4),
    weight: r3(((r.raterScore ?? DEFAULT_RATER_SCORE) / 900) * (r.kind === "TICKET" ? TICKET_REVIEW_WEIGHT : 1)),
    occurredAt: r.visibleAt!,
    sourceTable: "reviews",
    sourceId: r.id,
    reason: r.kind === "TICKET"
      ? `${r.rater.name} rated ${r.ticket ? ticketNo(r.ticket.seq) : "a ticket"} ${r.rating}/5`
      : `${r.rater.name} rated your tenancy at ${r.lease.property.title} ${r.rating}/5`,
  }));
}

export async function trustEvents(userId: string, role: Role, now: Date): Promise<DerivedEvent[]> {
  const out: DerivedEvent[] = await ratingEvents(userId, role);
  const docs = await prisma.kycDocument.findMany({ where: { userId, status: "APPROVED" }, select: { id: true, type: true, reviewedAt: true, extracted: true } });
  for (const d of docs) {
    const at = d.reviewedAt ?? now;
    const label = kycDocLabel(d.type);
    if (role === "TENANT") {
      if (d.type === "ID_AADHAAR" || d.type === "ID_PAN" || d.type === "ID_PASSPORT") {
        out.push({ userId, role, category: "VERIFICATION", outcome: 1, occurredAt: at, sourceTable: "kyc_documents", sourceId: d.id, reason: `${label} verified` });
      } else if (d.type === "INCOME_PROOF" || d.type === "EMPLOYER_LETTER") {
        const income = Number((d.extracted as { monthlyIncomePaise?: number }).monthlyIncomePaise ?? 0);
        if (!income) continue;
        const lease = await prisma.lease.findFirst({ where: { tenantId: userId, status: { in: ["ACTIVE", "NOTICE", "PENDING_TENANT"] } }, orderBy: { startDate: "desc" }, select: { rentPaise: true } });
        const a = affordabilityOutcome(lease?.rentPaise ?? null, income);
        out.push({
          userId, role, category: "AFFORDABILITY", outcome: a.outcome, occurredAt: at, sourceTable: "kyc_documents", sourceId: d.id,
          reason: a.share === null ? `Income verified (${label})` : `Income verified: rent is ${Math.round(a.share * 100)}% of monthly income`,
        });
      }
    } else if (d.type === "ID_PAN" || d.type === "OWNERSHIP_PROOF" || d.type === "POWER_OF_ATTORNEY") {
      out.push({ userId, role, category: "COMPLIANCE_KYC", outcome: 1, occurredAt: at, sourceTable: "kyc_documents", sourceId: d.id, reason: `${label} verified` });
    } else if (d.type === "ID_AADHAAR" || d.type === "ID_PASSPORT") {
      out.push({ userId, role, category: "COMPLIANCE_KYC", outcome: 0.9, weight: 0.5, occurredAt: at, sourceTable: "kyc_documents", sourceId: d.id, reason: `${label} verified` });
    }
  }
  if (role === "TENANT") {
    const refs = await prisma.reference.findMany({ where: { tenantId: userId, confirmedAt: { not: null } }, orderBy: { confirmedAt: "asc" }, take: MAX_REFERENCES, select: { id: true, name: true, relation: true, confirmedAt: true } });
    for (const r of refs) {
      out.push({ userId, role, category: "VERIFICATION", outcome: 1, weight: 0.5, occurredAt: r.confirmedAt!, sourceTable: "references", sourceId: r.id, reason: `Reference confirmed by ${r.name} (${r.relation})` });
    }
  }
  return out;
}

/** Events whose document stopped counting (expired, replaced, or rejected after review). */
export async function voidStaleTrustEvents(userId: string) {
  const evs = await prisma.scoreEvent.findMany({ where: { userId, voidedAt: null, sourceTable: "kyc_documents" }, select: { id: true, sourceId: true } });
  if (!evs.length) return;
  const docs = await prisma.kycDocument.findMany({ where: { id: { in: evs.map((e) => e.sourceId) } }, select: { id: true, status: true } });
  const st = new Map(docs.map((d) => [d.id, d.status]));
  for (const e of evs) {
    const s = st.get(e.sourceId);
    if (s && s !== "APPROVED") {
      const reason = s === "EXPIRED" ? "The document expired" : s === "REPLACED" ? "A newer document replaced it" : "The document is no longer approved";
      await prisma.scoreEvent.updateMany({ where: { id: e.id, voidedAt: null }, data: { voidedAt: new Date(), voidReason: reason } });
    }
  }
}
