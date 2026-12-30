import { homeRatingOf, homeReviews, ratingSummary, trustFor } from "../reviews/routes";
import { effectiveCapBps } from "../maintenance/credit";
import { Router, type Request } from "express";
import type { ListingStatus, Prisma } from "../../generated/prisma/client";
import {
  enquiryInputSchema,
  HTS_MODEL,
  listingReportSchema,
  listingInputSchema,
  listingSearchSchema,
  listingStatusChangeSchema,
  listingUpdateSchema,
  LISTING_STATUSES,
  MAP_PIN_LIMIT,
  searchBounds,
  searchBoundsIssue,
  type ListingMapDTO,
  scoreBandOf,
  SCORE_SHARE_CONSENT_VERSION,
} from "../../contracts";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { OWN_LISTING_MESSAGE, samePerson } from "../../lib/same-person";
import { authUser, optionalAuth, requireAuth, requireRole } from "../../middleware/auth";
import { enquiryDTO, enquiryInclude } from "../enquiries/serialize";
import { cached, keyOf } from "../../lib/cache";
import { config } from "../../config";
import { invalidateListings, LISTING_NS, SEARCH_NS } from "./cache";
import { queueSavedSearchAlerts } from "../saved-searches/alerts";
import { buildSearch, ownerRatingWhere } from "./search";
import { listingDTO, listingInclude } from "./serialize";
import { z } from "zod";
import { storage } from "../../lib/storage";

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
/** Parses the search filters and adds "only homes I qualify for", shared by the list and the map. */
async function publicSearch(req: Request) {
  const f = parse(listingSearchSchema, req.query);
  const boundsIssue = searchBoundsIssue(f);
  if (boundsIssue) throw badRequest(boundsIssue);
  const { where, orderBy } = buildSearch(f);
  // Phase 4: "only homes I qualify for" uses the signed-in tenant's own score (no score yet = homes with no minimum).
  let mine: number | null | undefined;
  if ((f.qualifies || f.qualifyScore) && f.kind === "RENT") {
    const u = !f.qualifyScore && req.auth?.role === "TENANT" ? await prisma.user.findUnique({ where: { id: req.auth.sub }, select: { trustScore: true } }) : null;
    mine = f.qualifyScore ?? u?.trustScore ?? null;
    (where.AND as Prisma.ListingWhereInput[]).push(mine == null ? { minScore: null } : { OR: [{ minScore: null }, { minScore: { lte: mine } }] });
  }
  return { f, where, orderBy, mine };
}

listingsRouter.get("/", optionalAuth, async (req, res) => {
  const { f, where, orderBy, mine } = await publicSearch(req);
  // The page is the same for everyone who sends these filters (and qualifies with the same score), so it is cached
  // by those alone: no user ID in the key, nothing viewer-specific in the body.
  // The key holds every parsed filter (minOwnerRating and includeUnratedOwners included).
  const { value, hit } = await cached(keyOf({ f, mine }), config.CACHE_SEARCH_TTL_SECONDS, async () => {
    const byOwner = await ownerRatingWhere(f);
    if (byOwner) (where.AND as Prisma.ListingWhereInput[]).push(byOwner);
    // Two plain reads; no transaction needed (a transaction holds one connection for
    // BEGIN/count/findMany/COMMIT and must win a connection within maxWait).
    const [total, rows] = await Promise.all([
      prisma.listing.count({ where }),
      prisma.listing.findMany({ where, orderBy, include: listingInclude, skip: (f.page - 1) * f.pageSize, take: f.pageSize }),
    ]);
    // Reviews: the home's own rating and the owner's rating on every card (owner ratings are public, D5.2).
    const ownerRatings = await ratingSummary([...new Set(rows.map((l) => l.property.ownerId))]);
    const items = await Promise.all(
      rows.map(async (l) => ({ ...(await listingDTO(l)), homeRating: homeRatingOf(l.property), ownerRating: ownerRatings.get(l.property.ownerId) ?? { average: null, count: 0 } })),
    );
    return { items, page: f.page, pageSize: f.pageSize, total };
  }, SEARCH_NS);
  res.set("X-Cache", hit ? "HIT" : "MISS").json(value);
});

/**
 * Map search: the same filters as GET /listings (page and pageSize ignored), as light pins for every pinned home,
 * at most MAP_PIN_LIMIT (sorted like the list, so the first pins are the ones the list shows first).
 * Pins carry the public coordinates (rounded to about 1 km), never the street address. Cached like the list.
 */
listingsRouter.get("/map", optionalAuth, async (req, res) => {
  const { f, where, orderBy, mine } = await publicSearch(req);
  const { page: _p, pageSize: _s, ...filters } = f;
  const { value, hit } = await cached(keyOf({ map: filters, mine }), config.CACHE_SEARCH_TTL_SECONDS, async (): Promise<ListingMapDTO> => {
    const byOwner = await ownerRatingWhere(f);
    if (byOwner) (where.AND as Prisma.ListingWhereInput[]).push(byOwner);
    const pinned: Prisma.ListingWhereInput = { AND: [where, { property: { latitude: { not: null }, longitude: { not: null } } }] };
    const [total, unpinned, rows] = await Promise.all([
      prisma.listing.count({ where: pinned }),
      searchBounds(f) ? 0 : prisma.listing.count({ where: { AND: [where, { property: { OR: [{ latitude: null }, { longitude: null }] } }] } }),
      prisma.listing.findMany({
        where: pinned,
        orderBy,
        take: MAP_PIN_LIMIT,
        include: { property: { include: { photos: { where: { status: "READY" }, orderBy: { sortOrder: "asc" }, take: 1 } } } },
      }),
    ]);
    const round = (n: number) => Math.round(n * 100) / 100;
    const pins = await Promise.all(
      rows.map(async (l) => ({
        id: l.id,
        kind: l.kind,
        title: l.title,
        latitude: round(l.property.latitude!),
        longitude: round(l.property.longitude!),
        pricePaise: Number(l.pricePaise),
        bedrooms: l.property.bedrooms,
        locality: l.property.locality,
        city: l.property.city,
        photoUrl: l.property.photos[0] ? await storage.publicUrl(l.property.photos[0].storageKey) : null,
      })),
    );
    return { pins, total, unpinned };
  }, SEARCH_NS);
  res.set("X-Cache", hit ? "HIT" : "MISS").json(value);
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

/** The listing page as anyone but its owner sees it. Undefined (not cached) when it is not public. */
async function publicDetail(l: Awaited<ReturnType<typeof loadListing>>, viewerId: string | undefined, isOwner: boolean) {
  const dto = await listingDTO(l, isOwner);
  if (l.kind === "RENT") dto.repairCreditCapBps = (await effectiveCapBps(prisma, l.propertyId)).bps;
  // Phase 4: tenants see the owner's HomeTrust score on the listing (owner scores are about how they let homes).
  const owner = await prisma.user.findUnique({ where: { id: l.property.ownerId }, select: { trustScore: true, trustConfidence: true } });
  dto.ownerScore = owner?.trustScore != null ? { score: owner.trustScore, band: scoreBandOf(owner.trustScore), lowConfidence: (owner.trustConfidence ?? 0) < HTS_MODEL.lowConfidence } : null;
  // Phase 5: "ID verified owner", "Ownership verified" and the owner's rating.
  // Owner ratings are public (D5.2), so for anyone but the owner this does not depend on who is asking.
  dto.ownerTrust = (await trustFor([l.property.ownerId], viewerId)).get(l.property.ownerId);
  dto.ownerRating = dto.ownerTrust?.rating ?? { average: null, count: 0 };
  dto.homeRating = homeRatingOf(l.property);
  return dto;
}

const PUBLIC_STATUSES: ListingStatus[] = ["ACTIVE", "LET", "SOLD"];

listingsRouter.get("/:id", optionalAuth, async (req, res) => {
  const id = param(req, "id");
  const me = req.auth;
  type Entry = { ownerId: string; body: Awaited<ReturnType<typeof publicDetail>> };
  let loaded: Awaited<ReturnType<typeof loadListing>> | undefined;
  // Cached only as a non-owner sees a public listing; built without a viewer so nothing personal is stored.
  const { value, hit } = await cached<Entry | undefined>(id, config.CACHE_LISTING_TTL_SECONDS, async () => {
    loaded = await loadListing(id);
    if (!PUBLIC_STATUSES.includes(loaded.status)) return undefined;
    return { ownerId: loaded.property.ownerId, body: await publicDetail(loaded, undefined, false) };
  }, LISTING_NS);
  const isOwner = !!me && (value ? value.ownerId === me.sub : loaded?.property.ownerId === me.sub);
  if (value && !isOwner) {
    res.set("X-Cache", hit ? "HIT" : "MISS").json(value.body);
    return;
  }
  const l = loaded ?? (await loadListing(id));
  // Non-owners can see live listings, plus LET/SOLD ones so old links show "no longer available".
  if (!isOwner && !PUBLIC_STATUSES.includes(l.status)) throw notFound("Listing");
  res.json(await publicDetail(l, me?.sub, isOwner));
});

/** Reviews of the home behind a listing, by its past tenants. Public, like the listing. */
listingsRouter.get("/:id/reviews", optionalAuth, async (req, res) => {
  const l = await loadListing(param(req, "id"));
  const isOwner = !!req.auth && l.property.ownerId === req.auth.sub;
  if (!isOwner && !["ACTIVE", "LET", "SOLD"].includes(l.status)) throw notFound("Listing");
  res.json(await homeReviews(l.propertyId));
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
          minScore: input.minScore,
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
  await invalidateListings();
  res.status(201).json(await listingDTO(l, true));
});

listingsRouter.patch("/:id", requireAuth, requireRole("OWNER"), async (req, res) => {
  const l = await ownedListing(req, param(req, "id"));
  if (!EDITABLE.includes(l.status)) throw conflict(`A ${l.status.toLowerCase()} listing cannot be edited`);
  const input = parse(listingUpdateSchema, req.body);
  const rentFields = ["rentPaise", "depositPaise", "maintenancePaise", "minLeaseMonths", "preferredTenants", "petsAllowed", "minScore"] as const;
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
  await invalidateListings();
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
  await invalidateListings();
  // A home going live for the first time alerts tenants whose saved searches match it (in the background).
  if (status === "ACTIVE" && !l.publishedAt) queueSavedSearchAlerts(l.id);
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
  if (await samePerson(l.property.ownerId, me.sub)) throw badRequest(OWN_LISTING_MESSAGE);
  const input = parse(enquiryInputSchema, req.body);
  if (input.moveInDate && l.kind === "SALE") throw badRequest("Move-in date applies to rent listings only");
  const existing = await prisma.enquiry.findUnique({ where: { listingId_fromUserId: { listingId: l.id, fromUserId: me.sub } } });
  if (existing) throw conflict("You have already enquired about this listing");
  if ((input.shareScore || input.offerKind) && l.kind !== "RENT") throw badRequest("Scores and offers apply to rent listings only");
  // Phase 4: the score at the time of applying is kept on the enquiry, but the owner sees it only if shared.
  const tenant = input.shareScore ? await prisma.user.findUnique({ where: { id: me.sub }, select: { trustScore: true } }) : null;
  const e = await prisma.$transaction(async (tx) => {
    const created = await tx.enquiry.create({
      data: {
        listingId: l.id, fromUserId: me.sub, message: input.message, phone: input.phone, moveInDate: input.moveInDate,
        scoreAtApply: tenant?.trustScore ?? null, offerKind: input.offerKind ?? null, offerNote: input.offerKind ? (input.offerNote ?? null) : null,
      },
    });
    if (input.shareScore) await tx.scoreShare.create({ data: { enquiryId: created.id, tenantId: me.sub, ownerId: l.property.ownerId, consentVersion: SCORE_SHARE_CONSENT_VERSION } });
    return tx.enquiry.findUniqueOrThrow({ where: { id: created.id }, include: enquiryInclude });
  });
  res.status(201).json(enquiryDTO(e));
});

listingsRouter.get("/:id/enquiries", requireAuth, requireRole("OWNER"), async (req, res) => {
  const l = await ownedListing(req, param(req, "id"));
  const rows = await prisma.enquiry.findMany({ where: { listingId: l.id }, include: enquiryInclude, orderBy: { createdAt: "desc" } });
  const trust = await trustFor(rows.map((r) => r.fromUserId), l.property.ownerId);
  res.json({ items: rows.map((r) => ({ ...enquiryDTO(r), applicantTrust: trust.get(r.fromUserId) })) });
});
