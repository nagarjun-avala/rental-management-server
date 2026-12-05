import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import type { Role, User } from "../../generated/prisma/client";
import { config } from "../../config";
import { prisma } from "../../lib/prisma";
import { conflict, forbidden, unauthorized } from "../../lib/errors";
import { hashToken, newOpaqueToken, signAccessToken } from "../../lib/tokens";
import type { AppName, LoginInput, RegisterInput, UserDTO } from "../../contracts";

/** Which roles may sign in to which frontend. Admins use the admin app only. */
const APP_ROLES: Record<AppName, Role[]> = {
  owner: ["OWNER"],
  tenant: ["TENANT"],
  admin: ["ADMIN"],
};
const APP_FOR_ROLE: Record<Role, string> = { OWNER: "owner", TENANT: "tenant", ADMIN: "admin" };
/** A rotated token presented again within this window is treated as a benign race (two tabs), not theft. */
const REUSE_GRACE_MS = 10_000;

export function toUserDTO(u: User): UserDTO {
  return { id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role, createdAt: u.createdAt.toISOString() };
}

async function issueTokens(user: User, app: AppName, familyId: string, userAgent?: string) {
  const refreshToken = newOpaqueToken();
  const row = await prisma.refreshToken.create({
    data: {
      userId: user.id,
      tokenHash: hashToken(refreshToken),
      familyId,
      app,
      userAgent: userAgent?.slice(0, 300),
      expiresAt: new Date(Date.now() + config.REFRESH_TOKEN_TTL_DAYS * 86_400_000),
    },
  });
  const accessToken = signAccessToken({ sub: user.id, role: user.role, app });
  return { accessToken, refreshToken, refreshTokenId: row.id, user: toUserDTO(user) };
}

export async function register(input: RegisterInput, app: AppName, userAgent?: string) {
  if (app === "admin") throw forbidden("Admin accounts are created by the HomeLedger team");
  if (!APP_ROLES[app].includes(input.role)) {
    throw forbidden(`Use the ${APP_FOR_ROLE[input.role]} app to create this account`);
  }
  const existing = await prisma.user.findUnique({ where: { email: input.email } });
  if (existing) throw conflict("An account with this email already exists");
  const user = await prisma.user.create({
    data: {
      name: input.name,
      email: input.email,
      phone: input.phone,
      role: input.role,
      passwordHash: await bcrypt.hash(input.password, 12),
    },
  });
  return issueTokens(user, app, crypto.randomUUID(), userAgent);
}

// Constant-ish time for unknown emails so login timing doesn't reveal which emails exist.
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", 12);

export async function login(input: LoginInput, app: AppName, userAgent?: string) {
  const user = await prisma.user.findUnique({ where: { email: input.email } });
  const ok = await bcrypt.compare(input.password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !ok) throw unauthorized("Email or password is incorrect");
  if (!user.isActive) throw forbidden("This account is disabled");
  if (!APP_ROLES[app].includes(user.role)) {
    if (app === "admin") throw unauthorized("Email or password is incorrect");
    throw forbidden(`This is a ${user.role.toLowerCase()} account. Sign in from the ${APP_FOR_ROLE[user.role]} app.`);
  }
  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  return issueTokens(user, app, crypto.randomUUID(), userAgent);
}

export async function refresh(presented: string, app: AppName, userAgent?: string) {
  const row = await prisma.refreshToken.findUnique({ where: { tokenHash: hashToken(presented) }, include: { user: true } });
  if (!row || row.app !== app) throw unauthorized("Session expired");

  if (row.revokedAt) {
    const benignRace = row.replacedBy && Date.now() - row.revokedAt.getTime() < REUSE_GRACE_MS;
    if (!benignRace) {
      // Reuse of a rotated token: assume it was stolen and kill every session in this family.
      await prisma.refreshToken.updateMany({ where: { familyId: row.familyId, revokedAt: null }, data: { revokedAt: new Date() } });
    }
    throw unauthorized("Session expired");
  }
  if (row.expiresAt < new Date() || !row.user.isActive) throw unauthorized("Session expired");

  // Atomically claim the token so two concurrent refreshes cannot both rotate it.
  const claimed = await prisma.refreshToken.updateMany({ where: { id: row.id, revokedAt: null }, data: { revokedAt: new Date() } });
  if (claimed.count === 0) throw unauthorized("Session expired");

  const issued = await issueTokens(row.user, app, row.familyId, userAgent);
  await prisma.refreshToken.update({ where: { id: row.id }, data: { replacedBy: issued.refreshTokenId } });
  return issued;
}

export async function logout(presented: string | undefined) {
  if (!presented) return;
  const row = await prisma.refreshToken.findUnique({ where: { tokenHash: hashToken(presented) } });
  if (row) {
    await prisma.refreshToken.updateMany({ where: { familyId: row.familyId, revokedAt: null }, data: { revokedAt: new Date() } });
  }
}
