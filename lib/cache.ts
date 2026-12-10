/**
 * Read cache for hot, public or rarely changing data. Never the source of truth: every caller passes a loader
 * that reads the database, and the cache only saves repeating it for a short while.
 *
 *  - Drivers (CACHE_DRIVER): "redis" (shared by every API instance and the worker), "memory" (this process only)
 *    or "none". "auto" (the default) picks redis when REDIS_URL is set, else memory, and none under NODE_ENV=test.
 *  - Optional by design: if Redis is down, slow or misconfigured, the request reads the database instead. A cache
 *    problem never fails a request; it is logged once (warn) and again when Redis comes back.
 *  - Invalidation: single keys with invalidate(), and whole groups (all search pages, all listing details) with a
 *    namespace generation: keys carry the namespace's current generation, so bumping it orphans every old entry
 *    (they expire on their TTL).
 *  - Hits and misses are logged at debug level.
 *
 * Do not cache money, ledger, invoice or payment reads, or anything whose content depends on who is asking.
 */
import { createHash } from "node:crypto";
import Redis from "ioredis";
import { config } from "../config";
import { logger } from "./logger";
import { jsonReplacer } from "./serialize";

export interface CacheStore {
  readonly name: "memory" | "redis";
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(keys: string[]): Promise<void>;
  incr(key: string): Promise<number>;
  close?(): Promise<void>;
}

const PREFIX = "hl:cache:";
const log = logger.child({ component: "cache" });

// ---------- Memory store ----------
export class MemoryStore implements CacheStore {
  readonly name = "memory" as const;
  private map = new Map<string, { value: string; expires: number }>();
  /** Namespace generations live apart from entries so evicting old entries never resets one. */
  private counters = new Map<string, number>();
  constructor(private maxEntries = 5000) {}

  async get(key: string) {
    const c = this.counters.get(key);
    if (c != null) return String(c);
    const e = this.map.get(key);
    if (!e) return null;
    if (e.expires <= Date.now()) {
      this.map.delete(key);
      return null;
    }
    return e.value;
  }
  async set(key: string, value: string, ttlSeconds: number) {
    this.map.delete(key);
    // Oldest-inserted first out once full (Map keeps insertion order).
    while (this.map.size >= this.maxEntries) this.map.delete(this.map.keys().next().value!);
    this.map.set(key, { value, expires: Date.now() + ttlSeconds * 1000 });
  }
  async del(keys: string[]) {
    for (const k of keys) this.map.delete(k);
  }
  async incr(key: string) {
    const n = (this.counters.get(key) ?? 0) + 1;
    this.counters.set(key, n);
    return n;
  }
  get size() {
    return this.map.size;
  }
}

// ---------- Redis store ----------
export class RedisStore implements CacheStore {
  readonly name = "redis" as const;
  private client: Redis;
  private healthy = true;

  constructor(url: string, opts: { commandTimeoutMs?: number } = {}) {
    this.client = new Redis(url, {
      // Fail fast instead of queueing while disconnected: the caller falls back to the database.
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      commandTimeout: opts.commandTimeoutMs ?? 250,
      connectTimeout: 2000,
      retryStrategy: (times) => Math.min(times * 500, 30_000),
      lazyConnect: false,
    });
    this.client.on("error", (err) => this.down(err));
    this.client.on("ready", () => {
      if (!this.healthy) log.info("Redis cache is back");
      this.healthy = true;
    });
  }

  /** Logs once per outage, not per request. */
  down(err: unknown) {
    if (this.healthy) log.warn({ err }, "Redis cache unavailable; reading from the database until it is back");
    this.healthy = false;
  }

  private async run<T>(fn: () => Promise<T>): Promise<T> {
    // Not connected (still starting, or reconnecting): skip quietly; connection errors are logged by the "error" event.
    if (this.client.status !== "ready") throw new Error("Redis cache not connected");
    try {
      return await fn();
    } catch (err) {
      this.down(err);
      throw err;
    }
  }
  get(key: string) {
    return this.run(() => this.client.get(PREFIX + key));
  }
  async set(key: string, value: string, ttlSeconds: number) {
    await this.run(() => this.client.set(PREFIX + key, value, "EX", ttlSeconds));
  }
  async del(keys: string[]) {
    if (keys.length) await this.run(() => this.client.del(...keys.map((k) => PREFIX + k)));
  }
  incr(key: string) {
    return this.run(() => this.client.incr(PREFIX + key));
  }
  async close() {
    this.client.disconnect();
  }
}

// ---------- Active store ----------
export type CacheDriver = "auto" | "redis" | "memory" | "none";

export function resolveDriver(driver: CacheDriver, env: { nodeEnv: string; redisUrl?: string }): Exclude<CacheDriver, "auto"> {
  if (driver !== "auto") return driver;
  if (env.nodeEnv === "test") return "none";
  return env.redisUrl ? "redis" : "memory";
}

function storeFor(driver: Exclude<CacheDriver, "auto">, redisUrl: string): CacheStore | null {
  if (driver === "memory") return new MemoryStore();
  if (driver === "redis") return new RedisStore(redisUrl);
  return null;
}

let store: CacheStore | null | undefined;

function active(): CacheStore | null {
  if (store === undefined) {
    const driver = resolveDriver(config.CACHE_DRIVER, { nodeEnv: config.NODE_ENV, redisUrl: process.env.REDIS_URL?.trim() || undefined });
    store = storeFor(driver, config.REDIS_URL);
    log.info({ driver }, "Read cache configured");
  }
  return store;
}

/** Swap the store (tests, or a driver switch). Pass null to turn caching off. */
export async function setCacheStore(next: CacheStore | null) {
  const prev = store;
  store = next;
  local = new MemoryStore(200);
  if (prev && prev !== next) await prev.close?.();
}

export const cacheEnabled = () => active() !== null;

// ---------- API ----------
/** Short, stable key part for an object of query parameters. */
export function keyOf(value: unknown) {
  return createHash("sha1").update(JSON.stringify(value, jsonReplacer) ?? "").digest("base64url").slice(0, 22);
}

/** Current generation of a namespace ("0" before its first invalidation). */
async function generation(s: CacheStore, ns: string) {
  return (await s.get(`gen:${ns}`)) ?? "0";
}

export type CacheResult<T> = { value: T; hit: boolean };

/**
 * Returns the cached value for key, or runs load(), caches its result for ttlSeconds and returns it.
 * With ns, the key lives under that namespace (see invalidateNamespace). load() may return undefined to say
 * "do not cache this one". Values go through JSON (BigInt becomes a number, like res.json).
 */
export async function cached<T>(key: string, ttlSeconds: number, load: () => Promise<T>, ns?: string): Promise<CacheResult<T>> {
  const s = active();
  if (!s || ttlSeconds <= 0) return { value: await load(), hit: false };
  let full: string | null = null;
  try {
    full = ns ? `${ns}:${await generation(s, ns)}:${key}` : key;
    const raw = await s.get(full);
    if (raw != null) {
      log.debug({ key: full }, "cache hit");
      return { value: JSON.parse(raw) as T, hit: true };
    }
  } catch {
    // Store unavailable (already logged by the store): read the database and skip writing.
    return { value: await load(), hit: false };
  }
  log.debug({ key: full }, "cache miss");
  const value = await load();
  if (value !== undefined) {
    try {
      await s.set(full, JSON.stringify(value, jsonReplacer), ttlSeconds);
    } catch {
      // Not cached this time; the response is still correct.
    }
  }
  return { value, hit: false };
}

/** Drop single keys (outside any namespace). Never throws. */
export async function invalidate(...keys: string[]) {
  const s = active();
  if (!s || !keys.length) return;
  try {
    await s.del(keys);
    log.debug({ keys }, "cache invalidated");
  } catch {
    // The entries expire on their own TTL.
  }
}

/** Invalidate every key under a namespace at once. Never throws. */
export async function invalidateNamespace(...namespaces: string[]) {
  const s = active();
  if (!s) return;
  for (const ns of namespaces) {
    try {
      await s.incr(`gen:${ns}`);
      log.debug({ ns }, "cache namespace invalidated");
    } catch {
      // Entries expire on their own TTL.
    }
  }
}

// ---------- Process-local memo ----------
/**
 * Tiny values that every request needs and that change rarely (platform settings): kept in this process's memory
 * whatever the driver, so reading them costs nothing. Off when caching is off. Each process forgets on its own
 * TTL; the process that made the change forgets at once (forgetLocal).
 */
let local = new MemoryStore(200);

export async function memoLocal<T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> {
  if (!cacheEnabled() || ttlSeconds <= 0) return load();
  const raw = await local.get(key);
  if (raw != null) {
    log.debug({ key }, "local cache hit");
    return JSON.parse(raw) as T;
  }
  log.debug({ key }, "local cache miss");
  const value = await load();
  await local.set(key, JSON.stringify(value, jsonReplacer), ttlSeconds);
  return value;
}

export async function forgetLocal(...keys: string[]) {
  await local.del(keys);
}
