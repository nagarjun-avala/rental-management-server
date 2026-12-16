import type { CookieOptions, Response } from "express";
import { config } from "../config";

/**
 * Refresh cookies only travel to the auth routes that read them (L6), not with every API request.
 * Older cookies were set at "/"; setting or clearing one also clears that copy, so browsers move over on their next refresh.
 */
export const userCookiePath = () => `${config.COOKIE_PATH_PREFIX}/auth`;
export const adminCookiePath = () => `${config.COOKIE_PATH_PREFIX}/admin/auth`;

export function setScopedCookie(res: Response, name: string, value: string, path: string, options: CookieOptions) {
  res.cookie(name, value, { ...options, path });
  if (path !== "/") res.clearCookie(name, { path: "/" });
}

export function clearScopedCookie(res: Response, name: string, path: string) {
  res.clearCookie(name, { path });
  if (path !== "/") res.clearCookie(name, { path: "/" });
}
