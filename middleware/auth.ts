import type { NextFunction, Request, Response } from "express";
import type { Role } from "../generated/prisma/client";
import { forbidden, unauthorized } from "../lib/errors";
import { prisma } from "../lib/prisma";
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

/** Verifies the token and checks the account can still be used (disabled or closed accounts lose access at once). */
async function activeClaims(token: string): Promise<AccessClaims | null> {
  let claims: AccessClaims;
  try {
    claims = verifyAccessToken(token);
  } catch {
    return null;
  }
  const u = await prisma.user.findUnique({ where: { id: claims.sub }, select: { isActive: true, closedAt: true } });
  return u && u.isActive && !u.closedAt ? claims : null;
}

/** Attaches req.auth if a valid token for an active account is present; never rejects. */
export async function optionalAuth(req: Request, _res: Response, next: NextFunction) {
  const token = readToken(req);
  if (token) {
    const claims = await activeClaims(token);
    if (claims) req.auth = claims;
  }
  next();
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const token = readToken(req);
  if (!token) return next(unauthorized());
  const claims = await activeClaims(token);
  if (!claims) return next(unauthorized("Session expired"));
  req.auth = claims;
  next();
}

/** Use after requireAuth. */
export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const role = req.auth?.role;
    if (!role) return next(unauthorized());
    if (roles.includes(role)) return next();
    next(forbidden(`This action needs the ${roles.join(" or ").toLowerCase()} role`));
  };
}

export function authUser(req: Request): AccessClaims {
  if (!req.auth) throw unauthorized();
  return req.auth;
}

