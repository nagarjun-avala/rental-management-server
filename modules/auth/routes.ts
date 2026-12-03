import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { config } from "../../config";
import { APPS, APP_HEADER, loginSchema, registerSchema, type AppName } from "../../contracts";
import { badRequest, notFound } from "../../lib/errors";
import { parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { authUser, requireAuth } from "../../middleware/auth";
import * as auth from "./service";

export const authRouter = Router();

const limiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: config.NODE_ENV === "test" ? 10_000 : 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: { code: "RATE_LIMITED", message: "Too many attempts. Try again in a few minutes." } },
});

/** Each frontend sends X-HomeLedger-App. The custom header also forces a CORS preflight, which blocks CSRF on cookie routes. */
function appOf(req: Request): AppName {
  const v = req.header(APP_HEADER);
  if (!v || !(APPS as readonly string[]).includes(v)) throw badRequest(`Missing or invalid ${APP_HEADER} header`);
  return v as AppName;
}

const cookieName = (app: AppName) => `hl_rt_${app}`;

function setRefreshCookie(res: Response, app: AppName, token: string) {
  res.cookie(cookieName(app), token, {
    httpOnly: true,
    secure: config.isProd,
    sameSite: "lax",
    path: "/",
    maxAge: config.REFRESH_TOKEN_TTL_DAYS * 86_400_000,
  });
}

function send(res: Response, app: AppName, issued: { accessToken: string; refreshToken: string; user: unknown }, status = 200) {
  setRefreshCookie(res, app, issued.refreshToken);
  res.status(status).json({ accessToken: issued.accessToken, user: issued.user });
}

authRouter.post("/register", limiter, async (req, res) => {
  const app = appOf(req);
  const input = parse(registerSchema, req.body);
  send(res, app, await auth.register(input, app, req.header("user-agent")), 201);
});

authRouter.post("/login", limiter, async (req, res) => {
  const app = appOf(req);
  const input = parse(loginSchema, req.body);
  send(res, app, await auth.login(input, app, req.header("user-agent")));
});

authRouter.post("/refresh", async (req, res) => {
  const app = appOf(req);
  const token = req.cookies?.[cookieName(app)];
  if (!token) {
    res.status(401).json({ error: { code: "UNAUTHORIZED", message: "Session expired" } });
    return;
  }
  try {
    send(res, app, await auth.refresh(token, app, req.header("user-agent")));
  } catch (e) {
    res.clearCookie(cookieName(app), { path: "/" });
    throw e;
  }
});

authRouter.post("/logout", async (req, res) => {
  const app = appOf(req);
  await auth.logout(req.cookies?.[cookieName(app)]);
  res.clearCookie(cookieName(app), { path: "/" });
  res.status(204).end();
});

authRouter.get("/me", requireAuth, async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: authUser(req).sub } });
  if (!user) throw notFound("User");
  res.json({ user: auth.toUserDTO(user) });
});
