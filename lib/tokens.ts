import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import type { AdminRole, Role } from "../generated/prisma/client";
import { config } from "../config";
import type {  AppName } from "../contracts";

export interface AccessClaims {
  sub: string;
  role: Role;
  app: AppName;
}

export function signAccessToken(claims: AccessClaims): string {
  return jwt.sign(claims, config.JWT_ACCESS_SECRET, {
    expiresIn: config.ACCESS_TOKEN_TTL_SECONDS,
    issuer: "homeledger",
    audience: claims.app,
  });
}

export function verifyAccessToken(token: string): AccessClaims {
  const payload = jwt.verify(token, config.JWT_ACCESS_SECRET, {
    issuer: "homeledger",
  });
  if (typeof payload === "string") throw new Error("Bad token");
  // Admin console tokens are never valid on owner/tenant routes.
  if (payload.typ === "admin") throw new Error("Admin token on a user route");
  return {
    sub: payload.sub as string,
    role: payload.role as Role,
    app: payload.app as AppName,
  };
}

export function newOpaqueToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// ---------- Admin console tokens (separate audience and claim; never accepted as user tokens) ----------
export interface AdminClaims {
  sub: string;
  adminRole: AdminRole;
}
const ADMIN_AUDIENCE = "homeledger-admin";

export function signAdminToken(claims: AdminClaims): string {
  return jwt.sign({ ...claims, typ: "admin" }, config.JWT_ACCESS_SECRET, {
    expiresIn: config.ACCESS_TOKEN_TTL_SECONDS,
    issuer: "homeledger",
    audience: ADMIN_AUDIENCE,
  });
}

export function verifyAdminToken(token: string): AdminClaims {
  const payload = jwt.verify(token, config.JWT_ACCESS_SECRET, {
    issuer: "homeledger",
    audience: ADMIN_AUDIENCE,
  });
  if (typeof payload === "string" || payload.typ !== "admin")
    throw new Error("Not an admin token");
  return {
    sub: payload.sub as string,
    adminRole: payload.adminRole as AdminRole,
  };
}

// ---------- Admin two-factor sign-in: the short-lived ticket between the password step and the code step ----------
const ADMIN_2FA_AUDIENCE = "homeledger-admin-2fa";

/** `pw` ties the ticket to the current password, so changing the password voids tickets already handed out. */
export function signAdminTwoFactorChallenge(adminId: string, passwordHash: string, ttlSeconds: number): string {
  return jwt.sign({ typ: "admin-2fa", pw: passwordFingerprint(passwordHash) }, config.JWT_ACCESS_SECRET, {
    subject: adminId,
    expiresIn: ttlSeconds,
    issuer: "homeledger",
    audience: ADMIN_2FA_AUDIENCE,
  });
}

export function verifyAdminTwoFactorChallenge(token: string): { sub: string; pw: string } {
  const payload = jwt.verify(token, config.JWT_ACCESS_SECRET, { issuer: "homeledger", audience: ADMIN_2FA_AUDIENCE });
  if (typeof payload === "string" || payload.typ !== "admin-2fa" || !payload.sub || typeof payload.pw !== "string") throw new Error("Not a 2FA ticket");
  return { sub: payload.sub, pw: payload.pw };
}

export const passwordFingerprint = (passwordHash: string) => crypto.createHash("sha256").update(`pw:${passwordHash}`).digest("base64url").slice(0, 16);
