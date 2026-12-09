import type { Prisma } from "../../generated/prisma/client";
import type { ListingSearch } from "../../contracts";

/** Builds the Prisma query for public listing search. Only ACTIVE listings on live properties are searchable. */
export function buildSearch(f: ListingSearch): { where: Prisma.ListingWhereInput; orderBy: Prisma.ListingOrderByWithRelationInput[] } {
  const property: Prisma.PropertyWhereInput = { deletedAt: null };
  const and: Prisma.ListingWhereInput[] = [];

  if (f.city) property.city = { equals: f.city, mode: "insensitive" };
  if (f.locality) property.locality = { contains: f.locality, mode: "insensitive" };
  if (f.minBedrooms != null) property.bedrooms = { gte: f.minBedrooms };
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
