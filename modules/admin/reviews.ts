/**
 * Admin stage 5: review moderation (permission listings.moderate, as PHASES.md 5.5 says; reading is users.read).
 *   GET  /admin/reviews?filter=reported|hidden|all
 *   POST /admin/reviews/:id/hide        hide the comment (the rating still counts), reason shown to the rater
 *   POST /admin/reviews/:id/unhide
 *   POST /admin/reviews/:id/dismiss     dismiss open reports, comment stays
 */
import { Router } from "express";
import type { Prisma } from "../../generated/prisma/client";
import { adminReviewsQuerySchema, reviewHideSchema, type AdminReviewDTO, type AdminReviewListDTO } from "../../contracts";
import { conflict, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { notify } from "../../lib/notify";
import { prisma } from "../../lib/prisma";
import { reviewDTO, reviewInclude } from "../reviews/routes";
import { recordAudit } from "./audit";
import { currentAdmin, requirePermission } from "./guard";

export const adminReviewsRouter = Router();

const include = {
  ...reviewInclude,
  reports: { orderBy: { createdAt: "desc" as const }, select: { id: true, reason: true, status: true, createdAt: true, reporterId: true } },
} satisfies Prisma.ReviewInclude;
type Row = Prisma.ReviewGetPayload<{ include: typeof include }>;

async function dtos(rows: Row[]): Promise<AdminReviewDTO[]> {
  const ids = [...new Set(rows.flatMap((r) => r.reports.map((x) => x.reporterId)))];
  const users = new Map((await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((u) => [u.id, u]));
  return rows.map((r) => ({
    ...reviewDTO(r, true),
    // Admins always see the comment, hidden or not.
    comment: r.comment,
    hiddenReason: r.hiddenReason,
    reports: r.reports.map((x) => ({ id: x.id, reason: x.reason, status: x.status, createdAt: x.createdAt.toISOString(), reporter: users.get(x.reporterId) ?? { id: x.reporterId, name: "Unknown" } })),
  }));
}

adminReviewsRouter.get("/", requirePermission("users.read"), async (req, res) => {
  const q = parse(adminReviewsQuerySchema, req.query);
  const where: Prisma.ReviewWhereInput =
    q.filter === "reported" ? { reports: { some: { status: "OPEN" } } } : q.filter === "hidden" ? { hiddenAt: { not: null } } : {};
  const [rows, total, openReports] = await Promise.all([
    prisma.review.findMany({ where, include, orderBy: { submittedAt: "desc" }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    prisma.review.count({ where }),
    prisma.reviewReport.count({ where: { status: "OPEN" } }),
  ]);
  const body: AdminReviewListDTO = { items: await dtos(rows), page: q.page, pageSize: q.pageSize, total, openReports };
  res.json(body);
});

async function load(id: string) {
  const r = await prisma.review.findUnique({ where: { id }, include });
  if (!r) throw notFound("Review");
  return r;
}
const label = (r: Row) => `${r.rater.name} → ${r.ratee.name} (${r.rating}/5)`;

adminReviewsRouter.post("/:id/hide", requirePermission("listings.moderate"), async (req, res) => {
  const admin = currentAdmin(req);
  const { reason } = parse(reviewHideSchema, req.body);
  const r = await load(param(req, "id"));
  if (!r.comment) throw conflict("This rating has no comment");
  if (r.hiddenAt) throw conflict("Already hidden");
  await prisma.$transaction(async (tx) => {
    await tx.review.update({ where: { id: r.id }, data: { hiddenAt: new Date(), hiddenReason: reason, hiddenByAdminId: admin.id } });
    await tx.reviewReport.updateMany({ where: { reviewId: r.id, status: "OPEN" }, data: { status: "ACTIONED", resolvedById: admin.id, resolvedAt: new Date() } });
    await recordAudit(tx, req, { action: "review.hide", targetType: "review", targetId: r.id, targetLabel: label(r), reason });
    await notify(
      [
        { userId: r.raterId, type: "review.hidden", title: "Your review comment was hidden", body: `${reason} Your star rating still counts.`, link: "/reviews" },
        ...r.reports.filter((x) => x.status === "OPEN").map((x) => ({ userId: x.reporterId, type: "review.report.actioned", title: "We hid the review comment you reported", link: "/reviews" })),
      ],
      tx,
    );
  });
  res.json((await dtos([await load(r.id)]))[0]);
});

adminReviewsRouter.post("/:id/unhide", requirePermission("listings.moderate"), async (req, res) => {
  const r = await load(param(req, "id"));
  if (!r.hiddenAt) throw conflict("This comment isn't hidden");
  await prisma.$transaction(async (tx) => {
    await tx.review.update({ where: { id: r.id }, data: { hiddenAt: null, hiddenReason: null, hiddenByAdminId: null } });
    await recordAudit(tx, req, { action: "review.unhide", targetType: "review", targetId: r.id, targetLabel: label(r) });
  });
  res.json((await dtos([await load(r.id)]))[0]);
});

adminReviewsRouter.post("/:id/dismiss", requirePermission("listings.moderate"), async (req, res) => {
  const admin = currentAdmin(req);
  const r = await load(param(req, "id"));
  const open = r.reports.filter((x) => x.status === "OPEN");
  if (!open.length) throw conflict("No open reports on this review");
  await prisma.$transaction(async (tx) => {
    await tx.reviewReport.updateMany({ where: { reviewId: r.id, status: "OPEN" }, data: { status: "DISMISSED", resolvedById: admin.id, resolvedAt: new Date() } });
    await recordAudit(tx, req, { action: "review.reports.dismiss", targetType: "review", targetId: r.id, targetLabel: label(r), note: `${open.length} report(s)` });
    await notify(open.map((x) => ({ userId: x.reporterId, type: "review.report.dismissed", title: "We reviewed your report", body: "The comment follows our review rules, so it stays up.", link: "/reviews" })), tx);
  });
  res.json((await dtos([await load(r.id)]))[0]);
});
