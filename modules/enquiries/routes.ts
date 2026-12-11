import { Router, type Request } from "express";
import { enquiryStatusSchema, SCORE_SHARE_CONSENT_VERSION } from "../../contracts";
import { conflict, forbidden, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { authUser, requireAuth, requireRole } from "../../middleware/auth";
import { applicantScore } from "../scores/routes";
import { trustFor } from "../reviews/routes";
import { enquiryDTO, enquiryInclude } from "./serialize";

export const enquiriesRouter = Router();
enquiriesRouter.use(requireAuth);

/** Tenant: enquiries I sent. */
enquiriesRouter.get("/sent", requireRole("TENANT"), async (req, res) => {
  const me = authUser(req);
  const rows = await prisma.enquiry.findMany({ where: { fromUserId: me.sub }, include: enquiryInclude, orderBy: { createdAt: "desc" } });
  res.json({ items: rows.map(enquiryDTO) });
});

/** Owner: enquiries on all my listings. */
enquiriesRouter.get("/received", requireRole("OWNER"), async (req, res) => {
  const me = authUser(req);
  const rows = await prisma.enquiry.findMany({
    where: { listing: { property: { ownerId: me.sub } } },
    include: enquiryInclude,
    orderBy: { createdAt: "desc" },
  });
  // Phase 5: applicants' verification badges and ratings.
  const trust = await trustFor(rows.map((r) => r.fromUserId), me.sub);
  res.json({ items: rows.map((r) => ({ ...enquiryDTO(r), applicantTrust: trust.get(r.fromUserId) })) });
});

enquiriesRouter.patch("/:id", requireRole("OWNER"), async (req, res) => {
  const me = authUser(req);
  const e = await prisma.enquiry.findUnique({ where: { id: param(req, "id") }, include: { listing: { include: { property: true } } } });
  if (!e) throw notFound("Enquiry");
  if (e.listing.property.ownerId !== me.sub) throw forbidden();
  const { status } = parse(enquiryStatusSchema, req.body);
  const updated = await prisma.enquiry.update({ where: { id: e.id }, data: { status }, include: enquiryInclude });
  res.json(enquiryDTO(updated));
});

// ---------- Phase 4: score sharing (D4.2: per enquiry, by consent, revocable) ----------

async function myEnquiry(req: Request) {
  const me = authUser(req);
  const e = await prisma.enquiry.findUnique({ where: { id: param(req, "id") }, include: { listing: { include: { property: { select: { ownerId: true } } } } } });
  if (!e || e.fromUserId !== me.sub) throw notFound("Enquiry");
  return e;
}

/** Tenant: let this listing's owner see my score and breakdown. */
enquiriesRouter.post("/:id/share-score", requireRole("TENANT"), async (req, res) => {
  const e = await myEnquiry(req);
  if (e.listing.kind !== "RENT") throw conflict("Scores are shared on rent enquiries only");
  await prisma.scoreShare.upsert({
    where: { enquiryId: e.id },
    create: { enquiryId: e.id, tenantId: e.fromUserId, ownerId: e.listing.property.ownerId, consentVersion: SCORE_SHARE_CONSENT_VERSION },
    // Sharing again is a fresh consent to the current text (updatedAt records when).
    update: { revokedAt: null, consentVersion: SCORE_SHARE_CONSENT_VERSION },
  });
  const updated = await prisma.enquiry.findUniqueOrThrow({ where: { id: e.id }, include: enquiryInclude });
  res.json(enquiryDTO(updated));
});

/** Tenant: stop sharing. The owner keeps only the number shown when I applied, if I shared then. */
enquiriesRouter.delete("/:id/share-score", requireRole("TENANT"), async (req, res) => {
  const e = await myEnquiry(req);
  await prisma.scoreShare.updateMany({ where: { enquiryId: e.id, revokedAt: null }, data: { revokedAt: new Date() } });
  const updated = await prisma.enquiry.findUniqueOrThrow({ where: { id: e.id }, include: enquiryInclude });
  res.json(enquiryDTO(updated));
});

/** Owner: the applicant's score, only while they share it with me for this enquiry. */
enquiriesRouter.get("/:id/applicant-score", requireRole("OWNER"), async (req, res) => {
  const me = authUser(req);
  const e = await prisma.enquiry.findUnique({ where: { id: param(req, "id") }, include: { listing: { include: { property: { select: { ownerId: true } } } }, scoreShare: true } });
  if (!e || e.listing.property.ownerId !== me.sub) throw notFound("Enquiry");
  if (!e.scoreShare || e.scoreShare.revokedAt || e.scoreShare.ownerId !== me.sub) throw forbidden("This applicant hasn't shared their HomeTrust score with you");
  res.json(await applicantScore(e.fromUserId, "enquiry"));
});
