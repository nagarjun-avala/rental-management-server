import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { Prisma, type Role, type User } from "../../generated/prisma/client";
import { config } from "../../config";
import { prisma } from "../../lib/prisma";
import { conflict, forbidden, unauthorized } from "../../lib/errors";
import { hashToken, newOpaqueToken, signAccessToken } from "../../lib/tokens";
import { CONSENT_PURPOSES, type AppName, type LoginInput, type RegisterInput, type UserDTO } from "../../contracts";
import { recordConsents } from "../consents/service";

/**
 * Which role each frontend signs in to. HomeLedger staff are admins, not users, and sign in through /admin/auth.
 * Email is unique per role, so one person can have a tenant account and an owner account with the same email:
 * two separate accounts (own password, KYC and HomeTrust score), and each app only ever sees its own.
 */
export const ROLE_FOR_APP: Record<AppName, Role> = { owner: "OWNER", tenant: "TENANT" };
const APP_FOR_ROLE: Record<Role, string> = { OWNER: "owner", TENANT: "tenant" };
const OTHER_ROLE: Record<Role, Role> = { OWNER: "TENANT", TENANT: "OWNER" };
const article = (word: string) => (/^[aeiou]/.test(word) ? "an" : "a");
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

export async function register(input: RegisterInput, app: AppName, userAgent?: string, ip?: string) {
  if (ROLE_FOR_APP[app] !== input.role) {
    throw forbidden(`Use the ${APP_FOR_ROLE[input.role]} app to create this account`);
  }
  const taken = () => conflict(`You already have ${article(app)} ${app} account with this email. Sign in instead.`);
  const existing = await prisma.user.findUnique({ where: { email_role: { email: input.email, role: input.role } } });
  if (existing) throw taken();
  let user: User;
  try {
    const passwordHash = await bcrypt.hash(input.password, 12);
    // The account and its sign-up consents (terms, privacy, HomeTrust: each a separate ticked box, checked by
    // registerSchema) are created together, so no account exists without its consent log.
    user = await prisma.$transaction(async (tx) => {
      const u = await tx.user.create({
        data: { name: input.name, email: input.email, phone: input.phone, role: input.role, passwordHash },
      });
      await recordConsents(tx, u.id, CONSENT_PURPOSES, { app, ip, userAgent });
      return u;
    });
  } catch (err) {
    // Two sign-ups with the same email raced: the unique (email, role) index kept one.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw taken();
    throw err;
  }
  return issueTokens(user, app, crypto.randomUUID(), userAgent);
}

// Constant-ish time for unknown emails so login timing doesn't reveal which emails exist.
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", 12);

export async function login(input: LoginInput, app: AppName, userAgent?: string) {
  const role = ROLE_FOR_APP[app];
  const user = await prisma.user.findUnique({ where: { email_role: { email: input.email, role } } });
  // No account for this app's role: if the email and password belong to the person's other account, say so
  // (as before email was unique per role). Either way exactly one bcrypt runs, so timing shows nothing.
  const other = user ? null : await prisma.user.findUnique({ where: { email_role: { email: input.email, role: OTHER_ROLE[role] } } });
  const ok = await bcrypt.compare(input.password, (user ?? other)?.passwordHash ?? DUMMY_HASH);
  if (!user && other && ok) {
    const has = APP_FOR_ROLE[other.role];
    throw forbidden(`This email has ${article(has)} ${has} account, not ${article(app)} ${app} account. Create ${article(app)} ${app} account here, or sign in from the ${has} app.`);
  }
  if (!user || !ok) throw unauthorized("Email or password is incorrect");
  if (!user.isActive) throw forbidden("This account is disabled");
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
