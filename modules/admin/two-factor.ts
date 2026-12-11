/**
 * Admin two-factor sign-in (TOTP authenticator apps) and the security emails around it.
 *
 * Optional per admin (Advaith, 2026-12-11: optional but encouraged; the console nudges admins who haven't set it up).
 * - Setup (My account): POST /admin/auth/2fa/setup makes a secret, kept as "pending" until the admin confirms it with
 *   a code (POST /admin/auth/2fa/enable). Turning it on gives TWO_FACTOR_RECOVERY_CODE_COUNT one-time recovery codes
 *   (only hashes stored) and signs out the admin's other sessions.
 * - Sign-in: when 2FA is on, POST /admin/auth/login answers with a short-lived challenge ticket instead of a session;
 *   POST /admin/auth/login/2fa trades it plus a code (or a recovery code) for the session. A code works once
 *   (totpLastStep). TWO_FACTOR_MAX_FAILURES wrong codes in a row pause the second step for TWO_FACTOR_LOCK_MINUTES.
 * - A super admin can reset another admin's 2FA (POST /admin/team/:id/2fa/reset), for a lost phone.
 * - The CLI `npm run admin:2fa:reset -- <email>` does the same from the server shell, for when no super admin can
 *   sign in (e.g. the only super admin lost their phone and recovery codes).
 * Every change is audited, and the admin it's about gets an email (email_deliveries.auditLogId).
 */
import QRCode from "qrcode";
import type { Admin, AdminAuditLog, Prisma } from "../../generated/prisma/client";
import { TEMPORARY_PASSWORD_TTL_HOURS, TWO_FACTOR_RECOVERY_CODE_COUNT, type AdminAction, type AdminTwoFactorStatusDTO } from "../../contracts";
import type { EmailContent } from "../../lib/email-template";
import { kickEmails } from "../../lib/email-outbox";
import { HttpError } from "../../lib/errors";
import { emailEnabled } from "../../lib/mailer";
import { prisma } from "../../lib/prisma";
import { decryptSecret, hashRecoveryCode, newRecoveryCode, normalizeRecoveryCode, verifyTotp } from "../../lib/totp";

type Tx = Prisma.TransactionClient | typeof prisma;

export const TWO_FACTOR_MAX_FAILURES = 5;
export const TWO_FACTOR_LOCK_MINUTES = 15;
/** A started setup must be confirmed within this time. */
export const TWO_FACTOR_SETUP_TTL_MINUTES = 15;
export const ADMIN_SECURITY_EMAIL_TYPE = "account.admin_security";

export const qrSvg = (url: string) => QRCode.toString(url, { type: "svg", margin: 1, errorCorrectionLevel: "M" });

export async function twoFactorStatus(adminId: string, tx: Tx = prisma): Promise<AdminTwoFactorStatusDTO> {
  const [a, left] = await Promise.all([
    tx.admin.findUniqueOrThrow({ where: { id: adminId }, select: { totpEnabledAt: true } }),
    tx.adminRecoveryCode.count({ where: { adminId, usedAt: null } }),
  ]);
  return { enabled: Boolean(a.totpEnabledAt), enabledAt: a.totpEnabledAt?.toISOString() ?? null, recoveryCodesLeft: a.totpEnabledAt ? left : 0 };
}

/** Replaces the admin's recovery codes with new ones. Returns the plain codes (shown once). */
export async function replaceRecoveryCodes(tx: Tx, adminId: string): Promise<string[]> {
  const codes = new Set<string>();
  while (codes.size < TWO_FACTOR_RECOVERY_CODE_COUNT) codes.add(newRecoveryCode());
  await tx.adminRecoveryCode.deleteMany({ where: { adminId } });
  await tx.adminRecoveryCode.createMany({ data: [...codes].map((c) => ({ adminId, codeHash: hashRecoveryCode(c) })) });
  return [...codes];
}

/** Fields that switch 2FA off (reset, turn off). */
export const TWO_FACTOR_OFF = {
  totpSecret: null,
  totpEnabledAt: null,
  totpPendingSecret: null,
  totpPendingAt: null,
  totpLastStep: null,
  twoFactorFailures: 0,
  twoFactorLockedUntil: null,
} satisfies Prisma.AdminUpdateInput;

export const twoFactorNeedsReset = () =>
  new HttpError(409, "TWO_FACTOR_RESET_NEEDED", "Two-factor sign-in can't be checked for this account. Ask a super admin to reset it.");

/**
 * Checks a code from the authenticator app and marks its step used, atomically, so the same code can't be used
 * twice, even by two requests at once. Returns false for a wrong or already-used code.
 */
export async function useTotpCode(admin: Pick<Admin, "id" | "totpSecret" | "totpLastStep">, code: string, tx: Tx = prisma): Promise<boolean> {
  if (!admin.totpSecret) return false;
  const secret = decryptSecret(admin.totpSecret);
  if (!secret) throw twoFactorNeedsReset();
  const step = verifyTotp(secret, code, admin.totpLastStep);
  if (step === null) return false;
  const r = await tx.admin.updateMany({
    where: { id: admin.id, totpSecret: admin.totpSecret, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] },
    data: { totpLastStep: step },
  });
  return r.count === 1;
}

/** Uses up one recovery code. False when it isn't one of the admin's unused codes. */
export async function useRecoveryCode(adminId: string, code: string, tx: Tx = prisma): Promise<boolean> {
  if (normalizeRecoveryCode(code).length !== 10) return false;
  const r = await tx.adminRecoveryCode.updateMany({ where: { adminId, codeHash: hashRecoveryCode(code), usedAt: null }, data: { usedAt: new Date() } });
  return r.count === 1;
}

/** A code from the app, or (if it looks like one) a recovery code. Returns how it was accepted. */
export async function useAnyCode(admin: Pick<Admin, "id" | "totpSecret" | "totpLastStep">, code: string, tx: Tx = prisma) {
  const digits = code.replace(/\s/g, "");
  if (/^\d{6}$/.test(digits)) return (await useTotpCode(admin, digits, tx)) ? ("totp" as const) : null;
  return (await useRecoveryCode(admin.id, code, tx)) ? ("recovery" as const) : null;
}

// ---------- Security emails ----------
/** Queues the email about an audit entry to the admin it's about. Call in the same transaction as the audit write. */
export async function queueSecurityNotice(tx: Tx, auditLogId: string, adminId: string) {
  if (!emailEnabled()) return;
  await tx.emailDelivery.create({ data: { auditLogId, adminId, type: ADMIN_SECURITY_EMAIL_TYPE } });
}

/** Send queued emails soon (after the transaction commits). */
export const sendSecurityNotices = () => kickEmails();

const NOT_YOU = "If this wasn't you, tell a super admin right away so they can secure your account.";

export function securityNoticeContent(
  account: { id: string; name: string; email: string },
  entry: Pick<AdminAuditLog, "action" | "adminId"> & { admin: { name: string } | null },
): EmailContent | null {
  const base = { to: account.email, name: account.name, role: "ADMIN", userId: account.id, category: "ACCOUNT" as const, link: "/account", button: "Open My account" };
  const by = entry.admin && entry.adminId !== account.id ? entry.admin.name : "A super admin";
  switch (entry.action as AdminAction) {
    case "admin.2fa.enable":
      return {
        ...base,
        title: "Two-factor sign-in is on for your HomeLedger admin account",
        body: `From now on you'll enter a code from your authenticator app after your password when you sign in. Keep your recovery codes somewhere safe: they get you in if you lose your phone.\n\n${NOT_YOU}`,
      };
    case "admin.2fa.disable":
      return {
        ...base,
        title: "Two-factor sign-in was turned off",
        body: `Two-factor sign-in was turned off for your HomeLedger admin account, so signing in needs only your password now. You can turn it back on from My account.\n\n${NOT_YOU}`,
      };
    case "admin.2fa.recovery_codes.regenerate":
      return {
        ...base,
        title: "New recovery codes for your admin account",
        body: `New two-factor recovery codes were made for your HomeLedger admin account. Your old recovery codes no longer work.\n\n${NOT_YOU}`,
      };
    case "admin.2fa.recovery_code.use":
      return {
        ...base,
        title: "A recovery code was used to sign in",
        body: `Someone signed in to your HomeLedger admin account with one of your recovery codes. Each code works once; if you're running low, make new ones from My account.\n\n${NOT_YOU}`,
      };
    case "admin.2fa.reset":
      return {
        ...base,
        title: "Your two-factor sign-in was reset",
        body: `${by} reset two-factor sign-in on your HomeLedger admin account and signed you out everywhere. Sign in with your password, then set up two-factor sign-in again from My account.\n\nIf you didn't ask for this, tell another super admin right away.`,
      };
    case "admin.password.temporary":
      return {
        ...base,
        title: "A temporary password was set for your admin account",
        body:
          `${by} set a temporary password on your HomeLedger admin account and signed you out everywhere. They'll share it with you directly; it isn't in this email. ` +
          `It works for ${TEMPORARY_PASSWORD_TTL_HOURS} hours, and you'll choose your own password right after you sign in with it.\n\nIf you didn't ask for this, tell another super admin right away.`,
        link: "/login",
        button: "Sign in",
      };
    default:
      return null;
  }
}
