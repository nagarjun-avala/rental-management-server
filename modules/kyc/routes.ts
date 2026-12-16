/**
 * Phase 5 KYC for owners and tenants.
 *   GET    /kyc/me                      my steps, badges, documents (with 5-minute file links) and references
 *   POST   /kyc/documents/upload-url    presigned PUT into private storage (kyc/<userId>/...)
 *   POST   /kyc/documents               submit an uploaded file for review
 *   DELETE /kyc/documents/:id           withdraw a document still waiting for review
 *   POST   /kyc/references              tenant adds a reference; the response has the link to send them
 *   DELETE /kyc/references/:id          remove a reference
 *   GET    /references/:token           public: what the reference is asked to confirm
 *   POST   /references/:token           public: confirm or decline
 * D5.1 (Advaith 2026-12-08): admins check documents in the KYC queue; providers plug in via provider.ts.
 */
import crypto from "node:crypto";
import { Router } from "express";
import { limiter as rateLimit, uploadLimiter } from "../../lib/rate-limit";
import { Prisma } from "../../generated/prisma/client";
import {
  KYC_DOC_INFO,
  kycDocLabel,
  kycDocumentInputSchema,
  kycUploadRequestSchema,
  MAX_REFERENCES,
  referenceAnswerSchema,
  referenceInputSchema,
  type KycMeDTO,
  type ReferenceRequestDTO,
} from "../../contracts";
import { config } from "../../config";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { logger } from "../../lib/logger";
import { notify } from "../../lib/notify";
import { prisma } from "../../lib/prisma";
import { storage } from "../../lib/storage";
import { authUser, requireAuth, requireRole } from "../../middleware/auth";
import { newKey } from "../maintenance/shared";
import { queueScoreRefresh } from "../scores/hooks";
import { kycProvider } from "./provider";
import { badgesFor, decideDocument, docTypeAllowed, documentDTO, maskPan, panFields, panHash, referenceDTO, stepsFor, verifiedPanOwners } from "./service";

export const kycRouter = Router();
export const referencesRouter = Router();

const sha = (v: string) => crypto.createHash("sha256").update(v).digest("hex");

kycRouter.use(requireAuth);

kycRouter.get("/me", async (req, res) => {
  const me = authUser(req);
  const [docs, refs, profile, badges] = await Promise.all([
    prisma.kycDocument.findMany({ where: { userId: me.sub }, orderBy: { createdAt: "desc" } }),
    prisma.reference.findMany({ where: { tenantId: me.sub }, orderBy: { createdAt: "asc" } }),
    prisma.kycProfile.findUnique({ where: { userId: me.sub } }),
    badgesFor([me.sub]),
  ]);
  const body: KycMeDTO = {
    role: me.role,
    badges: badges.get(me.sub) ?? [],
    steps: stepsFor(me.role, docs, refs),
    // Replaced ones are history; keep the list to what matters.
    documents: await Promise.all(docs.filter((d) => d.status !== "REPLACED").map((d) => documentDTO(d, d.status === "PENDING" || d.status === "APPROVED"))),
    references: refs.map(referenceDTO),
    profile: { legalName: profile?.legalName ?? null, panMasked: maskPan(profile?.pan), monthlyIncomePaise: profile?.monthlyIncomePaise ?? null },
  };
  res.json(body);
});

kycRouter.post("/documents/upload-url", uploadLimiter, async (req, res) => {
  const me = authUser(req);
  const input = parse(kycUploadRequestSchema, req.body);
  if (!docTypeAllowed(me.role, input.type)) throw badRequest(`${kycDocLabel(input.type)} isn't used for ${me.role.toLowerCase()}s`);
  const key = newKey("kyc", me.sub, input.contentType);
  res.status(201).json({ key, upload: await storage.createUploadUrl(key, input.contentType, input.sizeBytes) });
});

kycRouter.post("/documents", async (req, res) => {
  const me = authUser(req);
  const input = parse(kycDocumentInputSchema, req.body);
  if (!docTypeAllowed(me.role, input.type)) throw badRequest(`${kycDocLabel(input.type)} isn't used for ${me.role.toLowerCase()}s`);
  if (!input.key.startsWith(`kyc/${me.sub}/`)) throw badRequest("Upload the file first");
  const file = await storage.read(input.key);
  if (!file) throw badRequest("File not found. Upload it before sending.");
  const hash = crypto.createHash("sha256").update(file).digest("hex");
  const ext = input.key.split(".").pop();
  const contentType = ext === "pdf" ? "application/pdf" : ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";

  let propertyTitle: string | undefined;
  if (KYC_DOC_INFO[input.type].group === "OWNERSHIP" && input.propertyId) {
    const p = await prisma.property.findFirst({ where: { id: input.propertyId, ownerId: me.sub, deletedAt: null }, select: { title: true } });
    if (!p) throw badRequest("That property isn't yours");
    propertyTitle = p.title;
  }
  if (input.type === "ID_PAN") {
    // The same PAN verified on another account is a red flag for admins, not a hard stop (shared family PAN cards happen).
    const other = ((await verifiedPanOwners([panHash(input.pan!)])).get(panHash(input.pan!)) ?? []).filter((u) => u !== me.sub).length;
    if (other) logger.warn({ userId: me.sub }, "PAN already verified on another account");
  }
  const pending = await prisma.kycDocument.findFirst({ where: { userId: me.sub, type: input.type, status: "PENDING" }, select: { id: true } });
  if (pending) throw conflict(`Your ${kycDocLabel(input.type)} is already waiting for review. Withdraw it to send another.`);

  const extracted = {
    ...(input.monthlyIncomePaise ? { monthlyIncomePaise: input.monthlyIncomePaise } : {}),
    ...(input.employer ? { employer: input.employer } : {}),
    ...(input.propertyId ? { propertyId: input.propertyId, propertyTitle } : {}),
    ...(input.note ? { note: input.note } : {}),
    // Tenants: only last4 (on the document) and a hash; owners keep the full PAN for HRA receipts.
    ...(input.pan ? panFields(me.role, input.pan) : {}),
  };
  let doc;
  try {
    // An approved document of the same type stays in force until the new one is decided (then it is REPLACED).
    // The partial unique index allows one PENDING/APPROVED per type, so the approved one moves aside meanwhile.
    doc = await prisma.$transaction(async (tx) => {
      const approved = await tx.kycDocument.findFirst({ where: { userId: me.sub, type: input.type, status: "APPROVED" }, select: { id: true } });
      if (approved) throw conflict(`Your ${kycDocLabel(input.type)} is already verified`);
      return tx.kycDocument.create({
        data: { userId: me.sub, type: input.type, key: input.key, contentType, sha256: hash, last4: input.pan ? input.pan.slice(-4) : (input.last4 ?? null), extracted },
      });
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw conflict("This file was already submitted");
    throw err;
  }
  // D5.1: a provider may decide right away; the manual provider leaves it for the admin queue.
  const provider = kycProvider();
  try {
    const auto = await provider.submit(doc);
    if (auto) {
      await prisma.$transaction((tx) => decideDocument(doc.id, { ...auto, verifiedBy: provider.name }, tx));
      queueScoreRefresh(me.sub);
    }
  } catch (err) {
    logger.warn({ err, docId: doc.id, provider: provider.name }, "KYC provider check failed; left for the admin queue");
  }
  const fresh = await prisma.kycDocument.findUniqueOrThrow({ where: { id: doc.id } });
  res.status(201).json(await documentDTO(fresh, true));
});

kycRouter.delete("/documents/:id", async (req, res) => {
  const me = authUser(req);
  const d = await prisma.kycDocument.findFirst({ where: { id: param(req, "id"), userId: me.sub } });
  if (!d) throw notFound("Document");
  if (d.status !== "PENDING") throw conflict("Only a document still waiting for review can be withdrawn");
  await prisma.kycDocument.delete({ where: { id: d.id } });
  await storage.remove(d.key).catch(() => undefined);
  res.status(204).end();
});

// ---------- References (tenants) ----------
kycRouter.post("/references", requireRole("TENANT"), async (req, res) => {
  const me = authUser(req);
  const input = parse(referenceInputSchema, req.body);
  const live = await prisma.reference.count({ where: { tenantId: me.sub, declinedAt: null } });
  if (live >= MAX_REFERENCES) throw conflict(`You can add up to ${MAX_REFERENCES} references. Remove one to add another.`);
  const token = crypto.randomBytes(24).toString("base64url");
  const r = await prisma.reference.create({ data: { tenantId: me.sub, name: input.name, relation: input.relation, phone: input.phone ?? null, email: input.email ?? null, tokenHash: sha(token) } });
  res.status(201).json({ ...referenceDTO(r), confirmUrl: `${config.TENANT_APP_URL.replace(/\/$/, "")}/references/${token}` });
});

kycRouter.delete("/references/:id", requireRole("TENANT"), async (req, res) => {
  const me = authUser(req);
  const r = await prisma.reference.findFirst({ where: { id: param(req, "id"), tenantId: me.sub } });
  if (!r) throw notFound("Reference");
  if (r.confirmedAt) throw forbidden("A confirmed reference stays on your record");
  await prisma.reference.delete({ where: { id: r.id } });
  res.status(204).end();
});

// ---------- Public reference confirmation ----------
const refLimiter = rateLimit("references", { windowMs: 15 * 60_000, limit: 30 });
referencesRouter.use(refLimiter);

async function byToken(token: string) {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) throw notFound("Reference request");
  const r = await prisma.reference.findUnique({ where: { tokenHash: sha(token) }, include: { tenant: { select: { name: true } } } });
  if (!r) throw notFound("Reference request");
  return r;
}

referencesRouter.get("/:token", async (req, res) => {
  const r = await byToken(param(req, "token"));
  const body: ReferenceRequestDTO = { tenantName: r.tenant.name, name: r.name, relation: r.relation, status: referenceDTO(r).status };
  res.json(body);
});

referencesRouter.post("/:token", async (req, res) => {
  const r = await byToken(param(req, "token"));
  const input = parse(referenceAnswerSchema, req.body);
  if (r.confirmedAt || r.declinedAt) throw conflict("This reference was already answered");
  const now = new Date();
  await prisma.reference.update({ where: { id: r.id }, data: input.decision === "CONFIRM" ? { confirmedAt: now, note: input.note ?? null } : { declinedAt: now, note: input.note ?? null } });
  await notify({
    userId: r.tenantId,
    type: input.decision === "CONFIRM" ? "reference.confirmed" : "reference.declined",
    title: input.decision === "CONFIRM" ? `${r.name} confirmed your reference` : `${r.name} declined to be a reference`,
    link: "/verification",
  });
  if (input.decision === "CONFIRM") queueScoreRefresh(r.tenantId);
  res.json({ ok: true, status: input.decision === "CONFIRM" ? "CONFIRMED" : "DECLINED" });
});
