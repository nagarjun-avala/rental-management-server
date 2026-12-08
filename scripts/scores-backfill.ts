/**
 * One-off HomeTrust backfill (run once when Phase 4 ships, safe to run again): `npm run scores:backfill`.
 * Replays existing invoices, leases, tickets, repair bills, disputes, deposits and takedowns into score_events
 * and computes everyone's score, replaying past month-ends so the 12-month chart has history. Events are unique per source, so a second run adds nothing.
 */
import { logger } from "../lib/logger";
import { prisma } from "../lib/prisma";
import { runScoreRefreshAll } from "../modules/scores/jobs";

runScoreRefreshAll(new Date(), { history: true })
  .then((result) => logger.info({ result }, "HomeTrust backfill finished"))
  .catch((err) => {
    logger.error({ err }, "HomeTrust backfill failed");
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
