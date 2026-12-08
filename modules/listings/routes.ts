import { effectiveCapBps } from "../maintenance/credit";
import { Router, type Request } from "express";
import type { ListingStatus } from "../../generated/prisma/client";
import {
  enquiryInputSchema,
  listingReportSchema,
  listingInputSchema,
  listingSearchSchema,
  listingStatusChangeSchema,
  listingUpdateSchema,
  LISTING_STATUSES,
} from "../../contracts";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { authUser, optionalAuth, requireAuth, requireRole } from "../../middleware/auth";
import { enquiryDTO, enquiryInclude } from "../enquiries/serialize";
import { buildSearch } from "./search";
import { listingDTO, listingInclude } from "./serialize";
import { z } from "zod";

export const listingsRouter = Router();

/** Allowed manual status moves. LET is set only by lease activation; DRAFT is the creation state. */
const TRANSITIONS: Record<ListingStatus, ListingStatus[]> = {
  DRAFT: ["ACTIVE", "ARCHIVED"],
  ACTIVE: ["PAUSED", "ARCHIVED", "SOLD"],
  PAUSED: ["ACTIVE", "ARCHIVED", "SOLD"],
  LET: ["ARCHIVED"],
  SOLD: ["ARCHIVED"],
  ARCHIVED: [],
};
const EDITABLE: ListingStatus[] = ["DRAFT", "ACTIVE", "PAUSED"];

async function loadListing(id: string) {
  const l = await prisma.listing.findUnique({ where: { id }, include: listingInclude });
  if (!l) throw notFound("Listing");
  return l;
}

async function ownedListing(req: Request, id: string) {
  const me = authUser(req);
  const l = await loadListing(id);
  if (l.property.ownerId !== me.sub) throw forbidden();
  return l;
}

// ---------- Public search ----------
listingsRouter.get("/", async (req, res) => {
  const f = parse(listingSearchSchema, req.query);
  const { where, orderBy } = buildSearch(f);
  // Two plain reads; no transaction needed (a transaction holds one connection for
  // BEGIN/count/findMany/COMMIT and must win a connection within maxWait).
  const [total, rows] = await Promise.all([
    prisma.listing.count({ where }),
    prisma.listing.findMany({ where, orderBy, include: listingInclude, skip: (f.page - 1) * f.pageSize, take: f.pageSize }),
  ]);
  res.json({ items: await Promise.all(rows.map((l) => listingDTO(l))), page: f.page, pageSize: f.pageSize, total });
});

// ---------- Owner: my listings ----------
listingsRouter.get("/mine", requireAuth, requireRole("OWNER"), async (req, res) => {
  const me = authUser(req);
  const { status, propertyId } = parse(
    z.object({ status: z.enum(LISTING_STATUSES).optional(), propertyId: z.string().optional() }),
    req.query,
  );
  const rows = await prisma.listing.findMany({
    where: { property: { ownerId: me.sub }, status, propertyId },
    include: { ...listingInclude, _count: { select: { enquiries: true } } },
    orderBy: { createdAt: "desc" },
  });
  res.json({
    items: await Promise.all(rows.map(async (l) => ({ ...(await listingDTO(l, true)), enquiryCount: l._count.enquiries }))),
  });
});

listingsRouter.get("/:id", optionalAuth, async (req, res) => {
  const l = await loadListing(param(req, "id"));
  const me = req.auth;
  const isOwner = !!me && l.property.ownerId === me.sub;
  // Non-owners can see live listings, plus LET/SOLD ones so old links show "no longer available".
  if (!isOwner && !["ACTIVE", "LET", "SOLD"].includes(l.status)) throw notFound("Listing");
  const dto = await listingDTO(l, isOwner);
  if (l.kind === "RENT") dto.repairCreditCapBps = (await effectiveCapBps(prisma, l.propertyId)).bps;
  res.json(dto);
});

listingsRouter.post("/", requireAuth, requireRole("OWNER"), async (req, res) => {
  const me = authUser(req);
  const input = parse(listingInputSchema, req.body);
  const property = await prisma.property.findFirst({ where: { id: input.propertyId, deletedAt: null } });
  if (!property) throw notFound("Property");
  if (property.ownerId !== me.sub) throw forbidden();
  if (input.kind === "SALE" && property.type === "PG_ROOM") throw badRequest("PG rooms cannot be listed for sale");

  const data =
    input.kind === "RENT"
      ? {
          kind: input.kind,
          rentPaise: input.rentPaise,
          depositPaise: input.depositPaise,
          maintenancePaise: input.maintenancePaise,
          minLeaseMonths: input.minLeaseMonths,
          preferredTenants: input.preferredTenants,
          petsAllowed: input.petsAllowed,
          pricePaise: BigInt(input.rentPaise),
        }
      : {
          kind: input.kind,
          salePricePaise: BigInt(input.salePricePaise),
          priceNegotiable: input.priceNegotiable,
          pricePaise: BigInt(input.salePricePaise),
        };
  const l = await prisma.listing.create({
    data: {
      ...data,
      propertyId: property.id,
      title: input.title,
      description: input.description,
      availableFrom: input.availableFrom,
      houseRules: input.houseRules,
    },
    include: listingInclude,
  });
  res.status(201).json(await listingDTO(l, true));
});

listingsRouter.patch("/:id", requireAuth, requireRole("OWNER"), async (req, res) => {
  const l = await ownedListing(req, param(req, "id"));
  if (!EDITABLE.includes(l.status)) throw conflict(`A ${l.status.toLowerCase()} listing cannot be edited`);
  const input = parse(listingUpdateSchema, req.body);
  const rentFields = ["rentPaise", "depositPaise", "maintenancePaise", "minLeaseMonths", "preferredTenants", "petsAllowed"] as const;
  const saleFields = ["salePricePaise", "priceNegotiable"] as const;
  const wrong = l.kind === "RENT" ? saleFields.filter((k) => k in input) : rentFields.filter((k) => k in input);
  if (wrong.length) throw badRequest(`Fields not valid for a ${l.kind.toLowerCase()} listing: ${wrong.join(", ")}`);

  const { salePricePaise, ...rest } = input;
  const pricePaise =
    l.kind === "RENT" && input.rentPaise != null ? BigInt(input.rentPaise) : salePricePaise != null ? BigInt(salePricePaise) : undefined;
  const updated = await prisma.listing.update({
    where: { id: l.id },
    data: { ...rest, salePricePaise: salePricePaise != null ? BigInt(salePricePaise) : undefined, pricePaise },
    include: listingInclude,
  });
  res.json(await listingDTO(updated, true));
});

listingsRouter.post("/:id/status", requireAuth, requireRole("OWNER"), async (req, res) => {
  const l = await ownedListing(req, param(req, "id"));
  const { status } = parse(listingStatusChangeSchema, req.body);
  if (!TRANSITIONS[l.status].includes(status)) throw conflict(`Cannot move a listing from ${l.status} to ${status}`);
  if (status === "SOLD" && l.kind !== "SALE") throw badRequest("Only sale listings can be marked sold");
  if (status === "ACTIVE") {
    const live = await prisma.listing.findFirst({
      where: { propertyId: l.propertyId, kind: l.kind, status: { in: ["ACTIVE", "PAUSED"] }, NOT: { id: l.id } },
    });
    if (live) throw conflict("This property already has a live listing of this kind. Pause or archive it first.");
    if (l.kind === "RENT") {
      const openLease = await prisma.lease.findFirst({ where: { propertyId: l.propertyId, status: { in: ["ACTIVE", "PENDING_TENANT"] } } });
      if (openLease) throw conflict("This property has an active or pending lease");
    }
  }
  const updated = await prisma.listing.update({
    where: { id: l.id },
    data: { status, publishedAt: status === "ACTIVE" && !l.publishedAt ? new Date() : undefined },
    include: listingInclude,
  });
  res.json(await listingDTO(updated, true));
});

// ---------- Reports ----------
/** Any signed-in user except the owner can flag a live listing for admin review, once. */
listingsRouter.post("/:id/report", requireAuth, async (req, res) => {
  const me = authUser(req);
  const l = await loadListing(param(req, "id"));
  if (l.status !== "ACTIVE") throw notFound("Listing");
  if (l.property.ownerId === me.sub) throw badRequest("You cannot report your own listing");
  const input = parse(listingReportSchema, req.body);
  const existing = await prisma.listingReport.findUnique({ where: { listingId_reporterId: { listingId: l.id, reporterId: me.sub } } });
  if (existing) throw conflict("You have already reported this listing. Our team is reviewing it.");
  const r = await prisma.listingReport.create({ data: { listingId: l.id, reporterId: me.sub, reason: input.reason, details: input.details } });
  res.status(201).json({ id: r.id, status: r.status });
});

// ---------- Enquiries on a listing ----------
listingsRouter.post("/:id/enquiries", requireAuth, requireRole("TENANT"), async (req, res) => {
  const me = authUser(req);
  const l = await loadListing(param(req, "id"));
  if (l.status !== "ACTIVE") throw conflict("This listing is not accepting enquiries");
  if (l.property.ownerId === me.sub) throw badRequest("You cannot enquire on your own listing");
  const input = parse(enquiryInputSchema, req.body);
  if (input.moveInDate && l.kind === "SALE") throw badRequest("Move-in date applies to rent listings only");
  const existing = await prisma.enquiry.findUnique({ where: { listingId_fromUserId: { listingId: l.id, fromUserId: me.sub } } });
  if (existing) throw conflict("You have already enquired about this listing");
  const e = await prisma.enquiry.create({
    data: { listingId: l.id, fromUserId: me.sub, message: input.message, phone: input.phone, moveInDate: input.moveInDate },
    include: enquiryInclude,
  });
  res.status(201).json(enquiryDTO(e));
});

listingsRouter.get("/:id/enquiries", requireAuth, requireRole("OWNER"), async (req, res) => {
  const l = await ownedListing(req, param(req, "id"));
  const rows = await prisma.enquiry.findMany({ where: { listingId: l.id }, include: enquiryInclude, orderBy: { createdAt: "desc" } });
  res.json({ items: rows.map(enquiryDTO) });
});
