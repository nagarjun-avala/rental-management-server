/**
 * Admin stage 5: KYC review queue.
 *   GET  /admin/kyc?status&type&role&q        queue (oldest first while pending) with waiting hours and flags
 *   GET  /admin/kyc/users/:userId             one user's documents, references and verification summary
 *   POST /admin/kyc/documents/:id/decide      approve or reject (kyc.manage); audited as kyc.approve / kyc.reject
 * Viewing file links is kyc.read (Super, Trust and safety, Support). Links last 5 minutes.
 */
import { Router } from "express";
import type { KycDocument, Prisma } from "../../generated/prisma/client";
import { adminKycQuerySchema, KYC_DOC_INFO, kycDecideSchema, kycDocLabel, kycNo, type AdminKycItemDTO, type AdminKycListDTO, type AdminKycUserDTO } from "../../contracts";
import { notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { queueScoreRefresh } from "../scores/hooks";
import { badgesFor, decideDocument, documentDTO, maskPan, referenceDTO } from "../kyc/service";
import { recordAudit } from "./audit";
import { currentAdmin, requirePermission } from "./guard";

export const adminKycRouter = Router();
const HOUR = 3_600_000;
const addMonthsSameDay = (d: Date, n: number) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, d.getUTCDate()));
const DAY = 86_400_000;

type Row = KycDocument & { user: { id: string; name: string; email: string; role: "OWNER" | "TENANT" } };

async function itemDTOs(rows: Row[]): Promise<AdminKycItemDTO[]> {
  if (!rows.length) return [];
  const shas = rows.map((r) => r.sha256);
  const dupes = await prisma.kycDocument.findMany({ where: { sha256: { in: shas }, status: { notIn: ["REJECTED"] } }, select: { id: true, sha256: true, userId: true } });
  const pans = rows.map((r) => (r.extracted as { pan?: string }).pan).filter((p): p is string => !!p);
  const panOwners = pans.length ? await prisma.kycProfile.findMany({ where: { pan: { in: pans }, panVerifiedAt: { not: null } }, select: { userId: true, pan: true } }) : [];
  const adminIds = [...new Set(rows.map((r) => r.reviewedByAdminId).filter((x): x is string => !!x))];
  const admins = new Map((await prisma.admin.findMany({ where: { id: { in: adminIds } }, select: { id: true, name: true } })).map((a) => [a.id, a]));
  const now = Date.now();
  return Promise.all(
    rows.map(async (r) => {
      const flags: string[] = [];
      if (dupes.some((d) => d.sha256 === r.sha256 && d.userId !== r.userId)) flags.push("Same file used on another account");
      const pan = (r.extracted as { pan?: string }).pan;
      if (pan && panOwners.some((p) => p.pan === pan && p.userId !== r.userId)) flags.push("PAN already verified on another account");
      if (r.type === "ID_AADHAAR") flags.push("Check the copy is masked (only the last 4 digits visible)");
      return {
        ...(await documentDTO(r, true)),
        user: r.user,
        waitingHours: Math.round(((r.reviewedAt?.getTime() ?? now) - r.createdAt.getTime()) / HOUR),
        verifiedBy: r.verifiedBy,
        reviewedBy: r.reviewedByAdminId ? (admins.get(r.reviewedByAdminId) ?? null) : null,
        flags,
      };
    }),
  );
}

const userSelect = { user: { select: { id: true, name: true, email: true, role: true } } } as const;

adminKycRouter.get("/", requirePermission("kyc.read"), async (req, res) => {
  const q = parse(adminKycQuerySchema, req.query);
  const status = q.status ?? "PENDING";
  const where: Prisma.KycDocumentWhereInput = {
    status,
    ...(q.type ? { type: q.type } : {}),
    ...(q.role || q.q
      ? { user: { ...(q.role ? { role: q.role } : {}), ...(q.q ? { OR: [{ name: { contains: q.q, mode: "insensitive" } }, { email: { contains: q.q, mode: "insensitive" } }] } : {}) } }
      : {}),
  };
  const weekAgo = new Date(Date.now() - 7 * DAY);
  const [rows, total, pending, oldest, approved7d, rejected7d, verifiedUsers] = await Promise.all([
    prisma.kycDocument.findMany({ where, include: userSelect, orderBy: { createdAt: status === "PENDING" ? "asc" : "desc" }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    prisma.kycDocument.count({ where }),
    prisma.kycDocument.count({ where: { status: "PENDING" } }),
    prisma.kycDocument.findFirst({ where: { status: "PENDING" }, orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
    prisma.kycDocument.count({ where: { status: "APPROVED", reviewedAt: { gte: weekAgo } } }),
    prisma.kycDocument.count({ where: { status: "REJECTED", reviewedAt: { gte: weekAgo } } }),
    prisma.kycProfile.count({ where: { OR: [{ idVerifiedAt: { not: null } }, { panVerifiedAt: { not: null } }] } }),
  ]);
  const body: AdminKycListDTO = {
    items: await itemDTOs(rows as Row[]),
    page: q.page,
    pageSize: q.pageSize,
    total,
    stats: { pending, oldestWaitingHours: oldest ? Math.round((Date.now() - oldest.createdAt.getTime()) / HOUR) : 0, approved7d, rejected7d, verifiedUsers },
  };
  res.json(body);
});

adminKycRouter.get("/users/:userId", requirePermission("kyc.read"), async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: param(req, "userId") }, select: { id: true, name: true, email: true, role: true } });
  if (!user) throw notFound("User");
  const [docs, refs, profile, badges] = await Promise.all([
    prisma.kycDocument.findMany({ where: { userId: user.id }, include: userSelect, orderBy: { createdAt: "desc" } }),
    prisma.reference.findMany({ where: { tenantId: user.id }, orderBy: { createdAt: "asc" } }),
    prisma.kycProfile.findUnique({ where: { userId: user.id } }),
    badgesFor([user.id]),
  ]);
  const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;
  const body: AdminKycUserDTO = {
    user,
    badges: badges.get(user.id) ?? [],
    profile: {
      legalName: profile?.legalName ?? null, panMasked: maskPan(profile?.pan), monthlyIncomePaise: profile?.monthlyIncomePaise ?? null,
      idVerifiedAt: iso(profile?.idVerifiedAt), incomeVerifiedAt: iso(profile?.incomeVerifiedAt), ownershipVerifiedAt: iso(profile?.ownershipVerifiedAt), panVerifiedAt: iso(profile?.panVerifiedAt),
    },
    documents: await itemDTOs(docs as Row[]),
    references: refs.map(referenceDTO),
  };
  res.json(body);
});

adminKycRouter.post("/documents/:id/decide", requirePermission("kyc.manage"), async (req, res) => {
  const admin = currentAdmin(req);
  const input = parse(kycDecideSchema, req.body);
  const id = param(req, "id");
  const doc = await prisma.kycDocument.findUnique({ where: { id }, include: userSelect });
  if (!doc) throw notFound("Document");
  // Income proof counts for 12 months unless the admin sets another date.
  const defaultExpiry = KYC_DOC_INFO[doc.type].group === "INCOME" ? addMonthsSameDay(new Date(), 12) : undefined;
  await prisma.$transaction(async (tx) => {
    await decideDocument(id, {
      decision: input.decision,
      reason: input.reason,
      legalName: input.legalName,
      expiresAt: input.expiresAt ? new Date(input.expiresAt) : defaultExpiry,
      monthlyIncomePaise: input.monthlyIncomePaise,
      verifiedBy: "manual",
      adminId: admin.id,
    }, tx);
    await recordAudit(tx, req, {
      action: input.decision === "APPROVE" ? "kyc.approve" : "kyc.reject",
      targetType: "kyc_document",
      targetId: doc.id,
      targetLabel: `${kycNo(doc.seq)} ${kycDocLabel(doc.type)} · ${doc.user.name}`,
      reason: input.decision === "REJECT" ? (input.reason ?? null) : null,
      note: input.decision === "APPROVE" && input.legalName ? `Legal name: ${input.legalName}` : null,
    });
  });
  queueScoreRefresh(doc.userId);
  const fresh = await prisma.kycDocument.findUniqueOrThrow({ where: { id }, include: userSelect });
  res.json((await itemDTOs([fresh as Row]))[0]);
});
