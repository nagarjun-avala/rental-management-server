import "dotenv/config";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { logger } from "./logger";

/*
 * Prisma 7 talks to Postgres through node-postgres (pg.Pool), not its own engine.
 * That means `connection_limit` / `pool_timeout` in DATABASE_URL are NOT used any more;
 * the pool is configured here instead. pg's defaults are a poor fit for a hosted DB:
 *   - idle connections are closed after 10s, so after a quiet spell every request has to
 *     open a fresh TLS connection to the database (slow on Render / cross-region DBs);
 *   - there is no connect timeout, so a stuck connect just hangs.
 * Prisma only waits 2s (maxWait) to get a connection for a transaction, which is what
 * produced P2028 "Unable to start a transaction in the given time".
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
    // Give up on opening a new connection after this long (Prisma 6 used 5s).
    connectionTimeoutMillis: num(process.env.DB_CONNECT_TIMEOUT_MS, 10_000),
    // Keep idle connections around for 5 minutes, like Prisma 6 did, instead of 10s.
    idleTimeoutMillis: num(process.env.DB_IDLE_TIMEOUT_MS, 300_000),
    // Detect connections that the network or the database dropped silently.
    keepAlive: true,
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

export { prisma };
