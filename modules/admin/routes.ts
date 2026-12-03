import { Router } from "express";
import { z } from "zod";
import { param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { requireAuth, requireRole } from "../../middleware/auth";
import { toUserDTO } from "../auth/service";

/** Minimal admin API (no admin UI in Phase 1). */
export const adminRouter = Router();
adminRouter.use(requireAuth, requireRole("ADMIN"));

adminRouter.get("/users", async (req, res) => {
  const { q } = parse(z.object({ q: z.string().optional() }), req.query);
  const users = await prisma.user.findMany({
    where: q ? { OR: [{ email: { contains: q, mode: "insensitive" } }, { name: { contains: q, mode: "insensitive" } }] } : {},
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  res.json({ items: users.map(toUserDTO) });
});

adminRouter.post("/users/:id/active", async (req, res) => {
  const { isActive } = parse(z.object({ isActive: z.boolean() }), req.body);
  const id = param(req, "id");
  const user = await prisma.user.update({ where: { id }, data: { isActive } });
  if (!isActive) await prisma.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
  res.json(toUserDTO(user));
});

/** Take down a listing (e.g. misrepresentation report). */
adminRouter.post("/listings/:id/takedown", async (req, res) => {
  const l = await prisma.listing.update({ where: { id: param(req, "id") }, data: { status: "ARCHIVED" } });
  res.json({ id: l.id, status: l.status });
});
