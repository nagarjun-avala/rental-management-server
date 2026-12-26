import { z } from "zod";
import { logger } from "./lib/logger";
import { weakSecretReason } from "./lib/secret-checks";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(4000),
  DATABASE_URL: z.string().min(1),
  CORS_ORIGINS: z.string().optional(),
  JWT_ACCESS_SECRET: z.string().min(32, "JWT_ACCESS_SECRET must be at least 32 characters"),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  PUBLIC_API_URL: z.string().url().default("http://localhost:4000"),
  /**
   * Where browsers see this API. The three apps call it through a Next.js rewrite at /api, so the refresh cookies are
   * scoped to /api/auth and /api/admin/auth and are not sent with any other request. Set "" if a browser calls the API directly.
   */
  COOKIE_PATH_PREFIX: z.string().regex(/^(\/[A-Za-z0-9_-]+)*$/, "COOKIE_PATH_PREFIX must look like /api or be empty").default("/api"),
  STORAGE_DRIVER: z.enum(["local", "s3"]).default("local"),
  LOCAL_UPLOAD_DIR: z.string().default(".uploads"),
  S3_BUCKET: z.string().default("homeledger"),
  S3_REGION: z.string().default("ap-south-1"),
  S3_ENDPOINT: z.string().optional().transform((v) => v || undefined),
  S3_ACCESS_KEY_ID: z.string().optional().transform((v) => v || undefined),
  S3_SECRET_ACCESS_KEY: z.string().optional().transform((v) => v || undefined),
  S3_FORCE_PATH_STYLE: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  S3_PUBLIC_BASE_URL: z.string().optional().transform((v) => v || undefined),
  /**
   * Bucket for files anyone may see (property photos), served at S3_PUBLIC_BASE_URL. Everything else (KYC documents,
   * payment proofs, repair bills, inspection photos, agreements, reports) stays in S3_BUCKET, which must not be public.
   * Empty: photos stay in S3_BUCKET as before, so S3_BUCKET is public and so are the private files in it (a warning is logged).
   */
  S3_PUBLIC_BUCKET: z.string().optional().transform((v) => v || undefined),
  // Phase 2: payments and billing
  /** "none": no online checkout; tenants pay owners directly (UPI to the owner's UPI ID, cash, bank) and owners confirm. */
  PAYMENT_GATEWAY: z.enum(["mock", "razorpay", "none"]).default("mock"),
  RAZORPAY_KEY_ID: z.string().optional().transform((v) => v || undefined),
  RAZORPAY_KEY_SECRET: z.string().optional().transform((v) => v || undefined),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional().transform((v) => v || undefined),
  RAZORPAY_API_URL: z.string().url().default("https://api.razorpay.com/v1"),
  /** Signs mock checkouts and mock webhooks. Development and tests only. */
  MOCK_GATEWAY_SECRET: z.string().default("mock-gateway-secret-not-for-production"),
  /**
   * Convenience fee added to online payments, in basis points of the amount paid toward the invoice (272 = 2.72%).
   * The tenant pays it so the owner receives the full rent. 2.72% covers Razorpay's standard 2% + GST on the whole
   * charge plus Route's 0.25% + GST on the transfer. Raise it if your Razorpay plan charges more. 0 turns it off.
   */
  CONVENIENCE_FEE_BPS: z.coerce.number().int().min(0).max(1000).default(272),
  /** Rent invoices are issued this many days before the due date. */
  INVOICE_LEAD_DAYS: z.coerce.number().int().min(0).max(28).default(7),
  /** An unfinished online checkout is abandoned after this many minutes. */
  CHECKOUT_TTL_MINUTES: z.coerce.number().int().min(5).max(1440).default(30),
  REDIS_URL: z.string().default("redis://localhost:6379"),
  /** When the daily billing job runs, in Asia/Kolkata time (cron syntax). */
  BILLING_CRON: z.string().default("30 0 * * *"),
  /** Phase 3: ticket response-time check (cron syntax, Asia/Kolkata). */
  SLA_CRON: z.string().default("*/15 * * * *"),
  /** Phase 4: nightly HomeTrust refresh (decay + time-based events), India time. */
  SCORE_CRON: z.string().default("0 2 * * *"),
  /** Phase 5: daily trust job (reveal sealed reviews, expire KYC documents), India time. */
  TRUST_CRON: z.string().default("15 1 * * *"),
  /** Phase 5: how often scheduled admin reports are checked (cron syntax, India time). */
  REPORT_CRON: z.string().default("5 * * * *"),
  /**
   * Shared secret for POST /cron/:task (modules/cron/routes.ts), which a scheduler (the GitHub Actions workflow
   * .github/workflows/scheduled-jobs.yml) calls when no worker process runs, e.g. on Render's free plan.
   * Empty = the endpoint is off (404). Generate with: openssl rand -hex 32
   */
  CRON_SECRET: z.string().min(32, "CRON_SECRET must be at least 32 characters").optional().or(z.literal("").transform(() => undefined)),
  /** Phase 5: tenant app address, for the reference confirmation links tenants send out. */
  TENANT_APP_URL: z.string().url().default("http://localhost:3000"),
  /**
   * Phase 5 (D5.1, Advaith 2026-12-08): KYC documents are checked by admins in the KYC queue. A provider
   * (DigiLocker, Aadhaar offline e-KYC, PAN verification API) plugs in behind modules/kyc/provider.ts later.
   */
  KYC_PROVIDER: z.enum(["manual"]).default("manual"),
  /**
   * Encrypts admins' two-factor (authenticator app) secrets in the database. Optional: when empty, a key is derived
   * from JWT_ACCESS_SECRET. Set it (32+ characters) so rotating JWT_ACCESS_SECRET doesn't switch off everyone's 2FA.
   * Changing this key later switches off 2FA for every admin (they set it up again).
   */
  ADMIN_2FA_ENCRYPTION_KEY: z.string().min(32, "ADMIN_2FA_ENCRYPTION_KEY must be at least 32 characters").optional().or(z.literal("").transform(() => undefined)),
  /**
   * Keys kept apart from JWT_ACCESS_SECRET (audit M6). Optional: when empty, each falls back to today's key derived
   * from JWT_ACCESS_SECRET, so nothing changes until they are set.
   * - PAN_HASH_KEY keys the tenant PAN hash used to spot one PAN on two accounts. Only hashes are stored, so set it to
   *   the CURRENT JWT_ACCESS_SECRET value once; after that JWT_ACCESS_SECRET can be rotated without losing matches.
   * - LINK_SIGNING_KEY signs password-reset, email-change and unsubscribe links (and local upload URLs). Any new random
   *   value works; changing it only expires links already sent.
   */
  PAN_HASH_KEY: z.string().min(32, "PAN_HASH_KEY must be at least 32 characters").optional().or(z.literal("").transform(() => undefined)),
  LINK_SIGNING_KEY: z.string().min(32, "LINK_SIGNING_KEY must be at least 32 characters").optional().or(z.literal("").transform(() => undefined)),
  /** Admin console address, for links in admins' account emails (email change confirmation). */
  ADMIN_APP_URL: z.string().url().default("http://localhost:3002"),
  /** Owner app address, for links in owners' emails. */
  OWNER_APP_URL: z.string().url().default("http://localhost:3001"),
  /**
   * Email notifications. "smtp" (any SMTP service: Brevo, SES, Zoho, Gmail...) or "resend" (Resend's HTTP API).
   * Left empty, it picks smtp when SMTP_HOST is set, resend when RESEND_API_KEY is set, and otherwise "none":
   * no email is sent and nothing is queued (in-app notifications still work). "log" prints emails to the log (development).
   */
  EMAIL_DRIVER: z.enum(["none", "log", "smtp", "resend"]).optional().or(z.literal("").transform(() => undefined)),
  /** Sender, e.g. "HomeLedger <no-reply@homeledger.in>". The domain must be verified with the provider. */
  EMAIL_FROM: z.string().default("HomeLedger <no-reply@localhost>"),
  EMAIL_REPLY_TO: z.string().optional().transform((v) => v || undefined),
  SMTP_HOST: z.string().optional().transform((v) => v || undefined),
  SMTP_PORT: z.coerce.number().int().default(587),
  /** "true" for port 465 (TLS from the start). Port 587 upgrades with STARTTLS and keeps this false. */
  SMTP_SECURE: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  SMTP_USER: z.string().optional().transform((v) => v || undefined),
  SMTP_PASS: z.string().optional().transform((v) => v || undefined),
  RESEND_API_KEY: z.string().optional().transform((v) => v || undefined),
  RESEND_API_URL: z.string().url().default("https://api.resend.com"),
  /** How often the API process sends queued emails, in seconds (the worker does too). 0 = only the worker sends. */
  EMAIL_SWEEP_SECONDS: z.coerce.number().int().min(0).max(3600).default(30),
  /**
   * Read cache (lib/cache.ts). "auto": redis when REDIS_URL is set, else memory (this process only); off in tests.
   * If Redis is unreachable, requests read the database. Money, ledger and invoice reads are never cached.
   */
  CACHE_DRIVER: z.enum(["auto", "redis", "memory", "none"]).default("auto").or(z.literal("").transform(() => "auto" as const)),
  /** Seconds each cache keeps an entry. 0 turns that cache off. */
  CACHE_SETTINGS_TTL_SECONDS: z.coerce.number().int().min(0).max(3600).default(60),
  CACHE_SEARCH_TTL_SECONDS: z.coerce.number().int().min(0).max(3600).default(30),
  CACHE_LISTING_TTL_SECONDS: z.coerce.number().int().min(0).max(3600).default(60),
  CACHE_SCORE_TTL_SECONDS: z.coerce.number().int().min(0).max(3600).default(60),
  /**
   * Push notifications to the mobile apps through Expo's push service (lib/push.ts). "auto" sends everywhere but
   * tests; "none" turns pushes off (phones still register). EXPO_ACCESS_TOKEN is only needed if "enhanced push
   * security" is turned on for the Expo project.
   */
  PUSH_DRIVER: z.enum(["auto", "expo", "none"]).default("auto").or(z.literal("").transform(() => "auto" as const)),
  EXPO_ACCESS_TOKEN: z.string().optional().transform((v) => v || undefined),
  EXPO_PUSH_URL: z.string().url().default("https://exp.host/--/api/v2/push/send"),
  /** pino level. lib/logger.ts reads it at startup; listed here so a typo fails fast. */
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal", "silent"]).optional(),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  logger.fatal(`Invalid environment:\n${z.prettifyError(parsed.error)}`);
  process.exit(1);
}
if (parsed.data.NODE_ENV === "production" && parsed.data.STORAGE_DRIVER === "local") {
  logger.fatal("STORAGE_DRIVER=local is for development only. Use s3 in production.");
  process.exit(1);
}

if (parsed.data.NODE_ENV === "production") {
  // A secret copied from .env.example (or any public placeholder) would let anyone sign tokens for any account.
  for (const name of ["JWT_ACCESS_SECRET", "ADMIN_2FA_ENCRYPTION_KEY", "PAN_HASH_KEY", "LINK_SIGNING_KEY", "CRON_SECRET"] as const) {
    const value = parsed.data[name];
    const reason = value ? weakSecretReason(value) : null;
    if (reason) {
      logger.fatal(`${name} can't be used in production: ${reason}. Generate one with: openssl rand -base64 48`);
      process.exit(1);
    }
  }
}

if (parsed.data.NODE_ENV === "production" && parsed.data.PAYMENT_GATEWAY === "mock") {
  logger.fatal("PAYMENT_GATEWAY=mock is for development only. Use none (direct UPI to owners) or razorpay in production.");
  process.exit(1);
}
if (parsed.data.PAYMENT_GATEWAY === "razorpay" && (!parsed.data.RAZORPAY_KEY_ID || !parsed.data.RAZORPAY_KEY_SECRET || !parsed.data.RAZORPAY_WEBHOOK_SECRET)) {
  logger.fatal("PAYMENT_GATEWAY=razorpay needs RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET.");
  process.exit(1);
}

if (parsed.data.STORAGE_DRIVER === "s3" && parsed.data.S3_PUBLIC_BASE_URL && !parsed.data.S3_PUBLIC_BUCKET) {
  // Not fatal so an existing deploy keeps starting; see README "Cloudflare R2 setup" for the two-bucket layout.
  logger.warn(
    "S3_PUBLIC_BASE_URL is set but S3_PUBLIC_BUCKET is not: if S3_BUCKET is public, KYC documents, payment proofs and agreements are public too. " +
      "Move property photos to a separate public bucket (S3_PUBLIC_BUCKET) and turn off public access on S3_BUCKET.",
  );
}

const emailDriver = parsed.data.EMAIL_DRIVER ?? (parsed.data.SMTP_HOST ? "smtp" : parsed.data.RESEND_API_KEY ? "resend" : "none");
if (emailDriver === "smtp" && !parsed.data.SMTP_HOST) {
  logger.fatal("EMAIL_DRIVER=smtp needs SMTP_HOST (and usually SMTP_USER and SMTP_PASS).");
  process.exit(1);
}
if (emailDriver === "resend" && !parsed.data.RESEND_API_KEY) {
  logger.fatal("EMAIL_DRIVER=resend needs RESEND_API_KEY.");
  process.exit(1);
}
if (parsed.data.NODE_ENV === "production" && (emailDriver === "smtp" || emailDriver === "resend") && /@localhost>?$/.test(parsed.data.EMAIL_FROM)) {
  logger.fatal("Set EMAIL_FROM to a sender on your verified domain, e.g. \"HomeLedger <no-reply@yourdomain.in>\".");
  process.exit(1);
}

/**
 * CORS (audit L7). The web apps call the API through their own /api rewrite, so browsers rarely need CORS at all.
 * The mobile app's web preview (Expo, localhost:8081) calls the API directly, so it is in the dev defaults.
 * In production only https origins are allowed: localhost, plain http and "*" entries are dropped with a warning,
 * and an unset CORS_ORIGINS means no cross-origin browser calls (instead of the localhost defaults).
 */
export function corsOriginsFor(raw: string | undefined, isProd: boolean): string[] {
  const list = (raw ?? (isProd ? "" : "http://localhost:3000,http://localhost:3001,http://localhost:3002,http://localhost:8081")).split(",").map((s) => s.trim()).filter(Boolean);
  if (!isProd) return list;
  const kept = list.filter((o) => /^https:\/\/[^*/\s]+$/.test(o) && !/^https:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o));
  const dropped = list.filter((o) => !kept.includes(o));
  if (dropped.length) logger.warn({ dropped }, "CORS_ORIGINS entries ignored in production (only https://host origins are allowed)");
  if (raw === undefined) logger.warn("CORS_ORIGINS is not set: cross-origin browser calls are refused (the web apps' /api rewrite is unaffected)");
  return kept;
}

export const config = {
  ...parsed.data,
  emailDriver,
  corsOrigins: corsOriginsFor(parsed.data.CORS_ORIGINS, parsed.data.NODE_ENV === "production"),
  isProd: parsed.data.NODE_ENV === "production",
};
