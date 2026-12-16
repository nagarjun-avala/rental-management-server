/**
 * Rate limits (OWASP API4). Counters live in Redis when REDIS_URL is set, so they are shared by every instance and
 * survive Render's free-plan sleep; otherwise in this process's memory (development). If Redis is down, requests
 * pass (fail open, like lib/cache.ts) rather than locking everyone out. Limits are off in tests (NODE_ENV=test) unless
 * a test builds its own limiter.
 */
import type { Request } from "express";
import rateLimit, { type IncrementResponse, type Options, type Store } from "express-rate-limit";
import Redis from "ioredis";
import { config } from "../config";
import { logger } from "./logger";

const log = logger.child({ component: "rate-limit" });

let client: Redis | null | undefined;
function redis(): Redis | null {
  if (client !== undefined) return client;
  const url = process.env.REDIS_URL?.trim();
  if (!url || config.NODE_ENV === "test") return (client = null);
  client = new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 0, commandTimeout: 250, connectTimeout: 2000, retryStrategy: (n) => Math.min(n * 500, 30_000) });
  let healthy = true;
  client.on("error", (err) => {
    if (healthy) log.warn({ err }, "Redis unavailable for rate limits; requests pass until it is back");
    healthy = false;
  });
  client.on("ready", () => {
    healthy = true;
  });
  return client;
}

/** Fixed-window counter in Redis: SET NX with the window's expiry, then INCR. Works on Redis 6+ and Valkey. */
export class RedisWindowStore implements Store {
  localKeys = false;
  private windowMs = 60_000;
  constructor(
    private readonly client: Redis,
    readonly prefix: string,
  ) {}
  init(options: Options) {
    this.windowMs = options.windowMs;
  }
  async increment(key: string): Promise<IncrementResponse> {
    const k = this.prefix + key;
    const res = await this.client.multi().set(k, 0, "PX", this.windowMs, "NX").incr(k).pttl(k).exec();
    if (!res) throw new Error("Rate limit transaction failed");
    const totalHits = Number(res[1]?.[1] ?? 0);
    const ttl = Number(res[2]?.[1] ?? this.windowMs);
    return { totalHits, resetTime: new Date(Date.now() + (ttl > 0 ? ttl : this.windowMs)) };
  }
  async decrement(key: string) {
    await this.client.decr(this.prefix + key);
  }
  async resetKey(key: string) {
    await this.client.del(this.prefix + key);
  }
}

export interface LimiterOptions {
  windowMs: number;
  limit: number;
  message?: string;
  keyGenerator?: (req: Request) => string;
  skipSuccessfulRequests?: boolean;
  skip?: (req: Request) => boolean;
  /** Tests that check a limit set this; otherwise limits are off under NODE_ENV=test. */
  enforceInTests?: boolean;
}

/** One named limiter. `name` keeps its counters apart from other limiters' in Redis. */
export function limiter(name: string, o: LimiterOptions) {
  const r = redis();
  return rateLimit({
    windowMs: o.windowMs,
    limit: config.NODE_ENV === "test" && !o.enforceInTests ? 1_000_000 : o.limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    passOnStoreError: true,
    skipSuccessfulRequests: o.skipSuccessfulRequests ?? false,
    ...(o.skip ? { skip: o.skip } : {}),
    ...(o.keyGenerator ? { keyGenerator: o.keyGenerator } : {}),
    ...(r ? { store: new RedisWindowStore(r, `hl:rl:${name}:`) } : {}),
    message: { error: { code: "RATE_LIMITED", message: o.message ?? "Too many requests. Try again in a few minutes." } },
  });
}

const MIN = 60_000;

/** Every request, per IP. Generous: it only stops floods (several users behind one network share an IP). */
export const globalLimiter = limiter("global", {
  windowMs: MIN,
  limit: 600,
  skip: (req) => req.path === "/health" || req.path.startsWith("/webhooks/"),
});

/** Session refresh, per IP. */
export const refreshLimiter = limiter("refresh", { windowMs: 15 * MIN, limit: 300 });

/** Presigned upload URLs, per signed-in user. Use after requireAuth. */
export const uploadLimiter = limiter("upload", {
  windowMs: 60 * MIN,
  limit: 200,
  message: "Too many uploads in an hour. Try again later.",
  keyGenerator: (req) => `u:${req.auth?.sub ?? req.admin?.id ?? "anon"}`,
});

const emailKey = (req: Request) => String((req.body as { email?: unknown } | undefined)?.email ?? "").trim().toLowerCase().slice(0, 254);

/**
 * Failed sign-ins per account, from any IP (stops password spraying that rotates IPs). Successful sign-ins don't count.
 * Must come after express.json so the email is readable.
 */
export const loginAccountLimiter = limiter("login-account", {
  windowMs: 15 * MIN,
  limit: 10,
  skipSuccessfulRequests: true,
  message: "Too many wrong passwords for this account. Try again in 15 minutes, or reset your password.",
  keyGenerator: (req) => `${req.header("x-homeledger-app") ?? "?"}:${emailKey(req)}`,
});

/** New accounts per IP (limits probing which emails already have an account). */
export const signupLimiter = limiter("signup", { windowMs: 60 * MIN, limit: 10, message: "Too many sign-ups from this network. Try again in an hour." });

/** New draft leases per owner (each one tells the owner whether a tenant email has an account). Use after requireAuth. */
export const leaseCreateLimiter = limiter("lease-create", {
  windowMs: 60 * MIN,
  limit: 30,
  message: "Too many new leases in an hour. Try again later.",
  keyGenerator: (req) => `u:${req.auth?.sub ?? "anon"}`,
});
