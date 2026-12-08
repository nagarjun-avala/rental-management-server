/**
 * Phase 4 background work. runScoreRefreshAll is the nightly "score-nightly" job (SCORE_CRON, 02:00 India time)
 * and the one-off backfill (`npm run scores:backfill`): for every active owner and tenant, derive any new events
 * (time-based ones too, like rent unpaid 30 days or a deposit refund 15 days late), then recompute, so decay
 * moves scores even when nothing new happened. A snapshot is saved only when a score changes.
 */
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { syncUserEvents } from "./events";
import { backfillHistory, refreshUser } from "./service";

export async function runScoreRefreshAll(now = new Date(), opts: { history?: boolean } = {}) {
  let users = 0;
  let events = 0;
  let failed = 0;
  let cursor: string | undefined;
  for (;;) {
    const batch = await prisma.user.findMany({
      where: { isActive: true },
      select: { id: true },
      orderBy: { id: "asc" },
      take: 200,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    if (!batch.length) break;
    for (const u of batch) {
      try {
        if (opts.history) {
          const user = await prisma.user.findUniqueOrThrow({ where: { id: u.id }, select: { role: true } });
          events += await syncUserEvents(u.id, user.role, now);
          await backfillHistory(u.id, now);
        }
        const r = await refreshUser(u.id, now);
        events += r?.added ?? 0;
        users++;
      } catch (err) {
        failed++;
        logger.warn({ err, userId: u.id }, "Score refresh failed");
      }
    }
    cursor = batch[batch.length - 1]!.id;
  }
  return { users, newEvents: events, failed };
}
