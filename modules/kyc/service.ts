/**
 * KYC: documents, the per-user verification summary (kyc_profiles), badges, and the one decision path that
 * both admins and (later) automatic providers use.
 */
import type { KycDocType, KycDocument, Prisma } from "../../generated/prisma/client";
import {
  BADGE_LABELS,
  KYC_DOC_INFO,
  kycDocLabel,
  kycNo,
  MAX_REFERENCES,
  type KycDocumentDTO,
  type KycStepDTO,
  type ReferenceDTO,
  type VerificationBadge,
} from "../../contracts";
import { conflict, notFound } from "../../lib/errors";
import { notify } from "../../lib/notify";
import { prisma } from "../../lib/prisma";
import { storage } from "../../lib/storage";
import { queueScoreRefresh } from "../scores/hooks";

type Tx = Prisma.TransactionClient | typeof prisma;
const ID_TYPES: KycDocType[] = ["ID_AADHAAR", "ID_PAN", "ID_PASSPORT"];
const INCOME_TYPES: KycDocType[] = ["INCOME_PROOF", "EMPLOYER_LETTER"];
const OWNERSHIP_TYPES: KycDocType[] = ["OWNERSHIP_PROOF", "POWER_OF_ATTORNEY"];
/** KYC files are only shown through links that live 5 minutes. */
export const KYC_URL_TTL = 300;

export const maskPan = (pan: string | null | undefined) => (pan ? `${pan.slice(0, 2)}XXXXX${pan.slice(-3)}` : null);

type Extracted = { monthlyIncomePaise?: number; employer?: string; propertyId?: string; propertyTitle?: string; note?: string; pan?: string };

export async function documentDTO(d: KycDocument, withFile = false): Promise<KycDocumentDTO> {
  const x = (d.extracted ?? {}) as Extracted;
  return {
    id: d.id,
    no: kycNo(d.seq),
    type: d.type,
    label: kycDocLabel(d.type),
    status: d.status,
    last4: d.last4,
    details: {
      ...(x.monthlyIncomePaise ? { monthlyIncomePaise: x.monthlyIncomePaise } : {}),
      ...(x.employer ? { employer: x.employer } : {}),
      ...(x.propertyId ? { propertyId: x.propertyId, propertyTitle: x.propertyTitle } : {}),
      ...(x.note ? { note: x.note } : {}),
      ...(x.pan ? { panMasked: maskPan(x.pan)! } : {}),
    },
    rejectReason: d.rejectReason,
    expiresAt: d.expiresAt?.toISOString() ?? null,
    reviewedAt: d.reviewedAt?.toISOString() ?? null,
    createdAt: d.createdAt.toISOString(),
    ...(withFile ? { fileUrl: await storage.privateUrl(d.key, KYC_URL_TTL) } : {}),
  };
}

export function referenceDTO(r: { id: string; name: string; relation: string; phone: string | null; email: string | null; confirmedAt: Date | null; declinedAt: Date | null; createdAt: Date }): ReferenceDTO {
  return {
    id: r.id, name: r.name, relation: r.relation, phone: r.phone, email: r.email,
    status: r.confirmedAt ? "CONFIRMED" : r.declinedAt ? "DECLINED" : "WAITING",
    confirmedAt: r.confirmedAt?.toISOString() ?? null, createdAt: r.createdAt.toISOString(),
  };
}

/** Badges for many users at once (listing pages, applicant lists). */
export async function badgesFor(userIds: string[]): Promise<Map<string, VerificationBadge[]>> {
  if (!userIds.length) return new Map();
  const [profiles, refs] = await Promise.all([
    prisma.kycProfile.findMany({ where: { userId: { in: userIds } } }),
    prisma.reference.groupBy({ by: ["tenantId"], where: { tenantId: { in: userIds }, confirmedAt: { not: null } }, _count: { _all: true } }),
  ]);
  const out = new Map<string, VerificationBadge[]>(userIds.map((id) => [id, []]));
  for (const p of profiles) {
    const b = out.get(p.userId)!;
    if (p.idVerifiedAt) b.push("ID_VERIFIED");
    if (p.panVerifiedAt) b.push("PAN_VERIFIED");
    if (p.incomeVerifiedAt) b.push("INCOME_VERIFIED");
    if (p.ownershipVerifiedAt) b.push("OWNERSHIP_VERIFIED");
  }
  for (const r of refs) if (r._count._all > 0) out.get(r.tenantId)?.push("REFERENCES");
  return out;
}
export { BADGE_LABELS };

/**
 * Rebuilds a user's kyc_profiles row from their approved documents. Called after every decision and expiry, so
 * the summary can never drift from the documents.
 */
export async function rebuildProfile(userId: string, tx: Tx = prisma) {
  const docs = await tx.kycDocument.findMany({ where: { userId, status: "APPROVED" }, orderBy: { reviewedAt: "asc" } });
  const pick = (types: KycDocType[]) => docs.filter((d) => types.includes(d.type));
  const id = pick(ID_TYPES).at(-1);
  const income = pick(INCOME_TYPES).at(-1);
  const own = pick(OWNERSHIP_TYPES).at(-1);
  const pan = docs.filter((d) => d.type === "ID_PAN").at(-1);
  const prev = await tx.kycProfile.findUnique({ where: { userId } });
  const data = {
    idVerifiedAt: id?.reviewedAt ?? null,
    idType: id?.type ?? null,
    incomeVerifiedAt: income?.reviewedAt ?? null,
    monthlyIncomePaise: income ? Number((income.extracted as Extracted).monthlyIncomePaise ?? 0) || null : null,
    ownershipVerifiedAt: own?.reviewedAt ?? null,
    pan: pan ? ((pan.extracted as Extracted).pan ?? null) : null,
    panVerifiedAt: pan?.reviewedAt ?? null,
    legalName: prev?.legalName ?? null,
  };
  await tx.kycProfile.upsert({ where: { userId }, create: { userId, ...data }, update: data });
}

export interface Decision {
  decision: "APPROVE" | "REJECT";
  reason?: string;
  legalName?: string;
  expiresAt?: Date;
  monthlyIncomePaise?: number;
  last4?: string;
  /** "manual" for the admin queue, or the provider's name. */
  verifiedBy: string;
  adminId?: string | null;
}

/**
 * The one way a document gets decided. Approving replaces the user's older approved document of the same type
 * (REPLACED, its score event is voided). Notifies the user and refreshes their HomeTrust score.
 */
export async function decideDocument(docId: string, d: Decision, tx: Tx = prisma, after?: (doc: KycDocument) => Promise<unknown>) {
  const doc = await tx.kycDocument.findUnique({ where: { id: docId } });
  if (!doc) throw notFound("Document");
  if (doc.status !== "PENDING") throw conflict(`This document was already ${doc.status.toLowerCase()}`);
  const now = new Date();
  const x = (doc.extracted ?? {}) as Extracted;
  let updated: KycDocument;
  if (d.decision === "APPROVE") {
    await tx.kycDocument.updateMany({ where: { userId: doc.userId, type: doc.type, status: "APPROVED", id: { not: doc.id } }, data: { status: "REPLACED" } });
    updated = await tx.kycDocument.update({
      where: { id: doc.id },
      data: {
        status: "APPROVED", reviewedAt: now, reviewedByAdminId: d.adminId ?? null, verifiedBy: d.verifiedBy, rejectReason: null,
        expiresAt: d.expiresAt ?? null, last4: d.last4 ?? doc.last4,
        extracted: d.monthlyIncomePaise ? { ...x, monthlyIncomePaise: d.monthlyIncomePaise } : x,
      },
    });
    if (d.legalName) await tx.kycProfile.upsert({ where: { userId: doc.userId }, create: { userId: doc.userId, legalName: d.legalName }, update: { legalName: d.legalName } });
  } else {
    updated = await tx.kycDocument.update({ where: { id: doc.id }, data: { status: "REJECTED", reviewedAt: now, reviewedByAdminId: d.adminId ?? null, verifiedBy: d.verifiedBy, rejectReason: d.reason ?? "Not accepted" } });
  }
  await rebuildProfile(doc.userId, tx);
  await notify(
    d.decision === "APPROVE"
      ? { userId: doc.userId, type: "kyc.approved", title: `${kycDocLabel(doc.type)} verified`, body: "Your verification badge and HomeTrust score are updated.", link: "/verification" }
      : { userId: doc.userId, type: "kyc.rejected", title: `${kycDocLabel(doc.type)} not accepted`, body: `${d.reason ?? ""} You can upload it again.`.trim(), link: "/verification" },
    tx,
  );
  if (after) await after(updated);
  return updated;
}

/** Daily: documents past expiresAt stop counting. */
export async function expireDocuments(now = new Date()) {
  const due = await prisma.kycDocument.findMany({ where: { status: "APPROVED", expiresAt: { lte: now } }, select: { id: true, userId: true, type: true } });
  for (const d of due) {
    await prisma.$transaction(async (tx) => {
      await tx.kycDocument.update({ where: { id: d.id }, data: { status: "EXPIRED" } });
      await rebuildProfile(d.userId, tx);
      await notify({ userId: d.userId, type: "kyc.expired", title: `${kycDocLabel(d.type)} has expired`, body: "Upload a current one to keep your verification badge.", link: "/verification" }, tx);
    });
  }
  queueScoreRefresh(...due.map((d) => d.userId));
  return due.length;
}

/** The checklist shown on the Verification page. */
export function stepsFor(role: "OWNER" | "TENANT", docs: KycDocument[], refs: { confirmedAt: Date | null; declinedAt: Date | null }[]): KycStepDTO[] {
  const step = (key: KycStepDTO["key"], label: string, types: KycDocType[]): KycStepDTO => {
    const live = docs.filter((d) => types.includes(d.type));
    if (live.some((d) => d.status === "APPROVED")) return { key, label, status: "DONE", note: null };
    if (live.some((d) => d.status === "PENDING")) return { key, label, status: "PENDING", note: "Waiting for review" };
    const last = live.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    if (last?.status === "REJECTED") return { key, label, status: "REJECTED", note: last.rejectReason };
    if (last?.status === "EXPIRED") return { key, label, status: "TODO", note: "Expired: upload a current one" };
    return { key, label, status: "TODO", note: null };
  };
  if (role === "OWNER") {
    return [step("PAN", "PAN card", ["ID_PAN"]), step("OWNERSHIP", "Ownership proof or power of attorney", OWNERSHIP_TYPES)];
  }
  const confirmed = refs.filter((r) => r.confirmedAt).length;
  return [
    step("ID", "Government ID", ID_TYPES),
    step("INCOME", "Income proof", INCOME_TYPES),
    {
      key: "REFERENCES", label: `References (up to ${MAX_REFERENCES})`,
      status: confirmed > 0 ? "DONE" : refs.some((r) => !r.confirmedAt && !r.declinedAt) ? "PENDING" : "TODO",
      note: confirmed ? `${confirmed} confirmed` : refs.length ? "Waiting for your references to confirm" : null,
    },
  ];
}

export const docTypeAllowed = (role: "OWNER" | "TENANT", type: KycDocType) => KYC_DOC_INFO[type].roles.includes(role);
