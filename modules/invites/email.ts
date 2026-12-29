import type { EmailContent } from "../../lib/email-template";
import { formatINR, leaseTermsSchema } from "../../contracts";
import type { TenantInvite } from "../../generated/prisma/client";
import { inviteUrl } from "./service";

type InviteRow = TenantInvite & { owner: { name: string; isActive: boolean }; listing: { property: { title: string; locality: string; city: string } } };

/** The invitation email, or null when the invite can no longer be used. */
export function inviteEmailContent(i: InviteRow, to: string): EmailContent | null {
  if (i.status !== "PENDING" || i.expiresAt <= new Date() || !i.owner.isActive) return null;
  const t = leaseTermsSchema.parse(i.terms);
  const p = i.listing.property;
  return {
    to,
    name: i.name ?? "",
    role: "TENANT",
    userId: "",
    category: "ACCOUNT",
    title: `${i.owner.name} invited you to rent ${p.title}`,
    body: `${p.locality}, ${p.city} · ${formatINR(t.rentPaise)} a month.\nCreate your tenant account with this email address to see the lease, then accept or decline it.`,
    link: null,
    url: inviteUrl(i.id),
    button: "See the lease",
    footer: `You're getting this because ${i.owner.name} entered your email on HomeLedger. If you don't know them, ignore this email.`,
  };
}
