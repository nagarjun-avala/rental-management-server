import type { NextFunction, Request, Response } from "express";
import type { Role } from "../../generated/prisma/client";
import { forbidden, unauthorized } from "../lib/errors";
import { verifyAccessToken, type AccessClaims } from "../lib/tokens";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AccessClaims;
    }
  }
}

function readToken(req: Request): string | null {
  const h = req.headers.authorization;
  if (h?.startsWith("Bearer ")) return h.slice(7);
  return null;
}

/** Attaches req.auth if a valid token is present; never rejects. */
export function optionalAuth(req: Request, _res: Response, next: NextFunction) {
  const token = readToken(req);
  if (token) {
    try {
      req.auth = verifyAccessToken(token);
    } catch {
      /* treat as anonymous */
    }
  }
  next();
}

export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const token = readToken(req);
  if (!token) return next(unauthorized());
  try {
    req.auth = verifyAccessToken(token);
    next();
  } catch {
    next(unauthorized("Session expired"));
  }
}

/** Use after requireAuth. ADMIN always passes. */
export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const role = req.auth?.role;
    if (!role) return next(unauthorized());
    if (role === "ADMIN" || roles.includes(role)) return next();
    next(forbidden(`This action needs the ${roles.join(" or ").toLowerCase()} role`));
  };
}

export function authUser(req: Request): AccessClaims {
  if (!req.auth) throw unauthorized();
  return req.auth;
}

/**
 * Admin console routes: the caller must be an ADMIN *and* hold a token issued to the admin app.
 * An admin token from any other app (there shouldn't be one) is refused, as is an owner/tenant token.
 */
export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  requireAuth(req, res, (err?: unknown) => {
    if (err) return next(err);
    if (req.auth?.role !== "ADMIN" || req.auth.app !== "admin") return next(forbidden("Admin console access only"));
    next();
  });
}
