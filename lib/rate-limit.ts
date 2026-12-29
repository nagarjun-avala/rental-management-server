/**
 * Rate limits (OWASP API4). Counters live in Redis when REDIS_URL is set, so they are shared by every instance and
 * survive Render's free-plan sleep; otherwise in this process's memory (development). Limits are off in tests
 * (NODE_ENV=test) unless a test builds its own limiter.
 *
 * While Redis is not usable (still connecting after a cold start, unreachable, wrong URL, a command timing out), each
 * limiter counts in this process's memory instead, so limits stay on. That is logged once when it starts and once when
 * Redis is back, never per request. Commands are never sent to a client that is not "ready": with enableOfflineQueue
 * off, ioredis rejects them at once ("Stream isn't writeable"), which used to make every request skip the limit.
 */
import type { Request } from "express";
import rateLimit, { type IncrementResponse, MemoryStore, type Options, type Store } from "express-rate-limit";
import Redis from "ioredis";
import { config } from "../config";
import { logger } from "./logger";

const log = logger.child({ component: "rate-limit" });

/** Where REDIS_URL points, without the password, for log lines. */
export function describeRedisUrl(url: string) {
  try {
    const u = new URL(url);
    return { host: u.hostname, port: Number(u.port || 6379), tls: u.protocol === "rediss:" };
  } catch {
    return { host: "(unparseable REDIS_URL)", port: 0, tls: false };
  }
}

/** Shared health flag for every limiter on one client, so an outage is logged once, not once per limiter. */
class RedisHealth {
  usingFallback = false;
  constructor(private readonly target: ReturnType<typeof describeRedisUrl>) {}
  fallback(reason: string, err?: unknown) {
    if (this.usingFallback) return;
    this.usingFallback = true;
    log.warn({ err, redis: this.target, reason }, "Redis not usable for rate limits; counting in this process's memory until it is back");
  }
  recovered() {
    if (!this.usingFallback) return;
    this.usingFallback = false;
    log.info({ redis: this.target }, "Redis is back; rate limits are shared again");
  }
}

let client: Redis | null | undefined;
let health: RedisHealth | null = null;
function redis(): Redis | null {
  if (client !== undefined) return client;
  const url = process.env.REDIS_URL?.trim();
  if (!url || config.NODE_ENV === "test") return (client = null);
  const target = describeRedisUrl(url);
  if (config.NODE_ENV === "production" && ["localhost", "127.0.0.1", "::1"].includes(target.host)) {
    log.warn({ redis: target }, "REDIS_URL points at localhost in production; set it to your Redis service's URL");
  }
  health = new RedisHealth(target);
  // rediss:// turns TLS on in ioredis. No offline queue: we check "ready" ourselves and fall back to memory.
  client = new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 0, commandTimeout: 250, connectTimeout: 5000, retryStrategy: (n) => Math.min(n * 500, 30_000) });
  const h = health;
  client.on("error", (err) => h.fallback("connection error", err));
  let connectedOnce = false;
  client.on("ready", () => {
    h.recovered();
    if (!connectedOnce) log.info({ redis: target }, "Redis connected for rate limits");
    connectedOnce = true;
  });
  return client;
}

/**
 * Close the rate limiters' Redis connection. Scripts that import route modules (the dev seed) open it as a side
 * effect of creating the limiters, and an open connection keeps Node running after the script is done.
 */
export async function closeRateLimitRedis() {
  const c = client;
  client = undefined;
  health = null;
  if (!c) return;
  await c.quit().catch(() => c.disconnect());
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

/**
 * Redis counters while the client is ready, this process's memory otherwise (see the note at the top). Decrements
 * (skipSuccessfulRequests) go to whichever side is in use at that moment; right after a switch that can be off by one.
 */
export class FallbackStore implements Store {
  localKeys = false;
  private readonly memory = new MemoryStore();
  constructor(
    private readonly client: Redis,
    private readonly redisStore: RedisWindowStore,
    private readonly health: { fallback(reason: string, err?: unknown): void; recovered(): void },
  ) {}
  get prefix() {
    return this.redisStore.prefix;
  }
  init(options: Options) {
    this.redisStore.init(options);
    this.memory.init(options);
  }
  private ready() {
    return this.client.status === "ready";
  }
  async increment(key: string): Promise<IncrementResponse> {
    if (this.ready()) {
      try {
        const res = await this.redisStore.increment(key);
        this.health.recovered();
        return res;
      } catch (err) {
        this.health.fallback("command failed", err);
      }
    } else if (!["wait", "connecting", "connect"].includes(this.client.status)) {
      // Still on the first connect (just after a cold start) is normal and not logged; if it fails, "error" logs it.
      this.health.fallback(`client ${this.client.status}`);
    }
    return this.memory.increment(key);
  }
  async decrement(key: string) {
    if (!this.ready()) return this.memory.decrement(key);
    try {
      await this.redisStore.decrement(key);
    } catch {
      // A missed decrement only means one extra counted request until the window ends.
    }
  }
  async resetKey(key: string) {
    await this.memory.resetKey(key);
    if (this.ready()) await this.redisStore.resetKey(key).catch(() => undefined);
  }
  shutdown() {
    this.memory.shutdown();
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
    passOnStoreError: true, // FallbackStore does not throw; this only guards against a bug in it.
    skipSuccessfulRequests: o.skipSuccessfulRequests ?? false,
    ...(o.skip ? { skip: o.skip } : {}),
    ...(o.keyGenerator ? { keyGenerator: o.keyGenerator } : {}),
    ...(r && health ? { store: new FallbackStore(r, new RedisWindowStore(r, `hl:rl:${name}:`), health) } : {}),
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

/** Invite links are public, so cap how fast one address can try them. */
export const inviteClaimLimiter = limiter("invite-link", { windowMs: 15 * MIN, limit: 60, message: "Too many tries. Try again in a few minutes." });

/** New draft leases per owner (each one tells the owner whether a tenant email has an account). Use after requireAuth. */
export const leaseCreateLimiter = limiter("lease-create", {
  windowMs: 60 * MIN,
  limit: 30,
  message: "Too many new leases in an hour. Try again later.",
  keyGenerator: (req) => `u:${req.auth?.sub ?? "anon"}`,
});
