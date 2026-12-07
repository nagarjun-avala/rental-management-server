/**
 * Structured JSON logging with pino. One logger for the API, the worker and scripts.
 *
 *  - LOG_LEVEL sets the level (trace|debug|info|warn|error|fatal|silent). Defaults: info,
 *    and silent under NODE_ENV=test so test output stays readable.
 *  - In development the output is pretty-printed by pino-pretty (a devDependency). It is
 *    loaded by name through a pino transport, so production never requires it.
 *  - Secrets and personal data are replaced with "[redacted]" before a line is written.
 *
 * This module reads process.env directly instead of importing config, so config.ts can use
 * it to report a bad environment.
 */
import pino, { type LevelWithSilent, type LoggerOptions } from "pino";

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
  "RAZORPAY_KEY_SECRET",
  "RAZORPAY_WEBHOOK_SECRET",
  "MOCK_GATEWAY_SECRET",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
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

function transport(): LoggerOptions["transport"] {
  if (env !== "development" || process.env.LOG_PRETTY === "false") return undefined;
  try {
    require.resolve("pino-pretty");
  } catch {
    return undefined; // not installed (e.g. a production install run with NODE_ENV=development)
  }
  return { target: "pino-pretty", options: { colorize: true, translateTime: "SYS:HH:MM:ss.l", ignore: "pid,hostname,service,env" } };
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
  transport: transport(),
});

export type Logger = typeof logger;
