/**
 * Phase 5 two-way reviews.
 *   GET  /reviews/me              what I still have to rate, what I gave, what I received (revealed only)
 *   POST /reviews                 rate the other side of an ended lease, or of a confirmed ticket
 *   POST /reviews/:id/report      the person rated reports a comment as unfair (admin moderation queue)
 *   GET  /users/:id/reviews       public summary: average and count for everyone; comments only for people in an
 *                                 active enquiry or lease with that user (D5.2 default, pending Advaith's answer)
 *   GET  /users/:id/trust         badges + rating summary (listing pages, applicant lists)
 * Double-blind: a review stays sealed until both sides have rated or the window closes (30 days after a lease
 * ends, 14 after a ticket is confirmed). Only revealed ratings feed HomeTrust.
 */
import { Router } from "express";
import { Prisma, type Role } from "../../generated/prisma/client";
import {
  REVIEW_QUESTIONS,
  REVIEW_WINDOW_DAYS,
  reviewInputSchema,
  reviewReportSchema,
  ticketNo,
  type MyReviewsDTO,
  type PendingReviewDTO,
  type RatingSummaryDTO,
  type ReviewDTO,
} from "../../contracts";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { notify } from "../../lib/notify";
import { prisma } from "../../lib/prisma";
import { authUser, optionalAuth, requireAuth } from "../../middleware/auth";
import { queueScoreRefresh } from "../scores/hooks";
import { badgesFor } from "../kyc/service";

export const reviewsRouter = Router();
export const usersRouter = Router();

const DAY = 86_400_000;

export const reviewInclude = {
  rater: { select: { id: true, name: true, role: true } },
  ratee: { select: { id: true, name: true, role: true } },
  ticket: { select: { seq: true, title: true } },
  lease: { select: { property: { select: { title: true } } } },
} satisfies Prisma.ReviewInclude;
export type ReviewRow = Prisma.ReviewGetPayload<{ include: typeof reviewInclude }>;

const subjectOf = (r: { ticket: { seq: number; title: string } | null; lease: { property: { title: string } } }) =>
  r.ticket ? `${ticketNo(r.ticket.seq)} ${r.ticket.title}` : `Lease at ${r.lease.property.title}`;

/** showComment: the viewer may read comments (D5.2). Hidden comments are never shown outside admin. */
export function reviewDTO(r: ReviewRow, showComment: boolean): ReviewDTO {
  return {
    id: r.id,
    kind: r.kind,
    leaseId: r.leaseId,
    ticketId: r.ticketId,
    subject: subjectOf(r),
    rating: r.rating,
    answers: (r.answers ?? {}) as Record<string, number>,
    comment: showComment && !r.hiddenAt ? r.comment : null,
    hasComment: !!r.comment,
    hidden: !!r.hiddenAt,
    hiddenReason: r.hiddenAt ? r.hiddenReason : undefined,
    rater: r.rater,
    ratee: r.ratee,
    submittedAt: r.submittedAt.toISOString(),
    visibleAt: r.visibleAt?.toISOString() ?? null,
    windowClosesAt: r.windowClosesAt.toISOString(),
  };
}

/**
 * Reveals sealed reviews whose window has closed, and refreshes the scores of the people rated. Run by the daily
 * review-window job, and cheaply before reads so nobody waits for the job.
 */
export async function revealDueReviews(now = new Date()) {
  const due = await prisma.review.findMany({ where: { visibleAt: null, windowClosesAt: { lte: now } }, select: { id: true, rateeId: true, raterId: true } });
  if (!due.length) return 0;
  await prisma.review.updateMany({ where: { id: { in: due.map((d) => d.id) }, visibleAt: null }, data: { visibleAt: now } });
  await notify(due.map((d) => ({ userId: d.rateeId, type: "review.revealed", title: "A new rating is visible", body: "The rating window closed, so the rating you received is now visible.", link: "/reviews" })));
  queueScoreRefresh(...due.map((d) => d.rateeId));
  return due.length;
}

/** End of a lease for review purposes. */
const leaseEnd = (l: { endedAt: Date | null; moveOutDate: Date | null; endDate: Date }) => l.endedAt ?? l.moveOutDate ?? l.endDate;

async function pendingFor(userId: string, role: Role, now = new Date()): Promise<PendingReviewDTO[]> {
  const party = role === "OWNER" ? { ownerId: userId } : { tenantId: userId };
  const out: PendingReviewDTO[] = [];
  const leases = await prisma.lease.findMany({
    where: { ...party, status: "ENDED", OR: [{ endedAt: { gte: new Date(now.getTime() - REVIEW_WINDOW_DAYS.TENANCY * DAY) } }, { endedAt: null, endDate: { gte: new Date(now.getTime() - REVIEW_WINDOW_DAYS.TENANCY * DAY) } }] },
    select: {
      id: true, endedAt: true, moveOutDate: true, endDate: true, property: { select: { title: true } },
      owner: { select: { id: true, name: true, role: true } }, tenant: { select: { id: true, name: true, role: true } },
      reviews: { where: { kind: "TENANCY" }, select: { raterId: true } },
    },
  });
  for (const l of leases) {
    const closes = new Date(leaseEnd(l).getTime() + REVIEW_WINDOW_DAYS.TENANCY * DAY);
    if (closes <= now || l.reviews.some((r) => r.raterId === userId)) continue;
    const ratee = role === "OWNER" ? l.tenant : l.owner;
    out.push({ kind: "TENANCY", leaseId: l.id, ticketId: null, subject: `Lease at ${l.property.title}`, ratee, closesAt: closes.toISOString(), otherSideDone: l.reviews.some((r) => r.raterId === ratee.id), questions: REVIEW_QUESTIONS.TENANCY[role] });
  }
  const tickets = await prisma.ticket.findMany({
    where: { lease: party, status: "CONFIRMED", confirmedAt: { gte: new Date(now.getTime() - REVIEW_WINDOW_DAYS.TICKET * DAY) } },
    select: {
      id: true, seq: true, title: true, leaseId: true, confirmedAt: true,
      lease: { select: { owner: { select: { id: true, name: true, role: true } }, tenant: { select: { id: true, name: true, role: true } } } },
      reviews: { select: { raterId: true } },
    },
  });
  for (const t of tickets) {
    if (t.reviews.some((r) => r.raterId === userId)) continue;
    const ratee = role === "OWNER" ? t.lease.tenant : t.lease.owner;
    out.push({
      kind: "TICKET", leaseId: t.leaseId, ticketId: t.id, subject: `${ticketNo(t.seq)} ${t.title}`, ratee,
      closesAt: new Date(t.confirmedAt!.getTime() + REVIEW_WINDOW_DAYS.TICKET * DAY).toISOString(), otherSideDone: t.reviews.some((r) => r.raterId === ratee.id), questions: REVIEW_QUESTIONS.TICKET[role],
    });
  }
  return out.sort((a, b) => a.closesAt.localeCompare(b.closesAt));
}

/** D5.2: may `viewerId` read comments about `userId`? The user themself, or someone in an active enquiry or lease with them. */
export async function canReadComments(viewerId: string | undefined, userId: string) {
  if (!viewerId) return false;
  if (viewerId === userId) return true;
  const lease = await prisma.lease.count({
    where: { status: { in: ["PENDING_TENANT", "ACTIVE", "NOTICE"] }, OR: [{ ownerId: viewerId, tenantId: userId }, { ownerId: userId, tenantId: viewerId }] },
  });
  if (lease) return true;
  const open = { in: ["NEW", "RESPONDED", "SHORTLISTED"] as ("NEW" | "RESPONDED" | "SHORTLISTED")[] };
  const enquiry = await prisma.enquiry.count({
    where: { status: open, OR: [{ fromUserId: viewerId, listing: { property: { ownerId: userId } } }, { fromUserId: userId, listing: { property: { ownerId: viewerId } } }] },
  });
  return enquiry > 0;
}

export async function ratingSummary(userIds: string[]) {
  const rows = await prisma.review.groupBy({ by: ["rateeId"], where: { rateeId: { in: userIds }, visibleAt: { not: null } }, _avg: { rating: true }, _count: { _all: true } });
  return new Map(rows.map((r) => [r.rateeId, { average: r._avg.rating != null ? Math.round(r._avg.rating * 10) / 10 : null, count: r._count._all }]));
}

/** Badges + rating summary for several users (listing detail, applicant lists). */
export async function trustFor(userIds: string[]) {
  const ids = [...new Set(userIds)];
  const [badges, sums] = await Promise.all([badgesFor(ids), ratingSummary(ids)]);
  return new Map(ids.map((id) => [id, { badges: badges.get(id) ?? [], rating: sums.get(id) ?? { average: null, count: 0 } }]));
}

// ---------- Routes ----------
reviewsRouter.use(requireAuth);

reviewsRouter.get("/me", async (req, res) => {
  const me = authUser(req);
  await revealDueReviews();
  const [pending, given, received] = await Promise.all([
    pendingFor(me.sub, me.role),
    prisma.review.findMany({ where: { raterId: me.sub }, include: reviewInclude, orderBy: { submittedAt: "desc" }, take: 100 }),
    prisma.review.findMany({ where: { rateeId: me.sub, visibleAt: { not: null } }, include: { ...reviewInclude, reports: { where: { reporterId: me.sub }, select: { id: true } } }, orderBy: { visibleAt: "desc" }, take: 100 }),
  ]);
  const summary = (await ratingSummary([me.sub])).get(me.sub) ?? { average: null, count: 0 };
  const body: MyReviewsDTO = {
    pending,
    given: given.map((r) => reviewDTO(r, true)),
    received: received.map((r) => ({ ...reviewDTO(r, true), reported: r.reports.length > 0 })),
    summary,
  };
  res.json(body);
});

reviewsRouter.post("/", async (req, res) => {
  const me = authUser(req);
  const input = parse(reviewInputSchema, req.body);
  const lease = await prisma.lease.findUnique({ where: { id: input.leaseId }, select: { id: true, status: true, ownerId: true, tenantId: true, endedAt: true, moveOutDate: true, endDate: true, property: { select: { title: true } } } });
  if (!lease || (lease.ownerId !== me.sub && lease.tenantId !== me.sub)) throw notFound("Lease");
  const role: Role = lease.ownerId === me.sub ? "OWNER" : "TENANT";
  const rateeId = role === "OWNER" ? lease.tenantId : lease.ownerId;
  const now = new Date();
  let windowClosesAt: Date;
  let subject: string;
  if (input.kind === "TENANCY") {
    if (lease.status !== "ENDED") throw conflict("You can rate a tenancy once the lease has ended");
    windowClosesAt = new Date(leaseEnd(lease).getTime() + REVIEW_WINDOW_DAYS.TENANCY * DAY);
    subject = `the tenancy at ${lease.property.title}`;
  } else {
    const t = await prisma.ticket.findFirst({ where: { id: input.ticketId!, leaseId: lease.id }, select: { status: true, confirmedAt: true, seq: true } });
    if (!t) throw notFound("Ticket");
    if (t.status !== "CONFIRMED" || !t.confirmedAt) throw conflict("You can rate a ticket once the tenant has confirmed the fix");
    windowClosesAt = new Date(t.confirmedAt.getTime() + REVIEW_WINDOW_DAYS.TICKET * DAY);
    subject = ticketNo(t.seq);
  }
  if (windowClosesAt <= now) throw conflict("The rating window has closed");
  const allowed = new Set(REVIEW_QUESTIONS[input.kind][role].map((q) => q.key));
  const unknown = Object.keys(input.answers).filter((k) => !allowed.has(k));
  if (unknown.length) throw badRequest(`Unknown question: ${unknown.join(", ")}`);
  const rater = await prisma.user.findUniqueOrThrow({ where: { id: me.sub }, select: { name: true, trustScore: true } });

  let created;
  try {
    created = await prisma.$transaction(async (tx) => {
      const r = await tx.review.create({
        data: {
          kind: input.kind, leaseId: lease.id, ticketId: input.ticketId ?? null, raterId: me.sub, rateeId, raterRole: role,
          rating: input.rating, answers: input.answers, comment: input.comment || null, raterScore: rater.trustScore, windowClosesAt,
        },
      });
      // Both sides done: reveal both at once.
      const other = await tx.review.findFirst({ where: { leaseId: lease.id, kind: input.kind, ticketId: input.ticketId ?? null, raterId: rateeId }, select: { id: true } });
      if (other) await tx.review.updateMany({ where: { id: { in: [r.id, other.id] }, visibleAt: null }, data: { visibleAt: now } });
      return { id: r.id, revealed: !!other };
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw conflict("You have already rated this");
    throw err;
  }
  await notify(
    created.revealed
      ? [
          { userId: rateeId, type: "review.revealed", title: `Ratings for ${subject} are now visible`, body: "You both rated each other, so both ratings are visible.", link: "/reviews" },
          { userId: me.sub, type: "review.revealed", title: `Ratings for ${subject} are now visible`, body: "You both rated each other, so both ratings are visible.", link: "/reviews" },
        ]
      : { userId: rateeId, type: "review.received", title: `${rater.name} rated ${subject}`, body: "Ratings stay sealed until you rate them too, or the window closes.", link: "/reviews" },
  );
  if (created.revealed) queueScoreRefresh(me.sub, rateeId);
  const row = await prisma.review.findUniqueOrThrow({ where: { id: created.id }, include: reviewInclude });
  res.status(201).json(reviewDTO(row, true));
});

reviewsRouter.post("/:id/report", async (req, res) => {
  const me = authUser(req);
  const { reason } = parse(reviewReportSchema, req.body);
  const r = await prisma.review.findUnique({ where: { id: param(req, "id") }, select: { id: true, rateeId: true, visibleAt: true, comment: true, hiddenAt: true } });
  if (!r || r.rateeId !== me.sub || !r.visibleAt) throw notFound("Review");
  if (!r.comment) throw conflict("This rating has no comment to report");
  if (r.hiddenAt) throw conflict("This comment is already hidden");
  try {
    await prisma.reviewReport.create({ data: { reviewId: r.id, reporterId: me.sub, reason } });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw conflict("You have already reported this review");
    throw err;
  }
  res.status(201).json({ ok: true });
});

// ---------- Public profile pieces ----------
usersRouter.get("/:id/reviews", optionalAuth, async (req, res) => {
  const id = param(req, "id");
  const user = await prisma.user.findUnique({ where: { id }, select: { id: true, name: true, role: true, isActive: true } });
  if (!user || !user.isActive) throw notFound("User");
  await revealDueReviews();
  const commentsVisible = await canReadComments(req.auth?.sub, id);
  const rows = await prisma.review.findMany({ where: { rateeId: id, visibleAt: { not: null } }, include: reviewInclude, orderBy: { visibleAt: "desc" }, take: 50 });
  const sum = (await ratingSummary([id])).get(id) ?? { average: null, count: 0 };
  const tenancy = rows.filter((r) => r.kind === "TENANCY");
  const questions = REVIEW_QUESTIONS.TENANCY[user.role === "OWNER" ? "TENANT" : "OWNER"].map((q) => {
    const vals = tenancy.map((r) => (r.answers as Record<string, number>)[q.key]).filter((v): v is number => typeof v === "number");
    return vals.length ? { key: q.key, label: q.label, average: Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10 } : null;
  }).filter((q): q is NonNullable<typeof q> => !!q);
  const body: RatingSummaryDTO = {
    userId: id, name: user.name, role: user.role, average: sum.average, count: sum.count, questions, commentsVisible,
    items: rows.map((r) => reviewDTO(r, commentsVisible)),
  };
  res.json(body);
});

usersRouter.get("/:id/trust", async (req, res) => {
  const id = param(req, "id");
  const user = await prisma.user.findUnique({ where: { id }, select: { id: true, isActive: true } });
  if (!user || !user.isActive) throw notFound("User");
  const [badges, sums] = await Promise.all([badgesFor([id]), ratingSummary([id])]);
  res.json({ badges: badges.get(id) ?? [], rating: sums.get(id) ?? { average: null, count: 0 } });
});
