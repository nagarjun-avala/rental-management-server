import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pinoHttp } from "pino-http";
import { logger } from "../lib/logger";

export const REQUEST_ID_HEADER = "X-Request-Id";

/** Accept a caller's request ID only if it looks like one (no log injection, bounded length). */
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function requestId(req: IncomingMessage, res: ServerResponse): string {
  const incoming = req.headers["x-request-id"];
  const value = Array.isArray(incoming) ? incoming[0] : incoming;
  const id = value && SAFE_ID.test(value) ? value : randomUUID();
  res.setHeader(REQUEST_ID_HEADER, id);
  return id;
}

/**
 * Logs one line per request with method, path, status and duration, and gives every handler a
 * `req.log` child logger that carries the request ID (`reqId`). The ID comes from an incoming
 * X-Request-Id header (e.g. Render's proxy or a frontend) or is generated, and is sent back in
 * the response's X-Request-Id header.
 */
/** The invite link's token is its password: keep it out of the logs along with the query string. */
const path = (url: string | undefined) => (url ?? "").split("?")[0]!.replace(/(\/link\/)[^/]+/, "$1[redacted]");
/** Express rewrites req.url inside mounted routers; originalUrl keeps the full path. */
const fullPath = (req: IncomingMessage) => path((req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url);

export const requestLogger = pinoHttp({
  logger,
  genReqId: requestId,
  // A top-level reqId on every line logged through req.log, easy to search for on a log platform.
  customProps: (req) => ({ reqId: req.id }),
  customLogLevel: (_req, res, err) => {
    if (err || res.statusCode >= 500) return "error";
    if (res.statusCode >= 400) return "warn";
    return "info";
  },
  // Health checks run every few seconds on Render; keep them out of the logs.
  autoLogging: { ignore: (req) => req.url === "/health" },
  customSuccessMessage: (req, res, ms) => `${req.method} ${fullPath(req)} ${res.statusCode} ${Math.round(ms)}ms`,
  customErrorMessage: (req, res, err) => `${req.method} ${fullPath(req)} ${res.statusCode} ${err.message}`,
  serializers: {
    req: (req) => ({
      method: req.method,
      // Drop the query string: it can carry tokens or search terms with personal data.
      url: path(req.url),
      // Express's req.ip honours "trust proxy", so behind Render this is the caller, not the proxy.
      ip: (req.raw as { ip?: string } | undefined)?.ip ?? req.remoteAddress,
      userAgent: req.headers?.["user-agent"],
    }),
    res: (res) => ({ statusCode: res.statusCode }),
  },
});
