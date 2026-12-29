/**
 * Turns an in-app notification into an email: subject = the notification title, body = its text, plus a button
 * into the right app (tenant or owner) and a footer with email settings and, for optional categories, a
 * one-click unsubscribe link (also sent as List-Unsubscribe headers, which Gmail and Outlook show).
 */
import crypto from "node:crypto";
import { NOTIFICATION_CATEGORIES, NOTIFICATION_CATEGORY_INFO, type NotificationCategory } from "../contracts";
import { config } from "../config";
import type { EmailMessage } from "./mailer";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The app a role signs in to. "ADMIN" is the admin console (admins only get account emails). */
export const appUrlFor = (role: string) =>
  (role === "OWNER" ? config.OWNER_APP_URL : role === "ADMIN" ? config.ADMIN_APP_URL : config.TENANT_APP_URL).replace(/\/$/, "");

// ---------- Unsubscribe links ----------
const key = () => crypto.createHash("sha256").update(`email-unsubscribe:${config.LINK_SIGNING_KEY ?? config.JWT_ACCESS_SECRET}`).digest();
const sign = (data: string) => crypto.createHmac("sha256", key()).update(data).digest("base64url").slice(0, 22);

export function unsubscribeToken(userId: string, category: NotificationCategory) {
  const data = Buffer.from(`${userId}:${category}`).toString("base64url");
  return `${data}.${sign(data)}`;
}

export function readUnsubscribeToken(token: string): { userId: string; category: NotificationCategory } | null {
  const [data, mac] = token.split(".");
  if (!data || !mac) return null;
  const want = sign(data);
  if (mac.length !== want.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want))) return null;
  const [userId, category] = Buffer.from(data, "base64url").toString().split(":");
  if (!userId || !(NOTIFICATION_CATEGORIES as readonly string[]).includes(category ?? "")) return null;
  return { userId, category: category as NotificationCategory };
}

export const unsubscribeUrl = (userId: string, category: NotificationCategory) =>
  `${config.PUBLIC_API_URL.replace(/\/$/, "")}/email/unsubscribe?t=${unsubscribeToken(userId, category)}`;

// ---------- The email ----------
export interface EmailContent {
  to: string;
  name: string;
  role: string;
  userId: string;
  category: NotificationCategory;
  title: string;
  body: string;
  link: string | null;
  /** Full URL for the button, instead of `link` inside the user's app (password reset and email change links). */
  url?: string;
  /** Button text. Default "Open in HomeLedger". */
  button?: string;
  /** Replaces the footer and its settings link, for emails to someone with no account (invites). */
  footer?: string;
}

export function renderEmail(n: EmailContent): EmailMessage {
  const app = appUrlFor(n.role);
  const url = n.url ?? (n.link ? `${app}${n.link.startsWith("/") ? "" : "/"}${n.link}` : `${app}/dashboard`);
  const button = n.button ?? "Open in HomeLedger";
  const settings = n.role === "ADMIN" ? `${app}/account` : `${app}/settings/notifications`;
  const info = NOTIFICATION_CATEGORY_INFO[n.category];
  const unsub = info.essential ? null : unsubscribeUrl(n.userId, n.category);
  const first = n.name.trim().split(/\s+/)[0] || "there";

  const why = n.footer
    ? n.footer
    : n.role === "ADMIN"
    ? "You're getting this because it's about your HomeLedger admin account."
    : info.essential
    ? `You're getting this because it's about your money, lease or account on HomeLedger.`
    : `You're getting this because emails for ${info.label.toLowerCase()} are on.`;

  const text = [
    `Hi ${first},`,
    "",
    n.title,
    ...(n.body ? ["", n.body] : []),
    "",
    `${button}: ${url}`,
    "",
    "--",
    why,
    ...(n.footer ? [] : [`${n.role === "ADMIN" ? "Account" : "Email settings"}: ${settings}`]),
    ...(unsub ? [`Stop these emails: ${unsub}`] : []),
  ].join("\n");

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(n.title)}</title></head>
<body style="margin:0;padding:0;background:#f1f4f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f4f9;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">
<tr><td style="background:#0b1631;border-radius:14px 14px 0 0;padding:18px 24px;color:#ffffff;font-size:17px;font-weight:700;letter-spacing:.2px">HomeLedger</td></tr>
<tr><td style="background:#ffffff;padding:28px 24px 24px;border-radius:0 0 14px 14px">
<p style="margin:0 0 14px;font-size:15px;color:#475569">Hi ${esc(first)},</p>
<h1 style="margin:0 0 10px;font-size:20px;line-height:1.35;color:#0f172a">${esc(n.title)}</h1>
${n.body ? `<p style="margin:0 0 22px;font-size:15px;line-height:1.55;color:#334155;white-space:pre-line">${esc(n.body)}</p>` : `<div style="height:12px"></div>`}
<a href="${esc(url)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:11px 20px;border-radius:10px">${esc(button)}</a>
</td></tr>
<tr><td style="padding:16px 8px;font-size:12px;line-height:1.6;color:#64748b;text-align:center">
${esc(why)}<br>
${n.footer ? "" : `<a href="${esc(settings)}" style="color:#64748b">${n.role === "ADMIN" ? "Account" : "Email settings"}</a>`}${unsub ? ` &middot; <a href="${esc(unsub)}" style="color:#64748b">Stop these emails</a>` : ""}
</td></tr>
</table></td></tr></table></body></html>`;

  return {
    to: n.to,
    subject: n.title,
    html,
    text,
    headers: unsub ? { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : undefined,
  };
}
