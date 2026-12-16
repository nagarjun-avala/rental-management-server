/**
 * Structured JSON logging with pino. One logger for the API, the worker and scripts.
 *
 *  - LOG_LEVEL sets the level (trace|debug|info|warn|error|fatal|silent). Defaults: info,
 *    and silent under NODE_ENV=test so test output stays readable.
 *  - In development the output is colored, readable lines from pino-pretty (a devDependency,
 *    loaded only in development, so production never requires it). JSON everywhere else.
 *  - Secrets and personal data are replaced with "[redacted]" before a line is written.
 *
 * This module reads process.env directly instead of importing config, so config.ts can use
 * it to report a bad environment.
 */
import pino, { type DestinationStream, type LevelWithSilent } from "pino";

const LEVELS: LevelWithSilent[] = ["trace", "debug", "info", "warn", "error", "fatal", "silent"];
const env = process.env.NODE_ENV ?? "development";

function level(): LevelWithSilent {
  const wanted = process.env.LOG_LEVEL?.trim().toLowerCase();
  if (wanted && (LEVELS as string[]).includes(wanted)) return wanted as LevelWithSilent;
  return env === "test" ? "silent" : "info";
}

/** Field names whose values never reach the logs, at any of the first three levels of an object. */
const SENSITIVE_KEYS = [
  // credentials and tokens
  "password",
  "newPassword",
  "currentPassword",
  "passwordHash",
  "token",
  "tokens",
  "accessToken",
  "refreshToken",
  "tokenHash",
  "secret",
  "apiKey",
  "temporaryPassword",
  "challengeToken",
  "recoveryCode",
  "codes",
  "totpSecret",
  "totpPendingSecret",
  "authorization",
  "cookie",
  "cookies",
  // payment gateway
  "signature",
  "razorpay_signature",
  "keySecret",
  "key_secret",
  "webhookSecret",
  "secretAccessKey",
  // personal data (India)
  "pan",
  "panNumber",
  "aadhaar",
  "aadhaarNumber",
  "phone",
  "mobile",
  "otp",
  "accountNumber",
  "confirmAccountNumber",
  "upi",
  "vpa",
];

/** Env var names that must never be logged if an object holding them is passed to the logger. */
const SENSITIVE_ENV = [
  "DATABASE_URL",
  "REDIS_URL",
  "JWT_ACCESS_SECRET",
  "ADMIN_2FA_ENCRYPTION_KEY",
  "RAZORPAY_KEY_SECRET",
  "RAZORPAY_WEBHOOK_SECRET",
  "MOCK_GATEWAY_SECRET",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
  "PAN_HASH_KEY",
  "LINK_SIGNING_KEY",
  "SMTP_PASS",
  "RESEND_API_KEY",
  "RAZORPAY_KEY_ID",
];

export const REDACT_PATHS = [
  // HTTP headers, as pino-http serializes them
  "req.headers.authorization",
  "req.headers.cookie",
  'req.headers["x-razorpay-signature"]',
  'res.headers["set-cookie"]',
  ...[...SENSITIVE_KEYS, ...SENSITIVE_ENV].flatMap((k) => {
    const key = /^[A-Za-z_$][\w$]*$/.test(k) ? k : `["${k}"]`;
    const sep = key.startsWith("[") ? "" : ".";
    return [key, `*${sep}${key}`, `*.*${sep}${key}`];
  }),
];

/** "homeledger-worker" when started from worker.ts / dist/worker.js, else "homeledger-api". LOG_SERVICE overrides. */
function service(): string {
  if (process.env.LOG_SERVICE) return process.env.LOG_SERVICE;
  return /worker\.[cm]?[jt]s$/.test(process.argv[1] ?? "") ? "homeledger-worker" : "homeledger-api";
}

/**
 * Development only: a colored, one-line-per-event console stream from pino-pretty (a
 * devDependency, so it is loaded with require and production installs never need it).
 * Request lines get a colored method and status code and a dimmed duration and request ID;
 * the full req/res objects are hidden because the message already says what they hold.
 * Colors are on unless NO_COLOR is set; LOG_PRETTY=false turns this off and logs JSON.
 */
type Paint = (text: string) => string;
type Colors = Record<"red" | "yellow" | "cyan" | "green" | "gray" | "bold" | "magenta" | "white", Paint>;

function prettyStream(): DestinationStream | undefined {
  if (env !== "development" || process.env.LOG_PRETTY === "false") return undefined;
  // Typed by hand: production builds install no devDependencies, so pino-pretty's types are absent there.
  let pretty: { build: (options: Record<string, unknown>) => DestinationStream };
  try {
    pretty = require("pino-pretty");
  } catch {
    return undefined; // not installed (e.g. a production install run with NODE_ENV=development)
  }
  const colorize = !process.env.NO_COLOR;
  return pretty.build({
    colorize,
    translateTime: "SYS:HH:MM:ss.l",
    ignore: "pid,hostname,service,env,req,res,responseTime,reqId",
    messageFormat: (log: Record<string, unknown>, messageKey: string, _level: string, { colors: c }: { colors: Colors }) => {
      const msg = String(log[messageKey] ?? "");
      const reqId = typeof log.reqId === "string" ? c.gray(` ${log.reqId.slice(0, 8)}`) : "";
      const res = log.res as { statusCode?: number } | undefined;
      const req = log.req as { method?: string; url?: string } | undefined;
      if (!res?.statusCode || !req?.method) return msg + reqId;
      const status = res.statusCode;
      const paint = status >= 500 ? c.red : status >= 400 ? c.yellow : status >= 300 ? c.cyan : c.green;
      const ms = typeof log.responseTime === "number" ? Math.round(log.responseTime) : undefined;
      const took = ms === undefined ? "" : (ms >= 1000 ? c.yellow : c.gray)(` ${ms}ms`);
      // The message starts "GET /path 200": keep anything after that (e.g. an error message).
      const prefix = msg.match(/^\S+ \S+ \d{3}(?: \d+ms)?/)?.[0] ?? "";
      const rest = msg.slice(prefix.length);
      const path = prefix.split(" ")[1] ?? req.url ?? "";
      return `${c.bold(c.magenta(req.method.padEnd(6)))} ${c.white(path)} ${c.bold(paint(String(status)))}${took}${rest}${reqId}`;
    },
  });
}

export const logger = pino({
  level: level(),
  base: { service: service(), env },
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: {
    // "level":"info" instead of "level":30, which log platforms (Grafana, Better Stack) read directly.
    level: (label) => ({ level: label }),
  },
  redact: { paths: REDACT_PATHS, censor: "[redacted]" },
  serializers: { err: pino.stdSerializers.err, error: pino.stdSerializers.err },
}, prettyStream());

export type Logger = typeof logger;
