/**
 * Background worker: `npm run worker`. Runs the daily billing job (end finished leases, Phase 3 maintenance,
 * issue invoices, accrue late fees, expire abandoned checkouts) on BILLING_CRON in India time, and the
 * ticket response-time check (SLA_CRON, every 15 minutes) and the nightly HomeTrust refresh (SCORE_CRON, 02:00). Run one or more copies; BullMQ makes sure
 * each scheduled run is processed once.
 */
import { Worker } from "bullmq";
import { config } from "./config";
import { BILLING_QUEUE, DAILY_JOB, SCORE_JOB, SLA_JOB, billingQueue, redisConnection } from "./jobs/queue";
import { logger } from "./lib/logger";
import { prisma } from "./lib/prisma";
import { runBilling } from "./modules/billing/service";
import { runTicketSla } from "./modules/maintenance/jobs";
import { runScoreRefreshAll } from "./modules/scores/jobs";

async function main() {
  await billingQueue().upsertJobScheduler(
    DAILY_JOB,
    { pattern: config.BILLING_CRON, tz: "Asia/Kolkata" },
    { name: DAILY_JOB, opts: { removeOnComplete: 100, removeOnFail: 500, attempts: 3, backoff: { type: "exponential", delay: 60_000 } } },
  );
  await billingQueue().upsertJobScheduler(
    SLA_JOB,
    { pattern: config.SLA_CRON, tz: "Asia/Kolkata" },
    { name: SLA_JOB, opts: { removeOnComplete: 100, removeOnFail: 500, attempts: 2, backoff: { type: "exponential", delay: 30_000 } } },
  );
  await billingQueue().upsertJobScheduler(
    SCORE_JOB,
    { pattern: config.SCORE_CRON, tz: "Asia/Kolkata" },
    { name: SCORE_JOB, opts: { removeOnComplete: 50, removeOnFail: 200, attempts: 2, backoff: { type: "exponential", delay: 5 * 60_000 } } },
  );
  const worker = new Worker(
    BILLING_QUEUE,
    async (job) => {
      const log = logger.child({ queue: BILLING_QUEUE, job: job.name, jobId: job.id, attempt: job.attemptsMade + 1 });
      const started = Date.now();
      log.info(`${job.name} started`);
      const result = job.name === SLA_JOB ? await runTicketSla() : job.name === SCORE_JOB ? await runScoreRefreshAll() : await runBilling();
      log.info({ result, durationMs: Date.now() - started }, `${job.name} finished`);
      return result;
    },
    { connection: redisConnection(), concurrency: 1 },
  );
  worker.on("failed", (job, err) =>
    logger.error({ err, queue: BILLING_QUEUE, job: job?.name, jobId: job?.id, attempts: job?.attemptsMade }, "Billing job failed"),
  );
  worker.on("error", (err) => logger.error({ err, queue: BILLING_QUEUE }, "Worker error"));
  logger.info(
    { cron: config.BILLING_CRON, slaCron: config.SLA_CRON, scoreCron: config.SCORE_CRON, tz: "Asia/Kolkata" },
    `HomeLedger worker: billing "${config.BILLING_CRON}", ticket SLA "${config.SLA_CRON}", HomeTrust "${config.SCORE_CRON}" Asia/Kolkata`,
  );

  const stop = async (signal: NodeJS.Signals) => {
    logger.info({ signal }, "Worker shutting down");
    await worker.close();
    await billingQueue().close();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((err) => {
  logger.fatal({ err }, "Worker failed to start");
  process.exit(1);
});
