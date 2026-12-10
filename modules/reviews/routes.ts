/**
 * Phase 5 two-way reviews.
 *   GET  /reviews/me              what I still have to rate, what I gave, what I received (revealed only)
 *   POST /reviews                 rate the other side of an ended lease, or of a confirmed ticket
 *   POST /reviews/:id/report      the person rated reports a comment as unfair (admin moderation queue)
 *   GET  /users/:id/reviews       ratings + comments. D5.2 (Advaith, 2026-12-09): an owner's are public to everyone;
 *                                 a tenant's only to the tenant, owners who leased to them, and owners they have an
 *                                 open enquiry or a new lease with. Anyone else sees nothing, not even stars.
 *   GET  /users/:id/trust         badges + rating summary (listing pages, applicant lists), same rule
 * Tenants also rate the home itself when a tenancy ends (homeRating); properties keep the average for search cards.
 * Double-blind: a review stays sealed until both sides have rated or the window closes (30 days after a lease
 * ends, 14 after a ticket is confirmed). Only revealed ratings feed HomeTrust.
 */
import { Router } from "express";
import { invalidateListings } from "../listings/cache";
import { Prisma, type Role } from "../../generated/prisma/client";
import {
  HOME_QUESTIONS,
  REVIEW_QUESTIONS,
  REVIEW_WINDOW_DAYS,
  reviewInputSchema,
  reviewReportSchema,
  ticketNo,
  type MyReviewsDTO,
  type PendingReviewDTO,
  type HomeReviewsDTO,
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
  lease: { select: { property: { select: { id: true, title: true } } } },
} satisfies Prisma.ReviewInclude;
export type ReviewRow = Prisma.ReviewGetPayload<{ include: typeof reviewInclude }>;

const subjectOf = (r: { ticket: { seq: number; title: string } | null; lease: { property: { id: string; title: string } } }) =>
  r.ticket ? `${ticketNo(r.ticket.seq)} ${r.ticket.title}` : `Lease at ${r.lease.property.title}`;

/** showComment: the viewer may read this person's reviews (D5.2). Hidden comments are never shown outside admin. */
export function reviewDTO(r: ReviewRow, showComment: boolean): ReviewDTO {
  return {
    id: r.id,
    kind: r.kind,
    leaseId: r.leaseId,
    ticketId: r.ticketId,
    subject: subjectOf(r),
    rating: r.rating,
    answers: (r.answers ?? {}) as Record<string, number>,
    homeRating: r.homeRating,
    homeAnswers: (r.homeAnswers ?? {}) as Record<string, number>,
    property: r.lease.property,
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
  const due = await prisma.review.findMany({ where: { visibleAt: null, windowClosesAt: { lte: now } }, select: { id: true, rateeId: true, raterId: true, homeRating: true, lease: { select: { propertyId: true } } } });
  if (!due.length) return 0;
  await prisma.review.updateMany({ where: { id: { in: due.map((d) => d.id) }, visibleAt: null }, data: { visibleAt: now } });
  await refreshHomeRatings(due.filter((d) => d.homeRating != null).map((d) => d.lease.propertyId));
  await notify(due.map((d) => ({ userId: d.rateeId, type: "review.revealed", title: "A new rating is visible", body: "The rating window closed, so the rating you received is now visible.", link: "/reviews" })));
  queueScoreRefresh(...due.map((d) => d.rateeId));
  return due.length;
}

/** Recomputes properties.homeRatingAvg/Count from revealed tenant home ratings (search cards, filter and sort). */
export async function refreshHomeRatings(propertyIds: string[]) {
  for (const propertyId of new Set(propertyIds)) {
    const agg = await prisma.review.aggregate({
      where: { lease: { propertyId }, kind: "TENANCY", raterRole: "TENANT", homeRating: { not: null }, visibleAt: { not: null } },
      _avg: { homeRating: true },
      _count: { homeRating: true },
    });
    await prisma.property.update({ where: { id: propertyId }, data: { homeRatingAvg: agg._avg.homeRating, homeRatingCount: agg._count.homeRating } });
  }
  if (propertyIds.length) await invalidateListings();
}

export const homeRatingOf = (p: { homeRatingAvg: number | null; homeRatingCount: number }) => ({
  average: p.homeRatingAvg != null && p.homeRatingCount > 0 ? Math.round(p.homeRatingAvg * 10) / 10 : null,
  count: p.homeRatingCount,
});

/** End of a lease for review purposes. */
const leaseEnd = (l: { endedAt: Date | null; moveOutDate: Date | null; endDate: Date }) => l.endedAt ?? l.moveOutDate ?? l.endDate;

async function pendingFor(userId: string, role: Role, now = new Date()): Promise<PendingReviewDTO[]> {
  const party = role === "OWNER" ? { ownerId: userId } : { tenantId: userId };
  const out: PendingReviewDTO[] = [];
  const leases = await prisma.lease.findMany({
    where: { ...party, status: "ENDED", OR: [{ endedAt: { gte: new Date(now.getTime() - REVIEW_WINDOW_DAYS.TENANCY * DAY) } }, { endedAt: null, endDate: { gte: new Date(now.getTime() - REVIEW_WINDOW_DAYS.TENANCY * DAY) } }] },
    select: {
      id: true, endedAt: true, moveOutDate: true, endDate: true, property: { select: { id: true, title: true } },
      owner: { select: { id: true, name: true, role: true } }, tenant: { select: { id: true, name: true, role: true } },
      reviews: { where: { kind: "TENANCY" }, select: { raterId: true } },
    },
  });
  for (const l of leases) {
    const closes = new Date(leaseEnd(l).getTime() + REVIEW_WINDOW_DAYS.TENANCY * DAY);
    if (closes <= now || l.reviews.some((r) => r.raterId === userId)) continue;
    const ratee = role === "OWNER" ? l.tenant : l.owner;
    out.push({ kind: "TENANCY", leaseId: l.id, ticketId: null, subject: `Lease at ${l.property.title}`, ratee, closesAt: closes.toISOString(), otherSideDone: l.reviews.some((r) => r.raterId === ratee.id), questions: REVIEW_QUESTIONS.TENANCY[role], ...(role === "TENANT" ? { homeQuestions: HOME_QUESTIONS } : {}), property: l.property });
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

const OPEN_ENQUIRY = ["NEW", "RESPONDED", "SHORTLISTED"] as ("NEW" | "RESPONDED" | "SHORTLISTED")[];
/** Lease states that count: a new lease being signed, a running one, or a past one. Drafts and cancelled ones don't. */
const LEASE_SEEN = ["PENDING_TENANT", "ACTIVE", "NOTICE", "ENDED"] as ("PENDING_TENANT" | "ACTIVE" | "NOTICE" | "ENDED")[];

export type ReviewAccess = "self" | "public" | "lease" | "enquiry" | null;

/**
 * D5.2 (Advaith, 2026-12-09): which of `userIds` may `viewerId` see the ratings and comments of?
 * Owners: everyone (public, also signed out). Tenants: themselves, owners who leased to them (new, running or
 * past lease), and owners they have an open enquiry with. Declining or closing the enquiry hides them again.
 */
export async function reviewAccess(viewerId: string | undefined, userIds: string[]): Promise<Map<string, ReviewAccess>> {
  const ids = [...new Set(userIds)];
  const out = new Map<string, ReviewAccess>(ids.map((id) => [id, null]));
  if (!ids.length) return out;
  const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, role: true } });
  const tenants: string[] = [];
  for (const u of users) {
    if (u.id === viewerId) out.set(u.id, "self");
    else if (u.role === "OWNER") out.set(u.id, "public");
    else if (u.role === "TENANT") tenants.push(u.id);
  }
  if (!viewerId || !tenants.length) return out;
  const [leases, enquiries] = await Promise.all([
    prisma.lease.findMany({ where: { ownerId: viewerId, tenantId: { in: tenants }, status: { in: LEASE_SEEN } }, select: { tenantId: true }, distinct: ["tenantId"] }),
    prisma.enquiry.findMany({ where: { fromUserId: { in: tenants }, status: { in: OPEN_ENQUIRY }, listing: { property: { ownerId: viewerId } } }, select: { fromUserId: true }, distinct: ["fromUserId"] }),
  ]);
  for (const e of enquiries) out.set(e.fromUserId, "enquiry");
  for (const l of leases) out.set(l.tenantId, "lease");
  return out;
}

/** Single-user form of reviewAccess. */
export async function canSeeReviews(viewerId: string | undefined, userId: string) {
  return (await reviewAccess(viewerId, [userId])).get(userId) ?? null;
}

/** Kept for callers from Phase 5: true when the viewer may read comments about the user (same rule as ratings now). */
export async function canReadComments(viewerId: string | undefined, userId: string) {
  return (await canSeeReviews(viewerId, userId)) != null;
}

export async function ratingSummary(userIds: string[]) {
  const rows = await prisma.review.groupBy({ by: ["rateeId"], where: { rateeId: { in: userIds }, visibleAt: { not: null } }, _avg: { rating: true }, _count: { _all: true } });
  return new Map(rows.map((r) => [r.rateeId, { average: r._avg.rating != null ? Math.round(r._avg.rating * 10) / 10 : null, count: r._count._all }]));
}

/** Badges + rating summary for several users (listing detail, applicant lists). Rating is null where the viewer may not see it (D5.2). */
export async function trustFor(userIds: string[], viewerId: string | undefined) {
  const ids = [...new Set(userIds)];
  const [badges, sums, access] = await Promise.all([badgesFor(ids), ratingSummary(ids), reviewAccess(viewerId, ids)]);
  return new Map(ids.map((id) => [id, { badges: badges.get(id) ?? [], rating: access.get(id) ? (sums.get(id) ?? { average: null, count: 0 }) : null }]));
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
  const lease = await prisma.lease.findUnique({ where: { id: input.leaseId }, select: { id: true, status: true, ownerId: true, tenantId: true, propertyId: true, endedAt: true, moveOutDate: true, endDate: true, property: { select: { title: true } } } });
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
  const hasHome = input.homeRating != null || Object.keys(input.homeAnswers).length > 0;
  if (hasHome && role !== "TENANT") throw badRequest("Only tenants rate the home");
  if (Object.keys(input.homeAnswers).length && input.homeRating == null) throw badRequest("Give the home an overall rating too");
  const homeKeys = new Set(HOME_QUESTIONS.map((q) => q.key));
  const unknownHome = Object.keys(input.homeAnswers).filter((k) => !homeKeys.has(k));
  if (unknownHome.length) throw badRequest(`Unknown home question: ${unknownHome.join(", ")}`);
  const rater = await prisma.user.findUniqueOrThrow({ where: { id: me.sub }, select: { name: true, trustScore: true } });

  let created;
  try {
    created = await prisma.$transaction(async (tx) => {
      // One rating per person per lease/ticket (also enforced by reviews_*_once in prisma/safeguards.sql).
      const dup = await tx.review.findFirst({ where: { leaseId: lease.id, kind: input.kind, ticketId: input.ticketId ?? null, raterId: me.sub }, select: { id: true } });
      if (dup) throw conflict("You have already rated this");
      const r = await tx.review.create({
        data: {
          kind: input.kind, leaseId: lease.id, ticketId: input.ticketId ?? null, raterId: me.sub, rateeId, raterRole: role,
          rating: input.rating, answers: input.answers, comment: input.comment || null, raterScore: rater.trustScore, windowClosesAt,
          homeRating: input.homeRating ?? null, homeAnswers: input.homeAnswers,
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
  if (created.revealed) {
    queueScoreRefresh(me.sub, rateeId);
    if (input.kind === "TENANCY") await refreshHomeRatings([lease.propertyId]);
  }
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
  const access = await canSeeReviews(req.auth?.sub, id);
  if (!access) {
    const hidden: RatingSummaryDTO = { userId: id, name: user.name, role: user.role, average: null, count: 0, questions: [], ratingsVisible: false, commentsVisible: false, access: null, items: [] };
    res.json(hidden);
    return;
  }
  const rows = await prisma.review.findMany({ where: { rateeId: id, visibleAt: { not: null } }, include: reviewInclude, orderBy: { visibleAt: "desc" }, take: 50 });
  const sum = (await ratingSummary([id])).get(id) ?? { average: null, count: 0 };
  const tenancy = rows.filter((r) => r.kind === "TENANCY");
  const questions = averages(REVIEW_QUESTIONS.TENANCY[user.role === "OWNER" ? "TENANT" : "OWNER"], tenancy.map((r) => r.answers as Record<string, number>));
  const body: RatingSummaryDTO = {
    userId: id, name: user.name, role: user.role, average: sum.average, count: sum.count, questions, ratingsVisible: true, commentsVisible: true, access,
    items: rows.map((r) => reviewDTO(r, true)),
  };
  res.json(body);
});

/** Average per question over a set of answer objects, skipping questions nobody answered. */
function averages(qs: { key: string; label: string }[], answers: Record<string, number>[]) {
  return qs
    .map((q) => {
      const vals = answers.map((a) => a?.[q.key]).filter((v): v is number => typeof v === "number");
      return vals.length ? { key: q.key, label: q.label, average: Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10 } : null;
    })
    .filter((q): q is NonNullable<typeof q> => !!q);
}

/** Public reviews of a home: tenants' TENANCY reviews on any lease of the property (owner reviews are public, D5.2). */
export async function homeReviews(propertyId: string): Promise<HomeReviewsDTO> {
  await revealDueReviews();
  const p = await prisma.property.findUniqueOrThrow({ where: { id: propertyId }, select: { id: true, title: true } });
  const rows = await prisma.review.findMany({
    where: { lease: { propertyId }, kind: "TENANCY", raterRole: "TENANT", visibleAt: { not: null } },
    include: reviewInclude,
    orderBy: { visibleAt: "desc" },
    take: 50,
  });
  const rated = rows.filter((r) => r.homeRating != null);
  const distribution = [5, 4, 3, 2, 1].map((n) => rated.filter((r) => r.homeRating === n).length);
  const avg = rated.length ? Math.round((rated.reduce((a, r) => a + r.homeRating!, 0) / rated.length) * 10) / 10 : null;
  return {
    propertyId: p.id, title: p.title, average: avg, count: rated.length, distribution,
    questions: averages(HOME_QUESTIONS, rated.map((r) => r.homeAnswers as Record<string, number>)),
    items: rows.map((r) => reviewDTO(r, true)),
  };
}

usersRouter.get("/:id/trust", optionalAuth, async (req, res) => {
  const id = param(req, "id");
  const user = await prisma.user.findUnique({ where: { id }, select: { id: true, isActive: true } });
  if (!user || !user.isActive) throw notFound("User");
  const t = (await trustFor([id], req.auth?.sub)).get(id)!;
  res.json(t);
});
