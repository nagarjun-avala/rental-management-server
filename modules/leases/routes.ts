import { Router, type Request } from "express";
import { Prisma, type LeaseStatus } from "../../generated/prisma/client";
import { invalidateListings } from "../listings/cache";
import { z } from "zod";
import { lateFeeCapIssue, leaseInputSchema, leaseNoticeSchema, LATE_FEE_CAP_TYPES, LEASE_STATUSES, type LeaseDTO } from "../../contracts";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { leaseCreateLimiter } from "../../lib/rate-limit";
import { OWN_LISTING_MESSAGE, samePerson } from "../../lib/same-person";
import { authUser, requireAuth, requireRole } from "../../middleware/auth";
import { billLease, voidInvoicesAfter } from "../billing/service";
import { istToday } from "../../lib/dates";
import { platformCapBps } from "../maintenance/credit";
import { applicantScore } from "../scores/routes";
import { generateAgreement } from "../documents/service";
import type { LeaseStatementDTO } from "../../contracts";
import { notify } from "../../lib/notify";

const shortDay = (d: Date) => d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

export const leasesRouter = Router();
leasesRouter.use(requireAuth);

/*
 * Lease lifecycle (Phase 1):
 *   DRAFT --send--> PENDING_TENANT --accept--> ACTIVE --notice--> NOTICE --end--> ENDED
 *     |               |  \--withdraw--> DRAFT      \------------end-------------/
 *     \--cancel--> CANCELLED <--decline--/
 * ACTIVE means both sides agreed. Rent invoicing (Phase 2) starts from startDate.
 */

const include = {
  property: { select: { id: true, title: true, locality: true, city: true, addressLine1: true, repairCreditCapBps: true } },
  owner: { select: { id: true, name: true, email: true } },
  tenant: { select: { id: true, name: true, email: true } },
} as const;
type Row = Prisma.LeaseGetPayload<{ include: typeof include }>;

const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
const iso = (d: Date | null) => (d ? d.toISOString() : null);

/**
 * platformBps: the admins' default repair credit cap. The lease reports the cap in force now (the
 * property's override, else the default), not the unused Lease.repairCreditCapBps column.
 */
function dto(l: Row, platformBps: number): LeaseDTO {
  const { repairCreditCapBps: propertyCapBps, ...property } = l.property;
  return {
    id: l.id,
    status: l.status,
    listingId: l.listingId,
    propertyId: l.propertyId,
    ownerId: l.ownerId,
    tenantId: l.tenantId,
    startDate: day(l.startDate)!,
    endDate: day(l.endDate)!,
    rentPaise: l.rentPaise,
    depositPaise: l.depositPaise,
    maintenancePaise: l.maintenancePaise,
    rentDueDay: l.rentDueDay,
    noticePeriodDays: l.noticePeriodDays,
    lockInMonths: l.lockInMonths,
    escalationBps: l.escalationBps,
    lateFeeGraceDays: l.lateFeeGraceDays,
    lateFeePerDayPaise: l.lateFeePerDayPaise,
    lateFeeCapType: l.lateFeeCapType,
    lateFeeCapBps: l.lateFeeCapBps,
    lateFeeCapPaise: l.lateFeeCapPaise,
    repairCreditCapBps: propertyCapBps ?? platformBps,
    ackHoursUrgent: l.ackHoursUrgent,
    ackHoursNormal: l.ackHoursNormal,
    depositRefundDays: l.depositRefundDays,
    terms: l.terms,
    sentAt: iso(l.sentAt),
    tenantAcceptedAt: iso(l.tenantAcceptedAt),
    noticeGivenAt: iso(l.noticeGivenAt),
    noticeGivenById: l.noticeGivenById,
    moveOutDate: day(l.moveOutDate),
    endedAt: iso(l.endedAt),
    createdAt: l.createdAt.toISOString(),
    property,
    owner: l.owner,
    tenant: l.tenant,
  };
}

async function loadForParty(req: Request) {
  const me = authUser(req);
  const l = await prisma.lease.findUnique({ where: { id: param(req, "id") }, include });
  if (!l) throw notFound("Lease");
  const isOwner = l.ownerId === me.sub;
  const isTenant = l.tenantId === me.sub;
  if (!isOwner && !isTenant) throw notFound("Lease");
  return { l, isOwner, isTenant };
}

function expect(l: Row, ...allowed: LeaseStatus[]) {
  if (!allowed.includes(l.status)) throw conflict(`This lease is ${l.status.toLowerCase().replace("_", " ")}`);
}

/** Moves the lease, guarded by its current status so concurrent requests cannot both succeed. */
async function transition(l: Row, from: LeaseStatus[], data: Prisma.LeaseUpdateInput) {
  try {
    const r = await prisma.lease.updateMany({ where: { id: l.id, status: { in: from } }, data: data as Prisma.LeaseUpdateManyMutationInput });
    if (!r.count) throw conflict("This lease changed. Refresh and try again.");
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      throw conflict("This property already has a lease that is pending, active or in notice");
    }
    throw e;
  }
  return dto(await prisma.lease.findUniqueOrThrow({ where: { id: l.id }, include }), await platformCapBps(prisma));
}

const startOfToday = () => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

// ---------- Read ----------
leasesRouter.get("/", async (req, res) => {
  const me = authUser(req);
  const { status } = parse(z.object({ status: z.enum(LEASE_STATUSES).optional() }), req.query);
  // Fail closed: only an owner or a tenant has leases to list.
  if (me.role !== "OWNER" && me.role !== "TENANT") throw forbidden();
  // Tenants never see drafts the owner has not sent yet.
  const where: Prisma.LeaseWhereInput = me.role === "OWNER" ? { ownerId: me.sub } : { tenantId: me.sub, NOT: { status: "DRAFT" } };
  const rows = await prisma.lease.findMany({ where: { ...where, status }, include, orderBy: { createdAt: "desc" } });
  const platformBps = await platformCapBps(prisma);
  res.json({ items: rows.map((r) => dto(r, platformBps)) });
});

leasesRouter.get("/:id", async (req, res) => {
  const { l, isTenant, isOwner } = await loadForParty(req);
  if (isTenant && !isOwner && l.status === "DRAFT") throw notFound("Lease");
  res.json(dto(l, await platformCapBps(prisma)));
});

// ---------- Owner ----------
leasesRouter.post("/", requireRole("OWNER"), leaseCreateLimiter, async (req, res) => {
  const me = authUser(req);
  const input = parse(leaseInputSchema, req.body);
  const listing = await prisma.listing.findUnique({ where: { id: input.listingId }, include: { property: true } });
  if (!listing) throw notFound("Listing");
  if (listing.property.ownerId !== me.sub) throw forbidden();
  if (listing.kind !== "RENT") throw badRequest("Leases can only be created from rent listings");
  if (!["ACTIVE", "PAUSED", "DRAFT"].includes(listing.status)) throw conflict(`This listing is ${listing.status.toLowerCase()}`);

  const tenant = await prisma.user.findUnique({ where: { email_role: { email: input.tenantEmail, role: "TENANT" } } });
  if (!tenant) throw badRequest("No tenant account with that email. Ask them to sign up in the tenant app first.");
  if (await samePerson(me.sub, tenant.id)) throw badRequest("That's your own tenant account (same email as yours). You can't lease your property to yourself.");
  if (input.enquiryId) {
    const enq = await prisma.enquiry.findUnique({ where: { id: input.enquiryId } });
    if (!enq || enq.listingId !== listing.id || enq.fromUserId !== tenant.id) throw badRequest("Enquiry does not match this listing and tenant");
  }

  const { listingId: _l, tenantEmail: _t, ...terms } = input;
  const l = await prisma.lease.create({
    data: { ...terms, listingId: listing.id, propertyId: listing.propertyId, ownerId: listing.property.ownerId, tenantId: tenant.id },
    include,
  });
  res.status(201).json(dto(l, await platformCapBps(prisma)));
});

const leaseUpdateSchema = z
  .object({
    startDate: z.coerce.date(),
    endDate: z.coerce.date(),
    rentPaise: z.number().int().positive().max(2_147_483_647),
    depositPaise: z.number().int().nonnegative().max(2_147_483_647),
    maintenancePaise: z.number().int().nonnegative().max(2_147_483_647),
    rentDueDay: z.number().int().min(1).max(28),
    noticePeriodDays: z.number().int().min(0).max(180),
    lockInMonths: z.number().int().min(0).max(36),
    escalationBps: z.number().int().min(0).max(5000),
    lateFeeGraceDays: z.number().int().min(0).max(30),
    lateFeePerDayPaise: z.number().int().nonnegative().max(2_147_483_647),
    lateFeeCapType: z.enum(LATE_FEE_CAP_TYPES),
    lateFeeCapBps: z.number().int().min(0).max(10000),
    lateFeeCapPaise: z.number().int().nonnegative().max(2_147_483_647),
    repairCreditCapBps: z.number().int().min(0).max(10000),
    ackHoursUrgent: z.number().int().min(1).max(72),
    ackHoursNormal: z.number().int().min(1).max(168),
    depositRefundDays: z.number().int().min(1).max(90),
    terms: z.string().trim().max(20000),
  })
  .partial();

leasesRouter.patch("/:id", requireRole("OWNER"), async (req, res) => {
  const { l, isOwner } = await loadForParty(req);
  if (!isOwner) throw forbidden();
  expect(l, "DRAFT");
  const input = parse(leaseUpdateSchema, req.body);
  const start = input.startDate ?? l.startDate;
  const end = input.endDate ?? l.endDate;
  if (end <= start) throw badRequest("End date must be after start date");
  const cap = lateFeeCapIssue({
    lateFeeCapType: input.lateFeeCapType ?? l.lateFeeCapType,
    lateFeeCapBps: input.lateFeeCapBps ?? l.lateFeeCapBps,
    lateFeeCapPaise: input.lateFeeCapPaise ?? l.lateFeeCapPaise,
  });
  if (cap) throw badRequest(cap.message);
  res.json(await transition(l, ["DRAFT"], input));
});

/**
 * Phase 3: the response promise (hours to acknowledge tickets) can change on a live lease.
 * The repair credit cap is not per lease: it's the platform setting or the property's override.
 */
const maintenanceSettingsSchema = z
  .object({
    ackHoursUrgent: z.number().int().min(1).max(72),
    ackHoursNormal: z.number().int().min(1).max(168),
  })
  .partial();

leasesRouter.patch("/:id/maintenance-settings", requireRole("OWNER"), async (req, res) => {
  const { l, isOwner } = await loadForParty(req);
  if (!isOwner) throw forbidden();
  expect(l, "DRAFT", "PENDING_TENANT", "ACTIVE", "NOTICE");
  const input = parse(maintenanceSettingsSchema, req.body);
  res.json(await transition(l, [l.status], input));
});

leasesRouter.post("/:id/send", requireRole("OWNER"), async (req, res) => {
  const { l, isOwner } = await loadForParty(req);
  if (!isOwner) throw forbidden();
  expect(l, "DRAFT");
  if (l.endDate <= startOfToday()) throw badRequest("The lease end date has already passed");
  const out = await transition(l, ["DRAFT"], { status: "PENDING_TENANT", sentAt: new Date() });
  await notify({
    userId: l.tenantId,
    type: "lease.sent",
    title: `${l.owner.name} sent you a lease for ${l.property.title}`,
    body: `Starts ${shortDay(l.startDate)}. Review the rent, deposit and terms, then accept or decline it.`,
    link: `/leases/${l.id}`,
  });
  res.json(out);
});

leasesRouter.post("/:id/withdraw", requireRole("OWNER"), async (req, res) => {
  const { l, isOwner } = await loadForParty(req);
  if (!isOwner) throw forbidden();
  expect(l, "PENDING_TENANT");
  const out = await transition(l, ["PENDING_TENANT"], { status: "DRAFT", sentAt: null });
  await notify({ userId: l.tenantId, type: "lease.withdrawn", title: `${l.owner.name} took back the lease for ${l.property.title}`, body: "They may send an updated one.", link: "/leases" });
  res.json(out);
});

leasesRouter.post("/:id/cancel", requireRole("OWNER"), async (req, res) => {
  const { l, isOwner } = await loadForParty(req);
  if (!isOwner) throw forbidden();
  expect(l, "DRAFT", "PENDING_TENANT");
  const out = await transition(l, ["DRAFT", "PENDING_TENANT"], { status: "CANCELLED" });
  // A draft was never sent, so the tenant only hears about cancelling a lease they could see.
  if (l.status === "PENDING_TENANT") await notify({ userId: l.tenantId, type: "lease.cancelled", title: `${l.owner.name} cancelled the lease for ${l.property.title}`, link: "/leases" });
  res.json(out);
});

leasesRouter.post("/:id/end", requireRole("OWNER"), async (req, res) => {
  const { l, isOwner } = await loadForParty(req);
  if (!isOwner) throw forbidden();
  expect(l, "ACTIVE", "NOTICE");
  const out = await transition(l, ["ACTIVE", "NOTICE"], { status: "ENDED", endedAt: new Date() });
  // The tenancy is over: retire the LET listing so the owner can relist, and cancel unpaid rent for later months.
  await prisma.listing.updateMany({ where: { id: l.listingId, status: "LET" }, data: { status: "ARCHIVED" } });
  await invalidateListings();
  await voidInvoicesAfter(l.id, istToday(), "Lease ended");
  await notify({ userId: l.tenantId, type: "lease.ended", title: `${l.owner.name} ended the lease for ${l.property.title}`, body: "Rent for later months was cancelled. Next comes the move-out inspection and your deposit refund.", link: `/leases/${l.id}` });
  res.json(out);
});

/** Phase 4 (D4.2): the owner of a current lease sees their tenant's HomeTrust score and breakdown. */
leasesRouter.get("/:id/tenant-score", requireRole("OWNER"), async (req, res) => {
  const { l, isOwner } = await loadForParty(req);
  if (!isOwner) throw forbidden();
  if (!["ACTIVE", "NOTICE"].includes(l.status)) throw forbidden("Tenant scores are visible only during an active lease");
  res.json(await applicantScore(l.tenantId, "lease"));
});

// ---------- Tenant ----------
leasesRouter.post("/:id/accept", requireRole("TENANT"), async (req, res) => {
  const { l, isTenant } = await loadForParty(req);
  if (!isTenant) throw forbidden();
  expect(l, "PENDING_TENANT");
  // An email change could have made the two sides the same person after the lease was sent.
  if (await samePerson(l.ownerId, l.tenantId)) throw badRequest(OWN_LISTING_MESSAGE);
  const out = await transition(l, ["PENDING_TENANT"], { status: "ACTIVE", tenantAcceptedAt: new Date() });
  await prisma.$transaction([
    prisma.listing.update({ where: { id: l.listingId }, data: { status: "LET" } }),
    prisma.enquiry.updateMany({ where: { listingId: l.listingId, status: { in: ["NEW", "RESPONDED", "SHORTLISTED"] } }, data: { status: "CLOSED" } }),
  ]);
  await invalidateListings();
  // Phase 2: issue the deposit invoice and any rent already due.
  await billLease(await prisma.lease.findUniqueOrThrow({ where: { id: l.id } }));
  // Phase 5: the rental agreement PDF both sides can download.
  await generateAgreement(l.id);
  await notify({
    userId: l.ownerId,
    type: "lease.accepted",
    title: `${l.tenant.name} accepted the lease for ${l.property.title}`,
    body: `The tenancy starts ${shortDay(l.startDate)}. The rental agreement PDF is ready on the lease page, and the deposit invoice has been sent to them.`,
    link: `/leases/${l.id}`,
  });
  res.json(out);
});

leasesRouter.post("/:id/decline", requireRole("TENANT"), async (req, res) => {
  const { l, isTenant } = await loadForParty(req);
  if (!isTenant) throw forbidden();
  expect(l, "PENDING_TENANT");
  // An email change could have made the two sides the same person after the lease was sent.
  if (await samePerson(l.ownerId, l.tenantId)) throw badRequest(OWN_LISTING_MESSAGE);
  const out = await transition(l, ["PENDING_TENANT"], { status: "CANCELLED" });
  await notify({ userId: l.ownerId, type: "lease.declined", title: `${l.tenant.name} declined the lease for ${l.property.title}`, link: `/leases/${l.id}` });
  res.json(out);
});

// ---------- Either party ----------
leasesRouter.post("/:id/notice", async (req, res) => {
  const me = authUser(req);
  const { l, isOwner, isTenant } = await loadForParty(req);
  if (!isOwner && !isTenant) throw forbidden();
  expect(l, "ACTIVE");
  const { moveOutDate, reason } = parse(leaseNoticeSchema, req.body);
  const earliest = new Date(startOfToday().getTime() + l.noticePeriodDays * 86_400_000);
  if (moveOutDate < earliest) {
    throw badRequest(`Move-out must be at least ${l.noticePeriodDays} days from today (${earliest.toISOString().slice(0, 10)} or later)`);
  }
  if (moveOutDate > l.endDate) throw badRequest("Move-out cannot be after the lease end date");
  const out = await transition(l, ["ACTIVE"], {
    status: "NOTICE",
    noticeGivenAt: new Date(),
    noticeGivenById: me.sub,
    noticeReason: reason,
    moveOutDate,
  });
  await voidInvoicesAfter(l.id, moveOutDate, "Tenancy ends before this month");
  const by = isOwner ? l.owner.name : l.tenant.name;
  await notify({
    userId: isOwner ? l.tenantId : l.ownerId,
    type: "lease.notice",
    title: `${by} gave notice: move-out on ${shortDay(moveOutDate)}`,
    body: `${l.property.title}.${reason ? ` Reason: ${reason}` : ""}`,
    link: `/leases/${l.id}`,
  });
  res.json(out);
});

// ---------- Phase 2: statement ----------
/** What the tenant owes on this lease, line by line (the tenant-receivable side of the ledger). */
leasesRouter.get("/:id/statement", async (req, res) => {
  const { l, isTenant, isOwner } = await loadForParty(req);
  if (isTenant && !isOwner && l.status === "DRAFT") throw notFound("Lease");
  const entries = await prisma.ledgerEntry.findMany({
    where: { leaseId: l.id, account: "TENANT_RECEIVABLE" },
    include: { transaction: true },
    orderBy: [{ transaction: { occurredAt: "asc" } }, { createdAt: "asc" }],
  });
  let balance = 0;
  const lines = entries.map((e) => {
    balance += e.amountPaise;
    return {
      id: e.id,
      date: e.transaction.occurredAt.toISOString(),
      kind: e.transaction.kind,
      memo: e.transaction.memo,
      invoiceId: e.transaction.invoiceId,
      paymentId: e.transaction.paymentId,
      amountPaise: e.amountPaise,
      balancePaise: balance,
    };
  });
  const out: LeaseStatementDTO = { leaseId: l.id, balancePaise: balance, lines: lines.reverse() };
  res.json(out);
});
