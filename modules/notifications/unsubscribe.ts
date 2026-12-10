/**
 * One-click unsubscribe from an optional email category, linked from every optional email's footer and sent as
 * List-Unsubscribe / List-Unsubscribe-Post headers. No sign-in: the link carries a signed token.
 *   GET  /email/unsubscribe?t=...   page with a "Stop these emails" button (link scanners only GET, so they can't unsubscribe anyone)
 *   POST /email/unsubscribe?t=...   unsubscribes (the button, and Gmail/Outlook's one-click unsubscribe)
 */
import { Router, type Response } from "express";
import { NOTIFICATION_CATEGORY_INFO, type NotificationCategory } from "../../contracts";
import { appUrlFor, readUnsubscribeToken } from "../../lib/email-template";
import { prisma } from "../../lib/prisma";
import { setEmailPreference } from "./routes";

export const emailRouter = Router();

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function page(res: Response, status: number, title: string, body: string) {
  res
    .status(status)
    .type("html")
    .send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="margin:0;background:#f1f4f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a">
<div style="max-width:460px;margin:48px auto;padding:0 16px"><div style="background:#0b1631;color:#fff;font-weight:700;padding:16px 22px;border-radius:14px 14px 0 0">HomeLedger</div>
<div style="background:#fff;padding:24px 22px;border-radius:0 0 14px 14px"><h1 style="font-size:20px;margin:0 0 10px">${esc(title)}</h1>${body}</div></div></body></html>`);
}

async function load(t: unknown) {
  const tok = typeof t === "string" ? readUnsubscribeToken(t) : null;
  if (!tok) return null;
  const user = await prisma.user.findUnique({ where: { id: tok.userId }, select: { id: true, role: true } });
  return user ? { ...tok, role: user.role } : null;
}

const invalid = (res: Response) => page(res, 400, "This link doesn't work", `<p style="color:#475569">It may be incomplete. You can change which emails you get under Email settings in HomeLedger.</p>`);

emailRouter.get("/unsubscribe", async (req, res) => {
  const t = await load(req.query.t);
  if (!t) return invalid(res);
  const info = NOTIFICATION_CATEGORY_INFO[t.category as NotificationCategory];
  page(
    res,
    200,
    `Stop emails about ${info.label.toLowerCase()}?`,
    `<p style="color:#475569;line-height:1.5">${esc(info.description)} You'll still see these in the HomeLedger app, and you'll still get emails about payments, leases and your account.</p>
<form method="post"><button type="submit" style="background:#2563eb;color:#fff;border:0;border-radius:10px;padding:11px 18px;font-size:15px;font-weight:600;cursor:pointer">Stop these emails</button></form>`,
  );
});

emailRouter.post("/unsubscribe", async (req, res) => {
  const t = await load(req.query.t);
  if (!t) return invalid(res);
  const info = NOTIFICATION_CATEGORY_INFO[t.category];
  if (!info.essential) await setEmailPreference(t.userId, t.category, false);
  const settings = `${appUrlFor(t.role)}/settings/notifications`;
  page(res, 200, "Done", `<p style="color:#475569;line-height:1.5">You won't get emails about ${esc(info.label.toLowerCase())} any more. You can turn them back on in <a href="${esc(settings)}" style="color:#2563eb">Email settings</a>.</p>`);
});
