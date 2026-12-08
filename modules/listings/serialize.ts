import type { Listing, Property, PropertyPhoto, User } from "../../generated/prisma/client";
import type { ListingDTO } from "../../contracts";
import { publicPropertyDTO } from "../properties/serialize";

export type ListingWithRefs = Listing & { property: Property & { photos: PropertyPhoto[]; owner: Pick<User, "id" | "name"> } };

export const listingInclude = {
  property: { include: { photos: true, owner: { select: { id: true, name: true } } } },
} as const;

/** includePrivate: owner/admin view with street address. */
export async function listingDTO(l: ListingWithRefs, includePrivate = false): Promise<ListingDTO> {
  const property: ListingDTO["property"] = await publicPropertyDTO(l.property);
  if (includePrivate) {
    property.addressLine1 = l.property.addressLine1;
    property.addressLine2 = l.property.addressLine2;
    property.ownerId = l.property.ownerId;
  }
  return {
    id: l.id,
    kind: l.kind,
    status: l.status,
    title: l.title,
    description: l.description,
    availableFrom: l.availableFrom.toISOString().slice(0, 10),
    houseRules: l.houseRules,
    rentPaise: l.rentPaise,
    depositPaise: l.depositPaise,
    maintenancePaise: l.maintenancePaise,
    minLeaseMonths: l.minLeaseMonths,
    minScore: l.minScore,
    preferredTenants: l.preferredTenants,
    petsAllowed: l.petsAllowed,
    salePricePaise: l.salePricePaise == null ? null : Number(l.salePricePaise),
    priceNegotiable: l.priceNegotiable,
    publishedAt: l.publishedAt?.toISOString() ?? null,
    createdAt: l.createdAt.toISOString(),
    property,
    owner: { id: l.property.owner.id, name: l.property.owner.name },
    ...(includePrivate
      ? { takedown: l.takenDownAt ? { at: l.takenDownAt.toISOString(), reason: l.takedownReason ?? "OTHER" } : null }
      : {}),
  };
}
