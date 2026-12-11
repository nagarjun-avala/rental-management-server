import { execSync } from "node:child_process";
import { applySafeguards, PRE_PUSH_SQL_PATH } from "../lib/db-safeguards";

export default async function setup() {
  const url = process.env.TEST_DATABASE_URL ?? "postgresql://homeledger:homeledger@localhost:5432/homeledger_test";
  // The repo uses `prisma db push` (no prisma/migrations), so sync the test DB the same way,
  // then add the rules db push can't create (triggers, partial unique indexes, CHECKs).
  await applySafeguards(url, PRE_PUSH_SQL_PATH);
  execSync("npx prisma db push", {
    env: { ...process.env, DATABASE_URL: url },
    stdio: "inherit",
  });
  await applySafeguards(url);
}
