import { Router } from "express";
import type { Prisma } from "../../generated/prisma/client";
import { savedSearchInputSchema, savedSearchUpdateSchema } from "../../contracts";
import { badRequest, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { authUser, requireAuth, requireRole } from "../../middleware/auth";

export const savedSearchesRouter = Router();
savedSearchesRouter.use(requireAuth, requireRole("TENANT"));

const MAX_SAVED = 20;

const dto = (s: { id: string; name: string; filters: Prisma.JsonValue; alerts: boolean; createdAt: Date }) => ({
  id: s.id,
  name: s.name,
  filters: s.filters,
  alerts: s.alerts,
  createdAt: s.createdAt.toISOString(),
});

savedSearchesRouter.get("/", async (req, res) => {
  const rows = await prisma.savedSearch.findMany({ where: { userId: authUser(req).sub }, orderBy: { createdAt: "desc" } });
  res.json({ items: rows.map(dto) });
});

savedSearchesRouter.post("/", async (req, res) => {
  const me = authUser(req);
  const input = parse(savedSearchInputSchema, req.body);
  if ((await prisma.savedSearch.count({ where: { userId: me.sub } })) >= MAX_SAVED) {
    throw badRequest(`You can save up to ${MAX_SAVED} searches`);
  }
  const s = await prisma.savedSearch.create({
    data: { userId: me.sub, name: input.name, filters: JSON.parse(JSON.stringify(input.filters)), alerts: input.alerts },
  });
  res.status(201).json(dto(s));
});

/** Rename a saved search or turn its new-home alerts on or off. */
savedSearchesRouter.patch("/:id", async (req, res) => {
  const me = authUser(req);
  const input = parse(savedSearchUpdateSchema, req.body ?? {});
  const r = await prisma.savedSearch.updateMany({ where: { id: param(req, "id"), userId: me.sub }, data: input });
  if (!r.count) throw notFound("Saved search");
  res.json(dto(await prisma.savedSearch.findUniqueOrThrow({ where: { id: param(req, "id") } })));
});

savedSearchesRouter.delete("/:id", async (req, res) => {
  const r = await prisma.savedSearch.deleteMany({ where: { id: param(req, "id"), userId: authUser(req).sub } });
  if (!r.count) throw notFound("Saved search");
  res.status(204).end();
});
