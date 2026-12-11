import type { NextFunction, Request, Response } from "express";
import { adminCan, type AdminPermission, type AdminRole } from "../../contracts";
import { HttpError, forbidden, unauthorized } from "../../lib/errors";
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
 * An admin signed in with a temporary or first password from a super admin (mustChangePassword) gets PASSWORD_CHANGE_REQUIRED everywhere except
 * the few routes that use requireAdminSession (read own profile, change password).
 */
export const requireAdmin = adminGuard(false);

/** Like requireAdmin, but also lets in an admin who still has to replace a temporary or first password. */
export const requireAdminSession = adminGuard(true);

export const PASSWORD_CHANGE_REQUIRED = "PASSWORD_CHANGE_REQUIRED";

function adminGuard(allowPasswordChange: boolean) {
  return async function (req: Request, _res: Response, next: NextFunction) {
    const h = req.headers.authorization;
    if (!h?.startsWith("Bearer ")) return next(unauthorized());
    let sub: string;
    try {
      sub = verifyAdminToken(h.slice(7)).sub;
    } catch {
      return next(unauthorized("Session expired"));
    }
    const a = await prisma.admin.findUnique({ where: { id: sub }, select: { id: true, name: true, role: true, isActive: true, mustChangePassword: true } });
    if (!a || !a.isActive) return next(unauthorized("Session expired"));
    if (a.mustChangePassword && !allowPasswordChange) {
      return next(new HttpError(403, PASSWORD_CHANGE_REQUIRED, "Choose your own password before continuing."));
    }
    req.admin = { id: a.id, name: a.name, role: a.role };
    next();
  };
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
