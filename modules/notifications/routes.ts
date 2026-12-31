/** The bell (latest in-app notifications) and email preferences for the signed-in owner or tenant. */
import { Router } from "express";
import {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_CATEGORY_INFO,
  notificationPreferencesInputSchema,
  notificationsReadSchema,
  pushDeviceRemoveSchema,
  pushDeviceSchema,
  type NotificationCategory,
  type NotificationListDTO,
  type NotificationPreferencesDTO,
} from "../../contracts";
import { emailEnabled } from "../../lib/mailer";
import { parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { MAX_DEVICES_PER_USER } from "../../lib/push";
import { authUser, requireAuth } from "../../middleware/auth";

export const notificationsRouter = Router();
notificationsRouter.use(requireAuth);

notificationsRouter.get("/", async (req, res) => {
  const me = authUser(req);
  const [rows, unread] = await Promise.all([
    prisma.notification.findMany({ where: { userId: me.sub }, orderBy: { createdAt: "desc" }, take: 30 }),
    prisma.notification.count({ where: { userId: me.sub, readAt: null } }),
  ]);
  const body: NotificationListDTO = {
    unread,
    items: rows.map((n) => ({ id: n.id, type: n.type, title: n.title, body: n.body, link: n.link, readAt: n.readAt?.toISOString() ?? null, createdAt: n.createdAt.toISOString() })),
  };
  res.json(body);
});

notificationsRouter.post("/read", async (req, res) => {
  const me = authUser(req);
  const { ids, all } = parse(notificationsReadSchema, req.body ?? {});
  const r = await prisma.notification.updateMany({ where: { userId: me.sub, readAt: null, ...(all ? {} : { id: { in: ids ?? [] } }) }, data: { readAt: new Date() } });
  res.json({ marked: r.count });
});

// ---------- Push devices (mobile apps) ----------
/** This phone gets the signed-in account's notifications as pushes. A token used by another account moves here. */
notificationsRouter.post("/devices", async (req, res) => {
  const me = authUser(req);
  const { token, platform } = parse(pushDeviceSchema, req.body ?? {});
  await prisma.pushDevice.upsert({
    where: { token },
    create: { token, platform, userId: me.sub },
    update: { platform, userId: me.sub, lastSeenAt: new Date() },
  });
  const extra = await prisma.pushDevice.findMany({ where: { userId: me.sub }, orderBy: { lastSeenAt: "desc" }, skip: MAX_DEVICES_PER_USER, select: { id: true } });
  if (extra.length) await prisma.pushDevice.deleteMany({ where: { id: { in: extra.map((d) => d.id) } } });
  res.status(204).end();
});

/** Stop pushes to this phone (signing out, or notifications turned off). */
notificationsRouter.delete("/devices", async (req, res) => {
  const me = authUser(req);
  const { token } = parse(pushDeviceRemoveSchema, req.body ?? {});
  await prisma.pushDevice.deleteMany({ where: { token, userId: me.sub } });
  res.status(204).end();
});

// ---------- Email preferences ----------
async function preferencesFor(userId: string): Promise<NotificationPreferencesDTO> {
  const [user, rows] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true, role: true } }),
    prisma.notificationPreference.findMany({ where: { userId } }),
  ]);
  const off = new Set(rows.filter((r) => !r.email).map((r) => r.category));
  return {
    emailAddress: user.email,
    emailDelivery: emailEnabled(),
    categories: NOTIFICATION_CATEGORIES.filter((category) => user.role === "TENANT" || !NOTIFICATION_CATEGORY_INFO[category].tenantOnly).map((category) => {
      const { tenantOnly: _tenantOnly, ...info } = NOTIFICATION_CATEGORY_INFO[category];
      return { category, ...info, email: info.essential || !off.has(category) };
    }),
  };
}

notificationsRouter.get("/preferences", async (req, res) => {
  res.json(await preferencesFor(authUser(req).sub));
});

notificationsRouter.put("/preferences", async (req, res) => {
  const me = authUser(req);
  const { email } = parse(notificationPreferencesInputSchema, req.body ?? {});
  const changes = Object.entries(email).filter(([category]) => !NOTIFICATION_CATEGORY_INFO[category as NotificationCategory].essential);
  for (const [category, on] of changes) {
    await setEmailPreference(me.sub, category as NotificationCategory, on!);
  }
  res.json(await preferencesFor(me.sub));
});

export async function setEmailPreference(userId: string, category: NotificationCategory, email: boolean) {
  await prisma.notificationPreference.upsert({
    where: { userId_category: { userId, category } },
    create: { userId, category, email },
    update: { email },
  });
}
