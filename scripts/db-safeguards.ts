/**
 * Applies prisma/safeguards.sql: ledger and audit log append-only triggers, ledger balance check,
 * keep-one-super-admin, one-open-lease and other partial unique indexes, CHECK constraints.
 * `prisma db push` doesn't create these, so run this right after it: `npm run db:safeguards`
 * (or `npm run db:safeguards:start` from the compiled build, e.g. in the Render start command). Safe to run again.
 */
import "dotenv/config"; // loads .env when present; real env vars (Render) win
import { applySafeguards, SAFEGUARDS_SQL_PATH } from "../lib/db-safeguards";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}

applySafeguards(url)
  .then(() => console.log(`Database safeguards applied (${SAFEGUARDS_SQL_PATH})`))
  .catch((err: unknown) => {
    console.error("Applying database safeguards failed; nothing was changed.");
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
