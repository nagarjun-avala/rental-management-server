/**
 * Notifications: in-app (the bell in the tenant and owner apps) and email. Each notification is saved, and if
 * email is set up and the user hasn't turned that category off, an email is queued in the same transaction
 * (lib/email-outbox.ts sends it). Phones signed in to the mobile apps get a push too (lib/push.ts). SMS/WhatsApp can
 * plug in the same way later; callers won't change.
 */
import type { Prisma } from "../generated/prisma/client";
import { kickEmails, queueEmails } from "./email-outbox";
import { logger } from "./logger";
import { kickPush } from "./push";
import { prisma } from "./prisma";

type Tx = Prisma.TransactionClient | typeof prisma;

export interface NotifyInput {
  userId: string;
  /** "<area>.<event>", e.g. ticket.raised. The area picks the email category (contracts/notifications.ts). */
  type: string;
  title: string;
  body?: string;
  /** Path inside the recipient's app, e.g. /maintenance/abc. */
  link?: string;
}

async function save(tx: Tx, list: NotifyInput[]) {
  const rows = await tx.notification.createManyAndReturn({
    data: list.map((n) => ({ userId: n.userId, type: n.type, title: n.title.slice(0, 200), body: (n.body ?? "").slice(0, 1000), link: n.link ?? null })),
    select: { id: true, userId: true, type: true },
  });
  return { queued: await queueEmails(tx, rows), ids: rows.map((r) => r.id) };
}

/** Never throws outside a transaction: a failed notification must not undo the change it reports. */
export async function notify(input: NotifyInput | NotifyInput[], tx: Tx = prisma) {
  const list = Array.isArray(input) ? input : [input];
  if (!list.length) return;
  try {
    const { queued, ids } = tx === prisma ? await prisma.$transaction((t) => save(t, list)) : await save(tx, list);
    if (queued) kickEmails();
    kickPush(ids);
  } catch (err) {
    if (tx !== prisma) throw err; // inside a transaction the caller decides
    logger.warn({ err, types: list.map((n) => n.type) }, "Notification not saved");
  }
}
