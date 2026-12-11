import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../lib/prisma";
import { sendQueuedEmails } from "../lib/email-outbox";
import { setMailTransport, type EmailMessage } from "../lib/mailer";
import { EMAIL_CHANGE_COOLDOWN_MS, EMAIL_CHANGE_TTL_MS, EMAIL_TAKEN, emailChangeTokenFor } from "../modules/auth/email-change";
import * as cache from "../lib/cache";
import { api, createProperty, createRentListing, makeAdmin, resetDb, signup } from "./helpers";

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
  vi.restoreAllMocks();
});

const login = (email: string, password: string, headers = TENANT) => api().post("/auth/login").set(headers).send({ email, password });
const requestChange = (token: string, newEmail: string, currentPassword = "password123", headers = TENANT) =>
  api().post("/auth/email/change").set(headers).auth(token, { type: "bearer" }).send({ newEmail, currentPassword });
const confirm = (token: string, headers = TENANT) => api().post("/auth/email/confirm").set(headers).send({ token });

/** The token from the newest confirmation email sent to `to`. */
async function confirmLink(to: string) {
  await sendQueuedEmails();
  const msg = [...outbox].reverse().find((m) => m.to === to && m.subject === "Confirm your new HomeLedger email");
  if (!msg) throw new Error(`no confirmation email to ${to}`);
  const m = /(https?:\/\/\S+\/confirm-email#token=([A-Za-z0-9_-]+))/.exec(msg.text);
  if (!m) throw new Error(`no link in ${msg.text}`);
  return { token: m[2]!, url: m[1]!, msg };
}

describe("profile: name and phone", () => {
  it("updates name and phone, clears the phone, and validates", async () => {
    const t = await signup("TENANT");
    const patch = (body: object) => api().patch("/auth/me").auth(t.token, { type: "bearer" }).send(body);

    const r = await patch({ name: "  Asha Rao ", phone: "9876543210" });
    expect(r.status).toBe(200);
    expect(r.body.user).toMatchObject({ name: "Asha Rao", phone: "9876543210", email: t.email });

    expect((await patch({ phone: "" })).body.user.phone).toBeNull();
    expect((await patch({ phone: "+919876543210" })).body.user.phone).toBe("+919876543210");
    expect((await patch({ phone: null })).body.user.phone).toBeNull();

    const bad = await patch({ phone: "12345" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.fieldErrors.phone).toBeTruthy();
    expect((await patch({ name: "A" })).status).toBe(400);
    expect((await patch({})).status).toBe(400);
    // Email isn't changed here.
    await patch({ name: "Asha", email: "other@example.com" });
    const me = await api().get("/auth/me").auth(t.token, { type: "bearer" });
    expect(me.body.user).toMatchObject({ name: "Asha", email: t.email });
    expect((await api().patch("/auth/me").send({ name: "Nobody" })).status).toBe(401);
  });

  it("an owner's new name shows on their listings straight away (listing cache cleared)", async () => {
    const o = await signup("OWNER");
    const p = await createProperty(o.token);
    const listing = await createRentListing(o.token, p.id);
    const spy = vi.spyOn(cache, "invalidateNamespace");
    await api().patch("/auth/me").auth(o.token, { type: "bearer" }).send({ phone: "9876543210" });
    expect(spy).not.toHaveBeenCalled(); // phone isn't on listings
    await api().patch("/auth/me").auth(o.token, { type: "bearer" }).send({ name: "Ravi Kumar" });
    expect(spy).toHaveBeenCalledWith("listings:search", "listings:detail");
    const t = await signup("TENANT");
    const view = await api().get(`/listings/${listing.id}`).auth(t.token, { type: "bearer" });
    expect(JSON.stringify(view.body)).toContain("Ravi Kumar");
  });
});

describe("email change (owners and tenants)", () => {
  it("emails a link to the new address and changes nothing until it's opened", async () => {
    const t = await signup("TENANT");
    const r = await requestChange(t.token, "  New.Me@Example.com ");
    expect(r.status).toBe(202);
    expect(r.body.pending.newEmail).toBe("new.me@example.com");

    const status = await api().get("/auth/email/change").auth(t.token, { type: "bearer" });
    expect(status.body).toMatchObject({ pending: { newEmail: "new.me@example.com" }, emailEnabled: true });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: t.user.id } })).email).toBe(t.email);

    const { token, url, msg } = await confirmLink("new.me@example.com");
    expect(url).toMatch(/^http:\/\/localhost:3000\/confirm-email#token=/);
    expect(msg.text).toContain(t.email);
    const row = await prisma.emailChangeRequest.findFirstOrThrow();
    expect(JSON.stringify(row)).not.toContain(token);
    expect(token).toBe(emailChangeTokenFor(row.id));
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBeLessThanOrEqual(EMAIL_CHANGE_TTL_MS + 1000);

    // Still signs in with the old address before confirming.
    expect((await login(t.email, "password123")).status).toBe(200);
    expect((await login("new.me@example.com", "password123")).status).toBe(401);
  });

  it("applies on confirm: new sign-in email, old address notified, audit row, reset links voided, sessions kept", async () => {
    const t = await signup("TENANT");
    await api().post("/auth/password/forgot").set(TENANT).send({ email: t.email });
    expect(await prisma.passwordResetToken.count({ where: { consumedAt: null } })).toBe(1);
    await requestChange(t.token, "moved@example.com");
    const { token } = await confirmLink("moved@example.com");

    const c = await confirm(token);
    expect(c.status).toBe(200);
    expect(c.body).toEqual({ email: "moved@example.com" });
    expect((await login("moved@example.com", "password123")).status).toBe(200);
    expect((await login(t.email, "password123")).status).toBe(401);

    // Old address gets a notice.
    await sendQueuedEmails();
    const notice = outbox.find((m) => m.to === t.email && m.subject === "Your HomeLedger email was changed");
    expect(notice).toBeTruthy();
    expect(notice!.text).toContain("moved@example.com");
    expect(notice!.text).toContain("contact HomeLedger support");
    // In-app notice only (no second email to the new address).
    const n = await prisma.notification.findFirstOrThrow({ where: { userId: t.user.id, type: "account.email_changed" } });
    expect(n.link).toBe("/settings/profile");
    expect(outbox.filter((m) => m.to === "moved@example.com")).toHaveLength(1);

    // Audit log: self-service, no admin.
    const audit = await prisma.adminAuditLog.findFirstOrThrow({ where: { action: "user.email.change" } });
    expect(audit).toMatchObject({ adminId: null, targetType: "user", targetId: t.user.id, note: `${t.email} → moved@example.com` });
    // ...and admins see it in the audit list and on the user's page.
    const admin = await makeAdmin("SUPER_ADMIN");
    const list = await api().get("/admin/audit").auth(admin.token, { type: "bearer" });
    expect(list.body.items[0]).toMatchObject({ action: "user.email.change", admin: null });
    const page = await api().get(`/admin/users/${t.user.id}`).auth(admin.token, { type: "bearer" });
    expect(page.body.history.some((h: { action: string }) => h.action === "user.email.change")).toBe(true);

    // Reset links sent to the old address stop working.
    expect(await prisma.passwordResetToken.count({ where: { consumedAt: null } })).toBe(0);
    // The session that asked stays signed in.
    expect((await api().get("/auth/me").auth(t.token, { type: "bearer" })).body.user.email).toBe("moved@example.com");
    // Single use.
    expect((await confirm(token)).status).toBe(400);
  });

  it("needs the right password and a new, free address", async () => {
    const t = await signup("TENANT");
    const other = await signup("TENANT");
    const wrong = await requestChange(t.token, "x@example.com", "wrong-password");
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.details.fieldErrors.currentPassword).toBeTruthy();
    const same = await requestChange(t.token, t.email.toUpperCase());
    expect(same.status).toBe(400);
    expect(same.body.error.details.fieldErrors.newEmail).toBeTruthy();
    const taken = await requestChange(t.token, other.email);
    expect(taken.status).toBe(409);
    expect(taken.body.error.message).toBe(EMAIL_TAKEN);
    expect((await requestChange(t.token, "not-an-email")).status).toBe(400);
    expect(await prisma.emailChangeRequest.count()).toBe(0);
  });

  it("lets a tenant take an address an owner account uses (email is unique per role)", async () => {
    const t = await signup("TENANT");
    const o = await signup("OWNER");
    expect((await requestChange(t.token, o.email)).status).toBe(202);
    const { token } = await confirmLink(o.email);
    expect((await confirm(token)).status).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: t.user.id } })).email).toBe(o.email);
  });

  it("rejects the link if another account took the address before it was opened", async () => {
    const t = await signup("TENANT");
    await requestChange(t.token, "contested@example.com");
    const { token } = await confirmLink("contested@example.com");
    await signup("TENANT", { email: "contested@example.com" });
    const r = await confirm(token);
    expect(r.status).toBe(409);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: t.user.id } })).email).toBe(t.email);
    expect(await prisma.adminAuditLog.count()).toBe(0);
  });

  it("links are app-bound, expire, and only the newest works; cancel voids it", async () => {
    const o = await signup("OWNER");
    await requestChange(o.token, "first@example.com", "password123", OWNER);
    const first = await confirmLink("first@example.com");
    expect(first.url).toMatch(/^http:\/\/localhost:3001\/confirm-email/);
    expect((await confirm(first.token, TENANT)).status).toBe(400);

    // Cooldown, then a newer request replaces the first.
    expect((await requestChange(o.token, "second@example.com", "password123", OWNER)).status).toBe(429);
    await prisma.emailChangeRequest.updateMany({ data: { createdAt: new Date(Date.now() - EMAIL_CHANGE_COOLDOWN_MS - 1000) } });
    await requestChange(o.token, "second@example.com", "password123", OWNER);
    const second = await confirmLink("second@example.com");
    expect((await confirm(first.token, OWNER)).status).toBe(400);

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + EMAIL_CHANGE_TTL_MS + 1000 });
    expect((await confirm(second.token, OWNER)).status).toBe(400);
    vi.useRealTimers();

    await prisma.emailChangeRequest.updateMany({ data: { createdAt: new Date(Date.now() - EMAIL_CHANGE_COOLDOWN_MS - 1000) } });
    await requestChange(o.token, "third@example.com", "password123", OWNER);
    const third = await confirmLink("third@example.com");
    expect((await api().delete("/auth/email/change").auth(o.token, { type: "bearer" })).status).toBe(204);
    expect((await api().get("/auth/email/change").auth(o.token, { type: "bearer" })).body.pending).toBeNull();
    expect((await confirm(third.token, OWNER)).status).toBe(400);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: o.user.id } })).email).toBe(o.email);
  });

  it("doesn't send a confirmation that was replaced or cancelled before it went out", async () => {
    const t = await signup("TENANT");
    await requestChange(t.token, "late@example.com");
    await api().delete("/auth/email/change").auth(t.token, { type: "bearer" });
    expect(await sendQueuedEmails()).toMatchObject({ sent: 0, skipped: 1 });
  });

  it("is refused when email isn't set up", async () => {
    setMailTransport(null);
    const t = await signup("TENANT");
    expect((await api().get("/auth/email/change").auth(t.token, { type: "bearer" })).body.emailEnabled).toBe(false);
    const r = await requestChange(t.token, "x@example.com");
    expect(r.status).toBe(503);
    expect(await prisma.emailChangeRequest.count()).toBe(0);
  });

  it("only one of two simultaneous opens of the same link applies it", async () => {
    const t = await signup("TENANT");
    await requestChange(t.token, "race@example.com");
    const { token } = await confirmLink("race@example.com");
    const [a, b] = await Promise.all([confirm(token), confirm(token)]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    expect(await prisma.adminAuditLog.count({ where: { action: "user.email.change" } })).toBe(1);
  });
});

describe("admin: own name and email", () => {
  it("changes own name (audited)", async () => {
    const a = await makeAdmin("SUPPORT");
    const r = await api().patch("/admin/auth/me").set(ADMIN).auth(a.token, { type: "bearer" }).send({ name: "Priya Support" });
    expect(r.status).toBe(200);
    expect(r.body.admin.name).toBe("Priya Support");
    const audit = await prisma.adminAuditLog.findFirstOrThrow({ where: { action: "admin.name.change" } });
    expect(audit).toMatchObject({ adminId: a.admin.id, targetId: a.admin.id, note: `${a.admin.name} → Priya Support` });
    expect((await api().patch("/admin/auth/me").set(ADMIN).auth(a.token, { type: "bearer" }).send({ name: "" })).status).toBe(400);
    // A user token can't use it.
    const t = await signup("TENANT");
    expect((await api().patch("/admin/auth/me").set(ADMIN).auth(t.token, { type: "bearer" }).send({ name: "Hacker" })).status).toBe(401);
  });

  it("changes own email with a confirmed link to the admin console, audited, old address notified", async () => {
    const a = await makeAdmin("FINANCE");
    const other = await makeAdmin("SUPPORT");
    const ask = (newEmail: string, currentPassword = "password123") =>
      api().post("/admin/auth/email/change").set(ADMIN).auth(a.token, { type: "bearer" }).send({ newEmail, currentPassword });

    expect((await ask(other.admin.email)).status).toBe(409);
    expect((await ask("new-admin@example.com", "wrong")).status).toBe(400);
    // An owner/tenant account using the address doesn't block an admin (separate tables).
    const t = await signup("TENANT");
    expect((await ask(t.email)).status).toBe(202);
    await prisma.emailChangeRequest.updateMany({ data: { createdAt: new Date(Date.now() - EMAIL_CHANGE_COOLDOWN_MS - 1000) } });
    expect((await ask("new-admin@example.com")).status).toBe(202);

    const { token, url } = await confirmLink("new-admin@example.com");
    expect(url).toMatch(/^http:\/\/localhost:3002\/confirm-email#token=/);
    // Not accepted by the tenant/owner route.
    expect((await confirm(token, TENANT)).status).toBe(400);
    const c = await api().post("/admin/auth/email/confirm").set(ADMIN).send({ token });
    expect(c.status).toBe(200);
    expect(c.body.email).toBe("new-admin@example.com");

    const me = await api().get("/admin/auth/me").auth(a.token, { type: "bearer" });
    expect(me.body.admin.email).toBe("new-admin@example.com");
    const signIn = await api().post("/admin/auth/login").set(ADMIN).send({ email: "new-admin@example.com", password: "password123" });
    expect(signIn.status).toBe(200);

    const audit = await prisma.adminAuditLog.findFirstOrThrow({ where: { action: "admin.email.change" } });
    expect(audit).toMatchObject({ adminId: a.admin.id, targetType: "admin", targetId: a.admin.id });
    await sendQueuedEmails();
    const notice = outbox.find((m) => m.to === a.admin.email && m.subject === "Your HomeLedger email was changed");
    expect(notice).toBeTruthy();
    expect(notice!.text).toContain("http://localhost:3002/account");
    expect(notice!.text).not.toContain("unsubscribe");
  });
});
