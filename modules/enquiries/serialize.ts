import type { Enquiry, Listing, User } from "../../generated/prisma/client";
import type { EnquiryDTO } from "../../contracts";

export const enquiryInclude = {
  listing: { select: { id: true, title: true, kind: true } },
  fromUser: { select: { id: true, name: true, email: true } },
} as const;

type Row = Enquiry & { listing: Pick<Listing, "id" | "title" | "kind">; fromUser: Pick<User, "id" | "name" | "email"> };

export function enquiryDTO(e: Row): EnquiryDTO {
  return {
    id: e.id,
    listingId: e.listingId,
    status: e.status,
    message: e.message,
    phone: e.phone,
    moveInDate: e.moveInDate?.toISOString().slice(0, 10) ?? null,
    createdAt: e.createdAt.toISOString(),
    listing: e.listing,
    fromUser: e.fromUser,
  };
}
