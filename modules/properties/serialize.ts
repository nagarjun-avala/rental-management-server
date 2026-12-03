import type {
  Property,
  PropertyPhoto,
} from "../../generated/prisma/client";
import { storage } from "../../lib/storage";
import type { PhotoDTO, PropertyDTO, PublicPropertyDTO } from "../../contracts";

export async function photoDTOs(photos: PropertyPhoto[]): Promise<PhotoDTO[]> {
  const ready = photos.filter((p) => p.status === "READY").sort((a, b) => a.sortOrder - b.sortOrder);
  return Promise.all(ready.map(async (p) => ({ id: p.id, url: await storage.publicUrl(p.storageKey), sortOrder: p.sortOrder })));
}

export async function propertyDTO(p: Property & { photos: PropertyPhoto[] }): Promise<PropertyDTO> {
  return {
    id: p.id,
    ownerId: p.ownerId,
    title: p.title,
    type: p.type,
    addressLine1: p.addressLine1,
    addressLine2: p.addressLine2,
    locality: p.locality,
    city: p.city,
    state: p.state,
    pincode: p.pincode,
    latitude: p.latitude,
    longitude: p.longitude,
    bedrooms: p.bedrooms,
    bathrooms: p.bathrooms,
    areaSqft: p.areaSqft,
    floor: p.floor,
    totalFloors: p.totalFloors,
    furnishing: p.furnishing,
    amenities: p.amenities,
    photos: await photoDTOs(p.photos),
    createdAt: p.createdAt.toISOString(),
  };
}

/** Strips street address and owner id for public listing pages. Coordinates are rounded to ~1 km. */
export async function publicPropertyDTO(p: Property & { photos: PropertyPhoto[] }): Promise<PublicPropertyDTO> {
  const { addressLine1: _a, addressLine2: _b, ownerId: _o, ...rest } = await propertyDTO(p);
  const round = (n: number | null) => (n == null ? null : Math.round(n * 100) / 100);
  return { ...rest, latitude: round(rest.latitude), longitude: round(rest.longitude) };
}
