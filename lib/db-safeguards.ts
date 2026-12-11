import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";

/** prisma/safeguards.sql, resolved from the working directory (the repo root locally and on Render). */
export const SAFEGUARDS_SQL_PATH = resolve(process.cwd(), "prisma/safeguards.sql");

/** prisma/pre-push.sql: idempotent SQL that runs before `prisma db push` so it doesn't stop on known-safe changes. */
export const PRE_PUSH_SQL_PATH = resolve(process.cwd(), "prisma/pre-push.sql");

/**
 * Applies the database rules Prisma can't express (partial unique indexes, CHECK constraints, triggers).
 * Run it after every `prisma db push`. One transaction, safe to run again: if any rule fails, nothing changes.
 */
export async function applySafeguards(databaseUrl: string, sqlPath = SAFEGUARDS_SQL_PATH): Promise<void> {
  const sql = readFileSync(sqlPath, "utf8");
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(sql);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    await client.end();
  }
}
