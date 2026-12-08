/**
 * In-app notifications (the bell in the tenant and owner apps). Email, SMS and WhatsApp delivery come later
 * (see docs/PHASES.md "Cross-cutting: notifications"); callers won't change when they do.
 */
import type { Prisma } from "../generated/prisma/client";
import { logger } from "./logger";
import { prisma } from "./prisma";

type Tx = Prisma.TransactionClient | typeof prisma;

export interface NotifyInput {
  userId: string;
  type: string;
  title: string;
  body?: string;
  /** Path inside the recipient's app, e.g. /maintenance/abc. */
  link?: string;
}

/** Never throws: a failed notification must not undo the change it reports. */
export async function notify(input: NotifyInput | NotifyInput[], tx: Tx = prisma) {
  const list = Array.isArray(input) ? input : [input];
  if (!list.length) return;
  try {
    await tx.notification.createMany({
      data: list.map((n) => ({ userId: n.userId, type: n.type, title: n.title.slice(0, 200), body: (n.body ?? "").slice(0, 1000), link: n.link ?? null })),
    });
  } catch (err) {
    if (tx !== prisma) throw err; // inside a transaction the caller decides
    logger.warn({ err, types: list.map((n) => n.type) }, "Notification not saved");
  }
}
