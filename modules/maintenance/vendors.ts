/** Owner's vendor contacts (plumber, electrician...). Contacts only: HomeLedger doesn't pay vendors (D3.5). */
import { Router } from "express";
import type { Prisma } from "../../generated/prisma/client";
import { OPEN_TICKET_STATUSES, vendorInputSchema, vendorUpdateSchema, type VendorDTO } from "../../contracts";
import { z } from "zod";
import { notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { authUser, requireAuth, requireRole } from "../../middleware/auth";

export const vendorsRouter = Router();
vendorsRouter.use(requireAuth, requireRole("OWNER"));

const include = { _count: { select: { tickets: { where: { status: { in: [...OPEN_TICKET_STATUSES] } } } } } } satisfies Prisma.VendorInclude;
type Row = Prisma.VendorGetPayload<{ include: typeof include }>;
const dto = (v: Row): VendorDTO => ({
  id: v.id,
  name: v.name,
  trade: v.trade,
  phone: v.phone,
  notes: v.notes,
  archived: !!v.archivedAt,
  openJobs: v._count.tickets,
  createdAt: v.createdAt.toISOString(),
});

vendorsRouter.get("/", async (req, res) => {
  const me = authUser(req);
  const { archived } = parse(z.object({ archived: z.enum(["true", "false"]).optional() }), req.query);
  const rows = await prisma.vendor.findMany({
    where: { ownerId: me.sub, ...(archived === "true" ? {} : { archivedAt: null }) },
    include,
    orderBy: [{ archivedAt: { sort: "asc", nulls: "first" } }, { name: "asc" }],
  });
  res.json({ items: rows.map(dto) });
});

vendorsRouter.post("/", async (req, res) => {
  const me = authUser(req);
  const input = parse(vendorInputSchema, req.body);
  const v = await prisma.vendor.create({ data: { ...input, ownerId: me.sub }, include });
  res.status(201).json(dto(v));
});

vendorsRouter.patch("/:id", async (req, res) => {
  const me = authUser(req);
  const v = await prisma.vendor.findFirst({ where: { id: param(req, "id"), ownerId: me.sub } });
  if (!v) throw notFound("Vendor");
  const { archived, ...input } = parse(vendorUpdateSchema, req.body);
  const out = await prisma.vendor.update({
    where: { id: v.id },
    data: { ...input, ...(archived === undefined ? {} : { archivedAt: archived ? (v.archivedAt ?? new Date()) : null }) },
    include,
  });
  res.json(dto(out));
});
