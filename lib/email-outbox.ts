/**
 * Email outbox. notify() (lib/notify.ts) writes an EmailDelivery row next to each notification that should be
 * emailed, in the same transaction. Password reset links (modules/auth/password.ts) and email change emails
 * (modules/auth/email-change.ts, also for admins) and admin security notices (modules/admin/two-factor.ts, from an
 * audit log entry) queue a row with no notification. This module sends QUEUED rows:
 *   - right after notify() (a short timer in the same process), and
 *   - every EMAIL_SWEEP_SECONDS in the API process, and every minute in the worker, for retries and for rows a
 *     crash left behind.
 * Rows are claimed with FOR UPDATE SKIP LOCKED, so any number of API and worker processes can send without
 * sending an email twice. Failures retry with backoff (1, 2, 4 ... 60 minutes), up to MAX_ATTEMPTS.
 * Postgres is the queue, so emails go out even where no worker or Redis runs (Render free plan).
 */
import { NOTIFICATION_CATEGORY_INFO, notificationCategory } from "../contracts";
import { config } from "../config";
import type { Prisma } from "../generated/prisma/client";
import { renderEmail, type EmailContent } from "./email-template";
import { resetEmailContent } from "../modules/auth/password";
import { emailChangeContent } from "../modules/auth/email-change";
import { securityNoticeContent } from "../modules/admin/two-factor";
import { inviteEmailContent } from "../modules/invites/email";
import { logger } from "./logger";
import { emailEnabled, mailTransport, PermanentEmailError } from "./mailer";
import { prisma } from "./prisma";

type Tx = Prisma.TransactionClient | typeof prisma;

export const MAX_EMAIL_ATTEMPTS = 6;
const BATCH = 25;
const STALE_SENDING_MS = 10 * 60_000;

/** Types that still email a disabled account (the email tells them why they can't sign in). */
const reachesDisabled = (type: string) => type.startsWith("account.");

/** Users (of `userIds`) who turned email off for `category`. */
async function optedOut(tx: Tx, userIds: string[], categories: string[]) {
  if (!userIds.length || !categories.length) return new Set<string>();
  const rows = await tx.notificationPreference.findMany({
    where: { userId: { in: userIds }, category: { in: categories }, email: false },
    select: { userId: true, category: true },
  });
  return new Set(rows.map((r) => `${r.userId}:${r.category}`));
}

/** Queue emails for freshly created notifications. Does nothing when no email provider is set up. */
export async function queueEmails(tx: Tx, rows: { id: string; userId: string; type: string }[]) {
  if (!rows.length || !emailEnabled()) return 0;
  const optional = [...new Set(rows.map((r) => notificationCategory(r.type)).filter((c) => !NOTIFICATION_CATEGORY_INFO[c].essential))];
  const userIds = [...new Set(rows.map((r) => r.userId))];
  const [off, users] = await Promise.all([
    optedOut(tx, userIds, optional),
    tx.user.findMany({ where: { id: { in: userIds } }, select: { id: true, isActive: true } }),
  ]);
  const active = new Set(users.filter((u) => u.isActive).map((u) => u.id));
  const data = rows
    .filter((r) => !off.has(`${r.userId}:${notificationCategory(r.type)}`))
    .filter((r) => active.has(r.userId) || reachesDisabled(r.type))
    .map((r) => ({ notificationId: r.id, userId: r.userId, type: r.type }));
  if (!data.length) return 0;
  await tx.emailDelivery.createMany({ data, skipDuplicates: true });
  return data.length;
}

const backoffMs = (attempt: number) => Math.min(60, 2 ** Math.max(0, attempt - 1)) * 60_000;

async function deliver(id: string) {
  const d = await prisma.emailDelivery.findUnique({
    where: { id },
    include: {
      notification: true,
      passwordReset: true,
      emailChange: true,
      auditLog: { include: { admin: { select: { name: true } } } },
      user: { select: { id: true, email: true, name: true, role: true, isActive: true } },
      admin: { select: { id: true, email: true, name: true, isActive: true } },
      invite: { include: { owner: { select: { name: true, isActive: true } }, listing: { select: { property: { select: { title: true, locality: true, city: true } } } } } },
    },
  });
  if (!d || d.status !== "SENDING") return "gone" as const;
  const category = notificationCategory(d.type);
  const skip = async (why: string) => {
    await prisma.emailDelivery.update({ where: { id }, data: { status: "SKIPPED", error: why } });
    return "skipped" as const;
  };
  // Invites go to someone who has no account yet.
  if (d.inviteId) {
    const c = d.invite && d.toEmail ? inviteEmailContent(d.invite, d.toEmail) : null;
    return c ? send(id, d, c) : skip("Invite used, cancelled or expired");
  }
  // Owners and tenants, or an admin (account emails only). role "ADMIN" points links at the admin console.
  const account = d.user ?? (d.admin ? { ...d.admin, role: "ADMIN" } : null);
  if (!account) return skip("No recipient");
  if (!account.isActive && !reachesDisabled(d.type)) return skip("Account disabled");
  if (d.userId && !NOTIFICATION_CATEGORY_INFO[category].essential && (await optedOut(prisma, [d.userId], [category])).size) return skip("Turned off by the user");
  const transport = mailTransport();
  if (!transport) {
    // Email was switched off after this was queued: leave it queued for when a provider is set again.
    await prisma.emailDelivery.update({ where: { id }, data: { status: "QUEUED", attempts: { decrement: 1 } } });
    return "paused" as const;
  }
  let content: EmailContent;
  if (d.passwordReset && d.user) {
    // Don't send a link that can no longer be used (expired, used, or replaced by a newer one).
    if (!d.user.isActive || d.passwordReset.consumedAt || d.passwordReset.expiresAt <= new Date()) return skip("Reset link expired or replaced");
    content = resetEmailContent(d.user, d.passwordReset.id);
  } else if (d.emailChange) {
    // Confirmation links that expired, were used or were replaced aren't sent.
    if (!account.isActive) return skip("Account disabled");
    const c = emailChangeContent(account, d.emailChange, d.type, d.toEmail ?? account.email);
    if (!c) return skip("Confirmation link expired or replaced");
    content = c;
  } else if (d.auditLog && d.admin) {
    // Admin security notices (2FA changes, temporary passwords): built from the audit entry.
    const c = securityNoticeContent(d.admin, d.auditLog);
    if (!c) return skip("Nothing to send");
    content = c;
  } else if (d.notification) {
    content = {
      to: d.toEmail ?? account.email,
      name: account.name,
      role: account.role,
      userId: account.id,
      category,
      title: d.notification.title,
      body: d.notification.body,
      link: d.notification.link,
    };
  } else {
    return skip("Nothing to send");
  }
  return send(id, d, content);
}

async function send(id: string, d: { attempts: number; type: string }, content: EmailContent) {
  const transport = mailTransport();
  if (!transport) {
    await prisma.emailDelivery.update({ where: { id }, data: { status: "QUEUED", attempts: { decrement: 1 } } });
    return "paused" as const;
  }
  const msg = renderEmail(content);
  try {
    const r = await transport.send(msg);
    await prisma.emailDelivery.update({ where: { id }, data: { status: "SENT", sentAt: new Date(), providerId: r.id, error: null } });
    return "sent" as const;
  } catch (err) {
    const permanent = err instanceof PermanentEmailError;
    const last = permanent || d.attempts >= MAX_EMAIL_ATTEMPTS;
    const message = (err as Error).message?.slice(0, 500) ?? String(err);
    await prisma.emailDelivery.update({
      where: { id },
      data: last ? { status: "FAILED", error: message } : { status: "QUEUED", error: message, nextAttemptAt: new Date(Date.now() + backoffMs(d.attempts)) },
    });
    logger.warn({ err, deliveryId: id, type: d.type, attempt: d.attempts, final: last, driver: transport.name }, last ? "Email failed" : "Email failed, will retry");
    return "failed" as const;
  }
}

/** Sends due QUEUED emails. Safe to run from many processes at once. Returns counts for logs and tests. */
export async function sendQueuedEmails(maxBatches = 20) {
  const out = { sent: 0, failed: 0, skipped: 0 };
  if (!emailEnabled()) return out;
  // A process that died mid-send leaves SENDING rows: put them back (the provider may or may not have sent it;
  // one rare duplicate beats a lost rent receipt).
  await prisma.emailDelivery.updateMany({ where: { status: "SENDING", updatedAt: { lt: new Date(Date.now() - STALE_SENDING_MS) } }, data: { status: "QUEUED" } });
  for (let i = 0; i < maxBatches; i++) {
    // UPDATE ... RETURNING comes back in no set order, so sort the claimed rows again: emails go out
    // in the order they were queued (e.g. "payment confirmed" before a later "payment rejected").
    const claimed = await prisma.$queryRaw<{ id: string }[]>`
      WITH claimed AS (
        UPDATE email_deliveries SET status = 'SENDING', attempts = attempts + 1, "updatedAt" = now()
        WHERE id IN (
          SELECT id FROM email_deliveries
          WHERE status = 'QUEUED' AND "nextAttemptAt" <= now()
          ORDER BY "nextAttemptAt", "createdAt", id
          LIMIT ${BATCH}
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id, "nextAttemptAt", "createdAt"
      )
      SELECT id FROM claimed ORDER BY "nextAttemptAt", "createdAt", id`;
    for (const { id } of claimed) {
      const r = await deliver(id);
      if (r === "sent") out.sent++;
      else if (r === "failed") out.failed++;
      else if (r === "skipped") out.skipped++;
      else if (r === "paused") return out;
    }
    if (claimed.length < BATCH) break;
  }
  return out;
}

// ---------- In-process sending ----------
let running: Promise<unknown> | null = null;
let again = false;
let timer: NodeJS.Timeout | null = null;

function runOnce() {
  if (running) {
    again = true;
    return running;
  }
  running = sendQueuedEmails()
    .then((r) => {
      if (r.sent || r.failed) logger.info(r, "Emails sent");
    })
    .catch((err) => logger.error({ err }, "Email sending failed"))
    .finally(() => {
      running = null;
      if (again) {
        again = false;
        void runOnce();
      }
    });
  return running;
}

/** Send soon (after the caller's transaction has had time to commit). Tests send explicitly instead. */
export function kickEmails() {
  if (config.NODE_ENV === "test" || !emailEnabled() || timer) return;
  timer = setTimeout(() => {
    timer = null;
    void runOnce();
  }, 1_000);
  timer.unref();
}

/** Periodic sender for the API and the worker. Returns a stop function. */
export function startEmailSender(everySeconds: number) {
  if (!everySeconds || !emailEnabled()) return () => undefined;
  void runOnce();
  const t = setInterval(() => void runOnce(), everySeconds * 1_000);
  t.unref();
  return () => clearInterval(t);
}
