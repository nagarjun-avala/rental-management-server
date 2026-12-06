/**
 * Background worker: `npm run worker`. Runs the daily billing job (end finished leases, issue invoices,
 * accrue late fees, expire abandoned checkouts) on BILLING_CRON in India time. Run one or more copies;
 * BullMQ makes sure each scheduled run is processed once.
 */
import { Worker } from "bullmq";
import { config } from "./config";
import { BILLING_QUEUE, DAILY_JOB, billingQueue, redisConnection } from "./jobs/queue";
import { prisma } from "./lib/prisma";
import { runBilling } from "./modules/billing/service";

async function main() {
  await billingQueue().upsertJobScheduler(
    DAILY_JOB,
    { pattern: config.BILLING_CRON, tz: "Asia/Kolkata" },
    { name: DAILY_JOB, opts: { removeOnComplete: 100, removeOnFail: 500, attempts: 3, backoff: { type: "exponential", delay: 60_000 } } },
  );
  const worker = new Worker(
    BILLING_QUEUE,
    async (job) => {
      const result = await runBilling();
      console.log(`[billing] ${job.name}`, result);
      return result;
    },
    { connection: redisConnection(), concurrency: 1 },
  );
  worker.on("failed", (job, err) => console.error(`[billing] ${job?.name} failed:`, err));
  console.log(`HomeLedger worker: billing scheduled "${config.BILLING_CRON}" Asia/Kolkata`);

  const stop = async () => {
    await worker.close();
    await billingQueue().close();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
