/**
 * Production guards against well-known or weak values. Pure functions, so config.ts and the demo seed can use them
 * before anything else loads, and tests can call them directly.
 */

/** Values that are public in this repo (.env.example, tests) or obviously placeholders. */
const PLACEHOLDERS = [/change-?me/i, /^test-secret/i, /not-for-production/i, /^(secret|password|changeit|example)/i];

/** Why `value` is unfit as a production secret, or null when it looks fine. */
export function weakSecretReason(value: string): string | null {
  if (PLACEHOLDERS.some((r) => r.test(value))) return "it looks like a placeholder (for example the value in .env.example)";
  // A random secret of 32+ characters (base64 or hex) uses many different characters; "aaaa..." or "abcabc..." doesn't.
  if (new Set(value).size < 10) return "it repeats too few different characters to be random";
  return null;
}

const LOCAL_DB_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "postgres", "db"]);

/**
 * Why the demo seed (known passwords, a demo super admin) must not run against this database, or null when it may.
 * Allowed: a local database, or any database when ALLOW_DEMO_SEED=yes is set on purpose (e.g. a throwaway preview).
 */
export function demoSeedRefusal(env: NodeJS.ProcessEnv): string | null {
  if (env.NODE_ENV === "production") return "NODE_ENV is production";
  if (env.ALLOW_DEMO_SEED === "yes") return null;
  let host = "";
  try {
    host = new URL(env.DATABASE_URL ?? "").hostname;
  } catch {
    return "DATABASE_URL is missing or not a URL";
  }
  if (!LOCAL_DB_HOSTS.has(host)) return `DATABASE_URL points at ${host}, not a local database (set ALLOW_DEMO_SEED=yes to seed it anyway)`;
  return null;
}
