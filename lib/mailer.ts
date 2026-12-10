/**
 * Sends one email through the provider picked by EMAIL_DRIVER (config.ts). Provider-agnostic: callers pass a
 * rendered message and get back the provider's message id, or an error to retry.
 *   none    no provider set up: nothing is queued or sent (lib/email-outbox.ts checks emailEnabled()).
 *   log     prints the email to the log. Development.
 *   smtp    any SMTP service (Brevo, Amazon SES SMTP, Zoho, Mailgun, Gmail app password...), via nodemailer.
 *   resend  Resend's HTTP API.
 * Tests can swap the transport with setMailTransport().
 */
import nodemailer from "nodemailer";
import { config } from "../config";
import { logger } from "./logger";

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
}

export interface MailTransport {
  name: string;
  send(msg: EmailMessage): Promise<{ id: string | null }>;
}

/** Errors the provider will keep returning (bad address, rejected sender): don't retry. */
export class PermanentEmailError extends Error {}

const logTransport: MailTransport = {
  name: "log",
  async send(msg) {
    logger.info({ to: msg.to, subject: msg.subject, text: msg.text }, "Email (log driver, not sent)");
    return { id: null };
  },
};

function smtpTransport(): MailTransport {
  const t = nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_SECURE,
    auth: config.SMTP_USER ? { user: config.SMTP_USER, pass: config.SMTP_PASS ?? "" } : undefined,
    pool: true,
    maxConnections: 2,
  });
  return {
    name: "smtp",
    async send(msg) {
      try {
        const info = await t.sendMail({ from: config.EMAIL_FROM, replyTo: config.EMAIL_REPLY_TO, ...msg });
        return { id: info.messageId ?? null };
      } catch (err) {
        const code = (err as { responseCode?: number }).responseCode;
        // 5xx from the server means the message was refused (bad mailbox, sender not allowed): retrying won't help.
        if (code && code >= 500 && code < 600) throw new PermanentEmailError((err as Error).message);
        throw err;
      }
    },
  };
}

function resendTransport(): MailTransport {
  return {
    name: "resend",
    async send(msg) {
      const res = await fetch(`${config.RESEND_API_URL}/emails`, {
        method: "POST",
        headers: { authorization: `Bearer ${config.RESEND_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          from: config.EMAIL_FROM,
          to: [msg.to],
          subject: msg.subject,
          html: msg.html,
          text: msg.text,
          reply_to: config.EMAIL_REPLY_TO,
          headers: msg.headers,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
      if (res.ok) return { id: body.id ?? null };
      const why = `Resend ${res.status}: ${body.message ?? res.statusText}`;
      // 429 (rate limit) and 5xx are worth retrying; other 4xx (bad address, unverified domain) are not.
      if (res.status === 429 || res.status >= 500) throw new Error(why);
      throw new PermanentEmailError(why);
    },
  };
}

let transport: MailTransport | null | undefined;

function build(): MailTransport | null {
  switch (config.emailDriver) {
    case "smtp":
      return smtpTransport();
    case "resend":
      return resendTransport();
    case "log":
      return logTransport;
    default:
      return null;
  }
}

/** The transport in use, or null when email is off (EMAIL_DRIVER=none / nothing configured). */
export function mailTransport(): MailTransport | null {
  if (transport === undefined) transport = build();
  return transport;
}

export const emailEnabled = () => mailTransport() !== null;

/** Tests: route email through a fake (or null to turn email off). */
export function setMailTransport(t: MailTransport | null | undefined) {
  transport = t;
}
