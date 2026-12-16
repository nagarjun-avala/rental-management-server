/**
 * Imported by prisma/seed.ts right after seed-env: the demo seed creates accounts with known passwords (including a
 * super admin), so it refuses to run against production or a remote database unless ALLOW_DEMO_SEED=yes.
 */
import { demoSeedRefusal } from "../lib/secret-checks";

const refusal = demoSeedRefusal(process.env);
if (refusal) {
  console.error(`Refusing to load demo data: ${refusal}. The demo seed creates accounts with the password "password123".`);
  process.exit(1);
}
