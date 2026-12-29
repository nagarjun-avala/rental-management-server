/**
 * Tenant invites: an owner offers a lease to someone who has no tenant account yet. The invite link carries the
 * invite's id signed with the link key (so it can be shown again, and nothing secret is stored). Whoever signs in
 * to the tenant app with the invited email (or, for phone-only invites, mobile number) and opens it gets the lease
 * sent to them, to accept or decline like any other.
 */
import crypto from "node:crypto";
import { Prisma, type TenantInvite } from "../../generated/prisma/client";
import { config } from "../../config";
import { formatINR, leaseTermsSchema, type InviteDTO, type InviteInput, type InvitePreviewDTO, type InviteStatus } from "../../contracts";
import { istToday } from "../../lib/dates";
import { appUrlFor } from "../../lib/email-template";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors";
import { kickEmails } from "../../lib/email-outbox";
import { emailEnabled } from "../../lib/mailer";
import { notify } from "../../lib/notify";
import { prisma } from "../../lib/prisma";
import { OWN_LISTING_MESSAGE, samePerson } from "../../lib/same-person";

export const INVITE_DAYS = 30;
export const INVITE_EMAIL_TYPE = "invite.tenant";
const RESEND_AFTER_MS = 10 * 60_000;

const key = () => crypto.createHash("sha256").update(`tenant-invite:${config.LINK_SIGNING_KEY ?? config.JWT_ACCESS_SECRET}`).digest();
const sign = (id: string) => crypto.createHmac("sha256", key()).update(id).digest("base64url").slice(0, 32);

export const inviteToken = (id: string) => `${id}.${sign(id)}`;
export const inviteUrl = (id: string) => `${appUrlFor("TENANT")}/invite/${inviteToken(id)}`;

function inviteIdFrom(token: string): string | null {
  const [id, mac, extra] = token.split(".");
  if (!id || !mac || extra !== undefined) return null;
  const want = sign(id);
  return mac.length === want.length && crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want)) ? id : null;
}

const statusOf = (i: Pick<TenantInvite, "status" | "expiresAt">): InviteStatus => (i.status === "PENDING" && i.expiresAt <= new Date() ? "EXPIRED" : i.status);
const expiry = () => new Date(Date.now() + INVITE_DAYS * 86_400_000);
const tenDigits = (phone: string | null | undefined) => (phone ? phone.replace(/\D/g, "").slice(-10) : null);

const include = { listing: { select: { propertyId: true, property: { select: { title: true, locality: true, city: true } } } }, owner: { select: { id: true, name: true, email: true, isActive: true } } } as const;
type Row = Prisma.TenantInviteGetPayload<{ include: typeof include }>;

const termsOf = (i: Pick<TenantInvite, "terms">) => leaseTermsSchema.parse(i.terms);

function dto(i: Row): InviteDTO {
  const t = termsOf(i);
  const status = statusOf(i);
  return {
    id: i.id,
    status,
    name: i.name,
    email: i.email,
    phone: i.phone,
    listingId: i.listingId,
    propertyId: i.listing.propertyId,
    propertyTitle: i.listing.property.title,
    rentPaise: t.rentPaise,
    depositPaise: t.depositPaise,
    startDate: t.startDate.toISOString().slice(0, 10),
    endDate: t.endDate.toISOString().slice(0, 10),
    url: status === "PENDING" ? inviteUrl(i.id) : null,
    emailed: !!i.emailedAt,
    expiresAt: i.expiresAt.toISOString(),
    leaseId: i.leaseId,
    createdAt: i.createdAt.toISOString(),
  };
}

const load = async (id: string) => prisma.tenantInvite.findUniqueOrThrow({ where: { id }, include });

async function queueInviteEmail(tx: Prisma.TransactionClient, inviteId: string, email: string) {
  await tx.emailDelivery.create({ data: { inviteId, type: INVITE_EMAIL_TYPE, toEmail: email } });
  await tx.tenantInvite.update({ where: { id: inviteId }, data: { emailedAt: new Date() } });
}

export async function createInvite(ownerId: string, input: InviteInput): Promise<InviteDTO> {
  const listing = await prisma.listing.findUnique({ where: { id: input.listingId }, include: { property: true } });
  if (!listing) throw notFound("Listing");
  if (listing.property.ownerId !== ownerId) throw forbidden();
  if (listing.kind !== "RENT") throw badRequest("Leases can only be created from rent listings");
  if (!["ACTIVE", "PAUSED", "DRAFT"].includes(listing.status)) throw conflict(`This listing is ${listing.status.toLowerCase()}`);
  if (input.endDate <= istToday()) throw badRequest("The lease end date has already passed");
  if (await prisma.lease.count({ where: { propertyId: listing.propertyId, status: { in: ["PENDING_TENANT", "ACTIVE", "NOTICE"] } } })) {
    throw conflict("This property already has a lease that is pending, active or in notice");
  }

  const phone = tenDigits(input.phone);
  const owner = await prisma.user.findUniqueOrThrow({ where: { id: ownerId }, select: { email: true, phone: true } });
  if (input.email === owner.email || (phone && phone === tenDigits(owner.phone))) throw badRequest("Those are your own contact details. You can't lease your property to yourself.");
  if (input.email && (await prisma.user.findUnique({ where: { email_role: { email: input.email, role: "TENANT" } }, select: { id: true } }))) {
    throw conflict("This email already has a tenant account. Create the lease for them directly instead of inviting.");
  }

  const { listingId, name, email, phone: _p, ...terms } = input;
  const send = !!email && emailEnabled();
  let id: string;
  try {
    id = await prisma.$transaction(async (tx) => {
      // An expired invite no longer holds the listing.
      await tx.tenantInvite.updateMany({ where: { listingId, status: "PENDING", expiresAt: { lte: new Date() } }, data: { status: "CANCELLED", email: null, phone: null, name: null } });
      const row = await tx.tenantInvite.create({
        data: { ownerId, listingId, name: name || null, email: email ?? null, phone, terms: terms as unknown as Prisma.InputJsonValue, expiresAt: expiry() },
      });
      if (send) await queueInviteEmail(tx, row.id, email);
      return row.id;
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw conflict("This listing already has a waiting invite. Cancel it to invite someone else.");
    throw e;
  }
  if (send) kickEmails();
  return dto(await load(id));
}

export async function listInvites(ownerId: string): Promise<InviteDTO[]> {
  const rows = await prisma.tenantInvite.findMany({ where: { ownerId, status: "PENDING" }, include, orderBy: { createdAt: "desc" }, take: 100 });
  return rows.map(dto);
}

async function ownInvite(ownerId: string, id: string) {
  const i = await prisma.tenantInvite.findUnique({ where: { id }, include });
  if (!i || i.ownerId !== ownerId) throw notFound("Invite");
  return i;
}

export async function cancelInvite(ownerId: string, id: string): Promise<InviteDTO> {
  await ownInvite(ownerId, id);
  const r = await prisma.tenantInvite.updateMany({ where: { id, status: "PENDING" }, data: { status: "CANCELLED", email: null, phone: null, name: null } });
  if (!r.count) throw conflict("This invite is no longer waiting");
  await prisma.emailDelivery.updateMany({ where: { inviteId: id }, data: { toEmail: null } });
  return dto(await load(id));
}

/** Keeps the invite open for another 30 days and emails it again (when there is an email address). */
export async function resendInvite(ownerId: string, id: string): Promise<InviteDTO> {
  const i = await ownInvite(ownerId, id);
  if (i.status !== "PENDING") throw conflict("This invite is no longer waiting");
  if (i.emailedAt && Date.now() - i.emailedAt.getTime() < RESEND_AFTER_MS) throw conflict("This invite was emailed a few minutes ago. Try again later.");
  const send = !!i.email && emailEnabled();
  await prisma.$transaction(async (tx) => {
    await tx.tenantInvite.update({ where: { id }, data: { expiresAt: expiry() } });
    if (send) await queueInviteEmail(tx, id, i.email!);
  });
  if (send) kickEmails();
  return dto(await load(id));
}

async function byToken(token: string) {
  const id = inviteIdFrom(token);
  const i = id ? await prisma.tenantInvite.findUnique({ where: { id }, include }) : null;
  if (!i) throw notFound("Invite");
  return i;
}

const maskEmail = (e: string) => {
  const [name, domain] = e.split("@");
  return `${name!.slice(0, 2)}***@${domain}`;
};

export async function previewInvite(token: string): Promise<InvitePreviewDTO> {
  const i = await byToken(token);
  const t = termsOf(i);
  return {
    status: statusOf(i),
    ownerName: i.owner.name,
    propertyTitle: i.listing.property.title,
    locality: i.listing.property.locality,
    city: i.listing.property.city,
    rentPaise: t.rentPaise,
    depositPaise: t.depositPaise,
    startDate: t.startDate.toISOString().slice(0, 10),
    endDate: t.endDate.toISOString().slice(0, 10),
    emailHint: i.email ? maskEmail(i.email) : null,
    phoneHint: !i.email && i.phone ? i.phone.slice(-4) : null,
  };
}

/** The signed-in tenant takes up the invite: the lease is created and sent to them. Safe to repeat. */
export async function claimInvite(token: string, tenantId: string): Promise<{ leaseId: string }> {
  const i = await byToken(token);
  if (i.status === "ACCEPTED" && i.leaseId) {
    const l = await prisma.lease.findUniqueOrThrow({ where: { id: i.leaseId }, select: { id: true, tenantId: true } });
    if (l.tenantId === tenantId) return { leaseId: l.id };
  }
  const status = statusOf(i);
  if (status !== "PENDING") throw conflict(status === "EXPIRED" ? "This invite has expired. Ask the owner to send it again." : "This invite has already been used or was cancelled");
  if (!i.owner.isActive) throw conflict("This invite is no longer available");
  const me = await prisma.user.findUniqueOrThrow({ where: { id: tenantId }, select: { email: true, phone: true, name: true } });
  if (i.email && me.email !== i.email) throw forbidden(`This invite was sent to ${maskEmail(i.email)}. Sign in with that email to use it.`);
  if (!i.email && tenDigits(me.phone) !== i.phone) throw forbidden(`This invite was sent to the mobile number ending ${i.phone?.slice(-4)}. Add that number in Settings, then open the link again.`);
  if (await samePerson(i.ownerId, tenantId)) throw badRequest(OWN_LISTING_MESSAGE);
  const t = termsOf(i);
  if (t.endDate <= istToday()) throw conflict("The dates on this invite have passed. Ask the owner for a new one.");

  let leaseId: string;
  try {
    leaseId = await prisma.$transaction(async (tx) => {
      // Guarded on PENDING so two requests can't both create a lease.
      const taken = await tx.tenantInvite.updateMany({ where: { id: i.id, status: "PENDING" }, data: { status: "ACCEPTED", acceptedAt: new Date(), email: null, phone: null, name: null } });
      if (!taken.count) throw conflict("This invite has already been used or was cancelled");
      const lease = await tx.lease.create({
        data: { ...t, listingId: i.listingId, propertyId: i.listing.propertyId, ownerId: i.ownerId, tenantId, status: "PENDING_TENANT", sentAt: new Date() },
      });
      await tx.tenantInvite.update({ where: { id: i.id }, data: { leaseId: lease.id } });
      await tx.emailDelivery.updateMany({ where: { inviteId: i.id }, data: { toEmail: null } });
      return lease.id;
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw conflict("This property now has another lease. Ask the owner about it.");
    throw e;
  }
  const title = i.listing.property.title;
  await notify([
    { userId: tenantId, type: "lease.sent", title: `${i.owner.name} sent you a lease for ${title}`, body: `${formatINR(t.rentPaise)} a month. Review the terms, then accept or decline it.`, link: `/leases/${leaseId}` },
    { userId: i.ownerId, type: "lease.invite-joined", title: `${me.name} joined from your invite`, body: `The lease for ${title} is now waiting for them to accept.`, link: `/leases/${leaseId}` },
  ]);
  return { leaseId };
}
