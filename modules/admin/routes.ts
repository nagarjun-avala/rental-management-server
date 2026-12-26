import { Router } from "express";
import type { Prisma } from "../../generated/prisma/client";
import { adminAuditQuerySchema, adminCan, type AdminAuditListDTO, type AdminStatsDTO } from "../../contracts";
import { parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { auditDTO, auditInclude } from "./audit";
import { adminAuthRouter } from "./auth";
import { requireAdmin, requirePermission } from "./guard";
import { adminListingsRouter } from "./listings";
import { adminTeamRouter } from "./team";
import { adminUsersRouter } from "./users";
import { adminPaymentsRouter } from "./payments";
import { adminDisputesRouter, adminTicketsRouter } from "./disputes";
import { adminSettingsRouter } from "./settings";
import { adminScoresRouter } from "./scores";
import { adminKycRouter } from "./kyc";
import { adminReportsRouter } from "./reports";
import { adminReviewsRouter } from "./reviews";
import { adminSystemRouter } from "./system";
import { istToday, monthStart, ym } from "../../lib/dates";

/**
 * Admin console API. Admins are a separate table with their own roles (contracts: ADMIN_ROLE_PERMISSIONS).
 * /admin/auth is public (sign-in); everything else needs an admin token plus the right permission.
 * Every write goes through recordAudit, in the same transaction as the change.
 */
export const adminRouter = Router();
adminRouter.use("/auth", adminAuthRouter);
adminRouter.use(requireAdmin);
adminRouter.use("/users", requirePermission("users.read"), adminUsersRouter);
adminRouter.use("/listings", requirePermission("listings.read"), adminListingsRouter);
adminRouter.use("/team", requirePermission("admins.manage"), adminTeamRouter);
adminRouter.use("/payments", requirePermission("payments.read"), adminPaymentsRouter);
adminRouter.use("/disputes", requirePermission("disputes.read"), adminDisputesRouter);
adminRouter.use("/tickets", requirePermission("disputes.read"), adminTicketsRouter);
adminRouter.use("/settings", adminSettingsRouter);
adminRouter.use("/scores", requirePermission("scores.read"), adminScoresRouter);
// Phase 5 (admin stage 5)
adminRouter.use("/kyc", adminKycRouter);
adminRouter.use("/reviews", adminReviewsRouter);
adminRouter.use("/reports", requirePermission("reports.read"), adminReportsRouter);
// Any signed-in admin: deployed versions for the console footer.
adminRouter.use("/system", adminSystemRouter);

const DAY = 86_400_000;

adminRouter.get("/stats", async (req, res) => {
  // Recent admin actions are audit data, so only roles that can read the audit log get them.
  const canAudit = adminCan(req.admin!.role, "audit.read");
  const since = new Date(Date.now() - 30 * DAY);
  const start = new Date(since);
  start.setUTCHours(0, 0, 0, 0);

  const [roleCounts, activeAdmins, disabled, newUsers, live, newListings, reported, takenDown, leaseCounts, newLeases, signupRows, cityRows, recent] =
    await Promise.all([
      prisma.user.groupBy({ by: ["role"], _count: { _all: true } }),
      prisma.admin.count({ where: { isActive: true } }),
      prisma.user.count({ where: { isActive: false } }),
      prisma.user.count({ where: { createdAt: { gte: since }, role: { in: ["OWNER", "TENANT"] } } }),
      prisma.listing.count({ where: { status: "ACTIVE" } }),
      prisma.listing.count({ where: { publishedAt: { gte: since } } }),
      prisma.listing.count({ where: { reports: { some: { status: "OPEN" } } } }),
      prisma.listing.count({ where: { takenDownAt: { not: null } } }),
      prisma.lease.groupBy({ by: ["status"], _count: { _all: true } }),
      prisma.lease.count({ where: { tenantAcceptedAt: { gte: since } } }),
      prisma.$queryRaw<{ day: Date; role: string; n: bigint }[]>`
        SELECT date_trunc('day', "createdAt") AS day, role::text AS role, count(*) AS n
        FROM users WHERE "createdAt" >= ${start} AND role IN ('OWNER', 'TENANT')
        GROUP BY 1, 2`,
      prisma.$queryRaw<{ city: string; n: bigint }[]>`
        SELECT p.city, count(*) AS n FROM listings l JOIN properties p ON p.id = l."propertyId"
        WHERE l.status = 'ACTIVE' GROUP BY p.city ORDER BY n DESC, p.city LIMIT 8`,
      canAudit ? prisma.adminAuditLog.findMany({ orderBy: { createdAt: "desc" }, take: 6, include: auditInclude }) : Promise.resolve([]),
    ]);

  const today = istToday();
  const thisMonth = monthStart(today);
  const now = new Date();
  const openTicket = { status: { in: ["OPEN", "ACKNOWLEDGED", "SCHEDULED", "REOPENED"] as ("OPEN" | "ACKNOWLEDGED" | "SCHEDULED" | "REOPENED")[] } };
  const [rentAgg, overdueInvoices, openDisputes, unassignedDisputes, openTickets, breachedTickets] = await Promise.all([
    prisma.payment.aggregate({ where: { status: { in: ["CAPTURED", "CONFIRMED"] }, paidAt: { gte: new Date(thisMonth.getTime() - 330 * 60_000) } }, _sum: { amountPaise: true }, _count: { _all: true } }),
    prisma.rentInvoice.count({ where: { status: { in: ["ISSUED", "PARTLY_PAID"] }, dueDate: { lt: today } } }),
    prisma.dispute.count({ where: { status: { in: ["OPEN", "UNDER_REVIEW"] } } }),
    prisma.dispute.count({ where: { status: { in: ["OPEN", "UNDER_REVIEW"] }, assignedAdminId: null } }),
    prisma.ticket.count({ where: openTicket }),
    prisma.ticket.count({
      where: { ...openTicket, OR: [{ ackBreachedAt: { not: null } }, { resolveBreachedAt: { not: null } }, { acknowledgedAt: null, ackDueAt: { lt: now } }, { resolveDueAt: { lt: now } }] },
    }),
  ]);
  const [kycPending, kycOldest, openReviewReports] = await Promise.all([
    prisma.kycDocument.count({ where: { status: "PENDING" } }),
    prisma.kycDocument.findFirst({ where: { status: "PENDING" }, orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
    prisma.reviewReport.count({ where: { status: "OPEN" } }),
  ]);
  const role = (r: string) => roleCounts.find((c) => c.role === r)?._count._all ?? 0;
  const lease = (s: string) => leaseCounts.find((c) => c.status === s)?._count._all ?? 0;

  const signups: AdminStatsDTO["signups"] = [];
  for (let i = 0; i <= 30; i++) {
    const d = new Date(start.getTime() + i * DAY).toISOString().slice(0, 10);
    const pick = (r: string) => Number(signupRows.find((x) => x.role === r && x.day.toISOString().slice(0, 10) === d)?.n ?? 0);
    signups.push({ date: d, owners: pick("OWNER"), tenants: pick("TENANT") });
  }

  const body: AdminStatsDTO = {
    users: {
      total: roleCounts.reduce((a, c) => a + c._count._all, 0),
      owners: role("OWNER"),
      tenants: role("TENANT"),
      disabled,
      newLast30Days: newUsers,
    },
    admins: { active: activeAdmins },
    listings: { live, newLast30Days: newListings, reported, takenDown },
    leases: { active: lease("ACTIVE"), notice: lease("NOTICE"), pending: lease("PENDING_TENANT"), newLast30Days: newLeases },
    signups,
    liveListingsByCity: cityRows.map((r) => ({ city: r.city, count: Number(r.n) })),
    recentActivity: recent.map(auditDTO),
    rent: { month: ym(thisMonth), collectedPaise: rentAgg._sum.amountPaise ?? 0, payments: rentAgg._count._all, overdueInvoices },
    disputes: { open: openDisputes, unassigned: unassignedDisputes },
    tickets: { open: openTickets, breached: breachedTickets },
    kyc: { pending: kycPending, oldestWaitingHours: kycOldest ? Math.round((Date.now() - kycOldest.createdAt.getTime()) / 3_600_000) : 0 },
    reviews: { openReports: openReviewReports },
  };
  res.json(body);
});

adminRouter.get("/audit", requirePermission("audit.read"), async (req, res) => {
  const { action, adminId, targetId, q, days, page, pageSize } = parse(adminAuditQuerySchema, req.query);
  const where: Prisma.AdminAuditLogWhereInput = {
    ...(action ? { action } : {}),
    ...(adminId ? { adminId } : {}),
    ...(targetId ? { targetId } : {}),
    ...(days ? { createdAt: { gte: new Date(Date.now() - days * DAY) } } : {}),
    ...(q
      ? { OR: [{ targetLabel: { contains: q, mode: "insensitive" } }, { note: { contains: q, mode: "insensitive" } }] }
      : {}),
  };
  const [rows, total, admins] = await Promise.all([
    prisma.adminAuditLog.findMany({ where, include: auditInclude, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
    prisma.adminAuditLog.count({ where }),
    prisma.admin.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  const body: AdminAuditListDTO = { items: rows.map(auditDTO), page, pageSize, total, admins };
  res.json(body);
});
