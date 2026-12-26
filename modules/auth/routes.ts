import { Router, type Request, type Response } from "express";
import { limiter as rateLimit, loginAccountLimiter, refreshLimiter, signupLimiter } from "../../lib/rate-limit";
import { config } from "../../config";
import {
  APPS,
  APP_HEADER,
  CLIENT_HEADER,
  NATIVE_CLIENT,
  changePasswordSchema,
  confirmEmailChangeSchema,
  emailChangeSchema,
  forgotPasswordSchema,
  giveConsentsSchema,
  closeAccountSchema,
  loginSchema,
  nativeRefreshSchema,
  registerSchema,
  resetPasswordSchema,
  updateProfileSchema,
  type AppName,
  type EmailChangeStatusDTO,
  type EmailChangedDTO,
} from "../../contracts";
import { clearScopedCookie, setScopedCookie, userCookiePath } from "../../lib/cookies";
import { emailEnabled } from "../../lib/mailer";
import { invalidateListings } from "../listings/cache";
import { logger } from "../../lib/logger";
import { badRequest, notFound } from "../../lib/errors";
import { parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { authUser, requireAuth } from "../../middleware/auth";
import * as auth from "./service";
import * as password from "./password";
import * as emailChange from "./email-change";
import * as consents from "../consents/service";
import * as privacy from "../privacy/service";

export const authRouter = Router();

const limiter = rateLimit("auth", { windowMs: 15 * 60_000, limit: 30, message: "Too many attempts. Try again in a few minutes." });

/** Forgot password: per IP, on top of the per-account throttle in password.ts. */
const forgotLimiter = rateLimit("forgot-password", { windowMs: 15 * 60_000, limit: 5, message: "Too many reset requests. Try again in a few minutes." });

/** Each frontend sends X-HomeLedger-App. The custom header also forces a CORS preflight, which blocks CSRF on cookie routes. */
function appOf(req: Request): AppName {
  const v = req.header(APP_HEADER);
  if (!v || !(APPS as readonly string[]).includes(v)) throw badRequest(`Missing or invalid ${APP_HEADER} header`);
  return v as AppName;
}

const cookieName = (app: AppName) => `hl_rt_${app}`;

function setRefreshCookie(res: Response, app: AppName, token: string) {
  setScopedCookie(res, cookieName(app), token, userCookiePath(), {
    httpOnly: true,
    secure: config.isProd,
    sameSite: "lax",
    maxAge: config.REFRESH_TOKEN_TTL_DAYS * 86_400_000,
  });
}

const isNative = (req: Request) => req.header(CLIENT_HEADER) === NATIVE_CLIENT;

/**
 * The refresh token this request presents: the body for native clients, the app's cookie for browsers.
 * Never mixed, so a native-style request can't read a browser's cookie session back as JSON.
 */
function presentedRefreshToken(req: Request, app: AppName, required: boolean): string | undefined {
  if (!isNative(req)) return req.cookies?.[cookieName(app)];
  const token = (req.body as { refreshToken?: unknown } | undefined)?.refreshToken;
  if (token === undefined && !required) return undefined;
  return parse(nativeRefreshSchema, { refreshToken: token }).refreshToken;
}

function send(req: Request, res: Response, app: AppName, issued: { accessToken: string; refreshToken: string; user: unknown }, status = 200) {
  if (isNative(req)) {
    res.setHeader("Cache-Control", "no-store");
    res.status(status).json({ accessToken: issued.accessToken, refreshToken: issued.refreshToken, user: issued.user });
    return;
  }
  setRefreshCookie(res, app, issued.refreshToken);
  res.status(status).json({ accessToken: issued.accessToken, user: issued.user });
}

authRouter.post("/register", limiter, signupLimiter, async (req, res) => {
  const app = appOf(req);
  const input = parse(registerSchema, req.body);
  send(req, res, app, await auth.register(input, app, req.header("user-agent"), req.ip), 201);
});

authRouter.post("/login", limiter, loginAccountLimiter, async (req, res) => {
  const app = appOf(req);
  const input = parse(loginSchema, req.body);
  send(req, res, app, await auth.login(input, app, req.header("user-agent")));
});

authRouter.post("/refresh", refreshLimiter, async (req, res) => {
  const app = appOf(req);
  let token: string | undefined;
  try {
    token = presentedRefreshToken(req, app, true);
  } catch {
    token = undefined;
  }
  if (!token) {
    res.status(401).json({ error: { code: "UNAUTHORIZED", message: "Session expired" } });
    return;
  }
  try {
    send(req, res, app, await auth.refresh(token, app, req.header("user-agent")));
  } catch (e) {
    clearScopedCookie(res, cookieName(app), userCookiePath());
    throw e;
  }
});

authRouter.post("/logout", async (req, res) => {
  const app = appOf(req);
  await auth.logout(presentedRefreshToken(req, app, false));
  clearScopedCookie(res, cookieName(app), userCookiePath());
  res.status(204).end();
});

authRouter.get("/me", requireAuth, async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: authUser(req).sub } });
  if (!user) throw notFound("User");
  res.json({ user: auth.toUserDTO(user) });
});

// ---------- Consents (contracts/legal.ts) ----------
/** The user's consent log and which purposes still need consent (none given, withdrawn, or the text changed). */
authRouter.get("/consents", requireAuth, async (req, res) => {
  res.json(await consents.consentStatus(authUser(req).sub));
});

/** Give consent again, after a text changed (or for accounts made before the consent log existed). */
authRouter.post("/consents", requireAuth, async (req, res) => {
  const claims = authUser(req);
  const input = parse(giveConsentsSchema, req.body);
  await consents.recordConsents(prisma, claims.sub, input.purposes, { app: claims.app, ip: req.ip, userAgent: req.header("user-agent") });
  req.log.info({ purposes: input.purposes }, "Consents given");
  res.status(201).json(await consents.consentStatus(claims.sub));
});

// ---------- Your data (Settings → Privacy) ----------
const exportLimiter = rateLimit("data-export", { windowMs: 60 * 60_000, limit: 10, message: "Too many downloads. Try again in an hour." });

/** Download everything HomeLedger holds about my account, as a JSON file. */
authRouter.get("/me/export", exportLimiter, requireAuth, async (req, res) => {
  const me = authUser(req);
  const data = await privacy.exportMyData(me.sub);
  req.log.info("Data export downloaded");
  res.setHeader("Content-Disposition", `attachment; filename="homeledger-${me.app}-data-${new Date().toISOString().slice(0, 10)}.json"`);
  res.setHeader("Cache-Control", "no-store");
  res.json(data);
});

/** Can the account be closed now? Lists open leases, invoices, disputes... that must be settled first. */
authRouter.get("/me/close", requireAuth, async (req, res) => {
  const me = authUser(req);
  res.json(await privacy.closureCheck(me.sub, me.role));
});

/** Withdraw consent and close the account: erases personal data, keeps records the other party or the law needs. */
authRouter.post("/me/close", limiter, requireAuth, async (req, res) => {
  const app = appOf(req);
  const me = authUser(req);
  if (me.app !== app) throw badRequest(`Missing or invalid ${APP_HEADER} header`);
  const input = parse(closeAccountSchema, req.body);
  await privacy.closeAccount(me.sub, input.password, { app, ip: req.ip });
  req.log.info("Account closed by the user");
  clearScopedCookie(res, cookieName(app), userCookiePath());
  res.status(204).end();
});

// ---------- Profile (Settings → Profile) ----------
/** Name and phone. Email changes need a confirmed link: /email/change below. */
authRouter.patch("/me", requireAuth, async (req, res) => {
  const input = parse(updateProfileSchema, req.body);
  const id = authUser(req).sub;
  const before = await prisma.user.findUnique({ where: { id }, select: { name: true, isActive: true } });
  if (!before || !before.isActive) throw notFound("User");
  const user = await prisma.user.update({
    where: { id },
    data: { ...(input.name !== undefined ? { name: input.name } : {}), ...(input.phone !== undefined ? { phone: input.phone } : {}) },
  });
  // Listing pages and search cards show the owner's name.
  if (user.role === "OWNER" && user.name !== before.name) await invalidateListings();
  req.log.info({ fields: Object.keys(input).filter((k) => input[k as keyof typeof input] !== undefined) }, "Profile updated");
  res.json({ user: auth.toUserDTO(user) });
});

authRouter.get("/email/change", requireAuth, async (req, res) => {
  const body: EmailChangeStatusDTO = { pending: await emailChange.pendingEmailChange({ kind: "user", id: authUser(req).sub }), emailEnabled: emailEnabled() };
  res.json(body);
});

/** Emails a confirmation link to the new address. The email changes only when that link is opened. */
authRouter.post("/email/change", limiter, requireAuth, async (req, res) => {
  const app = appOf(req);
  const claims = authUser(req);
  if (claims.app !== app) throw badRequest(`Missing or invalid ${APP_HEADER} header`);
  const input = parse(emailChangeSchema, req.body);
  const pending = await emailChange.requestEmailChange({ kind: "user", id: claims.sub }, input, req.ip);
  res.status(202).json({ pending, emailEnabled: true } satisfies EmailChangeStatusDTO);
});

authRouter.delete("/email/change", requireAuth, async (req, res) => {
  await emailChange.cancelEmailChange({ kind: "user", id: authUser(req).sub });
  res.status(204).end();
});

/** From the emailed link. Needs no session: the link may be opened on another device. */
authRouter.post("/email/confirm", limiter, async (req, res) => {
  const app = appOf(req);
  const { token } = parse(confirmEmailChangeSchema, req.body);
  const done = await emailChange.confirmEmailChange(token, app, req.ip);
  req.log.info({ userId: done.account.id }, "Email changed");
  res.json({ email: done.newEmail } satisfies EmailChangedDTO);
});

// ---------- Passwords ----------
export const FORGOT_PASSWORD_MESSAGE = "If an account uses this email, we've sent a link to reset its password. It works for 30 minutes.";

/**
 * Always 202 with the same body, and the work happens after the response, so neither the answer nor its timing
 * shows whether the email has an account. The emailed link opens the app for the account's role.
 */
authRouter.post("/password/forgot", forgotLimiter, async (req, res) => {
  const app = appOf(req);
  const { email } = parse(forgotPasswordSchema, req.body);
  const job = password.requestPasswordReset(email, app, req.ip).catch((err) => logger.error({ err }, "Password reset request failed"));
  // Tests wait for the work so they can check what was queued.
  if (config.NODE_ENV === "test") await job;
  res.status(202).json({ message: FORGOT_PASSWORD_MESSAGE });
});

authRouter.post("/password/reset", limiter, async (req, res) => {
  const app = appOf(req);
  const input = parse(resetPasswordSchema, req.body);
  await password.resetPassword(input, app);
  // Every session was revoked, including any in this browser.
  clearScopedCookie(res, cookieName(app), userCookiePath());
  res.status(204).end();
});

authRouter.post("/password/change", limiter, requireAuth, async (req, res) => {
  const app = appOf(req);
  const claims = authUser(req);
  if (claims.app !== app) throw badRequest(`Missing or invalid ${APP_HEADER} header`);
  const input = parse(changePasswordSchema, req.body);
  await password.changePassword(claims.sub, input, presentedRefreshToken(req, app, false));
  res.status(204).end();
});
