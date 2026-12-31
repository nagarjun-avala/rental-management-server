/**
 * Saved homes: the heart on a listing (tenants only).
 *   GET    /saved-homes              my saved homes, newest first, as search cards plus savedAt and available
 *   PUT    /saved-homes/:listingId   save a live home (saving it again is fine)
 *   DELETE /saved-homes/:listingId   unsave it (unsaving one that isn't saved is fine)
 * A saved home that is later let, sold, paused or taken down stays in the list, marked unavailable, until the tenant removes it.
 */
import { Router } from "express";
import type { SavedHomesDTO } from "../../contracts";
import { badRequest, notFound } from "../../lib/errors";
import { param } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { authUser, requireAuth, requireRole } from "../../middleware/auth";
import { listingDTO, listingInclude } from "../listings/serialize";
import { homeRatingOf, ratingSummary } from "../reviews/routes";

export const savedHomesRouter = Router();
savedHomesRouter.use(requireAuth, requireRole("TENANT"));

export const MAX_SAVED_HOMES = 100;

savedHomesRouter.get("/", async (req, res) => {
  const rows = await prisma.savedListing.findMany({
    where: { userId: authUser(req).sub },
    include: { listing: { include: listingInclude } },
    orderBy: { createdAt: "desc" },
    take: MAX_SAVED_HOMES,
  });
  const ownerRatings = await ratingSummary([...new Set(rows.map((r) => r.listing.property.ownerId))]);
  const body: SavedHomesDTO = {
    items: await Promise.all(
      rows.map(async (r) => ({
        listing: {
          ...(await listingDTO(r.listing)),
          homeRating: homeRatingOf(r.listing.property),
          ownerRating: ownerRatings.get(r.listing.property.ownerId) ?? { average: null, count: 0 },
        },
        savedAt: r.createdAt.toISOString(),
        available: r.listing.status === "ACTIVE",
      })),
    ),
  };
  res.json(body);
});

savedHomesRouter.put("/:listingId", async (req, res) => {
  const userId = authUser(req).sub;
  const listingId = param(req, "listingId");
  const existing = await prisma.savedListing.findUnique({ where: { userId_listingId: { userId, listingId } } });
  if (existing) return void res.status(204).end();
  // Only a live home can be saved; drafts and paused homes look the same as missing ones.
  const listing = await prisma.listing.findUnique({ where: { id: listingId }, select: { status: true } });
  if (!listing || listing.status !== "ACTIVE") throw notFound("Listing");
  if ((await prisma.savedListing.count({ where: { userId } })) >= MAX_SAVED_HOMES) {
    throw badRequest(`You can save up to ${MAX_SAVED_HOMES} homes. Remove some first.`);
  }
  // Two taps at once: the second insert finds the row and does nothing.
  await prisma.savedListing.upsert({ where: { userId_listingId: { userId, listingId } }, create: { userId, listingId }, update: {} });
  res.status(204).end();
});

savedHomesRouter.delete("/:listingId", async (req, res) => {
  await prisma.savedListing.deleteMany({ where: { userId: authUser(req).sub, listingId: param(req, "listingId") } });
  res.status(204).end();
});
