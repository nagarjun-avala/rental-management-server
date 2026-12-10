/**
 * Background worker: `npm run worker`. Runs the daily billing job (end finished leases, Phase 3 maintenance,
 * issue invoices, accrue late fees, expire abandoned checkouts) on BILLING_CRON in India time, and the
 * ticket response-time check (SLA_CRON, every 15 minutes), the nightly HomeTrust refresh (SCORE_CRON, 02:00), the Phase 5
 * trust job (TRUST_CRON: reveal sealed reviews, expire KYC documents) and scheduled admin reports (REPORT_CRON, hourly). Run one or more copies; BullMQ makes sure
 * each scheduled run is processed once. It also sends queued notification emails every minute (lib/email-outbox.ts).
 */
import { Worker } from "bullmq";
import { config } from "./config";
import { BILLING_QUEUE, DAILY_JOB, REPORT_JOB, SCORE_JOB, SLA_JOB, TRUST_JOB, billingQueue, redisConnection } from "./jobs/queue";
import { startEmailSender } from "./lib/email-outbox";
import { logger } from "./lib/logger";
import { prisma } from "./lib/prisma";
import { runBilling } from "./modules/billing/service";
import { runTicketSla } from "./modules/maintenance/jobs";
import { runScoreRefreshAll } from "./modules/scores/jobs";
import { expireDocuments } from "./modules/kyc/service";
import { runDueSchedules } from "./modules/reports/admin-reports";
import { revealDueReviews } from "./modules/reviews/routes";

/** Phase 5 daily trust job. */
async function runTrustDaily() {
  const revealed = await revealDueReviews();
  const expired = await expireDocuments();
  return { revealed, expired };
}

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
  await billingQueue().upsertJobScheduler(
    TRUST_JOB,
    { pattern: config.TRUST_CRON, tz: "Asia/Kolkata" },
    { name: TRUST_JOB, opts: { removeOnComplete: 50, removeOnFail: 200, attempts: 2, backoff: { type: "exponential", delay: 5 * 60_000 } } },
  );
  await billingQueue().upsertJobScheduler(
    REPORT_JOB,
    { pattern: config.REPORT_CRON, tz: "Asia/Kolkata" },
    { name: REPORT_JOB, opts: { removeOnComplete: 50, removeOnFail: 200, attempts: 1 } },
  );
  const worker = new Worker(
    BILLING_QUEUE,
    async (job) => {
      const log = logger.child({ queue: BILLING_QUEUE, job: job.name, jobId: job.id, attempt: job.attemptsMade + 1 });
      const started = Date.now();
      log.info(`${job.name} started`);
      const result =
        job.name === SLA_JOB ? await runTicketSla()
        : job.name === SCORE_JOB ? await runScoreRefreshAll()
        : job.name === TRUST_JOB ? await runTrustDaily()
        : job.name === REPORT_JOB ? await runDueSchedules()
        : await runBilling();
      log.info({ result, durationMs: Date.now() - started }, `${job.name} finished`);
      return result;
    },
    { connection: redisConnection(), concurrency: 1 },
  );
  worker.on("failed", (job, err) =>
    logger.error({ err, queue: BILLING_QUEUE, job: job?.name, jobId: job?.id, attempts: job?.attemptsMade }, "Billing job failed"),
  );
  worker.on("error", (err) => logger.error({ err, queue: BILLING_QUEUE }, "Worker error"));
  // Queued notification emails (rent reminders from the billing run, retries). The API sends them too.
  const stopEmails = startEmailSender(60);
  logger.info(
    { emailDriver: config.emailDriver, cron: config.BILLING_CRON, slaCron: config.SLA_CRON, scoreCron: config.SCORE_CRON, trustCron: config.TRUST_CRON, reportCron: config.REPORT_CRON, tz: "Asia/Kolkata" },
    `HomeLedger worker: billing "${config.BILLING_CRON}", ticket SLA "${config.SLA_CRON}", HomeTrust "${config.SCORE_CRON}", trust "${config.TRUST_CRON}", reports "${config.REPORT_CRON}" Asia/Kolkata`,
  );

  const stop = async (signal: NodeJS.Signals) => {
    logger.info({ signal }, "Worker shutting down");
    stopEmails();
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
