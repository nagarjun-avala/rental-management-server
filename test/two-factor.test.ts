import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../lib/prisma";
import { sendQueuedEmails } from "../lib/email-outbox";
import { setMailTransport, type EmailMessage } from "../lib/mailer";
import { base32Decode, base32Encode, currentStep, decryptSecret, encryptSecret, totpAt, verifyTotp } from "../lib/totp";
import { TWO_FACTOR_MAX_FAILURES } from "../modules/admin/two-factor";
import { api, makeAdmin, resetDb } from "./helpers";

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
const login = (email: string, password = "password123") => api().post("/admin/auth/login").set(ADMIN).send({ email, password });
const login2fa = (challengeToken: string, body: { code?: string; recoveryCode?: string }) =>
  api().post("/admin/auth/login/2fa").set(ADMIN).send({ challengeToken, ...body });
const codeFor = (secret: string, offset = 0) => totpAt(secret, currentStep() + offset);

/** Turns on 2FA for a signed-in admin and returns the secret and recovery codes. */
async function enable2fa(token: string, cookie?: string) {
  const setup = await api().post("/admin/auth/2fa/setup").set(ADMIN).auth(token, { type: "bearer" });
  expect(setup.status).toBe(200);
  const secret = setup.body.secret as string;
  let req = api().post("/admin/auth/2fa/enable").set(ADMIN).auth(token, { type: "bearer" });
  if (cookie) req = req.set("Cookie", cookie);
  const on = await req.send({ code: codeFor(secret) });
  expect(on.status).toBe(200);
  return { secret, codes: on.body.codes as string[], setup: setup.body };
}

describe("TOTP", () => {
  it("matches the RFC 6238 test vectors", () => {
    const secret = base32Encode(Buffer.from("12345678901234567890"));
    // RFC 6238 appendix B (SHA-1), last 6 digits.
    expect(totpAt(secret, Math.floor(59 / 30))).toBe("287082");
    expect(totpAt(secret, Math.floor(1111111109 / 30))).toBe("081804");
    expect(totpAt(secret, Math.floor(2000000000 / 30))).toBe("279037");
    expect(base32Decode(secret).toString()).toBe("12345678901234567890");
  });

  it("accepts one step of drift, refuses used steps, and encrypts secrets at rest", () => {
    const secret = base32Encode(Buffer.from("12345678901234567890"));
    const now = 1_111_111_109_000;
    const step = Math.floor(now / 30_000);
    expect(verifyTotp(secret, totpAt(secret, step - 1), null, now)).toBe(step - 1);
    expect(verifyTotp(secret, totpAt(secret, step + 1), null, now)).toBe(step + 1);
    expect(verifyTotp(secret, totpAt(secret, step - 2), null, now)).toBeNull();
    expect(verifyTotp(secret, totpAt(secret, step), step, now)).toBeNull();
    expect(verifyTotp(secret, "abc123", null, now)).toBeNull();
    const enc = encryptSecret(secret);
    expect(enc).not.toContain(secret);
    expect(decryptSecret(enc)).toBe(secret);
    expect(decryptSecret(enc.slice(0, -2) + "xx")).toBeNull();
  });
});

describe("admin two-factor setup", () => {
  it("shows a QR code, turns on with a code, gives recovery codes, signs out other sessions and is audited", async () => {
    const { token, admin, cookie } = await makeAdmin("SUPPORT");
    const other = cookieOf(await login(admin.email));
    expect((await api().get("/admin/auth/2fa").auth(token, { type: "bearer" })).body).toEqual({ enabled: false, enabledAt: null, recoveryCodesLeft: 0 });

    const { secret, codes, setup } = await enable2fa(token, cookie);
    expect(setup.otpauthUrl).toContain(`secret=${secret}`);
    expect(setup.otpauthUrl).toContain("issuer=HomeLedger%20Admin");
    expect(setup.qrSvg).toContain("<svg");
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);

    const row = await prisma.admin.findUniqueOrThrow({ where: { id: admin.id } });
    expect(row.totpSecret).not.toContain(secret);
    expect(row.totpPendingSecret).toBeNull();
    const stored = await prisma.adminRecoveryCode.findMany({ where: { adminId: admin.id } });
    expect(stored.map((c) => c.codeHash)).not.toContain(codes[0]);

    // This session stays, the other is signed out.
    expect((await api().post("/admin/auth/refresh").set(ADMIN).set("Cookie", cookie)).status).toBe(200);
    expect((await api().post("/admin/auth/refresh").set(ADMIN).set("Cookie", other)).status).toBe(401);

    const me = await api().get("/admin/auth/me").auth(token, { type: "bearer" });
    expect(me.body.admin.twoFactorEnabled).toBe(true);
    expect(await prisma.adminAuditLog.count({ where: { action: "admin.2fa.enable", targetId: admin.id } })).toBe(1);

    await sendQueuedEmails();
    expect(outbox.map((m) => m.subject)).toContain("Two-factor sign-in is on for your HomeLedger admin account");
    expect(outbox[0]!.to).toBe(admin.email);
  });

  it("refuses a wrong code, an expired setup, and a second setup once on", async () => {
    const { token, admin } = await makeAdmin("SUPPORT");
    const setup = await api().post("/admin/auth/2fa/setup").set(ADMIN).auth(token, { type: "bearer" });
    const secret = setup.body.secret as string;
    const wrong = String((Number(codeFor(secret)) + 1) % 1_000_000).padStart(6, "0");
    expect((await api().post("/admin/auth/2fa/enable").set(ADMIN).auth(token, { type: "bearer" }).send({ code: wrong })).status).toBe(400);
    expect((await api().post("/admin/auth/2fa/enable").set(ADMIN).auth(token, { type: "bearer" }).send({ code: "12" })).status).toBe(400);

    await prisma.admin.update({ where: { id: admin.id }, data: { totpPendingAt: new Date(Date.now() - 60 * 60_000) } });
    const late = await api().post("/admin/auth/2fa/enable").set(ADMIN).auth(token, { type: "bearer" }).send({ code: codeFor(secret) });
    expect(late.status).toBe(400);
    expect(late.body.error.message).toMatch(/expired/);

    await enable2fa(token);
    expect((await api().post("/admin/auth/2fa/setup").set(ADMIN).auth(token, { type: "bearer" })).status).toBe(409);
  });
});

describe("admin sign-in with two-factor", () => {
  it("asks for a code after the password, and a code works only once", async () => {
    const { token, admin } = await makeAdmin("SUPPORT");
    const { secret } = await enable2fa(token);

    const first = await login(admin.email);
    expect(first.status).toBe(200);
    expect(first.body.twoFactorRequired).toBe(true);
    expect(first.body.accessToken).toBeUndefined();
    expect(cookieOf(first)).toBeUndefined();

    // Wrong password still fails the same way as before.
    expect((await login(admin.email, "wrong-password")).status).toBe(401);

    // The code used to turn 2FA on can't sign in again; the next step's can.
    const reused = await login2fa(first.body.challengeToken, { code: codeFor(secret) });
    expect(reused.status).toBe(401);
    const ok = await login2fa(first.body.challengeToken, { code: codeFor(secret, 1) });
    expect(ok.status).toBe(200);
    expect(ok.body.accessToken).toBeTruthy();
    expect(ok.body.admin.twoFactorEnabled).toBe(true);
    expect(cookieOf(ok)).toMatch(/^hl_rt_admin=/);

    const again = await login2fa((await login(admin.email)).body.challengeToken, { code: codeFor(secret, 1) });
    expect(again.status).toBe(401);
  });

  it("rejects forged, expired and stale tickets", async () => {
    const { token, admin } = await makeAdmin("SUPPORT");
    const { secret } = await enable2fa(token);
    expect((await login2fa("not-a-real-ticket-at-all", { code: codeFor(secret, 1) })).status).toBe(401);
    // A user access token is not a ticket.
    expect((await login2fa(token, { code: codeFor(secret, 1) })).status).toBe(401);

    const t = (await login(admin.email)).body.challengeToken;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 6 * 60_000 });
    expect((await login2fa(t, { code: codeFor(secret) })).status).toBe(401);
    vi.useRealTimers();

    // Changing the password voids tickets handed out before.
    const t2 = (await login(admin.email)).body.challengeToken;
    await prisma.admin.update({ where: { id: admin.id }, data: { passwordHash: "$2a$04$abcdefghijklmnopqrstuuJ6v1tqQh0dQ7V5Cq9V1y8b9cHkzxJQe" } });
    expect((await login2fa(t2, { code: codeFor(secret, 1) })).status).toBe(401);
  });

  it("signs in with a recovery code once, audits it and emails the admin", async () => {
    const { token, admin } = await makeAdmin("SUPPORT");
    const { codes } = await enable2fa(token);
    const t = (await login(admin.email)).body.challengeToken;
    const ok = await login2fa(t, { recoveryCode: codes[3]!.toLowerCase().replace("-", " ") });
    expect(ok.status).toBe(200);
    expect((await login2fa((await login(admin.email)).body.challengeToken, { recoveryCode: codes[3]! })).status).toBe(401);

    const entry = await prisma.adminAuditLog.findFirstOrThrow({ where: { action: "admin.2fa.recovery_code.use" } });
    expect(entry.adminId).toBe(admin.id);
    expect(entry.note).toBe("9 recovery codes left");
    const status = await api().get("/admin/auth/2fa").auth(ok.body.accessToken, { type: "bearer" });
    expect(status.body.recoveryCodesLeft).toBe(9);
    await sendQueuedEmails();
    expect(outbox.map((m) => m.subject)).toContain("A recovery code was used to sign in");
  });

  it(`pauses the code step after ${TWO_FACTOR_MAX_FAILURES} wrong codes`, async () => {
    const { token, admin } = await makeAdmin("SUPPORT");
    const { secret } = await enable2fa(token);
    const t = (await login(admin.email)).body.challengeToken;
    const wrong = String((Number(codeFor(secret, 1)) + 7) % 1_000_000).padStart(6, "0");
    for (let i = 0; i < TWO_FACTOR_MAX_FAILURES; i++) expect((await login2fa(t, { code: wrong })).status).toBe(401);
    const locked = await login2fa(t, { code: codeFor(secret, 1) });
    expect(locked.status).toBe(429);
    expect(locked.body.error.message).toMatch(/Too many wrong codes/);
  });
});

describe("turning two-factor off and new recovery codes", () => {
  it("needs the password and a code to turn off", async () => {
    const { token, admin } = await makeAdmin("SUPPORT");
    const { secret, codes } = await enable2fa(token);
    const off = (body: object) => api().post("/admin/auth/2fa/disable").set(ADMIN).auth(token, { type: "bearer" }).send(body);
    expect((await off({ currentPassword: "nope", code: codeFor(secret, 1) })).status).toBe(400);
    expect((await off({ currentPassword: "password123", code: "000000" })).status).toBe(400);
    const done = await off({ currentPassword: "password123", code: codes[0] });
    expect(done.status).toBe(200);
    expect(done.body.enabled).toBe(false);
    expect(await prisma.adminRecoveryCode.count({ where: { adminId: admin.id } })).toBe(0);
    expect((await login(admin.email)).body.accessToken).toBeTruthy();
    expect(await prisma.adminAuditLog.count({ where: { action: "admin.2fa.disable" } })).toBe(1);
  });

  it("makes new recovery codes and the old ones stop working", async () => {
    const { token, admin } = await makeAdmin("SUPPORT");
    const { secret, codes } = await enable2fa(token);
    const r = await api().post("/admin/auth/2fa/recovery-codes").set(ADMIN).auth(token, { type: "bearer" }).send({ code: codeFor(secret, 1) });
    expect(r.status).toBe(200);
    expect(r.body.codes).toHaveLength(10);
    expect(r.body.codes).not.toContain(codes[0]);
    expect((await login2fa((await login(admin.email)).body.challengeToken, { recoveryCode: codes[0]! })).status).toBe(401);
    expect((await login2fa((await login(admin.email)).body.challengeToken, { recoveryCode: r.body.codes[0] })).status).toBe(200);
    expect(await prisma.adminAuditLog.count({ where: { action: "admin.2fa.recovery_codes.regenerate" } })).toBe(1);
  });
});

describe("super admin: reset another admin's two-factor", () => {
  it("switches it off, signs them out, audits and emails; only super admins, never on yourself", async () => {
    const boss = await makeAdmin("SUPER_ADMIN");
    const { token, admin, cookie } = await makeAdmin("SUPPORT");
    await enable2fa(token, cookie);
    const reset = (as: string, id: string) => api().post(`/admin/team/${id}/2fa/reset`).auth(as, { type: "bearer" }).send({ currentPassword: "password123", note: "Lost phone" });

    expect((await reset(token, admin.id)).status).toBe(403);
    expect((await reset(boss.token, boss.admin.id)).status).toBe(403);
    const r = await reset(boss.token, admin.id);
    expect(r.status).toBe(200);
    expect(r.body.twoFactorEnabled).toBe(false);
    expect((await reset(boss.token, admin.id)).status).toBe(409);

    expect((await api().post("/admin/auth/refresh").set(ADMIN).set("Cookie", cookie)).status).toBe(401);
    expect((await login(admin.email)).body.accessToken).toBeTruthy();
    const entry = await prisma.adminAuditLog.findFirstOrThrow({ where: { action: "admin.2fa.reset" } });
    expect(entry.adminId).toBe(boss.admin.id);
    expect(entry.targetId).toBe(admin.id);
    expect(entry.note).toBe("Lost phone");
    await sendQueuedEmails();
    const mail = outbox.find((m) => m.subject === "Your two-factor sign-in was reset");
    expect(mail?.to).toBe(admin.email);
    expect(mail?.text).toContain(boss.admin.name);
  });
});

describe("super admin: temporary password", () => {
  it("returns a password once, signs the admin out, forces a new password before anything else", async () => {
    const boss = await makeAdmin("SUPER_ADMIN");
    const { admin, cookie } = await makeAdmin("TRUST_SAFETY");
    const set = await api().post(`/admin/team/${admin.id}/temporary-password`).auth(boss.token, { type: "bearer" }).send({ currentPassword: "password123" });
    expect(set.status).toBe(200);
    const temp = set.body.temporaryPassword as string;
    expect(temp).toMatch(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
    expect(set.body.admin.mustChangePassword).toBe(true);
    expect(set.headers["cache-control"]).toBe("no-store");

    // Old password and old sessions stop working.
    expect((await login(admin.email)).status).toBe(401);
    expect((await api().post("/admin/auth/refresh").set(ADMIN).set("Cookie", cookie)).status).toBe(401);

    const signin = await login(admin.email, temp);
    expect(signin.status).toBe(200);
    expect(signin.body.admin.mustChangePassword).toBe(true);
    const t = signin.body.accessToken as string;
    // Only /me and changing the password are allowed until then.
    expect((await api().get("/admin/auth/me").auth(t, { type: "bearer" })).status).toBe(200);
    const blocked = await api().get("/admin/users").auth(t, { type: "bearer" });
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe("PASSWORD_CHANGE_REQUIRED");
    expect((await api().get("/admin/auth/2fa").auth(t, { type: "bearer" })).status).toBe(403);

    const changed = await api()
      .post("/admin/auth/password")
      .set(ADMIN)
      .set("Cookie", cookieOf(signin)!)
      .auth(t, { type: "bearer" })
      .send({ currentPassword: temp, newPassword: "my-own-new-password" });
    expect(changed.status).toBe(204);
    expect((await api().get("/admin/users").auth(t, { type: "bearer" })).status).toBe(200);
    const row = await prisma.admin.findUniqueOrThrow({ where: { id: admin.id } });
    expect(row.mustChangePassword).toBe(false);
    expect(row.temporaryPasswordExpiresAt).toBeNull();

    const audit = await prisma.adminAuditLog.findMany({ where: { targetId: admin.id }, orderBy: { createdAt: "asc" } });
    expect(audit.map((a) => a.action)).toEqual(["admin.password.temporary", "admin.password.change"]);
    expect(audit[0]!.adminId).toBe(boss.admin.id);
    expect(audit[1]!.note).toBe("Replaced a temporary password");

    await sendQueuedEmails();
    const mail = outbox.find((m) => m.subject === "A temporary password was set for your admin account");
    expect(mail?.to).toBe(admin.email);
    expect(mail?.text).not.toContain(temp);
  });

  it("expires, keeps 2FA on, and is super-admin only and never on yourself", async () => {
    const boss = await makeAdmin("SUPER_ADMIN");
    const support = await makeAdmin("SUPPORT");
    const { secret } = await enable2fa(support.token);
    const tp = (as: string, id: string) => api().post(`/admin/team/${id}/temporary-password`).auth(as, { type: "bearer" }).send({ currentPassword: "password123" });
    expect((await tp(support.token, boss.admin.id)).status).toBe(403);
    expect((await tp(boss.token, boss.admin.id)).status).toBe(403);

    const temp = (await tp(boss.token, support.admin.id)).body.temporaryPassword as string;
    // 2FA still applies with a temporary password.
    const first = await login(support.admin.email, temp);
    expect(first.body.twoFactorRequired).toBe(true);
    const ok = await login2fa(first.body.challengeToken, { code: codeFor(secret, 1) });
    expect(ok.body.admin.mustChangePassword).toBe(true);

    await prisma.admin.update({ where: { id: support.admin.id }, data: { temporaryPasswordExpiresAt: new Date(Date.now() - 1000) } });
    const late = await login(support.admin.email, temp);
    expect(late.status).toBe(401);
    expect(late.body.error.code).toBe("TEMPORARY_PASSWORD_EXPIRED");
  });
});

describe("super admin team actions need the password again", () => {
  it("refuses a missing or wrong password and changes nothing", async () => {
    const boss = await makeAdmin("SUPER_ADMIN");
    const other = await makeAdmin("SUPPORT");
    const patch = (body: object) => api().patch(`/admin/team/${other.admin.id}`).auth(boss.token, { type: "bearer" }).send(body);
    expect((await patch({ role: "FINANCE" })).status).toBe(400);
    const wrong = await patch({ role: "FINANCE", currentPassword: "not-my-password" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.details.fieldErrors.currentPassword).toBeTruthy();
    const add = await api().post("/admin/team").auth(boss.token, { type: "bearer" }).send({ name: "Neha Joshi", email: "neha2@x.com", role: "SUPPORT", password: "a-long-password-1" });
    expect(add.status).toBe(400);
    expect((await prisma.admin.findUniqueOrThrow({ where: { id: other.admin.id } })).role).toBe("SUPPORT");
    expect(await prisma.admin.findUnique({ where: { email: "neha2@x.com" } })).toBeNull();
    expect((await patch({ role: "FINANCE", currentPassword: "password123" })).status).toBe(200);
  });

  it("also needs a 2FA code when the acting super admin has 2FA on", async () => {
    const boss = await makeAdmin("SUPER_ADMIN");
    const other = await makeAdmin("SUPPORT");
    const { codes } = await enable2fa(boss.token);
    const tp = (body: object) => api().post(`/admin/team/${other.admin.id}/temporary-password`).auth(boss.token, { type: "bearer" }).send(body);
    const noCode = await tp({ currentPassword: "password123" });
    expect(noCode.status).toBe(400);
    expect(noCode.body.error.code).toBe("STEP_UP_CODE_REQUIRED");
    expect((await tp({ currentPassword: "password123", code: "000000" })).status).toBe(400);
    expect((await tp({ currentPassword: "password123", code: codes[0] })).status).toBe(200);
  });
});
