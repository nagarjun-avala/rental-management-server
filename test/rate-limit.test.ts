import express from "express";
import request from "supertest";
import Redis from "ioredis";
import { afterAll, describe, expect, it } from "vitest";
import rateLimit from "express-rate-limit";
import { limiter, RedisWindowStore } from "../lib/rate-limit";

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
  });
});
