import crypto from "node:crypto";
import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import bcrypt from "bcryptjs";
import type { Admin, Prisma } from "../../generated/prisma/client";
import { config } from "../../config";
import {
  ADMIN_APP,
  ADMIN_ROLE_PERMISSIONS,
  APP_HEADER,
  TWO_FACTOR_CHALLENGE_TTL_MINUTES,
  adminChangePasswordSchema,
  adminLoginSchema,
  adminLoginTwoFactorSchema,
  adminTwoFactorCodeSchema,
  adminTwoFactorDisableSchema,
  adminUpdateProfileSchema,
  confirmEmailChangeSchema,
  emailChangeSchema,
  type AdminDTO,
  type AdminRecoveryCodesDTO,
  type AdminTwoFactorChallenge,
  type AdminTwoFactorSetupDTO,
  type EmailChangeStatusDTO,
  type EmailChangedDTO,
} from "../../contracts";
import { adminCookiePath, clearScopedCookie, setScopedCookie } from "../../lib/cookies";
import { emailEnabled } from "../../lib/mailer";
import * as emailChange from "../auth/email-change";
import { HttpError, badRequest, conflict, notFound, unauthorized } from "../../lib/errors";
import { recordAudit, writeAudit } from "./audit";
import { parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { decryptSecret, encryptSecret, newTotpSecret, otpauthUrl, verifyTotp } from "../../lib/totp";
import {
  hashToken,
  newOpaqueToken,
  passwordFingerprint,
  signAdminToken,
  signAdminTwoFactorChallenge,
  verifyAdminTwoFactorChallenge,
} from "../../lib/tokens";
import { currentAdmin, requireAdmin, requireAdminSession } from "./guard";
import {
  TWO_FACTOR_LOCK_MINUTES,
  TWO_FACTOR_MAX_FAILURES,
  TWO_FACTOR_OFF,
  TWO_FACTOR_SETUP_TTL_MINUTES,
  qrSvg,
  queueSecurityNotice,
  replaceRecoveryCodes,
  sendSecurityNotices,
  twoFactorNeedsReset,
  twoFactorStatus,
  useAnyCode,
  useRecoveryCode,
  useTotpCode,
} from "./two-factor";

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
    twoFactorEnabled: Boolean(a.totpEnabledAt),
    mustChangePassword: a.mustChangePassword,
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
  setScopedCookie(res, COOKIE, refreshToken, adminCookiePath(), {
    httpOnly: true,
    secure: config.isProd,
    sameSite: "strict",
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
  if (admin.temporaryPasswordExpiresAt && admin.temporaryPasswordExpiresAt <= new Date()) {
    throw new HttpError(401, "TEMPORARY_PASSWORD_EXPIRED", "This temporary password has expired. Ask a super admin for a new one.");
  }
  if (admin.totpEnabledAt) {
    // Password is right; the session comes after the code (POST /login/2fa).
    const body: AdminTwoFactorChallenge = {
      twoFactorRequired: true,
      challengeToken: signAdminTwoFactorChallenge(admin.id, admin.passwordHash, TWO_FACTOR_CHALLENGE_TTL_MINUTES * 60),
      expiresAt: new Date(Date.now() + TWO_FACTOR_CHALLENGE_TTL_MINUTES * 60_000).toISOString(),
    };
    res.json(body);
    return;
  }
  const updated = await prisma.admin.update({ where: { id: admin.id }, data: { lastLoginAt: new Date() } });
  await issue(res, updated, crypto.randomUUID(), req.header("user-agent"));
});

/** Second sign-in step for admins with 2FA on: the ticket from /login plus a code from the app or a recovery code. */
adminAuthRouter.post("/login/2fa", limiter, async (req, res) => {
  checkHeader(req);
  const input = parse(adminLoginTwoFactorSchema, req.body);
  const expired = () => unauthorized("Your sign-in timed out. Enter your email and password again.");
  let ticket: { sub: string; pw: string };
  try {
    ticket = verifyAdminTwoFactorChallenge(input.challengeToken);
  } catch {
    throw expired();
  }
  const admin = await prisma.admin.findUnique({ where: { id: ticket.sub } });
  if (!admin || !admin.isActive || !admin.totpEnabledAt || passwordFingerprint(admin.passwordHash) !== ticket.pw) throw expired();
  const now = new Date();
  if (admin.twoFactorLockedUntil && admin.twoFactorLockedUntil > now) {
    const mins = Math.ceil((admin.twoFactorLockedUntil.getTime() - now.getTime()) / 60_000);
    throw new HttpError(429, "RATE_LIMITED", `Too many wrong codes. Try again in ${mins} minute${mins === 1 ? "" : "s"}.`);
  }
  if (input.code && !admin.totpSecret) throw twoFactorNeedsReset();
  const ok = input.code ? await useTotpCode(admin, input.code) : await useRecoveryCode(admin.id, input.recoveryCode!);
  if (!ok) {
    // Atomic increment, so parallel wrong codes can't slip past the limit.
    const { twoFactorFailures } = await prisma.admin.update({
      where: { id: admin.id },
      data: { twoFactorFailures: { increment: 1 } },
      select: { twoFactorFailures: true },
    });
    if (twoFactorFailures >= TWO_FACTOR_MAX_FAILURES) {
      await prisma.admin.update({
        where: { id: admin.id },
        data: { twoFactorFailures: 0, twoFactorLockedUntil: new Date(now.getTime() + TWO_FACTOR_LOCK_MINUTES * 60_000) },
      });
    }
    throw new HttpError(
      401,
      "INVALID_CODE",
      input.code ? "That code didn't work. Check your authenticator app and try the newest code." : "That recovery code didn't work, or it was already used.",
    );
  }
  const updated = await prisma.$transaction(async (tx) => {
    const a = await tx.admin.update({ where: { id: admin.id }, data: { lastLoginAt: now, twoFactorFailures: 0, twoFactorLockedUntil: null } });
    if (input.recoveryCode) {
      const left = await tx.adminRecoveryCode.count({ where: { adminId: admin.id, usedAt: null } });
      const entry = await writeAudit(tx, admin.id, req.ip, {
        action: "admin.2fa.recovery_code.use",
        targetType: "admin",
        targetId: admin.id,
        targetLabel: admin.name,
        note: `${left} recovery code${left === 1 ? "" : "s"} left`,
      });
      await queueSecurityNotice(tx, entry.id, admin.id);
    }
    return a;
  });
  if (input.recoveryCode) sendSecurityNotices();
  await issue(res, updated, crypto.randomUUID(), req.header("user-agent"));
});

adminAuthRouter.post("/refresh", async (req, res) => {
  checkHeader(req);
  const presented = req.cookies?.[COOKIE];
  const fail = () => {
    clearScopedCookie(res, COOKIE, adminCookiePath());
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
  clearScopedCookie(res, COOKIE, adminCookiePath());
  res.status(204).end();
});

adminAuthRouter.get("/me", requireAdminSession, async (req, res) => {
  const a = await prisma.admin.findUnique({ where: { id: currentAdmin(req).id } });
  if (!a) throw notFound("Admin");
  res.json({ admin: adminDTO(a) });
});

/**
 * Signs out the admin's other sessions, keeping the one this request's refresh cookie belongs to (if any).
 * Use inside the transaction of a security change (password, 2FA).
 */
async function revokeOtherSessions(tx: Prisma.TransactionClient, req: Request, adminId: string) {
  const presented = req.cookies?.[COOKIE];
  const current = presented ? await tx.adminSession.findUnique({ where: { tokenHash: hashToken(presented) }, select: { adminId: true, familyId: true } }) : null;
  const keepFamily = current?.adminId === adminId ? current.familyId : null;
  await tx.adminSession.updateMany({
    where: { adminId, revokedAt: null, ...(keepFamily ? { familyId: { not: keepFamily } } : {}) },
    data: { revokedAt: new Date() },
  });
}

/**
 * An admin changes their own password. Their other sessions are signed out; this one stays. Recorded in the audit log.
 * Also how an admin replaces a temporary or first password from a super admin (allowed while mustChangePassword is set).
 */
adminAuthRouter.post("/password", limiter, requireAdminSession, async (req, res) => {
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
  const passwordHash = await bcrypt.hash(input.newPassword, 12);
  await prisma.$transaction(async (tx) => {
    await tx.admin.update({ where: { id: admin.id }, data: { passwordHash, mustChangePassword: false, temporaryPasswordExpiresAt: null } });
    await revokeOtherSessions(tx, req, admin.id);
    await recordAudit(tx, req, {
      action: "admin.password.change",
      targetType: "admin",
      targetId: admin.id,
      targetLabel: admin.name,
      note: !admin.mustChangePassword ? null : admin.temporaryPasswordExpiresAt ? "Replaced a temporary password" : "Replaced the first password",
    });
  });
  res.status(204).end();
});

// ---------- Own two-factor sign-in (My account) ----------
adminAuthRouter.get("/2fa", requireAdmin, async (req, res) => {
  res.json(await twoFactorStatus(currentAdmin(req).id));
});

/** Starts setup: a new secret, shown as a QR code and a key. Nothing changes until it's confirmed with a code. */
adminAuthRouter.post("/2fa/setup", limiter, requireAdmin, async (req, res) => {
  checkHeader(req);
  const admin = await prisma.admin.findUniqueOrThrow({ where: { id: currentAdmin(req).id } });
  if (admin.totpEnabledAt) throw conflict("Two-factor sign-in is already on. Turn it off first to move it to a new phone.");
  const secret = newTotpSecret();
  await prisma.admin.update({ where: { id: admin.id }, data: { totpPendingSecret: encryptSecret(secret), totpPendingAt: new Date() } });
  const url = otpauthUrl(secret, admin.email);
  const body: AdminTwoFactorSetupDTO = { secret, otpauthUrl: url, qrSvg: await qrSvg(url) };
  res.json(body);
});

/** Confirms setup with the first code. Turns 2FA on, returns recovery codes (shown once), signs out other sessions. */
adminAuthRouter.post("/2fa/enable", limiter, requireAdmin, async (req, res) => {
  checkHeader(req);
  const { code } = parse(adminTwoFactorCodeSchema, req.body);
  const admin = await prisma.admin.findUniqueOrThrow({ where: { id: currentAdmin(req).id } });
  if (admin.totpEnabledAt) throw conflict("Two-factor sign-in is already on");
  const fresh = admin.totpPendingAt && Date.now() - admin.totpPendingAt.getTime() < TWO_FACTOR_SETUP_TTL_MINUTES * 60_000;
  const secret = fresh && admin.totpPendingSecret ? decryptSecret(admin.totpPendingSecret) : null;
  if (!secret) throw badRequest("This setup has expired. Start again to get a new QR code.");
  // Checked against the pending secret; once on, codes must be newer than this one.
  const step = verifyTotp(secret, code);
  if (step === null) throw badRequest("That code didn't work. Check the time on your phone is set automatically and try the newest code.", { formErrors: [], fieldErrors: { code: ["That code didn't work"] } });
  const result = await prisma.$transaction(async (tx) => {
    const r = await tx.admin.updateMany({
      where: { id: admin.id, totpEnabledAt: null, totpPendingSecret: admin.totpPendingSecret },
      data: { totpSecret: encryptSecret(secret), totpEnabledAt: new Date(), totpPendingSecret: null, totpPendingAt: null, totpLastStep: step, twoFactorFailures: 0, twoFactorLockedUntil: null },
    });
    if (r.count !== 1) throw conflict("Two-factor sign-in changed in another window. Reload and try again.");
    const codes = await replaceRecoveryCodes(tx, admin.id);
    await revokeOtherSessions(tx, req, admin.id);
    const entry = await recordAudit(tx, req, { action: "admin.2fa.enable", targetType: "admin", targetId: admin.id, targetLabel: admin.name });
    await queueSecurityNotice(tx, entry.id, admin.id);
    return { codes, status: await twoFactorStatus(admin.id, tx) } satisfies AdminRecoveryCodesDTO;
  });
  sendSecurityNotices();
  res.json(result);
});

/** Turns 2FA off. Needs the password and a code from the app (or a recovery code). */
adminAuthRouter.post("/2fa/disable", limiter, requireAdmin, async (req, res) => {
  checkHeader(req);
  const input = parse(adminTwoFactorDisableSchema, req.body);
  const admin = await prisma.admin.findUniqueOrThrow({ where: { id: currentAdmin(req).id } });
  if (!admin.totpEnabledAt) throw conflict("Two-factor sign-in is already off");
  if (!(await bcrypt.compare(input.currentPassword, admin.passwordHash))) {
    throw badRequest("Your current password is incorrect", { formErrors: [], fieldErrors: { currentPassword: ["Your current password is incorrect"] } });
  }
  if (!(await useAnyCode(admin, input.code))) {
    throw badRequest("That code didn't work", { formErrors: [], fieldErrors: { code: ["That code didn't work, or it was already used"] } });
  }
  await prisma.$transaction(async (tx) => {
    await tx.admin.update({ where: { id: admin.id }, data: TWO_FACTOR_OFF });
    await tx.adminRecoveryCode.deleteMany({ where: { adminId: admin.id } });
    const entry = await recordAudit(tx, req, { action: "admin.2fa.disable", targetType: "admin", targetId: admin.id, targetLabel: admin.name });
    await queueSecurityNotice(tx, entry.id, admin.id);
  });
  sendSecurityNotices();
  res.json(await twoFactorStatus(admin.id));
});

/** New recovery codes (the old ones stop working). Needs a current code from the app. */
adminAuthRouter.post("/2fa/recovery-codes", limiter, requireAdmin, async (req, res) => {
  checkHeader(req);
  const { code } = parse(adminTwoFactorCodeSchema, req.body);
  const admin = await prisma.admin.findUniqueOrThrow({ where: { id: currentAdmin(req).id } });
  if (!admin.totpEnabledAt) throw conflict("Turn on two-factor sign-in first");
  if (!(await useTotpCode(admin, code))) {
    throw badRequest("That code didn't work", { formErrors: [], fieldErrors: { code: ["That code didn't work. Try the newest code."] } });
  }
  const result = await prisma.$transaction(async (tx) => {
    const codes = await replaceRecoveryCodes(tx, admin.id);
    const entry = await recordAudit(tx, req, { action: "admin.2fa.recovery_codes.regenerate", targetType: "admin", targetId: admin.id, targetLabel: admin.name });
    await queueSecurityNotice(tx, entry.id, admin.id);
    return { codes, status: await twoFactorStatus(admin.id, tx) } satisfies AdminRecoveryCodesDTO;
  });
  sendSecurityNotices();
  res.json(result);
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
