import { execSync } from "node:child_process";

export default function setup() {
  const url = process.env.TEST_DATABASE_URL ?? "postgresql://homeledger:homeledger@localhost:5432/homeledger_test";
  // The repo uses `prisma db push` (no prisma/migrations), so sync the test DB the same way.
  execSync("npx prisma db push", {
    env: { ...process.env, DATABASE_URL: url },
    stdio: "inherit",
  });
}
