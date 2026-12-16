/**
 * The scheduled background tasks, by name. One place for "what each job does", shared by the BullMQ worker
 * (worker.ts, on its cron schedules) and the protected HTTP trigger (modules/cron/routes.ts, called by a scheduler
 * such as the GitHub Actions workflow while there is no worker process). Every task is idempotent: running one twice,
 * or late, does no harm (unique invoices, guarded late-fee and reminder claims, claimed report schedules).
 */
import { DAILY_JOB, REPORT_JOB, SCORE_JOB, SLA_JOB, TRUST_JOB } from "./queue";
import { sendQueuedEmails } from "../lib/email-outbox";
import { runBilling } from "../modules/billing/service";
import { expireDocuments } from "../modules/kyc/service";
import { runTicketSla } from "../modules/maintenance/jobs";
import { runDueSchedules } from "../modules/reports/admin-reports";
import { revealDueReviews } from "../modules/reviews/routes";
import { runScoreRefreshAll } from "../modules/scores/jobs";

/** Phase 5 daily trust job: reveal sealed reviews whose window closed, expire KYC documents. */
export async function runTrustDaily() {
  const revealed = await revealDueReviews();
  const expired = await expireDocuments();
  return { revealed, expired };
}

export const TASKS = {
  /** End finished leases, Phase 3 maintenance, issue invoices, late fees, stale checkouts, rent reminders. */
  [DAILY_JOB]: () => runBilling(),
  [SLA_JOB]: () => runTicketSla(),
  [SCORE_JOB]: () => runScoreRefreshAll(),
  [TRUST_JOB]: () => runTrustDaily(),
  [REPORT_JOB]: () => runDueSchedules(),
  /** Queued notification emails (the API also sends them every EMAIL_SWEEP_SECONDS; this is a backstop). */
  "send-emails": () => sendQueuedEmails(),
} as const satisfies Record<string, () => Promise<unknown>>;

export type TaskName = keyof typeof TASKS;
export const TASK_NAMES = Object.keys(TASKS) as TaskName[];
export const isTaskName = (s: string): s is TaskName => Object.hasOwn(TASKS, s);

export function runTask(name: TaskName): Promise<unknown> {
  return TASKS[name]();
}
