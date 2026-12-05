import type { NextFunction, Request, Response } from "express";
import { adminCan, type AdminPermission, type AdminRole } from "../../contracts";
import { forbidden, unauthorized } from "../../lib/errors";
import { prisma } from "../../lib/prisma";
import { verifyAdminToken } from "../../lib/tokens";

export interface AdminContext {
  id: string;
  name: string;
  role: AdminRole;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      admin?: AdminContext;
    }
  }
}

/**
 * Admin console routes need an admin token (never a user token). The admin row is re-read on every request,
 * so disabling an admin or changing their role takes effect immediately, not when their access token expires.
 */
export async function requireAdmin(req: Request, _res: Response, next: NextFunction) {
  const h = req.headers.authorization;
  if (!h?.startsWith("Bearer ")) return next(unauthorized());
  let sub: string;
  try {
    sub = verifyAdminToken(h.slice(7)).sub;
  } catch {
    return next(unauthorized("Session expired"));
  }
  const a = await prisma.admin.findUnique({ where: { id: sub }, select: { id: true, name: true, role: true, isActive: true } });
  if (!a || !a.isActive) return next(unauthorized("Session expired"));
  req.admin = { id: a.id, name: a.name, role: a.role };
  next();
}

export function requirePermission(p: AdminPermission) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.admin) return next(unauthorized());
    if (!adminCan(req.admin.role, p)) return next(forbidden("Your admin role can't do this"));
    next();
  };
}

export function currentAdmin(req: Request): AdminContext {
  if (!req.admin) throw unauthorized();
  return req.admin;
}
