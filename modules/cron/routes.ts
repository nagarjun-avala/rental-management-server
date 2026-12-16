/**
 * POST /cron/:task runs one scheduled task (jobs/tasks.ts) in this API process, for hosts with no background worker
 * (Render's free plan). A scheduler calls it, e.g. .github/workflows/scheduled-jobs.yml:
 *
 *   curl -X POST -H "Authorization: Bearer $CRON_SECRET" https://api.example.com/cron/daily-billing
 *
 * - Off (404, as if it didn't exist) unless CRON_SECRET is set.
 * - The secret is compared in constant time; a wrong or missing one gets 401. Rate limited per IP.
 * - One run of each task at a time in this process (409 if it is still running); the tasks are idempotent anyway,
 *   so a double, late or missed-then-repeated run does no harm.
 * - Runs inside the request and answers with the task's counts, so the scheduler sees failures (500).
 *
 * Once a real worker runs (npm run worker:start, or a scheduled task on AWS), unset CRON_SECRET and remove the workflow.
 */
import crypto from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { config } from "../../config";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { limiter } from "../../lib/rate-limit";
import { isTaskName, runTask, TASK_NAMES, type TaskName } from "../../jobs/tasks";

export const cronRouter = Router();

const digest = (s: string) => crypto.createHash("sha256").update(s).digest();

/** Constant-time check of "Authorization: Bearer <secret>" (hashing first makes both sides the same length). */
export function cronSecretMatches(header: string | undefined, secret: string | undefined): boolean {
  if (!secret) return false;
  const m = /^Bearer (.+)$/.exec(header ?? "");
  const given = m?.[1] ?? "";
  return crypto.timingSafeEqual(digest(given), digest(secret)) && given.length > 0;
}

const cronLimiter = limiter("cron", {
  windowMs: 15 * 60_000,
  limit: 30,
  message: "Too many scheduled job calls. Try again later.",
});

/** 404 while CRON_SECRET is unset, before the limiter, so the endpoint looks absent. */
function cronEnabled(_req: Request, _res: Response, next: NextFunction) {
  next(config.CRON_SECRET ? undefined : notFound("Route"));
}

function requireCronSecret(req: Request, _res: Response, next: NextFunction) {
  if (!cronSecretMatches(req.get("authorization"), config.CRON_SECRET)) {
    req.log.warn({ ip: req.ip }, "Cron call with a wrong or missing secret");
    return next(new HttpError(401, "UNAUTHORIZED", "Invalid cron secret"));
  }
  next();
}

const running = new Set<TaskName>();

/** For tests. */
export const runningCronTasks = () => [...running];

cronRouter.post("/:task", cronEnabled, cronLimiter, requireCronSecret, async (req, res) => {
  const task = String(req.params.task);
  if (!isTaskName(task)) throw notFound(`Task "${task}" (known: ${TASK_NAMES.join(", ")})`);
  if (running.has(task)) throw conflict(`${task} is already running`);
  running.add(task);
  const log = req.log.child({ cronTask: task });
  const started = Date.now();
  log.info(`${task} started (cron)`);
  try {
    const result = await runTask(task);
    const durationMs = Date.now() - started;
    log.info({ result, durationMs }, `${task} finished (cron)`);
    res.json({ task, result, durationMs });
  } catch (err) {
    log.error({ err, durationMs: Date.now() - started }, `${task} failed (cron)`);
    throw err;
  } finally {
    running.delete(task);
  }
});
