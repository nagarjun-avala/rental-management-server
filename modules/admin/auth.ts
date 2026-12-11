import crypto from "node:crypto";
import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import bcrypt from "bcryptjs";
import type { Admin } from "../../generated/prisma/client";
import { config } from "../../config";
import {
  ADMIN_APP,
  ADMIN_ROLE_PERMISSIONS,
  APP_HEADER,
  adminChangePasswordSchema,
  adminLoginSchema,
  adminUpdateProfileSchema,
  confirmEmailChangeSchema,
  emailChangeSchema,
  type AdminDTO,
  type EmailChangeStatusDTO,
  type EmailChangedDTO,
} from "../../contracts";
import { emailEnabled } from "../../lib/mailer";
import * as emailChange from "../auth/email-change";
import { badRequest, notFound, unauthorized } from "../../lib/errors";
import { recordAudit } from "./audit";
import { parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { hashToken, newOpaqueToken, signAdminToken } from "../../lib/tokens";
import { currentAdmin, requireAdmin } from "./guard";

/** Admin sign-in. Separate from /auth: admins live in their own table with their own sessions and cookie. */
export const adminAuthRouter = Router();

const COOKIE = "hl_rt_admin";
const REUSE_GRACE_MS = 10_000;
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", 12);

const limiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: config.NODE_ENV === "test" ? 10_000 : 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: { code: "RATE_LIMITED", message: "Too many attempts. Try again in a few minutes." } },
});

export function adminDTO(a: Admin): AdminDTO {
  return {
    id: a.id,
    name: a.name,
    email: a.email,
    role: a.role,
    permissions: [...ADMIN_ROLE_PERMISSIONS[a.role]],
    isActive: a.isActive,
    lastLoginAt: a.lastLoginAt?.toISOString() ?? null,
    createdAt: a.createdAt.toISOString(),
  };
}

/** The custom header forces a CORS preflight, which protects the cookie routes from CSRF. */
function checkHeader(req: Request) {
  if (req.header(APP_HEADER) !== ADMIN_APP) throw badRequest(`Missing or invalid ${APP_HEADER} header`);
}

async function issue(res: Response, admin: Admin, familyId: string, userAgent?: string) {
  const refreshToken = newOpaqueToken();
  const row = await prisma.adminSession.create({
    data: {
      adminId: admin.id,
      tokenHash: hashToken(refreshToken),
      familyId,
      userAgent: userAgent?.slice(0, 300),
      expiresAt: new Date(Date.now() + config.REFRESH_TOKEN_TTL_DAYS * 86_400_000),
    },
  });
  res.cookie(COOKIE, refreshToken, {
    httpOnly: true,
    secure: config.isProd,
    sameSite: "strict",
    path: "/",
    maxAge: config.REFRESH_TOKEN_TTL_DAYS * 86_400_000,
  });
  res.json({ accessToken: signAdminToken({ sub: admin.id, adminRole: admin.role }), admin: adminDTO(admin) });
  return row.id;
}

adminAuthRouter.post("/login", limiter, async (req, res) => {
  checkHeader(req);
  const { email, password } = parse(adminLoginSchema, req.body);
  const admin = await prisma.admin.findUnique({ where: { email } });
  const ok = await bcrypt.compare(password, admin?.passwordHash ?? DUMMY_HASH);
  // Same message for unknown, wrong password and disabled, so the form doesn't reveal which admin emails exist.
  if (!admin || !ok || !admin.isActive) throw unauthorized("Email or password is incorrect");
  const updated = await prisma.admin.update({ where: { id: admin.id }, data: { lastLoginAt: new Date() } });
  await issue(res, updated, crypto.randomUUID(), req.header("user-agent"));
});

adminAuthRouter.post("/refresh", async (req, res) => {
  checkHeader(req);
  const presented = req.cookies?.[COOKIE];
  const fail = () => {
    res.clearCookie(COOKIE, { path: "/" });
    return unauthorized("Session expired");
  };
  if (!presented) throw fail();
  const row = await prisma.adminSession.findUnique({ where: { tokenHash: hashToken(presented) }, include: { admin: true } });
  if (!row) throw fail();
  if (row.revokedAt) {
    const benignRace = row.replacedBy && Date.now() - row.revokedAt.getTime() < REUSE_GRACE_MS;
    if (!benignRace) {
      await prisma.adminSession.updateMany({ where: { familyId: row.familyId, revokedAt: null }, data: { revokedAt: new Date() } });
    }
    throw fail();
  }
  if (row.expiresAt < new Date() || !row.admin.isActive) throw fail();
  const claimed = await prisma.adminSession.updateMany({ where: { id: row.id, revokedAt: null }, data: { revokedAt: new Date() } });
  if (claimed.count === 0) throw fail();
  const newId = await issue(res, row.admin, row.familyId, req.header("user-agent"));
  await prisma.adminSession.update({ where: { id: row.id }, data: { replacedBy: newId } });
});

adminAuthRouter.post("/logout", async (req, res) => {
  checkHeader(req);
  const presented = req.cookies?.[COOKIE];
  if (presented) {
    const row = await prisma.adminSession.findUnique({ where: { tokenHash: hashToken(presented) } });
    if (row) await prisma.adminSession.updateMany({ where: { familyId: row.familyId, revokedAt: null }, data: { revokedAt: new Date() } });
  }
  res.clearCookie(COOKIE, { path: "/" });
  res.status(204).end();
});

adminAuthRouter.get("/me", requireAdmin, async (req, res) => {
  const a = await prisma.admin.findUnique({ where: { id: currentAdmin(req).id } });
  if (!a) throw notFound("Admin");
  res.json({ admin: adminDTO(a) });
});

/** An admin changes their own password. Their other sessions are signed out; this one stays. Recorded in the audit log. */
adminAuthRouter.post("/password", limiter, requireAdmin, async (req, res) => {
  checkHeader(req);
  const input = parse(adminChangePasswordSchema, req.body);
  const admin = await prisma.admin.findUnique({ where: { id: currentAdmin(req).id } });
  if (!admin || !admin.isActive) throw unauthorized("Session expired");
  if (!(await bcrypt.compare(input.currentPassword, admin.passwordHash))) {
    throw badRequest("Your current password is incorrect", { formErrors: [], fieldErrors: { currentPassword: ["Your current password is incorrect"] } });
  }
  if (await bcrypt.compare(input.newPassword, admin.passwordHash)) {
    throw badRequest("Choose a new password that is different from your current one", {
      formErrors: [],
      fieldErrors: { newPassword: ["Choose a password different from your current one"] },
    });
  }
  const presented = req.cookies?.[COOKIE];
  const current = presented ? await prisma.adminSession.findUnique({ where: { tokenHash: hashToken(presented) }, select: { adminId: true, familyId: true } }) : null;
  const keepFamily = current?.adminId === admin.id ? current.familyId : null;
  const passwordHash = await bcrypt.hash(input.newPassword, 12);
  await prisma.$transaction(async (tx) => {
    const now = new Date();
    await tx.admin.update({ where: { id: admin.id }, data: { passwordHash } });
    await tx.adminSession.updateMany({
      where: { adminId: admin.id, revokedAt: null, ...(keepFamily ? { familyId: { not: keepFamily } } : {}) },
      data: { revokedAt: now },
    });
    await recordAudit(tx, req, { action: "admin.password.change", targetType: "admin", targetId: admin.id, targetLabel: admin.name });
  });
  res.status(204).end();
});

// ---------- Own profile (My account) ----------
/** An admin changes their own name. Recorded in the audit log. */
adminAuthRouter.patch("/me", requireAdmin, async (req, res) => {
  checkHeader(req);
  const { name } = parse(adminUpdateProfileSchema, req.body);
  const me = currentAdmin(req);
  const admin = await prisma.$transaction(async (tx) => {
    const before = await tx.admin.findUniqueOrThrow({ where: { id: me.id } });
    if (before.name === name) return before;
    const a = await tx.admin.update({ where: { id: me.id }, data: { name } });
    await recordAudit(tx, req, { action: "admin.name.change", targetType: "admin", targetId: a.id, targetLabel: name, note: `${before.name} → ${name}` });
    return a;
  });
  res.json({ admin: adminDTO(admin) });
});

adminAuthRouter.get("/email/change", requireAdmin, async (req, res) => {
  const body: EmailChangeStatusDTO = { pending: await emailChange.pendingEmailChange({ kind: "admin", id: currentAdmin(req).id }), emailEnabled: emailEnabled() };
  res.json(body);
});

/** Emails a confirmation link to the new address. The email changes only when that link is opened (then audited). */
adminAuthRouter.post("/email/change", limiter, requireAdmin, async (req, res) => {
  checkHeader(req);
  const input = parse(emailChangeSchema, req.body);
  const pending = await emailChange.requestEmailChange({ kind: "admin", id: currentAdmin(req).id }, input, req.ip);
  res.status(202).json({ pending, emailEnabled: true } satisfies EmailChangeStatusDTO);
});

adminAuthRouter.delete("/email/change", requireAdmin, async (req, res) => {
  checkHeader(req);
  await emailChange.cancelEmailChange({ kind: "admin", id: currentAdmin(req).id });
  res.status(204).end();
});

/** From the emailed link. Needs no session. */
adminAuthRouter.post("/email/confirm", limiter, async (req, res) => {
  checkHeader(req);
  const { token } = parse(confirmEmailChangeSchema, req.body);
  const done = await emailChange.confirmEmailChange(token, "admin", req.ip);
  res.json({ email: done.newEmail } satisfies EmailChangedDTO);
});
