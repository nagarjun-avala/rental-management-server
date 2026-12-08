/** The bell: latest in-app notifications for the signed-in owner or tenant. */
import { Router } from "express";
import { notificationsReadSchema, type NotificationListDTO } from "../../contracts";
import { parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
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
