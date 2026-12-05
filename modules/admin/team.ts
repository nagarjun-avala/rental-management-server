import { Router } from "express";
import bcrypt from "bcryptjs";
import { adminCreateSchema, adminUpdateSchema } from "../../contracts";
import { conflict, forbidden, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { recordAudit } from "./audit";
import { adminDTO } from "./auth";
import { currentAdmin } from "./guard";

/** Admin team management. Mounted behind requirePermission("admins.manage") (super admins only). */
export const adminTeamRouter = Router();

adminTeamRouter.get("/", async (_req, res) => {
  const rows = await prisma.admin.findMany({ orderBy: [{ isActive: "desc" }, { name: "asc" }] });
  res.json({ items: rows.map(adminDTO) });
});

adminTeamRouter.post("/", async (req, res) => {
  const input = parse(adminCreateSchema, req.body);
  if (await prisma.admin.findUnique({ where: { email: input.email } })) throw conflict("An admin with this email already exists");
  const me = currentAdmin(req);
  const a = await prisma.$transaction(async (tx) => {
    const created = await tx.admin.create({
      data: { name: input.name, email: input.email, role: input.role, passwordHash: await bcrypt.hash(input.password, 12), createdById: me.id },
    });
    await recordAudit(tx, req, { action: "admin.create", targetType: "admin", targetId: created.id, targetLabel: `${created.name} · ${created.email}`, reason: created.role });
    return created;
  });
  res.status(201).json(adminDTO(a));
});

adminTeamRouter.patch("/:id", async (req, res) => {
  const id = param(req, "id");
  const input = parse(adminUpdateSchema, req.body);
  const me = currentAdmin(req);
  if (id === me.id) throw forbidden("You can't change your own role or status. Ask another super admin.");
  const target = await prisma.admin.findUnique({ where: { id } });
  if (!target) throw notFound("Admin");
  const label = `${target.name} · ${target.email}`;
  try {
    await prisma.$transaction(async (tx) => {
      if (input.role && input.role !== target.role) {
        await tx.admin.update({ where: { id }, data: { role: input.role } });
        await recordAudit(tx, req, { action: "admin.role.change", targetType: "admin", targetId: id, targetLabel: label, reason: `${target.role} → ${input.role}`, note: input.note });
      }
      if (input.isActive !== undefined && input.isActive !== target.isActive) {
        await tx.admin.update({ where: { id }, data: { isActive: input.isActive } });
        if (!input.isActive) await tx.adminSession.updateMany({ where: { adminId: id, revokedAt: null }, data: { revokedAt: new Date() } });
        await recordAudit(tx, req, { action: input.isActive ? "admin.enable" : "admin.disable", targetType: "admin", targetId: id, targetLabel: label, note: input.note });
      }
    });
  } catch (e) {
    if (e instanceof Error && e.message.includes("at least one active super admin")) throw conflict("There must be at least one active super admin");
    throw e;
  }
  res.json(adminDTO(await prisma.admin.findUniqueOrThrow({ where: { id } })));
});
