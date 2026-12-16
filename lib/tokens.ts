import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import type { AdminRole, Role } from "../generated/prisma/client";
import { config } from "../config";
import { z } from "zod";
import { APPS, type AppName } from "../contracts";

export interface AccessClaims {
  sub: string;
  role: Role;
  app: AppName;
}

const ROLE_OF_APP = { owner: "OWNER", tenant: "TENANT" } as const satisfies Record<AppName, Role>;

/**
 * Owner/tenant access tokens carry typ "user" and their app as the audience. Everything else signed with the same
 * secret (admin tokens, the admin 2FA sign-in ticket) has another typ or audience and is rejected here.
 */
const userClaimsSchema = z
  .object({
    typ: z.literal("user"),
    sub: z.string().min(1),
    role: z.enum(["OWNER", "TENANT"]),
    app: z.enum(APPS),
    aud: z.enum(APPS),
  })
  .refine((c) => c.aud === c.app && ROLE_OF_APP[c.app] === c.role, "Token claims don't match");

export function signAccessToken(claims: AccessClaims): string {
  return jwt.sign({ ...claims, typ: "user" }, config.JWT_ACCESS_SECRET, {
    algorithm: "HS256",
    expiresIn: config.ACCESS_TOKEN_TTL_SECONDS,
    issuer: "homeledger",
    audience: claims.app,
  });
}

export function verifyAccessToken(token: string): AccessClaims {
  const payload = jwt.verify(token, config.JWT_ACCESS_SECRET, {
    algorithms: ["HS256"],
    issuer: "homeledger",
    audience: [...APPS],
  });
  const c = userClaimsSchema.safeParse(payload);
  if (!c.success) throw new Error("Not an owner or tenant access token");
  return { sub: c.data.sub, role: c.data.role, app: c.data.app };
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
    algorithm: "HS256",
    expiresIn: config.ACCESS_TOKEN_TTL_SECONDS,
    issuer: "homeledger",
    audience: ADMIN_AUDIENCE,
  });
}

export function verifyAdminToken(token: string): AdminClaims {
  const payload = jwt.verify(token, config.JWT_ACCESS_SECRET, {
    algorithms: ["HS256"],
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
    algorithm: "HS256",
    expiresIn: ttlSeconds,
    issuer: "homeledger",
    audience: ADMIN_2FA_AUDIENCE,
  });
}

export function verifyAdminTwoFactorChallenge(token: string): { sub: string; pw: string } {
  const payload = jwt.verify(token, config.JWT_ACCESS_SECRET, { algorithms: ["HS256"], issuer: "homeledger", audience: ADMIN_2FA_AUDIENCE });
  if (typeof payload === "string" || payload.typ !== "admin-2fa" || !payload.sub || typeof payload.pw !== "string") throw new Error("Not a 2FA ticket");
  return { sub: payload.sub, pw: payload.pw };
}

export const passwordFingerprint = (passwordHash: string) => crypto.createHash("sha256").update(`pw:${passwordHash}`).digest("base64url").slice(0, 16);
