import "dotenv/config";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { logger } from "./logger";
import { Client } from "pg";
import { dbUrlAdvice, describeDbUrl, diagnoseDbTimings } from "./db-url";

/*
 * Prisma 7 talks to Postgres through node-postgres (pg.Pool), not its own engine.
 * That means `connection_limit` / `pool_timeout` in DATABASE_URL are NOT used any more;
 * the pool is configured here instead. pg's defaults are a poor fit for a hosted DB:
 *   - idle connections are closed after 10s, so after a quiet spell every request has to
 *     open a fresh TLS connection to the database (slow on Render / cross-region DBs);
 *   - there is no connect timeout, so a stuck connect just hangs.
 * Prisma only waits 2s (maxWait) to get a connection for a transaction, which is what
 * produced P2028 "Unable to start a transaction in the given time".
 *
 * Opening a connection is the slow part (TCP + TLS + auth, several round trips; seconds
 * when the database is reached over the public internet or in another region). So we
 * keep a few connections open (DB_POOL_MIN) and open them at boot (warmUpDatabase), so a
 * burst of page loads reuses them instead of all opening new connections at once.
 */
const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
};

const adapter = new PrismaPg(
  {
    connectionString: process.env.DATABASE_URL,
    // Keep this at or below what the database plan allows, divided by the number of
    // processes that connect (API + worker). Render Postgres basic plans allow ~97.
    max: num(process.env.DB_POOL_MAX, 10),
    // Never close idle connections below this many (they are opened by warmUpDatabase at boot).
    min: num(process.env.DB_POOL_MIN, 2),
    // Give up on opening a new connection after this long (Prisma 6 used 5s).
    connectionTimeoutMillis: num(process.env.DB_CONNECT_TIMEOUT_MS, 10_000),
    // Keep idle connections around for 5 minutes, like Prisma 6 did, instead of 10s.
    idleTimeoutMillis: num(process.env.DB_IDLE_TIMEOUT_MS, 300_000),
    // Detect connections that the network or the database dropped silently.
    keepAlive: true,
    // Start TCP keepalive probes after 10s idle; without this the OS waits ~2 hours, long after
    // a NAT or proxy has silently dropped the connection.
    keepAliveInitialDelayMillis: 10_000,
  },
  {
    // A broken idle connection must not crash the process; pg drops it and opens a new one.
    onPoolError: (err) => logger.error({ err, component: "db" }, "Database pool error"),
  },
);

const prisma = new PrismaClient({
  adapter,
  transactionOptions: {
    // How long to wait for a free connection before starting a transaction (default 2s).
    maxWait: num(process.env.DB_TX_MAX_WAIT_MS, 10_000),
    // How long an interactive transaction may run (default 5s).
    timeout: num(process.env.DB_TX_TIMEOUT_MS, 15_000),
  },
});

/**
 * Measures the raw network cost of one connection (connect, then the `SELECT 1` round trip),
 * using plain pg so Prisma's own start-up cost isn't mixed in.
 */
async function probeNetwork() {
  const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 20_000 });
  const t0 = Date.now();
  await client.connect();
  const connectMs = Date.now() - t0;
  try {
    const trips: number[] = [];
    for (let i = 0; i < 3; i++) {
      const t = Date.now();
      await client.query("SELECT 1");
      trips.push(Date.now() - t);
    }
    return { connectMs, rttMs: Math.min(...trips) };
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Opens DB_POOL_MIN connections at boot so the first page loads reuse them, and logs where the
 * time goes (network distance, connection handshake, CPU) with a plain-language hint when the
 * database is slow. Never throws: the API keeps starting even if the database is unreachable.
 */
async function warmUpDatabase() {
  const info = describeDbUrl(process.env.DATABASE_URL);
  const advice = dbUrlAdvice(info, Boolean(process.env.RENDER));
  if (advice) logger.warn({ component: "db", dbHost: info?.host }, advice);
  const base = { component: "db", dbHost: info?.host, sslmode: info?.sslmode };

  try {
    const net = await probeNetwork();
    const count = num(process.env.DB_POOL_MIN, 2);
    const cpu0 = process.cpuUsage();
    const t0 = Date.now();
    await Promise.all(Array.from({ length: count }, () => prisma.$queryRaw`SELECT 1`));
    const cpu = process.cpuUsage(cpu0);
    const timings = { ...net, prismaMs: Date.now() - t0, prismaCpuMs: Math.round((cpu.user + cpu.system) / 1000) };
    const hint = diagnoseDbTimings(timings);
    const fields = { ...base, connections: count, ...timings };
    if (hint) logger.warn(fields, hint);
    else logger.info(fields, `Database ready (connect ${timings.connectMs}ms, round trip ${timings.rttMs}ms)`);
  } catch (err) {
    logger.error({ err, ...base }, "Database warm-up failed");
  }
}

export { prisma, warmUpDatabase };
