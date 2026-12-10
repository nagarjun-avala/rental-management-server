import { Router } from "express";
import type { Prisma } from "../../generated/prisma/client";
import { invalidateListings } from "../listings/cache";
import { invalidateScores } from "../scores/service";
import {
  adminCan,
  adminListingsQuerySchema,
  adminNoteSchema,
  adminTakedownSchema,
  moderationLabel,
  type AdminListingDetailDTO,
  type AdminListingListDTO,
  type AdminListingRowDTO,
} from "../../contracts";
import { conflict, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { notify } from "../../lib/notify";
import { prisma } from "../../lib/prisma";
import { storage } from "../../lib/storage";
import { listingDTO, listingInclude } from "../listings/serialize";
import { auditDTO, auditInclude, recordAudit } from "./audit";
import { requirePermission } from "./guard";

export const adminListingsRouter = Router();

const OPEN = { status: "OPEN" } as const;

const rowInclude = {
  property: {
    select: {
      locality: true,
      city: true,
      owner: { select: { id: true, name: true, email: true } },
      photos: { where: { status: "READY" }, orderBy: { sortOrder: "asc" }, take: 1, select: { storageKey: true } },
    },
  },
  reports: { where: OPEN, orderBy: { createdAt: "desc" }, take: 1, select: { reason: true } },
  _count: { select: { reports: { where: OPEN } } },
} satisfies Prisma.ListingInclude;

type Row = Prisma.ListingGetPayload<{ include: typeof rowInclude }>;

async function rowDTO(l: Row): Promise<AdminListingRowDTO> {
  const cover = l.property.photos[0];
  return {
    id: l.id,
    title: l.title,
    kind: l.kind,
    status: l.status,
    pricePaise: Number(l.pricePaise),
    locality: l.property.locality,
    city: l.property.city,
    coverUrl: cover ? await storage.publicUrl(cover.storageKey) : null,
    owner: l.property.owner,
    openReports: l._count.reports,
    latestReportReason: l.reports[0]?.reason ?? null,
    takedown: l.takenDownAt ? { at: l.takenDownAt.toISOString(), reason: l.takedownReason ?? "OTHER" } : null,
    createdAt: l.createdAt.toISOString(),
  };
}

adminListingsRouter.get("/", async (req, res) => {
  const { tab, q, city, page, pageSize } = parse(adminListingsQuerySchema, req.query);
  const base: Prisma.ListingWhereInput = {
    ...(q
      ? {
          OR: [
            { title: { contains: q, mode: "insensitive" } },
            { property: { locality: { contains: q, mode: "insensitive" } } },
            { property: { owner: { name: { contains: q, mode: "insensitive" } } } },
            { property: { owner: { email: { contains: q, mode: "insensitive" } } } },
          ],
        }
      : {}),
    ...(city ? { property: { city: { equals: city, mode: "insensitive" } } } : {}),
  };
  const TABS: Record<typeof tab, Prisma.ListingWhereInput> = {
    ALL: {},
    REPORTED: { reports: { some: OPEN } },
    LIVE: { status: "ACTIVE" },
    TAKEN_DOWN: { takenDownAt: { not: null } },
  };
  const where = { AND: [base, TABS[tab]] };
  // Reported listings: most reports first. Everything else: newest first.
  const orderBy: Prisma.ListingOrderByWithRelationInput[] =
    tab === "REPORTED" ? [{ reports: { _count: "desc" } }, { createdAt: "desc" }] : [{ createdAt: "desc" }];

  const [rows, total, all, reported, live, takenDown, cities] = await Promise.all([
    prisma.listing.findMany({ where, include: rowInclude, orderBy, skip: (page - 1) * pageSize, take: pageSize }),
    prisma.listing.count({ where }),
    prisma.listing.count({ where: base }),
    prisma.listing.count({ where: { AND: [base, TABS.REPORTED] } }),
    prisma.listing.count({ where: { AND: [base, TABS.LIVE] } }),
    prisma.listing.count({ where: { AND: [base, TABS.TAKEN_DOWN] } }),
    prisma.property.findMany({ where: { listings: { some: {} } }, distinct: ["city"], select: { city: true }, orderBy: { city: "asc" } }),
  ]);
  const body: AdminListingListDTO = {
    items: await Promise.all(rows.map(rowDTO)),
    page,
    pageSize,
    total,
    counts: { all, reported, live, takenDown },
    cities: cities.map((c) => c.city),
  };
  res.json(body);
});

async function loadDetail(id: string, showHistory: boolean): Promise<AdminListingDetailDTO> {
  const l = await prisma.listing.findUnique({ where: { id }, include: listingInclude });
  if (!l) throw notFound("Listing");
  const [owner, enquiryCount, reports, history] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: l.property.ownerId }, select: { id: true, name: true, email: true, isActive: true } }),
    prisma.enquiry.count({ where: { listingId: id } }),
    prisma.listingReport.findMany({
      where: { listingId: id },
      orderBy: [{ status: "asc" }, { createdAt: "desc" }],
      include: { reporter: { select: { id: true, name: true, role: true } } },
    }),
    // Admin history is audit data: only roles that can read the audit log see it.
    showHistory
      ? prisma.adminAuditLog.findMany({ where: { targetType: "listing", targetId: id }, orderBy: { createdAt: "desc" }, take: 20, include: auditInclude })
      : Promise.resolve([]),
  ]);
  return {
    listing: await listingDTO(l, true),
    owner,
    enquiryCount,
    reports: reports.map((r) => ({
      id: r.id,
      reason: r.reason,
      details: r.details,
      status: r.status,
      createdAt: r.createdAt.toISOString(),
      reporter: r.reporter,
    })),
    history: history.map(auditDTO),
  };
}

adminListingsRouter.get("/:id", async (req, res) => {
  res.json(await loadDetail(param(req, "id"), adminCan(req.admin!.role, "audit.read")));
});

/** Take a listing down: archive it, record why (the owner sees the reason) and close open reports as actioned. */
adminListingsRouter.post("/:id/takedown", requirePermission("listings.moderate"), async (req, res) => {
  const id = param(req, "id");
  const input = parse(adminTakedownSchema, req.body);
  const l = await prisma.listing.findUnique({ where: { id } });
  if (!l) throw notFound("Listing");
  if (l.takenDownAt) throw conflict("This listing is already taken down");
  if (!["DRAFT", "ACTIVE", "PAUSED"].includes(l.status)) {
    throw conflict(`A ${l.status.toLowerCase()} listing is not public and cannot be taken down`);
  }
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    // Guard against a concurrent owner status change between the read above and this write.
    const claimed = await tx.listing.updateMany({
      where: { id, status: l.status, takenDownAt: null },
      data: { status: "ARCHIVED", takenDownAt: now, takedownReason: input.reason },
    });
    if (claimed.count === 0) throw conflict("The listing changed while you were reviewing it. Reload and try again.");
    await tx.listingReport.updateMany({
      where: { listingId: id, status: "OPEN" },
      data: { status: "ACTIONED", resolvedAt: now, resolvedById: req.admin!.id },
    });
    await recordAudit(tx, req, { action: "listing.takedown", targetType: "listing", targetId: id, targetLabel: l.title, reason: input.reason, note: input.note });
  });
  await invalidateListings();
  const owner = await prisma.property.findUnique({ where: { id: l.propertyId }, select: { ownerId: true } });
  if (owner) {
    await notify({
      userId: owner.ownerId,
      type: "listing.taken_down",
      title: `HomeLedger took down your listing "${l.title}"`,
      body: `Reason: ${moderationLabel(input.reason)}. Tenants can't see it now. Fix the listing and contact HomeLedger support if you think this is a mistake.`,
      link: `/listings/${id}`,
    });
  }
  res.json(await loadDetail(id, adminCan(req.admin!.role, "audit.read")));
});

/** Undo a takedown. The listing comes back PAUSED so the owner decides when it goes live again. */
adminListingsRouter.post("/:id/restore", requirePermission("listings.moderate"), async (req, res) => {
  const id = param(req, "id");
  const { note } = parse(adminNoteSchema, req.body ?? {});
  const l = await prisma.listing.findUnique({ where: { id } });
  if (!l) throw notFound("Listing");
  if (!l.takenDownAt) throw conflict("This listing was not taken down");
  const live = await prisma.listing.findFirst({
    where: { propertyId: l.propertyId, kind: l.kind, status: { in: ["ACTIVE", "PAUSED"] }, NOT: { id } },
  });
  if (live) throw conflict("The owner has since created another live listing for this property");
  await prisma.$transaction(async (tx) => {
    await tx.listing.update({ where: { id }, data: { status: "PAUSED", takenDownAt: null, takedownReason: null } });
    // Phase 4: the takedown no longer counts against the owner's Listing honesty score.
    await tx.scoreEvent.updateMany({
      where: { sourceTable: "listings", sourceId: { startsWith: `${id}:takedown:` }, voidedAt: null },
      data: { voidedAt: new Date(), voidReason: "HomeLedger restored the listing" },
    });
    await recordAudit(tx, req, { action: "listing.restore", targetType: "listing", targetId: id, targetLabel: l.title, note });
  });
  await invalidateListings();
  const owner = await prisma.property.findUnique({ where: { id: l.propertyId }, select: { ownerId: true } });
  // The voided takedown events change the owner's score; the refresh after this request recomputes it.
  await invalidateScores(owner?.ownerId);
  if (owner) {
    await notify({ userId: owner.ownerId, type: "listing.restored", title: `Your listing "${l.title}" is back`, body: "It's paused. Make it live again from the listing page when you're ready.", link: `/listings/${id}` });
  }
  res.json(await loadDetail(id, adminCan(req.admin!.role, "audit.read")));
});

/** Close open reports without action (e.g. the listing checks out). */
adminListingsRouter.post("/:id/reports/dismiss", requirePermission("listings.moderate"), async (req, res) => {
  const id = param(req, "id");
  const { note } = parse(adminNoteSchema, req.body ?? {});
  const l = await prisma.listing.findUnique({ where: { id } });
  if (!l) throw notFound("Listing");
  await prisma.$transaction(async (tx) => {
    const r = await tx.listingReport.updateMany({
      where: { listingId: id, status: "OPEN" },
      data: { status: "DISMISSED", resolvedAt: new Date(), resolvedById: req.admin!.id },
    });
    if (r.count === 0) throw conflict("There are no open reports on this listing");
    await recordAudit(tx, req, {
      action: "listing.reports.dismiss",
      targetType: "listing",
      targetId: id,
      targetLabel: l.title,
      note: note ? `${r.count} report(s) dismissed. ${note}` : `${r.count} report(s) dismissed`,
    });
  });
  res.json(await loadDetail(id, adminCan(req.admin!.role, "audit.read")));
});
