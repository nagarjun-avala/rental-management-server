/**
 * KYC: documents, the per-user verification summary (kyc_profiles), badges, and the one decision path that
 * both admins and (later) automatic providers use.
 */
import crypto from "node:crypto";
import { Prisma, type KycDocType, type KycDocument } from "../../generated/prisma/client";
import { config } from "../../config";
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

type Extracted = { monthlyIncomePaise?: number; employer?: string; propertyId?: string; propertyTitle?: string; note?: string; pan?: string; panHash?: string };

/**
 * PAN storage (Advaith, 2026-12-11): owners' full PAN is kept (it goes on tenants' HRA rent receipts); tenants'
 * PAN is never stored, only its last 4 characters (kyc_documents.last4) and a keyed hash, so admins can still see
 * "PAN already verified on another account". The hash key is PAN_HASH_KEY, or (when unset) JWT_ACCESS_SECRET:
 * changing whichever is in use stops older documents matching new ones.
 */
const panKey = () => crypto.createHash("sha256").update(`pan-hash:${config.PAN_HASH_KEY ?? config.JWT_ACCESS_SECRET}`).digest();
export const panHash = (pan: string) => crypto.createHmac("sha256", panKey()).update(pan.trim().toUpperCase()).digest("base64url");
/** What a PAN document stores in `extracted`: the full PAN for owners only. */
export const panFields = (role: "OWNER" | "TENANT", pan: string) => (role === "OWNER" ? { pan, panHash: panHash(pan) } : { panHash: panHash(pan) });

/** Other users with an approved PAN document matching any of these hashes, by hash. */
export async function verifiedPanOwners(hashes: string[]) {
  const unique = [...new Set(hashes)];
  if (!unique.length) return new Map<string, string[]>();
  const rows = await prisma.kycDocument.findMany({
    where: { type: "ID_PAN", status: "APPROVED", OR: unique.map((h) => ({ extracted: { path: ["panHash"], equals: h } })) },
    select: { userId: true, extracted: true },
  });
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const h = (r.extracted as Extracted).panHash!;
    out.set(h, [...(out.get(h) ?? []), r.userId]);
  }
  return out;
}

/**
 * One-off clean-up, safe to run on every start: tenants' PAN documents and profiles that still hold a full PAN keep
 * only the hash (last4 is already on the document). Also gives owners' older PAN documents their hash.
 */
export async function trimStoredPans() {
  const docs = await prisma.kycDocument.findMany({
    where: { type: "ID_PAN", extracted: { path: ["panHash"], equals: Prisma.AnyNull } },
    select: { id: true, extracted: true, user: { select: { role: true } } },
  });
  let trimmed = 0;
  for (const d of docs) {
    const x = d.extracted as Extracted;
    if (!x.pan) continue;
    const { pan, ...rest } = x;
    await prisma.kycDocument.update({ where: { id: d.id }, data: { extracted: { ...rest, ...panFields(d.user.role, pan) } } });
    if (d.user.role === "TENANT") trimmed += 1;
  }
  const profiles = await prisma.kycProfile.updateMany({ where: { pan: { not: null }, user: { role: "TENANT" } }, data: { pan: null } });
  return { documents: trimmed, profiles: profiles.count };
}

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
      ...(x.pan ? { panMasked: maskPan(x.pan)! } : x.panHash && d.last4 ? { panMasked: `XXXXXX${d.last4}` } : {}),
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
  const role = (await tx.user.findUnique({ where: { id: userId }, select: { role: true } }))?.role;
  const data = {
    idVerifiedAt: id?.reviewedAt ?? null,
    idType: id?.type ?? null,
    incomeVerifiedAt: income?.reviewedAt ?? null,
    monthlyIncomePaise: income ? Number((income.extracted as Extracted).monthlyIncomePaise ?? 0) || null : null,
    ownershipVerifiedAt: own?.reviewedAt ?? null,
    // Full PAN only for owners (HRA receipts); tenants' PAN isn't stored.
    pan: pan && role === "OWNER" ? ((pan.extracted as Extracted).pan ?? null) : null,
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
