import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../lib/prisma";
import { sendQueuedEmails } from "../lib/email-outbox";
import { setMailTransport, type EmailMessage } from "../lib/mailer";
import { RESET_COOLDOWN_MS, RESET_TTL_MS, resetTokenFor } from "../modules/auth/password";
import { FORGOT_PASSWORD_MESSAGE } from "../modules/auth/routes";
import { api, makeAdmin, resetDb, signup } from "./helpers";

const OWNER = { "x-homeledger-app": "owner" };
const TENANT = { "x-homeledger-app": "tenant" };
const ADMIN = { "x-homeledger-app": "admin" };

let outbox: EmailMessage[] = [];
const fake = {
  name: "fake",
  async send(msg: EmailMessage) {
    outbox.push(msg);
    return { id: `msg_${outbox.length}` };
  },
};

beforeEach(async () => {
  await resetDb();
  outbox = [];
  setMailTransport(fake);
});
afterEach(() => {
  setMailTransport(undefined);
  vi.useRealTimers();
});

const cookieOf = (res: { headers: Record<string, unknown> }) => ([] as string[]).concat((res.headers["set-cookie"] as string[]) ?? [])[0];

async function forgot(email: string, headers = TENANT) {
  return api().post("/auth/password/forgot").set(headers).send({ email });
}

/** Asks for a reset and returns the token from the emailed link. */
async function resetLink(email: string, headers = TENANT) {
  const before = outbox.length;
  expect((await forgot(email, headers)).status).toBe(202);
  await sendQueuedEmails();
  const msg = outbox[before];
  if (!msg) throw new Error("no reset email sent");
  const m = /(https?:\/\/\S+\/reset-password#token=([A-Za-z0-9_-]+))/.exec(msg.text);
  if (!m) throw new Error(`no link in ${msg.text}`);
  return { token: m[2]!, msg, url: m[1]! };
}

const reset = (token: string, password = "new-password-1", headers = TENANT) => api().post("/auth/password/reset").set(headers).send({ token, password });
const login = (email: string, password: string, headers = TENANT) => api().post("/auth/login").set(headers).send({ email, password });
const refresh = (cookie: string, headers = TENANT) => api().post("/auth/refresh").set(headers).set("Cookie", cookie);

describe("forgot password", () => {
  it("answers the same for known, unknown and disabled emails, and only emails the real account", async () => {
    const t = await signup("TENANT");
    const disabled = await signup("TENANT");
    await prisma.user.update({ where: { id: disabled.user.id }, data: { isActive: false } });

    const known = await forgot(t.email);
    const unknown = await forgot("nobody@example.com");
    const off = await forgot(disabled.email);
    for (const r of [known, unknown, off]) {
      expect(r.status).toBe(202);
      expect(r.body).toEqual({ message: FORGOT_PASSWORD_MESSAGE });
    }
    expect(await prisma.passwordResetToken.count()).toBe(1);
    await sendQueuedEmails();
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.to).toBe(t.email);
    expect(outbox[0]!.subject).toBe("Reset your HomeLedger password");
    expect(outbox[0]!.html).toContain("Reset password");
  });

  it("validates the email but still doesn't reveal accounts", async () => {
    const r = await forgot("not-an-email");
    expect(r.status).toBe(400);
    expect((await api().post("/auth/password/forgot").send({ email: "a@b.com" })).status).toBe(400); // app header required
  });

  it("stores only a hash of the token, and links open the app for the account's role", async () => {
    const owner = await signup("OWNER");
    // Email is unique per role: the tenant app's form only resets tenant accounts.
    const before = outbox.length;
    expect((await forgot(owner.email, TENANT)).status).toBe(202);
    await sendQueuedEmails();
    expect(outbox.length).toBe(before);
    const { token, url } = await resetLink(owner.email, OWNER);
    expect(url).toMatch(/^http:\/\/localhost:3001\/reset-password#token=/);
    const row = await prisma.passwordResetToken.findFirstOrThrow();
    expect(row.app).toBe("owner");
    expect(row.tokenHash).not.toContain(token);
    expect(JSON.stringify(row)).not.toContain(token);
    expect(token).toBe(resetTokenFor(row.id));
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBeLessThanOrEqual(RESET_TTL_MS + 1000);
    // No in-app notification for the request itself.
    expect(await prisma.notification.count({ where: { userId: owner.user.id } })).toBe(0);

    // Only accepted from the owner app.
    expect((await reset(token, "new-password-1", TENANT)).status).toBe(400);
    expect((await reset(token, "new-password-1", OWNER)).status).toBe(204);
    expect((await login(owner.email, "new-password-1", OWNER)).status).toBe(200);
  });

  it("throttles repeat requests per account and keeps only the newest link working", async () => {
    const t = await signup("TENANT");
    const first = await resetLink(t.email);
    await forgot(t.email); // within the cooldown: dropped silently
    expect(await prisma.passwordResetToken.count()).toBe(1);

    // A minute later (backdate the first request rather than fake the clock: the outbox compares with the database's clock).
    await prisma.passwordResetToken.updateMany({ data: { createdAt: new Date(Date.now() - RESET_COOLDOWN_MS - 1000) } });
    const second = await resetLink(t.email);
    expect(await prisma.passwordResetToken.count()).toBe(2);
    expect((await reset(first.token)).status).toBe(400);
    expect((await reset(second.token)).status).toBe(204);
  });

  it("doesn't send a link that was replaced before the email went out", async () => {
    const t = await signup("TENANT");
    await forgot(t.email);
    await prisma.passwordResetToken.updateMany({ data: { consumedAt: new Date() } });
    expect(await sendQueuedEmails()).toMatchObject({ sent: 0, skipped: 1 });
    expect(outbox).toHaveLength(0);
  });

  it("queues nothing when email isn't set up", async () => {
    setMailTransport(null);
    const t = await signup("TENANT");
    expect((await forgot(t.email)).status).toBe(202);
    expect(await prisma.passwordResetToken.count()).toBe(0);
  });
});

describe("reset password", () => {
  it("sets the new password, works once, signs out every session and sends a notice", async () => {
    const t = await signup("TENANT");
    const second = cookieOf(await login(t.email, "password123"));
    const { token } = await resetLink(t.email);

    const r = await reset(token);
    expect(r.status).toBe(204);
    expect((await login(t.email, "password123")).status).toBe(401);
    expect((await login(t.email, "new-password-1")).status).toBe(200);

    // Single use.
    const again = await reset(token, "another-password");
    expect(again.status).toBe(400);
    expect(again.body.error.message).toMatch(/expired or was already used/);

    // Both earlier sessions are gone.
    expect((await refresh(t.cookie)).status).toBe(401);
    expect((await refresh(second)).status).toBe(401);

    // "Password changed" notice: in-app and email.
    const n = await prisma.notification.findFirstOrThrow({ where: { userId: t.user.id, type: "account.password_changed" } });
    expect(n.title).toBe("Your password was changed");
    await sendQueuedEmails();
    expect(outbox.at(-1)!.subject).toBe("Your password was changed");
    expect(outbox.at(-1)!.text).toContain("http://localhost:3000/settings/security");
  });

  it("rejects expired links", async () => {
    const t = await signup("TENANT");
    const { token } = await resetLink(t.email);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + RESET_TTL_MS + 1000 });
    expect((await reset(token)).status).toBe(400);
    vi.useRealTimers();
    expect((await login(t.email, "password123")).status).toBe(200);
  });

  it("rejects unknown tokens, weak passwords and disabled accounts", async () => {
    const t = await signup("TENANT");
    expect((await reset("x".repeat(43))).status).toBe(400);
    const { token } = await resetLink(t.email);
    const weak = await reset(token, "short");
    expect(weak.status).toBe(400);
    expect(weak.body.error.details.fieldErrors.password).toBeTruthy();
    await prisma.user.update({ where: { id: t.user.id }, data: { isActive: false } });
    expect((await reset(token)).status).toBe(400);
  });

  it("only one of two simultaneous submits of the same link succeeds", async () => {
    const t = await signup("TENANT");
    const { token } = await resetLink(t.email);
    const [a, b] = await Promise.all([reset(token, "first-password-1"), reset(token, "second-password-2")]);
    expect([a.status, b.status].sort()).toEqual([204, 400]);
  });
});

describe("change password", () => {
  const change = (token: string, body: object, cookie?: string, headers = TENANT) => {
    const req = api().post("/auth/password/change").set(headers).auth(token, { type: "bearer" });
    if (cookie) req.set("Cookie", cookie);
    return req.send(body);
  };

  it("needs the current password and a valid, different new one", async () => {
    const t = await signup("TENANT");
    const wrong = await change(t.token, { currentPassword: "nope-nope", newPassword: "new-password-1" }, t.cookie);
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.details.fieldErrors.currentPassword).toBeTruthy();
    const weak = await change(t.token, { currentPassword: "password123", newPassword: "short" }, t.cookie);
    expect(weak.status).toBe(400);
    const same = await change(t.token, { currentPassword: "password123", newPassword: "password123" }, t.cookie);
    expect(same.status).toBe(400);
    expect(same.body.error.details.fieldErrors.newPassword).toBeTruthy();
    expect((await api().post("/auth/password/change").set(TENANT).send({ currentPassword: "password123", newPassword: "new-password-1" })).status).toBe(401);
    // An owner token can't be used through the tenant app header.
    const o = await signup("OWNER");
    expect((await change(o.token, { currentPassword: "password123", newPassword: "new-password-1" }, undefined, TENANT)).status).toBe(400);
  });

  it("keeps this session, signs out the others, voids reset links and sends a notice", async () => {
    const t = await signup("TENANT");
    const other = cookieOf(await login(t.email, "password123"));
    await forgot(t.email);

    const r = await change(t.token, { currentPassword: "password123", newPassword: "new-password-1" }, t.cookie);
    expect(r.status).toBe(204);
    expect((await refresh(t.cookie)).status).toBe(200);
    expect((await refresh(other)).status).toBe(401);
    expect((await login(t.email, "new-password-1")).status).toBe(200);
    expect(await prisma.passwordResetToken.count({ where: { consumedAt: null } })).toBe(0);

    await sendQueuedEmails();
    const subjects = outbox.map((m) => m.subject);
    expect(subjects).toContain("Your password was changed");
    expect(subjects).not.toContain("Reset your HomeLedger password"); // voided before it went out
  });

  it("signs out every session when no refresh cookie comes with the request", async () => {
    const t = await signup("OWNER");
    const r = await change(t.token, { currentPassword: "password123", newPassword: "new-password-1" }, undefined, OWNER);
    expect(r.status).toBe(204);
    expect((await refresh(t.cookie, OWNER)).status).toBe(401);
  });
});

describe("admin change own password", () => {
  it("needs the current password, keeps this session, signs out others and is audited", async () => {
    const a = await makeAdmin("SUPPORT");
    const second = await api().post("/admin/auth/login").set(ADMIN).send({ email: a.admin.email, password: "password123" });
    const otherCookie = cookieOf(second);
    const call = (body: object) => api().post("/admin/auth/password").set(ADMIN).set("Cookie", a.cookie).auth(a.token, { type: "bearer" }).send(body);

    expect((await call({ currentPassword: "wrong-one", newPassword: "a-long-new-password" })).status).toBe(400);
    expect((await call({ currentPassword: "password123", newPassword: "short-pass" })).status).toBe(400); // admins need 12+
    expect((await call({ currentPassword: "password123", newPassword: "a-long-new-password" })).status).toBe(204);

    expect((await api().post("/admin/auth/refresh").set(ADMIN).set("Cookie", a.cookie)).status).toBe(200);
    expect((await api().post("/admin/auth/refresh").set(ADMIN).set("Cookie", otherCookie)).status).toBe(401);
    expect((await api().post("/admin/auth/login").set(ADMIN).send({ email: a.admin.email, password: "a-long-new-password" })).status).toBe(200);
    const log = await prisma.adminAuditLog.findFirstOrThrow({ where: { action: "admin.password.change" } });
    expect(log).toMatchObject({ adminId: a.admin.id, targetId: a.admin.id });
    // A user token can't call it.
    const u = await signup("TENANT");
    expect((await api().post("/admin/auth/password").set(ADMIN).auth(u.token, { type: "bearer" }).send({ currentPassword: "password123", newPassword: "a-long-new-password" })).status).toBe(401);
  });
});
