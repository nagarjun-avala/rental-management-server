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
