/**
 * Applies prisma/safeguards.sql: ledger and audit log append-only triggers, ledger balance check,
 * keep-one-super-admin, one-open-lease and other partial unique indexes, CHECK constraints.
 * `prisma db push` doesn't create these, so run this right after it: `npm run db:safeguards`
 * (or `npm run db:safeguards:start` from the compiled build, e.g. in the Render start command). Safe to run again.
 *
 * With `--pre` it applies prisma/pre-push.sql instead, which runs BEFORE `prisma db push`
 * (`npm run db:prepush` / `db:prepush:start`).
 */
import "dotenv/config"; // loads .env when present; real env vars (Render) win
import { applySafeguards, PRE_PUSH_SQL_PATH, SAFEGUARDS_SQL_PATH } from "../lib/db-safeguards";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}

const pre = process.argv.includes("--pre");
const path = pre ? PRE_PUSH_SQL_PATH : SAFEGUARDS_SQL_PATH;
const what = pre ? "Pre-push database changes" : "Database safeguards";

applySafeguards(url, path)
  .then(() => console.log(`${what} applied (${path})`))
  .catch((err: unknown) => {
    console.error(`Applying ${what.toLowerCase()} failed; nothing was changed.`);
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
