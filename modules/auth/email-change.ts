/**
 * Email change from Settings → Profile, for owners, tenants (/auth/email/*) and admins (/admin/auth/email/*).
 *
 * 1. The signed-in account asks for a new address with its current password. Nothing changes yet: an
 *    EmailChangeRequest row is saved and a confirmation link is queued in the email outbox, to the NEW address.
 * 2. Opening the link (POST .../email/confirm with its token) applies the change, if the link is still valid and no
 *    other account took the address meanwhile. The OLD address then gets a "your email was changed" notice, the
 *    change is written to the admin audit log, and outstanding password reset links (sent to the old address) stop
 *    working.
 *
 * Links work like password reset links (modules/auth/password.ts): the token is an HMAC of the row id and is never
 * stored, only its SHA-256; it lasts EMAIL_CHANGE_TTL_MINUTES, works once, only the newest one works, and it is only
 * accepted from the app it opens (tenant, owner or admin). Sessions stay signed in: the account and its password
 * are the same, only the address it signs in with changes.
 */
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import type { EmailChangeRequest } from "../../generated/prisma/client";
import { Prisma } from "../../generated/prisma/client";
import { EMAIL_CHANGE_TTL_MINUTES, type EmailChangeInput, type PendingEmailChangeDTO } from "../../contracts";
import { config } from "../../config";
import { appUrlFor, type EmailContent } from "../../lib/email-template";
import { kickEmails } from "../../lib/email-outbox";
import { HttpError, badRequest, conflict, unauthorized } from "../../lib/errors";
import { emailEnabled } from "../../lib/mailer";
import { prisma } from "../../lib/prisma";
import { hashToken } from "../../lib/tokens";
import { writeAudit } from "../admin/audit";

export const EMAIL_CHANGE_TTL_MS = EMAIL_CHANGE_TTL_MINUTES * 60_000;
/** Per account: at most one new link a minute and EMAIL_CHANGE_MAX_PER_HOUR an hour. */
export const EMAIL_CHANGE_COOLDOWN_MS = 60_000;
export const EMAIL_CHANGE_MAX_PER_HOUR = 5;
export const CONFIRM_EMAIL_TYPE = "account.email_change_confirm";
export const EMAIL_CHANGED_TYPE = "account.email_changed";

export type EmailChangeApp = "tenant" | "owner" | "admin";
/** Who is changing their email: an owner/tenant (users table) or an admin (admins table). */
export type Account = { kind: "user"; id: string } | { kind: "admin"; id: string };

export const INVALID_EMAIL_CHANGE_LINK = "This confirmation link has expired or was already used. Ask for a new one from Settings.";
export const EMAIL_TAKEN = "Another account already uses this email";

const changeKey = () => crypto.createHash("sha256").update(`email-change:${config.LINK_SIGNING_KEY ?? config.JWT_ACCESS_SECRET}`).digest();

/** The secret part of a confirmation link, rebuilt from the row id. */
export function emailChangeTokenFor(changeId: string) {
  return crypto.createHmac("sha256", changeKey()).update(changeId).digest("base64url");
}

const roleForApp = (app: string) => (app === "owner" ? "OWNER" : app === "admin" ? "ADMIN" : "TENANT");

/** The token goes in the #fragment, so browsers never send it to the app's host. */
export const emailChangeUrlFor = (app: string, changeId: string) => `${appUrlFor(roleForApp(app))}/confirm-email#token=${emailChangeTokenFor(changeId)}`;

const where = (a: Account) => (a.kind === "user" ? { userId: a.id } : { adminId: a.id });

async function loadAccount(a: Account) {
  if (a.kind === "user") {
    const u = await prisma.user.findUnique({ where: { id: a.id }, select: { id: true, email: true, name: true, role: true, isActive: true, passwordHash: true } });
    return u && { ...u, app: (u.role === "OWNER" ? "owner" : "tenant") as EmailChangeApp };
  }
  const ad = await prisma.admin.findUnique({ where: { id: a.id }, select: { id: true, email: true, name: true, isActive: true, passwordHash: true } });
  return ad && { ...ad, role: "ADMIN" as const, app: "admin" as EmailChangeApp };
}

/**
 * Admins have their own table. Owners and tenants share one, where email is unique per role: an owner may use the
 * address of the same person's tenant account (and the other way round), but not another owner's.
 */
async function emailTaken(a: Account, email: string, tx: Prisma.TransactionClient | typeof prisma = prisma) {
  let other: { id: string } | null;
  if (a.kind === "user") {
    const me = await tx.user.findUnique({ where: { id: a.id }, select: { role: true } });
    other = me && (await tx.user.findUnique({ where: { email_role: { email, role: me.role } }, select: { id: true } }));
  } else {
    other = await tx.admin.findUnique({ where: { email }, select: { id: true } });
  }
  return Boolean(other && other.id !== a.id);
}

const pendingDTO = (r: Pick<EmailChangeRequest, "newEmail" | "expiresAt">): PendingEmailChangeDTO => ({ newEmail: r.newEmail, expiresAt: r.expiresAt.toISOString() });

/** The change waiting for its link to be opened, if any. */
export async function pendingEmailChange(a: Account): Promise<PendingEmailChangeDTO | null> {
  const r = await prisma.emailChangeRequest.findFirst({
    where: { ...where(a), consumedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
  });
  return r ? pendingDTO(r) : null;
}

/** Starts an email change: checks the password and the address, then emails a confirmation link to the new address. */
export async function requestEmailChange(a: Account, input: EmailChangeInput, ip?: string): Promise<PendingEmailChangeDTO> {
  const acct = await loadAccount(a);
  if (!acct || !acct.isActive) throw unauthorized("Session expired");
  if (!(await bcrypt.compare(input.currentPassword, acct.passwordHash))) {
    throw badRequest("Your current password is incorrect", { formErrors: [], fieldErrors: { currentPassword: ["Your current password is incorrect"] } });
  }
  if (input.newEmail === acct.email) {
    throw badRequest("This is already your email", { formErrors: [], fieldErrors: { newEmail: ["This is already your email"] } });
  }
  if (await emailTaken(a, input.newEmail)) throw conflict(EMAIL_TAKEN);
  if (!emailEnabled()) {
    throw new HttpError(503, "EMAIL_UNAVAILABLE", "Email isn't set up on HomeLedger yet, so a new address can't be confirmed. Try again later.");
  }
  const now = Date.now();
  const recent = await prisma.emailChangeRequest.findMany({
    where: { ...where(a), createdAt: { gt: new Date(now - 3_600_000) } },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  if (recent.length >= EMAIL_CHANGE_MAX_PER_HOUR || (recent[0] && now - recent[0].createdAt.getTime() < EMAIL_CHANGE_COOLDOWN_MS)) {
    throw new HttpError(429, "RATE_LIMITED", "You just asked for a confirmation link. Wait a minute before asking again.");
  }
  const id = crypto.randomUUID();
  const expiresAt = new Date(now + EMAIL_CHANGE_TTL_MS);
  await prisma.$transaction(async (tx) => {
    // Only the newest link works.
    await tx.emailChangeRequest.updateMany({ where: { ...where(a), consumedAt: null }, data: { consumedAt: new Date(now) } });
    await tx.emailChangeRequest.create({
      data: {
        id,
        ...where(a),
        oldEmail: acct.email,
        newEmail: input.newEmail,
        tokenHash: hashToken(emailChangeTokenFor(id)),
        app: acct.app,
        expiresAt,
        requestIp: ip?.slice(0, 64) ?? null,
      },
    });
    await tx.emailDelivery.create({ data: { ...where(a), emailChangeId: id, type: CONFIRM_EMAIL_TYPE, toEmail: input.newEmail } });
  });
  kickEmails();
  return { newEmail: input.newEmail, expiresAt: expiresAt.toISOString() };
}

/** Cancels a waiting change: its link stops working. */
export async function cancelEmailChange(a: Account) {
  await prisma.emailChangeRequest.updateMany({ where: { ...where(a), consumedAt: null }, data: { consumedAt: new Date() } });
}

export interface ConfirmedEmailChange {
  account: Account;
  oldEmail: string;
  newEmail: string;
}

/**
 * Applies the change from a confirmation link. The link's app must match (`app`), the link must be the account's
 * newest, unused and unexpired, the account active and still on the address the change started from, and the new
 * address still free.
 */
export async function confirmEmailChange(token: string, app: EmailChangeApp, ip?: string): Promise<ConfirmedEmailChange> {
  const row = await prisma.emailChangeRequest.findUnique({
    where: { tokenHash: hashToken(token) },
    include: { user: { select: { id: true, email: true, name: true, isActive: true } }, admin: { select: { id: true, email: true, name: true, isActive: true } } },
  });
  const acct = row?.user ?? row?.admin;
  if (!row || !acct || row.app !== app || row.consumedAt || row.expiresAt <= new Date() || !acct.isActive || acct.email !== row.oldEmail) {
    throw badRequest(INVALID_EMAIL_CHANGE_LINK);
  }
  const account: Account = row.userId ? { kind: "user", id: row.userId } : { kind: "admin", id: row.adminId! };
  try {
    await prisma.$transaction(async (tx) => {
      const now = new Date();
      // Claim the link atomically: two opens of the same link can't both apply it.
      const claimed = await tx.emailChangeRequest.updateMany({
        where: { id: row.id, consumedAt: null, expiresAt: { gt: now } },
        data: { consumedAt: now, confirmedAt: now },
      });
      if (claimed.count === 0) throw badRequest(INVALID_EMAIL_CHANGE_LINK);
      if (await emailTaken(account, row.newEmail, tx)) throw conflict(EMAIL_TAKEN);
      await tx.emailChangeRequest.updateMany({ where: { ...where(account), consumedAt: null }, data: { consumedAt: now } });
      if (account.kind === "user") {
        await tx.user.update({ where: { id: account.id }, data: { email: row.newEmail } });
        // Reset links went to the old address: they stop working.
        await tx.passwordResetToken.updateMany({ where: { userId: account.id, consumedAt: null }, data: { consumedAt: now } });
        // In the bell only: the new address just proved it works, and the old one gets its own notice below.
        await tx.notification.create({
          data: {
            userId: account.id,
            type: EMAIL_CHANGED_TYPE,
            title: "Your email was changed",
            body: `You now sign in to HomeLedger with ${row.newEmail}. We let ${row.oldEmail} know about the change.`,
            link: "/settings/profile",
          },
        });
      } else {
        await tx.admin.update({ where: { id: account.id }, data: { email: row.newEmail } });
      }
      // The old address hears about it, so a hijacked session can't quietly move the account away.
      await tx.emailDelivery.create({ data: { ...where(account), emailChangeId: row.id, type: EMAIL_CHANGED_TYPE, toEmail: row.oldEmail } });
      await writeAudit(tx, account.kind === "admin" ? account.id : null, ip, {
        action: account.kind === "admin" ? "admin.email.change" : "user.email.change",
        targetType: account.kind,
        targetId: account.id,
        targetLabel: acct.name,
        note: `${row.oldEmail} → ${row.newEmail}`,
      });
    });
  } catch (err) {
    // Another account took the address between the check and the update.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw conflict(EMAIL_TAKEN);
    throw err;
  }
  kickEmails();
  return { account, oldEmail: row.oldEmail, newEmail: row.newEmail };
}

/**
 * The confirmation or notice email, built when the outbox sends it. Returns null when it shouldn't go out any more
 * (a confirmation link that expired, was used or was replaced).
 */
export function emailChangeContent(
  account: { id: string; name: string; role: string },
  change: EmailChangeRequest,
  type: string,
  toEmail: string,
): EmailContent | null {
  const kind = account.role === "ADMIN" ? "admin" : account.role === "OWNER" ? "owner" : "tenant";
  const base = { to: toEmail, name: account.name, role: account.role, userId: account.id, category: "ACCOUNT" as const };
  if (type === CONFIRM_EMAIL_TYPE) {
    if (change.consumedAt || change.expiresAt <= new Date()) return null;
    return {
      ...base,
      title: "Confirm your new HomeLedger email",
      body:
        `You asked to change the email on your HomeLedger ${kind} account from ${change.oldEmail} to ${change.newEmail}. ` +
        `Confirm it with the button below. It works once, for ${EMAIL_CHANGE_TTL_MINUTES} minutes.\n\n` +
        `Until you confirm, you keep signing in with ${change.oldEmail}. If you didn't ask for this, ignore this email.`,
      link: null,
      url: emailChangeUrlFor(change.app, change.id),
      button: "Confirm new email",
    };
  }
  return {
    ...base,
    title: "Your HomeLedger email was changed",
    body:
      `The email on your HomeLedger ${kind} account was changed from ${change.oldEmail} to ${change.newEmail}. ` +
      `From now on, sign in with ${change.newEmail}.\n\n` +
      "If you didn't make this change, contact HomeLedger support right away so we can secure your account.",
    link: account.role === "ADMIN" ? "/account" : "/settings/profile",
    button: "Open HomeLedger",
  };
}
