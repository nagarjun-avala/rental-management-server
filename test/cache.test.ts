import Redis from "ioredis";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { cached, invalidateNamespace, keyOf, MemoryStore, RedisStore, resolveDriver, setCacheStore, type CacheStore } from "../lib/cache";
import { prisma } from "../lib/prisma";
import { platformCapBps } from "../modules/maintenance/credit";
import { refreshScores } from "../modules/scores/service";
import { api, createProperty, createRentListing, makeAdmin, resetDb, signup } from "./helpers";

const auth = (t: { token: string }) => ({ Authorization: `Bearer ${t.token}` });

/** A store whose every call fails, like Redis that is down. */
const broken: CacheStore = {
  name: "redis",
  get: async () => { throw new Error("down"); },
  set: async () => { throw new Error("down"); },
  del: async () => { throw new Error("down"); },
  incr: async () => { throw new Error("down"); },
};

describe("cache building blocks", () => {
  afterEach(() => setCacheStore(null));

  it("is off in tests by default and picks a driver from the environment", () => {
    expect(resolveDriver("auto", { nodeEnv: "test", redisUrl: "redis://x" })).toBe("none");
    expect(resolveDriver("auto", { nodeEnv: "production", redisUrl: "redis://x" })).toBe("redis");
    expect(resolveDriver("auto", { nodeEnv: "production" })).toBe("memory");
    expect(resolveDriver("memory", { nodeEnv: "test" })).toBe("memory");
  });

  it("expires entries and evicts the oldest without resetting namespace generations", async () => {
    const m = new MemoryStore(2);
    await m.incr("gen:a");
    await m.set("x", "1", 0.05);
    expect(await m.get("x")).toBe("1");
    await new Promise((r) => setTimeout(r, 80));
    expect(await m.get("x")).toBeNull();
    await m.set("p", "1", 60);
    await m.set("q", "1", 60);
    await m.set("r", "1", 60);
    expect(await m.get("p")).toBeNull();
    expect(m.size).toBe(2);
    expect(await m.get("gen:a")).toBe("1");
  });

  it("misses, hits, and misses again after its namespace is invalidated", async () => {
    await setCacheStore(new MemoryStore());
    let loads = 0;
    const load = async () => ({ n: ++loads });
    expect(await cached("k", 60, load, "ns")).toEqual({ value: { n: 1 }, hit: false });
    expect(await cached("k", 60, load, "ns")).toEqual({ value: { n: 1 }, hit: true });
    await invalidateNamespace("ns");
    expect(await cached("k", 60, load, "ns")).toEqual({ value: { n: 2 }, hit: false });
    // TTL 0 turns one cache off; undefined results are never stored.
    expect((await cached("k", 0, load, "ns")).value.n).toBe(3);
    let u = 0;
    await cached("u", 60, async () => (u++, undefined));
    await cached("u", 60, async () => (u++, undefined));
    expect(u).toBe(2);
    expect(keyOf({ a: 1 })).toBe(keyOf({ a: 1 }));
    expect(keyOf({ a: 1 })).not.toBe(keyOf({ a: 2 }));
  });

  it("reads the loader when the store fails, and never throws", async () => {
    await setCacheStore(broken);
    let loads = 0;
    expect((await cached("k", 60, async () => ++loads, "ns")).value).toBe(1);
    expect((await cached("k", 60, async () => ++loads, "ns")).value).toBe(2);
    await expect(invalidateNamespace("ns")).resolves.toBeUndefined();
  });
});

// With the in-memory store always, and through a real Redis too when TEST_REDIS_URL is set.
const stores: [string, () => Promise<CacheStore>][] = [["memory", async () => new MemoryStore()]];
if (process.env.TEST_REDIS_URL) {
  stores.push(["redis", async () => {
    const r = new Redis(process.env.TEST_REDIS_URL!);
    await r.flushdb();
    r.disconnect();
    const s = new RedisStore(process.env.TEST_REDIS_URL!);
    await new Promise((ok) => setTimeout(ok, 100)); // connect
    return s;
  }]);
}

describe.each(stores)("cached API reads (%s)", (_name, makeStore) => {
  beforeEach(async () => {
    await resetDb();
    await setCacheStore(await makeStore());
  });
  afterEach(() => setCacheStore(null));

  it("caches platform settings until an admin changes them", async () => {
    expect(await platformCapBps()).toBe(3000);
    await prisma.platformSettings.update({ where: { id: 1 }, data: { repairCreditCapBps: 1000 } });
    expect(await platformCapBps()).toBe(3000); // cached
    expect(await platformCapBps(prisma.$extends({}) as never)).toBe(1000); // a transaction client always reads the DB
    const boss = await makeAdmin("SUPER_ADMIN");
    expect((await api().put("/admin/settings").set(auth(boss)).send({ repairCreditCapBps: 2000 })).status).toBe(200);
    expect(await platformCapBps()).toBe(2000);
  });

  it("caches public search and listing pages, and clears them when the owner edits or unpublishes", async () => {
    const owner = await signup("OWNER");
    const p = await createProperty(owner.token);
    const l = await createRentListing(owner.token, p.id);

    const s1 = await api().get("/listings?city=Bengaluru");
    expect(s1.headers["x-cache"]).toBe("MISS");
    const s2 = await api().get("/listings?city=Bengaluru");
    expect(s2.headers["x-cache"]).toBe("HIT");
    expect(s2.body).toEqual(s1.body);
    // Different filters are different entries.
    expect((await api().get("/listings?city=Mumbai")).headers["x-cache"]).toBe("MISS");

    const d1 = await api().get(`/listings/${l.id}`);
    expect(d1.headers["x-cache"]).toBe("MISS");
    const tenant = await signup("TENANT");
    const d2 = await api().get(`/listings/${l.id}`).set(auth(tenant));
    expect(d2.headers["x-cache"]).toBe("HIT");
    expect(d2.body).toEqual(d1.body);
    // The owner always gets a fresh, private view (street address), never the cached public one.
    const mine = await api().get(`/listings/${l.id}`).set(auth(owner));
    expect(mine.headers["x-cache"]).toBeUndefined();
    expect(mine.body.property.addressLine1).toBe("Flat 402, Lake View Apartments");
    expect(d2.body.property.addressLine1).toBeUndefined();

    // A change made behind the API's back is not seen until the TTL or an invalidation...
    await prisma.listing.update({ where: { id: l.id }, data: { title: "Changed directly" } });
    expect((await api().get(`/listings/${l.id}`)).body.title).toBe("Sunny 2BHK in Indiranagar");
    // ...and an owner edit invalidates search and detail at once.
    expect((await api().patch(`/listings/${l.id}`).set(auth(owner)).send({ title: "Bright 2BHK" })).status).toBe(200);
    const d3 = await api().get(`/listings/${l.id}`);
    expect(d3.headers["x-cache"]).toBe("MISS");
    expect(d3.body.title).toBe("Bright 2BHK");
    expect((await api().get("/listings?city=Bengaluru")).body.items[0].title).toBe("Bright 2BHK");

    // Pausing takes it out of search and makes the page 404 for everyone but the owner.
    expect((await api().post(`/listings/${l.id}/status`).set(auth(owner)).send({ status: "PAUSED" })).status).toBe(200);
    expect((await api().get("/listings?city=Bengaluru")).body.total).toBe(0);
    expect((await api().get(`/listings/${l.id}`)).status).toBe(404);
    expect((await api().get(`/listings/${l.id}`)).status).toBe(404);
    expect((await api().get(`/listings/${l.id}`).set(auth(owner))).status).toBe(200);
  });

  it("clears listing pages when an admin takes a listing down or a property changes", async () => {
    const owner = await signup("OWNER");
    const p = await createProperty(owner.token);
    const l = await createRentListing(owner.token, p.id);
    await api().get("/listings");
    expect((await api().get("/listings")).headers["x-cache"]).toBe("HIT");
    expect((await api().patch(`/properties/${p.id}`).set(auth(owner)).send({ locality: "Koramangala" })).status).toBe(200);
    expect((await api().get("/listings")).body.items[0].property.locality).toBe("Koramangala");

    const admin = await makeAdmin("SUPER_ADMIN");
    await api().get(`/listings/${l.id}`);
    expect((await api().post(`/admin/listings/${l.id}/takedown`).set(auth(admin)).send({ reason: "OTHER" })).status).toBe(200);
    expect((await api().get(`/listings/${l.id}`)).status).toBe(404);
    expect((await api().get("/listings")).body.total).toBe(0);
  });

  it("serves HomeTrust scores from the cache until new score events are recorded", async () => {
    const owner = await signup("OWNER");
    const first = await api().get("/scores/me").set(auth(owner));
    expect(first.status).toBe(200);
    await prisma.scoreEvent.create({
      data: { userId: owner.user.id, role: "OWNER", category: "LISTING_HONESTY", outcome: 0, weight: 1, occurredAt: new Date(), sourceTable: "test", sourceId: "cache-test", reason: "Test event" },
    });
    // Recorded behind the service's back: the cached score stands.
    expect((await api().get("/scores/me").set(auth(owner))).body.score).toBe(first.body.score);
    // Recording through the service (what every score change does) clears it.
    await refreshScores(owner.user.id);
    const after = await api().get("/scores/me").set(auth(owner));
    expect(after.body.score).toBeLessThan(first.body.score);
  });

  it("keeps answering from the database when Redis is unreachable", async () => {
    await setCacheStore(new RedisStore("redis://127.0.0.1:1", { commandTimeoutMs: 100 }));
    const owner = await signup("OWNER");
    const p = await createProperty(owner.token);
    const l = await createRentListing(owner.token, p.id);
    for (let i = 0; i < 2; i++) {
      const s = await api().get("/listings");
      expect(s.status).toBe(200);
      expect(s.body.total).toBe(1);
      expect((await api().get(`/listings/${l.id}`)).status).toBe(200);
      expect((await api().get("/scores/me").set(auth(owner))).status).toBe(200);
    }
  });
});

// Against a real Redis only when one is given (CI has none): TEST_REDIS_URL=redis://localhost:6379 npm test
describe.skipIf(!process.env.TEST_REDIS_URL)("Redis store", () => {
  let store: RedisStore;
  beforeEach(async () => {
    store = new RedisStore(process.env.TEST_REDIS_URL!);
    await new Promise((r) => setTimeout(r, 200)); // connect
    await setCacheStore(store);
  });
  afterAll(() => setCacheStore(null));

  it("hits, expires and invalidates through Redis", async () => {
    const ns = `t${Date.now()}`;
    let loads = 0;
    const load = async () => ++loads;
    expect(await cached("k", 60, load, ns)).toEqual({ value: 1, hit: false });
    expect(await cached("k", 60, load, ns)).toEqual({ value: 1, hit: true });
    await invalidateNamespace(ns);
    expect(await cached("k", 60, load, ns)).toEqual({ value: 2, hit: false });
    expect(await cached("short", 1, load)).toEqual({ value: 3, hit: false });
    await new Promise((r) => setTimeout(r, 1100));
    expect(await cached("short", 1, load)).toEqual({ value: 4, hit: false });
  });
});
