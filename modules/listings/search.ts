import type { Prisma } from "../../generated/prisma/client";
import { searchBounds, type ListingSearch } from "../../contracts";
import { prisma } from "../../lib/prisma";

/** Builds the Prisma query for public listing search. Only ACTIVE listings on live properties are searchable. */
export function buildSearch(f: ListingSearch): { where: Prisma.ListingWhereInput; orderBy: Prisma.ListingOrderByWithRelationInput[] } {
  const property: Prisma.PropertyWhereInput = { deletedAt: null };
  const and: Prisma.ListingWhereInput[] = [];

  if (f.city) property.city = { equals: f.city, mode: "insensitive" };
  if (f.locality) property.locality = { contains: f.locality, mode: "insensitive" };
  if (f.minBedrooms != null) property.bedrooms = { gte: f.minBedrooms };
  const box = searchBounds(f);
  if (box) {
    property.latitude = { gte: box.south, lte: box.north };
    property.longitude = { gte: box.west, lte: box.east };
  }
  if (f.propertyTypes?.length) property.type = { in: f.propertyTypes };
  if (f.furnishing?.length) property.furnishing = { in: f.furnishing };

  if (f.minPrice != null || f.maxPrice != null) {
    and.push({ pricePaise: { gte: f.minPrice != null ? BigInt(f.minPrice) : undefined, lte: f.maxPrice != null ? BigInt(f.maxPrice) : undefined } });
  }
  if (f.kind === "RENT") {
    if (f.preferredTenants && f.preferredTenants !== "ANY") {
      and.push({ preferredTenants: { in: ["ANY", f.preferredTenants] } });
    }
    if (f.petsAllowed) and.push({ petsAllowed: true });
  }
  if (f.minHomeRating != null) {
    const rated: Prisma.PropertyWhereInput = { homeRatingAvg: { gte: f.minHomeRating }, homeRatingCount: { gt: 0 } };
    and.push({ property: f.includeUnrated ? { OR: [rated, { homeRatingCount: 0 }] } : rated });
  }
  if (f.availableBy) and.push({ availableFrom: { lte: f.availableBy } });
  if (f.q) {
    const contains = { contains: f.q, mode: "insensitive" as const };
    and.push({
      OR: [{ title: contains }, { description: contains }, { property: { locality: contains } }, { property: { city: contains } }],
    });
  }

  const where: Prisma.ListingWhereInput = { kind: f.kind, status: "ACTIVE", property, AND: and };
  const orderBy: Prisma.ListingOrderByWithRelationInput[] =
    f.sort === "price_asc"
      ? [{ pricePaise: "asc" }]
      : f.sort === "price_desc"
        ? [{ pricePaise: "desc" }]
        : f.sort === "available_soonest"
          ? [{ availableFrom: "asc" }]
          : f.sort === "rating"
            ? [{ property: { homeRatingAvg: { sort: "desc", nulls: "last" } } }, { property: { homeRatingCount: "desc" } }, { publishedAt: "desc" }]
            : [{ publishedAt: "desc" }];
  orderBy.push({ id: "asc" }); // stable pagination
  return { where, orderBy };
}

/**
 * Owner rating filter (minOwnerRating). The owner's rating is the same average shown on search cards
 * (ratingSummary: every revealed review of the owner), so the filter and the card always agree. Owner ratings are
 * public to all tenants (D5.2), so this adds nothing viewer-specific and the result can share the search cache.
 * Prisma can't filter on an aggregate of another table, so the rated owners are read first.
 */
export async function ownerRatingWhere(f: Pick<ListingSearch, "minOwnerRating" | "includeUnratedOwners">): Promise<Prisma.ListingWhereInput | null> {
  if (f.minOwnerRating == null) return null;
  const rows = await prisma.review.groupBy({ by: ["rateeId"], where: { raterRole: "TENANT", visibleAt: { not: null } }, _avg: { rating: true } });
  // Compare on the rounded average the card shows (one decimal), so a "4.0" owner passes a 4★+ filter.
  const passing = rows.filter((r) => r._avg.rating != null && Math.round(r._avg.rating * 10) / 10 >= f.minOwnerRating!).map((r) => r.rateeId);
  if (!f.includeUnratedOwners) return { property: { ownerId: { in: passing } } };
  const rated = rows.map((r) => r.rateeId);
  return { OR: [{ property: { ownerId: { in: passing } } }, { property: { ownerId: { notIn: rated } } }] };
}
