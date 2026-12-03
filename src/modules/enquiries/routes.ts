import { Router } from "express";
import { enquiryStatusSchema } from "../../contracts";
import { forbidden, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { authUser, requireAuth, requireRole } from "../../middleware/auth";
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
  res.json({ items: rows.map(enquiryDTO) });
});

enquiriesRouter.patch("/:id", requireRole("OWNER"), async (req, res) => {
  const me = authUser(req);
  const e = await prisma.enquiry.findUnique({ where: { id: param(req, "id") }, include: { listing: { include: { property: true } } } });
  if (!e) throw notFound("Enquiry");
  if (e.listing.property.ownerId !== me.sub && me.role !== "ADMIN") throw forbidden();
  const { status } = parse(enquiryStatusSchema, req.body);
  const updated = await prisma.enquiry.update({ where: { id: e.id }, data: { status }, include: enquiryInclude });
  res.json(enquiryDTO(updated));
});
