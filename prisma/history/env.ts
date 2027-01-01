/**
 * Imported first by prisma/seed-history.ts, before config loads.
 * - Refuses production and remote databases like the dev seed (known demo passwords), unless ALLOW_DEMO_SEED=yes.
 * - Runs the app in its test mode inside this process: rate limits off (hundreds of API calls a simulated day),
 *   no Redis, no read cache, no push, no email sweeper. Email is off too: two years of history must never be emailed.
 */
import { demoSeedRefusal } from "../../lib/secret-checks";

const refusal = demoSeedRefusal(process.env);
if (refusal) {
  console.error(`Refusing to load demo history: ${refusal}. The history seed creates accounts with the password "password123".`);
  process.exit(1);
}
process.env.NODE_ENV = "test";
process.env.EMAIL_DRIVER = "none";
process.env.PUSH_DRIVER = "none";
process.env.PAYMENT_GATEWAY = "mock";
