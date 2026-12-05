import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import type { Role } from "../../generated/prisma/client";
import { config } from "../config";
import type { AppName } from "../contracts";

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
  const payload = jwt.verify(token, config.JWT_ACCESS_SECRET, { issuer: "homeledger" });
  if (typeof payload === "string") throw new Error("Bad token");
  return { sub: payload.sub as string, role: payload.role as Role, app: payload.app as AppName };
}

export function newOpaqueToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}
