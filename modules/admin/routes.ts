import { Router } from "express";
import type { Prisma } from "../../generated/prisma/client";
import { adminAuditQuerySchema, type AdminAuditListDTO, type AdminStatsDTO } from "../../contracts";
import { parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { requireAdmin } from "../../middleware/auth";
import { auditDTO, auditInclude } from "./audit";
import { adminListingsRouter } from "./listings";
import { adminUsersRouter } from "./users";

/**
 * Admin console API. Every route needs an ADMIN signed in to the admin app.
 * Every write goes through recordAudit, in the same transaction as the change.
 */
export const adminRouter = Router();
adminRouter.use(requireAdmin);
adminRouter.use("/users", adminUsersRouter);
adminRouter.use("/listings", adminListingsRouter);

const DAY = 86_400_000;

adminRouter.get("/stats", async (_req, res) => {
  const since = new Date(Date.now() - 30 * DAY);
  const start = new Date(since);
  start.setUTCHours(0, 0, 0, 0);

  const [roleCounts, disabled, newUsers, live, newListings, reported, takenDown, leaseCounts, newLeases, signupRows, cityRows, recent] =
    await Promise.all([
      prisma.user.groupBy({ by: ["role"], _count: { _all: true } }),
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
      prisma.adminAuditLog.findMany({ orderBy: { createdAt: "desc" }, take: 6, include: auditInclude }),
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
      admins: role("ADMIN"),
      disabled,
      newLast30Days: newUsers,
    },
    listings: { live, newLast30Days: newListings, reported, takenDown },
    leases: { active: lease("ACTIVE"), notice: lease("NOTICE"), pending: lease("PENDING_TENANT"), newLast30Days: newLeases },
    signups,
    liveListingsByCity: cityRows.map((r) => ({ city: r.city, count: Number(r.n) })),
    recentActivity: recent.map(auditDTO),
  };
  res.json(body);
});

adminRouter.get("/audit", async (req, res) => {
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
    prisma.user.findMany({ where: { role: "ADMIN" }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  const body: AdminAuditListDTO = { items: rows.map(auditDTO), page, pageSize, total, admins };
  res.json(body);
});
