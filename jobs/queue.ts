/**
 * BullMQ queue for scheduled billing. The API only enqueues (e.g. an admin's "run billing now");
 * `npm run worker` (src/worker.ts) processes jobs and owns the daily schedule.
 */
import { Queue } from "bullmq";
import { config } from "../config";

export const BILLING_QUEUE = "billing";
export const DAILY_JOB = "daily-billing";
/** Phase 3: ticket response-time checks, every 15 minutes. */
export const SLA_JOB = "ticket-sla";
/** Phase 4: nightly HomeTrust refresh. */
export const SCORE_JOB = "score-nightly";
/** Phase 5: daily reveal of sealed reviews whose window closed, and KYC document expiry. */
export const TRUST_JOB = "trust-daily";
/** Phase 5: run scheduled admin reports that are due. */
export const REPORT_JOB = "report-schedule";

export function redisConnection() {
  const u = new URL(config.REDIS_URL);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username || undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: u.pathname.length > 1 ? Number(u.pathname.slice(1)) : undefined,
    tls: u.protocol === "rediss:" ? {} : undefined,
    maxRetriesPerRequest: null,
  };
}

let queue: Queue | null = null;
export function billingQueue() {
  queue ??= new Queue(BILLING_QUEUE, { connection: redisConnection() });
  return queue;
}
