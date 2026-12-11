import { Router } from "express";
import type { Prisma } from "../../generated/prisma/client";
import {
  adminCan,
  adminNoteSchema,
  adminSetActiveSchema,
  adminUsersQuerySchema,
  type AdminUserDetailDTO,
  type AdminUserListDTO,
  type AdminUserRowDTO,
} from "../../contracts";
import { conflict, notFound } from "../../lib/errors";
import { disputeNo, moderationLabel, ticketNo } from "../../contracts";
import { param, parse } from "../../lib/http";
import { notify } from "../../lib/notify";
import { prisma } from "../../lib/prisma";
import { auditDTO, auditInclude, recordAudit } from "./audit";
import { requirePermission } from "./guard";

export const adminUsersRouter = Router();

const rowSelect = {
  id: true,
  name: true,
  email: true,
  phone: true,
  role: true,
  isActive: true,
  disabledReason: true,
  disabledAt: true,
  createdAt: true,
  lastLoginAt: true,
  _count: {
    select: {
      properties: { where: { deletedAt: null } },
      leasesAsOwner: { where: { status: { in: ["ACTIVE", "NOTICE"] } } },
      leasesAsTenant: { where: { status: { in: ["ACTIVE", "NOTICE"] } } },
    },
  },
} satisfies Prisma.UserSelect;

type Row = Prisma.UserGetPayload<{ select: typeof rowSelect }>;

function rowDTO(u: Row): AdminUserRowDTO {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    phone: u.phone,
    role: u.role,
    isActive: u.isActive,
    disabledReason: u.disabledReason,
    createdAt: u.createdAt.toISOString(),
    lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
    propertyCount: u._count.properties,
    activeLeaseCount: u._count.leasesAsOwner + u._count.leasesAsTenant,
  };
}

adminUsersRouter.get("/", async (req, res) => {
  const { q, role, status, page, pageSize } = parse(adminUsersQuerySchema, req.query);
  const search: Prisma.UserWhereInput = q
    ? {
        OR: [
          { email: { contains: q, mode: "insensitive" } },
          { name: { contains: q, mode: "insensitive" } },
          { phone: { contains: q } },
        ],
      }
    : {};
  const where: Prisma.UserWhereInput = {
    ...search,
    ...(role ? { role } : {}),
    ...(status ? { isActive: status === "active" } : {}),
  };
  const [rows, total, all, owners, tenants, disabled] = await Promise.all([
    prisma.user.findMany({ where, select: rowSelect, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
    prisma.user.count({ where }),
    prisma.user.count({ where: search }),
    prisma.user.count({ where: { ...search, role: "OWNER" } }),
    prisma.user.count({ where: { ...search, role: "TENANT" } }),
    prisma.user.count({ where: { ...search, isActive: false } }),
  ]);
  const body: AdminUserListDTO = { items: rows.map(rowDTO), page, pageSize, total, counts: { all, owners, tenants, disabled } };
  res.json(body);
});

adminUsersRouter.get("/:id", async (req, res) => {
  const id = param(req, "id");
  const u = await prisma.user.findUnique({ where: { id }, select: rowSelect });
  if (!u) throw notFound("User");

  const now = new Date();
  // Phase 3: tickets and disputes on this user's leases (needs disputes.read).
  const canDisputes = adminCan(req.admin!.role, "disputes.read");
  const onLease = { lease: { OR: [{ ownerId: id }, { tenantId: id }] } };
  const [ticketRows, disputeRows] = canDisputes
    ? await Promise.all([
        prisma.ticket.findMany({ where: onLease, include: { lease: { select: { property: { select: { title: true } } } } }, orderBy: { createdAt: "desc" }, take: 50 }),
        prisma.dispute.findMany({ where: { OR: [{ raisedById: id }, { againstId: id }] }, orderBy: { createdAt: "desc" }, take: 20 }),
      ])
    : [[], []];
  const linkedAccount = await prisma.user.findUnique({
    where: { email_role: { email: u.email, role: u.role === "OWNER" ? "TENANT" : "OWNER" } },
    select: { id: true, role: true, name: true, isActive: true },
  });
  const [tokens, enquiryCount, reportsFiled, properties, leases, history] = await Promise.all([
    prisma.refreshToken.findMany({
      where: { userId: id, revokedAt: null, expiresAt: { gt: now } },
      orderBy: { createdAt: "desc" },
      select: { app: true, userAgent: true, createdAt: true },
    }),
    prisma.enquiry.count({ where: { fromUserId: id } }),
    prisma.listingReport.count({ where: { reporterId: id } }),
    prisma.property.findMany({
      where: { ownerId: id, deletedAt: null },
      orderBy: { createdAt: "desc" },
      include: {
        listings: {
          orderBy: { createdAt: "desc" },
          take: 1,
          include: { _count: { select: { reports: { where: { status: "OPEN" } } } } },
        },
        leases: {
          where: { status: { in: ["ACTIVE", "NOTICE"] } },
          take: 1,
          include: { tenant: { select: { id: true, name: true } } },
        },
      },
    }),
    prisma.lease.findMany({
      where: { OR: [{ ownerId: id }, { tenantId: id }], status: { not: "DRAFT" } },
      orderBy: { createdAt: "desc" },
      take: 20,
      include: {
        property: { select: { title: true } },
        owner: { select: { id: true, name: true } },
        tenant: { select: { id: true, name: true } },
      },
    }),
    // Admin history is audit data: only roles that can read the audit log see it.
    adminCan(req.admin!.role, "audit.read")
      ? prisma.adminAuditLog.findMany({ where: { targetType: "user", targetId: id }, orderBy: { createdAt: "desc" }, take: 20, include: auditInclude })
      : Promise.resolve([]),
  ]);

  const body: AdminUserDetailDTO = {
    ...rowDTO(u),
    disabledAt: u.disabledAt?.toISOString() ?? null,
    // Each refresh token is one signed-in device/browser (tokens rotate, so the newest row is the latest use).
    sessions: {
      activeCount: tokens.length,
      devices: tokens.slice(0, 10).map((t) => ({ app: t.app, userAgent: t.userAgent, lastUsedAt: t.createdAt.toISOString() })),
    },
    enquiryCount,
    reportsFiled,
    linkedAccount,
    properties: properties.map((p) => {
      const l = p.listings[0];
      return {
        id: p.id,
        title: p.title,
        locality: p.locality,
        city: p.city,
        listing: l ? { id: l.id, status: l.status, kind: l.kind, pricePaise: Number(l.pricePaise), openReports: l._count.reports } : null,
        tenant: p.leases[0]?.tenant ?? null,
      };
    }),
    leases: leases.map((l) => {
      const asOwner = l.ownerId === id;
      return {
        id: l.id,
        status: l.status,
        role: asOwner ? "OWNER" : "TENANT",
        propertyTitle: l.property.title,
        counterparty: asOwner ? l.tenant : l.owner,
        rentPaise: l.rentPaise,
        startDate: l.startDate.toISOString().slice(0, 10),
        endDate: l.endDate.toISOString().slice(0, 10),
      };
    }),
    history: history.map(auditDTO),
    ...(canDisputes
      ? {
          tickets: (() => {
            const open = ["OPEN", "ACKNOWLEDGED", "SCHEDULED", "REOPENED"];
            const items = ticketRows.map((t) => {
              const isOpen = open.includes(t.status);
              return {
                id: t.id,
                number: ticketNo(t.seq),
                title: t.title,
                urgency: t.urgency,
                status: t.status,
                property: t.lease.property.title,
                ackBreached: !!t.ackBreachedAt || (isOpen && !t.acknowledgedAt && t.ackDueAt < now),
                resolveBreached: !!t.resolveBreachedAt || (isOpen && t.resolveDueAt < now),
                createdAt: t.createdAt.toISOString(),
              };
            });
            return { open: items.filter((t) => open.includes(t.status)).length, breached: items.filter((t) => t.ackBreached || t.resolveBreached).length, items: items.slice(0, 10) };
          })(),
          disputes: disputeRows.map((d) => ({ id: d.id, number: disputeNo(d.seq), kind: d.kind, status: d.status, amountPaise: d.amountPaise, createdAt: d.createdAt.toISOString() })),
        }
      : {}),
  };
  res.json(body);
});

/** Disable or re-enable an account. Disabling revokes every refresh token so all devices sign out. */
adminUsersRouter.post("/:id/active", requirePermission("users.disable"), async (req, res) => {
  const id = param(req, "id");
  const input = parse(adminSetActiveSchema, req.body);
  const target = await prisma.user.findUnique({ where: { id } });
  if (!target) throw notFound("User");
  if (target.closedAt) throw conflict("This account was closed by its owner and its personal data erased. It can't be re-enabled; they can sign up again.");
  if (target.isActive === input.isActive) throw conflict(input.isActive ? "This account is already active" : "This account is already disabled");

  await prisma.$transaction(async (tx) => {
    if (input.isActive) {
      await tx.user.update({ where: { id }, data: { isActive: true, disabledAt: null, disabledReason: null } });
    } else {
      await tx.user.update({ where: { id }, data: { isActive: false, disabledAt: new Date(), disabledReason: input.reason } });
      await tx.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    }
    await recordAudit(tx, req, {
      action: input.isActive ? "user.enable" : "user.disable",
      targetType: "user",
      targetId: id,
      targetLabel: `${target.name} · ${target.email}`,
      reason: input.isActive ? null : input.reason,
      note: input.note,
    });
  });
  await notify(
    input.isActive
      ? { userId: id, type: "account.enabled", title: "Your HomeLedger account is active again", body: "You can sign in again." }
      : {
          userId: id,
          type: "account.disabled",
          title: "Your HomeLedger account was disabled",
          body: `Reason: ${moderationLabel(input.reason)}. You can't sign in for now. Contact HomeLedger support if you think this is a mistake.`,
        },
  );
  const u = await prisma.user.findUniqueOrThrow({ where: { id }, select: rowSelect });
  res.json(rowDTO(u));
});

/** Sign a user out everywhere (e.g. lost phone) without disabling the account. */
adminUsersRouter.post("/:id/sessions/revoke", requirePermission("users.sessions"), async (req, res) => {
  const id = param(req, "id");
  const { note } = parse(adminNoteSchema, req.body ?? {});
  const target = await prisma.user.findUnique({ where: { id } });
  if (!target) throw notFound("User");
  const revoked = await prisma.$transaction(async (tx) => {
    const r = await tx.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    await recordAudit(tx, req, {
      action: "user.sessions.revoke",
      targetType: "user",
      targetId: id,
      targetLabel: `${target.name} · ${target.email}`,
      note,
    });
    return r.count;
  });
  res.json({ revoked });
});
