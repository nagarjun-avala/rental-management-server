import { Router } from "express";
import bcrypt from "bcryptjs";
import {
  TEMPORARY_PASSWORD_TTL_HOURS,
  adminCreateSchema,
  adminTeamSecuritySchema,
  adminUpdateSchema,
  type AdminTemporaryPasswordDTO,
} from "../../contracts";
import { conflict, forbidden, notFound } from "../../lib/errors";
import { newTemporaryPassword } from "../../lib/totp";
import { param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { recordAudit } from "./audit";
import { adminDTO } from "./auth";
import { currentAdmin } from "./guard";
import { requireStepUp } from "./step-up";
import { TWO_FACTOR_OFF, queueSecurityNotice, sendSecurityNotices } from "./two-factor";

/** Admin team management. Mounted behind requirePermission("admins.manage") (super admins only). Every change needs requireStepUp. */
export const adminTeamRouter = Router();

adminTeamRouter.get("/", async (_req, res) => {
  const rows = await prisma.admin.findMany({ orderBy: [{ isActive: "desc" }, { name: "asc" }] });
  res.json({ items: rows.map(adminDTO) });
});

/**
 * Adds an admin. The super admin picks the first password and passes it on, so the new admin has to choose their own
 * before they can do anything else (mustChangePassword, same as a temporary password but without the 72-hour expiry).
 */
adminTeamRouter.post("/", requireStepUp, async (req, res) => {
  const input = parse(adminCreateSchema, req.body);
  if (await prisma.admin.findUnique({ where: { email: input.email } })) throw conflict("An admin with this email already exists");
  const me = currentAdmin(req);
  const a = await prisma.$transaction(async (tx) => {
    const created = await tx.admin.create({
      data: { name: input.name, email: input.email, role: input.role, passwordHash: await bcrypt.hash(input.password, 12), mustChangePassword: true, createdById: me.id },
    });
    await recordAudit(tx, req, { action: "admin.create", targetType: "admin", targetId: created.id, targetLabel: `${created.name} · ${created.email}`, reason: created.role });
    return created;
  });
  res.status(201).json(adminDTO(a));
});

adminTeamRouter.patch("/:id", requireStepUp, async (req, res) => {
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

/**
 * Sets a temporary password for another admin (they forgot theirs). The server makes it up and returns it once; the
 * super admin passes it on. It works for TEMPORARY_PASSWORD_TTL_HOURS and only to choose a new password: until they do,
 * every other admin route answers PASSWORD_CHANGE_REQUIRED. The admin is signed out everywhere and gets an email
 * (without the password). Two-factor sign-in stays on if it was on.
 */
adminTeamRouter.post("/:id/temporary-password", requireStepUp, async (req, res) => {
  const id = param(req, "id");
  const { note } = parse(adminTeamSecuritySchema, req.body ?? {});
  if (id === currentAdmin(req).id) throw forbidden("Change your own password from My account.");
  const target = await prisma.admin.findUnique({ where: { id } });
  if (!target) throw notFound("Admin");
  const temporaryPassword = newTemporaryPassword();
  const expiresAt = new Date(Date.now() + TEMPORARY_PASSWORD_TTL_HOURS * 3_600_000);
  const passwordHash = await bcrypt.hash(temporaryPassword, 12);
  const updated = await prisma.$transaction(async (tx) => {
    const a = await tx.admin.update({ where: { id }, data: { passwordHash, mustChangePassword: true, temporaryPasswordExpiresAt: expiresAt } });
    await tx.adminSession.updateMany({ where: { adminId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    const entry = await recordAudit(tx, req, { action: "admin.password.temporary", targetType: "admin", targetId: id, targetLabel: `${target.name} · ${target.email}`, note });
    await queueSecurityNotice(tx, entry.id, id);
    return a;
  });
  sendSecurityNotices();
  const body: AdminTemporaryPasswordDTO = { temporaryPassword, expiresAt: expiresAt.toISOString(), admin: adminDTO(updated) };
  res.setHeader("Cache-Control", "no-store");
  res.json(body);
});

/**
 * Resets another admin's two-factor sign-in (lost phone and recovery codes). They're signed out everywhere, sign in
 * with just their password, and can set 2FA up again from My account. Audited, and the admin gets an email.
 */
adminTeamRouter.post("/:id/2fa/reset", requireStepUp, async (req, res) => {
  const id = param(req, "id");
  const { note } = parse(adminTeamSecuritySchema, req.body ?? {});
  if (id === currentAdmin(req).id) throw forbidden("Manage your own two-factor sign-in from My account.");
  const target = await prisma.admin.findUnique({ where: { id } });
  if (!target) throw notFound("Admin");
  if (!target.totpEnabledAt && !target.totpPendingSecret) throw conflict("Two-factor sign-in is already off for this admin");
  const updated = await prisma.$transaction(async (tx) => {
    const a = await tx.admin.update({ where: { id }, data: TWO_FACTOR_OFF });
    await tx.adminRecoveryCode.deleteMany({ where: { adminId: id } });
    await tx.adminSession.updateMany({ where: { adminId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    const entry = await recordAudit(tx, req, { action: "admin.2fa.reset", targetType: "admin", targetId: id, targetLabel: `${target.name} · ${target.email}`, note });
    await queueSecurityNotice(tx, entry.id, id);
    return a;
  });
  sendSecurityNotices();
  res.json(adminDTO(updated));
});
