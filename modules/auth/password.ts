/**
 * Forgot / reset / change password for owner and tenant accounts.
 *
 * Reset links: POST /auth/password/forgot creates a PasswordResetToken row and queues its email in the email outbox
 * (lib/email-outbox.ts), in one transaction. The link's token is never stored: it is an HMAC of the row id with a key
 * derived from JWT_ACCESS_SECRET, rebuilt when the email is sent, and only its SHA-256 is saved for lookup. So a
 * database leak alone can't produce working links. Links last PASSWORD_RESET_TTL_MINUTES, work once, open the app
 * for the account's role (owner or tenant), and are only accepted from that app.
 *
 * Every password change (reset or Settings → Security) voids outstanding reset links, revokes refresh sessions
 * (all of them after a reset; all but the current one after a change) and sends a "password changed" notice.
 * Access tokens already issued stay valid until they expire (ACCESS_TOKEN_TTL_SECONDS, 15 minutes by default).
 */
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import type { Role } from "../../generated/prisma/client";
import { PASSWORD_RESET_TTL_MINUTES, type AppName, type ChangePasswordInput, type ResetPasswordInput } from "../../contracts";
import { config } from "../../config";
import { appUrlFor, type EmailContent } from "../../lib/email-template";
import { kickEmails } from "../../lib/email-outbox";
import { badRequest, unauthorized } from "../../lib/errors";
import { logger } from "../../lib/logger";
import { emailEnabled } from "../../lib/mailer";
import { notify } from "../../lib/notify";
import { prisma } from "../../lib/prisma";
import { hashToken } from "../../lib/tokens";

export const RESET_TTL_MS = PASSWORD_RESET_TTL_MINUTES * 60_000;
/** Per account: at most one new link a minute and RESET_MAX_PER_HOUR an hour. Extra requests are silently dropped. */
export const RESET_COOLDOWN_MS = 60_000;
export const RESET_MAX_PER_HOUR = 5;
export const RESET_EMAIL_TYPE = "account.password_reset";

const BCRYPT_ROUNDS = 12;
const appForRole = (role: Role): AppName => (role === "OWNER" ? "owner" : "tenant");

const resetKey = () => crypto.createHash("sha256").update(`password-reset:${config.LINK_SIGNING_KEY ?? config.JWT_ACCESS_SECRET}`).digest();

/** The secret part of a reset link, rebuilt from the row id. */
export function resetTokenFor(resetId: string) {
  return crypto.createHmac("sha256", resetKey()).update(resetId).digest("base64url");
}

/** The token goes in the #fragment, so browsers never send it to the app's host (no Referer, no access logs). */
export const resetUrlFor = (role: string, resetId: string) => `${appUrlFor(role)}/reset-password#token=${resetTokenFor(resetId)}`;

export const INVALID_RESET_LINK = "This reset link has expired or was already used. Ask for a new one.";

/**
 * Queues a reset email if `email` belongs to an active account of the app's role (owner or tenant). Returns nothing the caller may
 * show: the route answers the same way in every case so the form can't be used to find out who has an account.
 */
export async function requestPasswordReset(email: string, app: AppName, ip?: string): Promise<void> {
  // Email is unique per role: the form resets the account of the app it was sent from.
  const role: Role = app === "owner" ? "OWNER" : "TENANT";
  const user = await prisma.user.findUnique({ where: { email_role: { email, role } }, select: { id: true, role: true, isActive: true } });
  if (!user || !user.isActive) return;
  if (!emailEnabled()) {
    logger.warn({ userId: user.id }, "Password reset asked for, but no email provider is set up (EMAIL_DRIVER)");
    return;
  }
  const now = Date.now();
  const recent = await prisma.passwordResetToken.findMany({
    where: { userId: user.id, createdAt: { gt: new Date(now - 3_600_000) } },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  if (recent.length >= RESET_MAX_PER_HOUR || (recent[0] && now - recent[0].createdAt.getTime() < RESET_COOLDOWN_MS)) {
    logger.info({ userId: user.id }, "Password reset throttled");
    return;
  }
  const id = crypto.randomUUID();
  await prisma.$transaction(async (tx) => {
    // Only the newest link works.
    await tx.passwordResetToken.updateMany({ where: { userId: user.id, consumedAt: null }, data: { consumedAt: new Date(now) } });
    await tx.passwordResetToken.create({
      data: {
        id,
        userId: user.id,
        tokenHash: hashToken(resetTokenFor(id)),
        app: appForRole(user.role),
        expiresAt: new Date(now + RESET_TTL_MS),
        requestIp: ip?.slice(0, 64) ?? null,
      },
    });
    await tx.emailDelivery.create({ data: { userId: user.id, passwordResetId: id, type: RESET_EMAIL_TYPE } });
  });
  kickEmails();
}

/** The reset email, built when the outbox sends it. */
export function resetEmailContent(user: { id: string; email: string; name: string; role: string }, resetId: string): EmailContent {
  return {
    to: user.email,
    name: user.name,
    role: user.role,
    userId: user.id,
    category: "ACCOUNT",
    title: "Reset your HomeLedger password",
    body:
      `We got a request to reset the password for your HomeLedger ${user.role === "OWNER" ? "owner" : "tenant"} account. ` +
      `The button below works once, for ${PASSWORD_RESET_TTL_MINUTES} minutes.\n\n` +
      "If you didn't ask for this, ignore this email. Your password stays the same.",
    link: null,
    url: resetUrlFor(user.role, resetId),
    button: "Reset password",
  };
}

function passwordChangedNotice(userId: string, how: "reset" | "change") {
  return {
    userId,
    type: "account.password_changed",
    title: "Your password was changed",
    body:
      (how === "reset" ? "Your HomeLedger password was just reset with an emailed link. " : "Your HomeLedger password was just changed from Settings. ") +
      (how === "reset" ? "You've been signed out on all devices. " : "You've been signed out on your other devices. ") +
      "If this wasn't you, reset your password from the sign-in page right away and contact HomeLedger support.",
    link: "/settings/security",
  };
}

/** Sets a new password from a reset link. Signs the account out everywhere; the user then signs in again. */
export async function resetPassword(input: ResetPasswordInput, app: AppName) {
  const row = await prisma.passwordResetToken.findUnique({
    where: { tokenHash: hashToken(input.token) },
    include: { user: { select: { id: true, isActive: true } } },
  });
  if (!row || row.app !== app || row.consumedAt || row.expiresAt <= new Date() || !row.user.isActive) throw badRequest(INVALID_RESET_LINK);
  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);
  await prisma.$transaction(async (tx) => {
    const now = new Date();
    // Claim the link atomically: two submits of the same link can't both succeed.
    const claimed = await tx.passwordResetToken.updateMany({ where: { id: row.id, consumedAt: null, expiresAt: { gt: now } }, data: { consumedAt: now } });
    if (claimed.count === 0) throw badRequest(INVALID_RESET_LINK);
    await tx.passwordResetToken.updateMany({ where: { userId: row.userId, consumedAt: null }, data: { consumedAt: now } });
    await tx.user.update({ where: { id: row.userId }, data: { passwordHash, passwordChangedAt: now } });
    await tx.refreshToken.updateMany({ where: { userId: row.userId, revokedAt: null }, data: { revokedAt: now } });
    await notify(passwordChangedNotice(row.userId, "reset"), tx);
  });
}

/**
 * Changes the password of a signed-in user. `currentRefreshToken` is this app's refresh cookie: its session family
 * stays signed in, every other session of the account is revoked.
 */
export async function changePassword(userId: string, input: ChangePasswordInput, currentRefreshToken: string | undefined) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || !user.isActive) throw unauthorized("Session expired");
  if (!(await bcrypt.compare(input.currentPassword, user.passwordHash))) {
    throw badRequest("Your current password is incorrect", { formErrors: [], fieldErrors: { currentPassword: ["Your current password is incorrect"] } });
  }
  if (await bcrypt.compare(input.newPassword, user.passwordHash)) {
    throw badRequest("Choose a new password that is different from your current one", {
      formErrors: [],
      fieldErrors: { newPassword: ["Choose a password different from your current one"] },
    });
  }
  const current = currentRefreshToken
    ? await prisma.refreshToken.findUnique({ where: { tokenHash: hashToken(currentRefreshToken) }, select: { userId: true, familyId: true } })
    : null;
  const keepFamily = current?.userId === userId ? current.familyId : null;
  const passwordHash = await bcrypt.hash(input.newPassword, BCRYPT_ROUNDS);
  await prisma.$transaction(async (tx) => {
    const now = new Date();
    await tx.user.update({ where: { id: userId }, data: { passwordHash, passwordChangedAt: now } });
    await tx.refreshToken.updateMany({
      where: { userId, revokedAt: null, ...(keepFamily ? { familyId: { not: keepFamily } } : {}) },
      data: { revokedAt: now },
    });
    await tx.passwordResetToken.updateMany({ where: { userId, consumedAt: null }, data: { consumedAt: now } });
    await notify(passwordChangedNotice(userId, "change"), tx);
  });
}
