import express from "express";
import request from "supertest";
import Redis from "ioredis";
import { afterAll, describe, expect, it, vi } from "vitest";
import rateLimit from "express-rate-limit";
import { describeRedisUrl, FallbackStore, limiter, RedisWindowStore } from "../lib/rate-limit";

const appWith = (mw: express.RequestHandler) => {
  const app = express();
  app.use(express.json());
  app.post("/login", mw, (req, res) => res.status(req.body.ok ? 200 : 401).end());
  return app;
};

describe("rate limits", () => {
  it("counts failed sign-ins per account, whatever the IP, and ignores successful ones", async () => {
    const perAccount = limiter("t-login", {
      windowMs: 60_000,
      limit: 3,
      skipSuccessfulRequests: true,
      enforceInTests: true,
      keyGenerator: (req) => String(req.body?.email ?? ""),
    });
    const app = appWith(perAccount);
    for (let i = 0; i < 5; i++) expect((await request(app).post("/login").send({ email: "a@x.com", ok: true })).status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await request(app).post("/login").send({ email: "a@x.com" })).status).toBe(401);
    expect((await request(app).post("/login").send({ email: "a@x.com" })).status).toBe(429);
    expect((await request(app).post("/login").send({ email: "b@x.com" })).status).toBe(401);
  });

  it("lets requests through when Redis is down (fails open)", async () => {
    const dead = new Redis("redis://127.0.0.1:1", { enableOfflineQueue: false, maxRetriesPerRequest: 0, lazyConnect: true, retryStrategy: () => null });
    dead.on("error", () => undefined);
    const app = appWith(rateLimit({ windowMs: 60_000, limit: 1, passOnStoreError: true, store: new RedisWindowStore(dead, "x:"), keyGenerator: () => "k" }));
    for (let i = 0; i < 3; i++) expect((await request(app).post("/login").send({ ok: true })).status).toBe(200);
    dead.disconnect();
  });

  it("keeps limiting in memory while Redis is not connected, without an error per request", async () => {
    const dead = new Redis("redis://127.0.0.1:1", { enableOfflineQueue: false, maxRetriesPerRequest: 0, lazyConnect: true, retryStrategy: () => null });
    dead.on("error", () => undefined);
    const health = { fallback: vi.fn(), recovered: vi.fn() };
    const storeErrors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const app = appWith(rateLimit({ windowMs: 60_000, limit: 2, store: new FallbackStore(dead, new RedisWindowStore(dead, "x:"), health), keyGenerator: () => "k" }));
    expect((await request(app).post("/login").send({ ok: true })).status).toBe(200);
    expect((await request(app).post("/login").send({ ok: true })).status).toBe(200);
    expect((await request(app).post("/login").send({ ok: true })).status).toBe(429);
    expect(storeErrors).not.toHaveBeenCalled();
    // Not connected yet (first connect) is quiet; a failed connect is logged once by the client's "error" event.
    expect(health.fallback).not.toHaveBeenCalled();
    storeErrors.mockRestore();
    dead.disconnect();
  });

  it("describes REDIS_URL without the password", () => {
    expect(describeRedisUrl("rediss://default:secret@red-abc.singapore-keyvalue.render.com:6379")).toEqual({ host: "red-abc.singapore-keyvalue.render.com", port: 6379, tls: true });
    expect(JSON.stringify(describeRedisUrl("redis://u:secret@h:1"))).not.toContain("secret");
  });

  const url = process.env.TEST_REDIS_URL;
  describe.skipIf(!url)("Redis store", () => {
    const client = new Redis(url ?? "redis://localhost:6379");
    afterAll(() => client.disconnect());
    it("shares counters through Redis and expires them with the window", async () => {
      const prefix = `test:rl:${Date.now()}:`;
      const mk = () => rateLimit({ windowMs: 1000, limit: 2, store: new RedisWindowStore(client, prefix), keyGenerator: () => "k" });
      // Two separate limiters (two "instances") share one count.
      const a = appWith(mk());
      const b = appWith(mk());
      expect((await request(a).post("/login").send({ ok: true })).status).toBe(200);
      expect((await request(b).post("/login").send({ ok: true })).status).toBe(200);
      expect((await request(a).post("/login").send({ ok: true })).status).toBe(429);
      expect(await client.pttl(`${prefix}k`)).toBeGreaterThan(0);
    });

    it("switches to memory when Redis drops and back to shared counters when it reconnects", async () => {
      const c = new Redis(url ?? "redis://localhost:6379", { enableOfflineQueue: false, maxRetriesPerRequest: 0, retryStrategy: () => 50 });
      c.on("error", () => undefined);
      await new Promise((r) => c.once("ready", r));
      const health = { fallback: vi.fn(), recovered: vi.fn() };
      const prefix = `test:rl:fb:${Date.now()}:`;
      const app = appWith(rateLimit({ windowMs: 60_000, limit: 100, store: new FallbackStore(c, new RedisWindowStore(c, prefix), health), keyGenerator: () => "k" }));
      expect((await request(app).post("/login").send({ ok: true })).status).toBe(200);
      expect(await client.get(`${prefix}k`)).toBe("1");
      // Drop the connection: the next request is counted in memory, not lost.
      const closed = new Promise((r) => c.once("close", r));
      await client.call("CLIENT", "KILL", "TYPE", "normal", "SKIPME", "yes");
      await closed;
      expect(c.status).not.toBe("ready");
      expect((await request(app).post("/login").send({ ok: true })).status).toBe(200);
      expect(health.fallback).toHaveBeenCalled();
      await new Promise((r) => (c.status === "ready" ? r(null) : c.once("ready", r)));
      expect((await request(app).post("/login").send({ ok: true })).status).toBe(200);
      expect(Number(await client.get(`${prefix}k`))).toBeGreaterThanOrEqual(2);
      c.disconnect();
    });
  });
});
