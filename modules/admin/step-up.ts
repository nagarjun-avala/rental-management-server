import type { NextFunction, Request, RequestHandler, Response } from "express";
import rateLimit from "express-rate-limit";
import bcrypt from "bcryptjs";
import { STEP_UP_CODE_REQUIRED, adminStepUpSchema } from "../../contracts";
import { config } from "../../config";
import { HttpError, badRequest } from "../../lib/errors";
import { parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { currentAdmin } from "./guard";
import { useAnyCode } from "./two-factor";

/** Wrong passwords or codes on team actions, per admin: 10 per 15 minutes (successful checks don't count). */
const stepUpLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: config.NODE_ENV === "test" ? 10_000 : 10,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `step-up:${req.admin?.id ?? "anonymous"}`,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: { code: "RATE_LIMITED", message: "Too many attempts. Try again in a few minutes." } },
});

async function checkStepUp(req: Request) {
  const input = parse(adminStepUpSchema, req.body ?? {});
  const admin = await prisma.admin.findUniqueOrThrow({ where: { id: currentAdmin(req).id } });
  if (!(await bcrypt.compare(input.currentPassword, admin.passwordHash))) {
    throw badRequest("Your password is incorrect", { formErrors: [], fieldErrors: { currentPassword: ["Your password is incorrect"] } });
  }
  if (!admin.totpEnabledAt) return;
  if (!input.code) {
    throw new HttpError(400, STEP_UP_CODE_REQUIRED, "Enter a code from your authenticator app", {
      formErrors: [],
      fieldErrors: { code: ["Enter a code from your authenticator app or a recovery code"] },
    });
  }
  if (!(await useAnyCode(admin, input.code))) {
    throw badRequest("That code didn't work", { formErrors: [], fieldErrors: { code: ["That code didn't work, or it was already used"] } });
  }
}

/**
 * Super admins' team actions (add an admin, change a role or status, temporary password, 2FA reset) need the acting
 * admin's own password again, plus a 2FA code when their 2FA is on (audit M4). A stolen access token alone can't
 * create admins or take over another admin's account.
 */
export const requireStepUp: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
  void stepUpLimiter(req, res, (err?: unknown) => {
    if (err) return next(err);
    checkStepUp(req).then(() => next(), next);
  });
};
