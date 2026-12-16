/**
 * Tickets: the tenant asks the owner to fix something (owner pays).
 *
 *   OPEN --acknowledge--> ACKNOWLEDGED --schedule--> SCHEDULED --fixed--> FIXED --confirm--> CONFIRMED
 *     \__________________ schedule / fixed directly __________/            \--reopen (7 days)--> REOPENED -> (owner again)
 *   OPEN | ACKNOWLEDGED --cancel (tenant)--> CANCELLED
 *
 * Acknowledging (or any later owner step) stops the acknowledge clock; FIXED stops the resolve clock.
 */
import { Router } from "express";
import type { Prisma, TicketStatus } from "../../generated/prisma/client";
import {
  MAX_TICKET_PHOTOS,
  OPEN_TICKET_STATUSES,
  photoUploadRequestSchema,
  TICKET_CONFIRM_DAYS,
  ticketCommentSchema,
  ticketFixedSchema,
  ticketInputSchema,
  ticketListQuerySchema,
  ticketNo,
  ticketReasonSchema,
  ticketScheduleSchema,
  maintenanceLabel,
  type MaintenanceSummaryDTO,
} from "../../contracts";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { notify } from "../../lib/notify";
import { prisma } from "../../lib/prisma";
import { uploadLimiter } from "../../lib/rate-limit";
import { storage } from "../../lib/storage";
import { checkUploadSize, PHOTO_MAX_BYTES } from "../../lib/uploads";
import { authUser, requireAuth, requireRole } from "../../middleware/auth";
import { leaseForParty, newKey, requireLiveLease, slaFor, ticketDto, ticketInclude, type TicketRow } from "./shared";

export const ticketsRouter = Router();
ticketsRouter.use(requireAuth);

const HOUR = 3_600_000;

async function load(userId: string, id: string) {
  const t = await prisma.ticket.findUnique({ where: { id }, include: ticketInclude });
  if (!t) throw notFound("Ticket");
  const isOwner = t.lease.ownerId === userId;
  const isTenant = t.lease.tenantId === userId;
  if (!isOwner && !isTenant) throw notFound("Ticket");
  return { t, isOwner, isTenant };
}

const label = (t: Pick<TicketRow, "seq" | "title">) => `${ticketNo(t.seq)} ${t.title}`;

/** Moves the ticket, guarded by its current status, and writes the timeline event in the same transaction. */
async function move(t: TicketRow, from: TicketStatus[], data: Prisma.TicketUncheckedUpdateManyInput, event: { kind: string; actorId: string | null; body?: string }) {
  await prisma.$transaction(async (tx) => {
    const r = await tx.ticket.updateMany({ where: { id: t.id, status: { in: from } }, data });
    if (!r.count) throw conflict(`This ticket is ${maintenanceLabel(t.status).toLowerCase()}. Refresh and try again.`);
    await tx.ticketEvent.create({ data: { ticketId: t.id, kind: event.kind, actorId: event.actorId, body: event.body ?? "" } });
  });
  return prisma.ticket.findUniqueOrThrow({ where: { id: t.id }, include: ticketInclude });
}

// ---------- Read ----------
ticketsRouter.get("/", async (req, res) => {
  const me = authUser(req);
  const q = parse(ticketListQuerySchema, req.query);
  const where: Prisma.TicketWhereInput = {
    lease: me.role === "OWNER" ? { ownerId: me.sub } : { tenantId: me.sub },
    ...(q.leaseId ? { leaseId: q.leaseId } : {}),
    ...(q.propertyId ? { propertyId: q.propertyId } : {}),
    ...(q.status ? { status: q.status } : q.open === "true" ? { status: { in: [...OPEN_TICKET_STATUSES] } } : {}),
  };
  const rows = await prisma.ticket.findMany({ where, include: ticketInclude, orderBy: { createdAt: "desc" }, take: 200 });
  res.json({ items: await Promise.all(rows.map((t) => ticketDto(t))) });
});

/** Owner board header and dashboard KPI. */
ticketsRouter.get("/summary", requireRole("OWNER"), async (req, res) => {
  const me = authUser(req);
  const now = new Date();
  const mine = { lease: { ownerId: me.sub } };
  const open = { ...mine, status: { in: [...OPEN_TICKET_STATUSES] } };
  const [openTickets, urgentOpen, breached, expensesAwaitingReview, acked] = await Promise.all([
    prisma.ticket.count({ where: open }),
    prisma.ticket.count({ where: { ...open, urgency: "URGENT" } }),
    prisma.ticket.count({
      where: { ...open, OR: [{ ackBreachedAt: { not: null } }, { resolveBreachedAt: { not: null } }, { acknowledgedAt: null, ackDueAt: { lt: now } }, { resolveDueAt: { lt: now } }] },
    }),
    prisma.repairExpense.count({ where: { lease: { ownerId: me.sub }, status: "PENDING" } }),
    prisma.ticket.findMany({ where: { ...mine, acknowledgedAt: { not: null }, createdAt: { gte: new Date(now.getTime() - 90 * 24 * HOUR) } }, select: { createdAt: true, acknowledgedAt: true } }),
  ]);
  const hours = acked.map((t) => (t.acknowledgedAt!.getTime() - t.createdAt.getTime()) / HOUR).sort((a, b) => a - b);
  const median = hours.length ? (hours.length % 2 ? hours[(hours.length - 1) / 2]! : (hours[hours.length / 2 - 1]! + hours[hours.length / 2]!) / 2) : null;
  const body: MaintenanceSummaryDTO = { openTickets, urgentOpen, breached, expensesAwaitingReview, medianAckHours: median === null ? null : Math.round(median * 10) / 10 };
  res.json(body);
});

ticketsRouter.get("/:id", async (req, res) => {
  const { t } = await load(authUser(req).sub, param(req, "id"));
  res.json(await ticketDto(t, true));
});

// ---------- Tenant raises ----------
ticketsRouter.post("/", requireRole("TENANT"), async (req, res) => {
  const me = authUser(req);
  const input = parse(ticketInputSchema, req.body);
  const { lease, isTenant } = await leaseForParty(me.sub, input.leaseId);
  if (!isTenant) throw forbidden();
  requireLiveLease(lease, "Raising a ticket");
  const { ackHours, resolveHours } = slaFor(input.urgency, lease);
  const now = Date.now();
  const t = await prisma.$transaction(async (tx) => {
    const created = await tx.ticket.create({
      data: {
        leaseId: lease.id,
        propertyId: lease.propertyId,
        raisedById: me.sub,
        category: input.category,
        urgency: input.urgency,
        title: input.title,
        description: input.description,
        ackDueAt: new Date(now + ackHours * HOUR),
        resolveDueAt: new Date(now + resolveHours * HOUR),
      },
    });
    await tx.ticketEvent.create({ data: { ticketId: created.id, kind: "RAISED", actorId: me.sub, body: input.description } });
    return created;
  });
  await notify({
    userId: lease.ownerId,
    type: "ticket.raised",
    title: `${input.urgency === "URGENT" ? "Urgent: " : ""}${input.title}`,
    body: `${lease.tenant.name} raised ${ticketNo(t.seq)} at ${lease.property.title}. Acknowledge within ${ackHours} hours.`,
    link: `/maintenance/${t.id}`,
  });
  res.status(201).json(await ticketDto(await prisma.ticket.findUniqueOrThrow({ where: { id: t.id }, include: ticketInclude }), true));
});

// ---------- Photos (either party, while the ticket is open) ----------
ticketsRouter.post("/:id/photos/upload-url", uploadLimiter, async (req, res) => {
  const me = authUser(req);
  const { t } = await load(me.sub, param(req, "id"));
  if (t.status === "CANCELLED" || t.status === "CONFIRMED") throw conflict("This ticket is closed");
  const input = parse(photoUploadRequestSchema, req.body);
  const count = await prisma.ticketPhoto.count({ where: { ticketId: t.id } });
  if (count >= MAX_TICKET_PHOTOS) throw badRequest(`A ticket can have at most ${MAX_TICKET_PHOTOS} photos`);
  const key = newKey("tickets", t.id, input.contentType);
  const photo = await prisma.ticketPhoto.create({ data: { ticketId: t.id, storageKey: key, contentType: input.contentType, sizeBytes: input.sizeBytes, uploadedById: me.sub } });
  res.status(201).json({ photoId: photo.id, upload: await storage.createUploadUrl(key, input.contentType, input.sizeBytes) });
});

ticketsRouter.post("/:id/photos/:photoId/confirm", async (req, res) => {
  const me = authUser(req);
  const { t } = await load(me.sub, param(req, "id"));
  const photo = await prisma.ticketPhoto.findFirst({ where: { id: param(req, "photoId"), ticketId: t.id } });
  if (!photo) throw notFound("Photo");
  const size = await checkUploadSize(photo.storageKey, PHOTO_MAX_BYTES);
  if (size == null) throw badRequest("Upload not found. Upload the file before confirming.");
  await prisma.ticketPhoto.update({ where: { id: photo.id }, data: { status: "READY", sizeBytes: size } });
  res.json(await ticketDto(await prisma.ticket.findUniqueOrThrow({ where: { id: t.id }, include: ticketInclude }), true));
});

// ---------- Comments (either party) ----------
ticketsRouter.post("/:id/comments", async (req, res) => {
  const me = authUser(req);
  const { t, isOwner } = await load(me.sub, param(req, "id"));
  const { body } = parse(ticketCommentSchema, req.body);
  await prisma.ticketEvent.create({ data: { ticketId: t.id, kind: "COMMENT", actorId: me.sub, body } });
  await notify({
    userId: isOwner ? t.lease.tenantId : t.lease.ownerId,
    type: "ticket.comment",
    title: `New message on ${ticketNo(t.seq)}`,
    body: `${isOwner ? t.lease.owner.name : t.lease.tenant.name}: ${body.slice(0, 140)}`,
    link: `/maintenance/${t.id}`,
  });
  res.status(201).json(await ticketDto(await prisma.ticket.findUniqueOrThrow({ where: { id: t.id }, include: ticketInclude }), true));
});

// ---------- Owner steps ----------
async function ownerTicket(req: Parameters<typeof authUser>[0]) {
  const me = authUser(req);
  const r = await load(me.sub, param(req, "id"));
  if (!r.isOwner) throw forbidden("Only the owner can do this");
  return { ...r, me };
}

ticketsRouter.post("/:id/acknowledge", requireRole("OWNER"), async (req, res) => {
  const { t, me } = await ownerTicket(req);
  const out = await move(t, ["OPEN", "REOPENED"], { status: "ACKNOWLEDGED", acknowledgedAt: t.acknowledgedAt ?? new Date() }, { kind: "ACKNOWLEDGED", actorId: me.sub });
  await notify({ userId: t.lease.tenantId, type: "ticket.acknowledged", title: `${t.lease.owner.name} acknowledged ${ticketNo(t.seq)}`, body: t.title, link: `/maintenance/${t.id}` });
  res.json(await ticketDto(out, true));
});

ticketsRouter.post("/:id/schedule", requireRole("OWNER"), async (req, res) => {
  const { t, me } = await ownerTicket(req);
  const input = parse(ticketScheduleSchema, req.body);
  let vendorName = "";
  if (input.vendorId) {
    const v = await prisma.vendor.findFirst({ where: { id: input.vendorId, ownerId: me.sub, archivedAt: null } });
    if (!v) throw badRequest("Pick one of your vendors");
    vendorName = `${v.name} (${v.trade})`;
  }
  const when = input.scheduledAt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });
  const out = await move(
    t,
    ["OPEN", "ACKNOWLEDGED", "SCHEDULED", "REOPENED"],
    { status: "SCHEDULED", vendorId: input.vendorId ?? null, scheduledAt: input.scheduledAt, acknowledgedAt: t.acknowledgedAt ?? new Date() },
    { kind: "SCHEDULED", actorId: me.sub, body: vendorName ? `${vendorName} visits ${when}` : `Visit ${when}` },
  );
  await notify({ userId: t.lease.tenantId, type: "ticket.scheduled", title: `Visit scheduled for ${ticketNo(t.seq)}`, body: vendorName ? `${vendorName}, ${when}` : when, link: `/maintenance/${t.id}` });
  res.json(await ticketDto(out, true));
});

ticketsRouter.post("/:id/fixed", requireRole("OWNER"), async (req, res) => {
  const { t, me } = await ownerTicket(req);
  const { note } = parse(ticketFixedSchema, req.body);
  const now = new Date();
  const out = await move(t, ["OPEN", "ACKNOWLEDGED", "SCHEDULED", "REOPENED"], { status: "FIXED", fixedAt: now, acknowledgedAt: t.acknowledgedAt ?? now }, { kind: "FIXED", actorId: me.sub, body: note });
  await notify({
    userId: t.lease.tenantId,
    type: "ticket.fixed",
    title: `${t.lease.owner.name} marked ${ticketNo(t.seq)} fixed`,
    body: `Confirm it's fixed, or reopen it within ${TICKET_CONFIRM_DAYS} days.`,
    link: `/maintenance/${t.id}`,
  });
  res.json(await ticketDto(out, true));
});

// ---------- Tenant steps ----------
async function tenantTicket(req: Parameters<typeof authUser>[0]) {
  const me = authUser(req);
  const r = await load(me.sub, param(req, "id"));
  if (!r.isTenant) throw forbidden("Only the tenant can do this");
  return { ...r, me };
}

ticketsRouter.post("/:id/confirm", requireRole("TENANT"), async (req, res) => {
  const { t, me } = await tenantTicket(req);
  const out = await move(t, ["FIXED"], { status: "CONFIRMED", confirmedAt: new Date() }, { kind: "CONFIRMED", actorId: me.sub });
  await notify({ userId: t.lease.ownerId, type: "ticket.confirmed", title: `${t.lease.tenant.name} confirmed ${ticketNo(t.seq)} is fixed`, body: t.title, link: `/maintenance/${t.id}` });
  res.json(await ticketDto(out, true));
});

ticketsRouter.post("/:id/reopen", requireRole("TENANT"), async (req, res) => {
  const { t, me } = await tenantTicket(req);
  const { reason } = parse(ticketReasonSchema, req.body);
  if (t.status !== "FIXED") throw conflict("Only a ticket marked fixed can be reopened");
  if (t.fixedAt && Date.now() - t.fixedAt.getTime() > TICKET_CONFIRM_DAYS * 24 * HOUR) throw conflict(`Tickets can be reopened up to ${TICKET_CONFIRM_DAYS} days after they're fixed`);
  const out = await move(t, ["FIXED"], { status: "REOPENED", reopenedCount: { increment: 1 } }, { kind: "REOPENED", actorId: me.sub, body: reason });
  await notify({ userId: t.lease.ownerId, type: "ticket.reopened", title: `${t.lease.tenant.name} reopened ${ticketNo(t.seq)}`, body: reason.slice(0, 160), link: `/maintenance/${t.id}` });
  res.json(await ticketDto(out, true));
});

ticketsRouter.post("/:id/cancel", requireRole("TENANT"), async (req, res) => {
  const { t, me } = await tenantTicket(req);
  const { reason } = parse(ticketReasonSchema, req.body);
  const out = await move(t, ["OPEN", "ACKNOWLEDGED"], { status: "CANCELLED", cancelledAt: new Date(), cancelReason: reason }, { kind: "CANCELLED", actorId: me.sub, body: reason });
  await notify({ userId: t.lease.ownerId, type: "ticket.cancelled", title: `${t.lease.tenant.name} cancelled ${label(t)}`, body: reason.slice(0, 160), link: `/maintenance/${t.id}` });
  res.json(await ticketDto(out, true));
});
