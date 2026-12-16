import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { api, createProperty, createRentListing, makeAdmin, resetDb, signup, CONSENTS } from "./helpers";

const ADMIN = { "x-homeledger-app": "admin" };

beforeEach(resetDb);

describe("admin auth (separate admins table)", () => {
  it("admins sign in only through /admin/auth, users only through /auth", async () => {
    const owner = await signup("OWNER");
    const asOwner = await api().post("/admin/auth/login").set(ADMIN).send({ email: owner.email, password: "password123" });
    expect(asOwner.status).toBe(401);

    const { admin, token } = await makeAdmin("SUPER_ADMIN", "ops@example.com");
    expect(token).toBeTruthy();
    const inOwnerApp = await api().post("/auth/login").set("x-homeledger-app", "owner").send({ email: "ops@example.com", password: "password123" });
    expect(inOwnerApp.status).toBe(401); // no such user: admins aren't in the users table
    const me = await api().get("/admin/auth/me").auth(token, { type: "bearer" });
    expect(me.body.admin).toMatchObject({ id: admin.id, role: "SUPER_ADMIN" });
    expect(me.body.admin.permissions).toContain("admins.manage");
  });

  it("the user sign-in routes don't accept the admin app header", async () => {
    const r = await api().post("/auth/register").set(ADMIN).send({ name: "Sneaky", email: "s@x.com", password: "password123", role: "OWNER", ...CONSENTS });
    expect(r.status).toBe(400);
  });

  it("keeps admin and user tokens apart", async () => {
    const t = await signup("TENANT");
    expect((await api().get("/admin/users").auth(t.token, { type: "bearer" })).status).toBe(401);
    expect((await api().get("/admin/stats")).status).toBe(401);
    const { token } = await makeAdmin();
    expect((await api().get("/auth/me").auth(token, { type: "bearer" })).status).toBe(401);
    expect((await api().get("/properties").auth(token, { type: "bearer" })).status).toBe(401);
  });

  it("uses its own session table and cookie, rotates on refresh, and logs out", async () => {
    const { cookie } = await makeAdmin();
    expect(cookie).toMatch(/^hl_rt_admin=/);
    expect(cookie).toMatch(/SameSite=Strict/i);
    const refreshed = await api().post("/admin/auth/refresh").set(ADMIN).set("Cookie", cookie);
    expect(refreshed.status).toBe(200);
    const next = ([] as string[]).concat(refreshed.headers["set-cookie"] ?? [])[0]!;
    // Replaying the old token fails; inside the two-tab grace window it doesn't kill the new session.
    expect((await api().post("/admin/auth/refresh").set(ADMIN).set("Cookie", cookie)).status).toBe(401);
    await api().post("/admin/auth/logout").set(ADMIN).set("Cookie", next);
    expect((await api().post("/admin/auth/refresh").set(ADMIN).set("Cookie", next)).status).toBe(401);
  });

  it("a disabled admin is locked out at once, even with a live access token", async () => {
    const boss = await makeAdmin("SUPER_ADMIN");
    const other = await makeAdmin("SUPPORT");
    expect((await api().get("/admin/stats").auth(other.token, { type: "bearer" })).status).toBe(200);
    const r = await api().patch(`/admin/team/${other.admin.id}`).auth(boss.token, { type: "bearer" }).send({ currentPassword: "password123", isActive: false });
    expect(r.status).toBe(200);
    expect((await api().get("/admin/stats").auth(other.token, { type: "bearer" })).status).toBe(401);
    expect((await api().post("/admin/auth/login").set(ADMIN).send({ email: other.admin.email, password: "password123" })).status).toBe(401);
  });
});

describe("admin roles", () => {
  it("support can look users up and sign them out, but not disable or moderate", async () => {
    const support = await makeAdmin("SUPPORT");
    const t = await signup("TENANT");
    const o = await signup("OWNER");
    const p = await createProperty(o.token);
    const l = await createRentListing(o.token, p.id);
    const auth = { type: "bearer" as const };
    expect((await api().get("/admin/users").auth(support.token, auth)).status).toBe(200);
    expect((await api().post(`/admin/users/${t.user.id}/sessions/revoke`).auth(support.token, auth).send({})).status).toBe(200);
    expect((await api().post(`/admin/users/${t.user.id}/active`).auth(support.token, auth).send({ isActive: false, reason: "OTHER" })).status).toBe(403);
    expect((await api().post(`/admin/listings/${l.id}/takedown`).auth(support.token, auth).send({ reason: "OTHER" })).status).toBe(403);
    expect((await api().get("/admin/audit").auth(support.token, auth)).status).toBe(403);
    expect((await api().get("/admin/team").auth(support.token, auth)).status).toBe(403);
    // The overview still loads, but without audit entries (the sign-out above was audited).
    const stats = await api().get("/admin/stats").auth(support.token, auth);
    expect(stats.status).toBe(200);
    expect(stats.body.recentActivity).toEqual([]);
  });

  it("finance is read-only", async () => {
    const fin = await makeAdmin("FINANCE");
    const t = await signup("TENANT");
    expect((await api().get("/admin/audit").auth(fin.token, { type: "bearer" })).status).toBe(200);
    expect((await api().post(`/admin/users/${t.user.id}/sessions/revoke`).auth(fin.token, { type: "bearer" }).send({})).status).toBe(403);
  });

  it("role changes apply to the next request", async () => {
    const boss = await makeAdmin("SUPER_ADMIN");
    const ts = await makeAdmin("TRUST_SAFETY");
    expect((await api().get("/admin/audit").auth(ts.token, { type: "bearer" })).status).toBe(200);
    await api().patch(`/admin/team/${ts.admin.id}`).auth(boss.token, { type: "bearer" }).send({ currentPassword: "password123", role: "SUPPORT", note: "Moved teams" });
    expect((await api().get("/admin/audit").auth(ts.token, { type: "bearer" })).status).toBe(403);
  });
});

describe("admin team", () => {
  it("super admins add admins and change roles; every change is audited", async () => {
    const boss = await makeAdmin("SUPER_ADMIN");
    const auth = { type: "bearer" as const };
    const weak = await api().post("/admin/team").auth(boss.token, auth).send({ currentPassword: "password123", name: "New", email: "new@x.com", role: "SUPPORT", password: "short" });
    expect(weak.status).toBe(400);
    const c = await api().post("/admin/team").auth(boss.token, auth).send({ currentPassword: "password123", name: "Neha Joshi", email: "neha@x.com", role: "SUPPORT", password: "a-long-password-1" });
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ role: "SUPPORT", permissions: ["users.read", "users.sessions", "listings.read", "payments.read", "disputes.read", "scores.read", "kyc.read"] });
    const dup = await api().post("/admin/team").auth(boss.token, auth).send({ currentPassword: "password123", name: "Neha", email: "neha@x.com", role: "SUPPORT", password: "a-long-password-1" });
    expect(dup.status).toBe(409);
    const login = await api().post("/admin/auth/login").set(ADMIN).send({ email: "neha@x.com", password: "a-long-password-1" });
    expect(login.status).toBe(200);
    expect(login.body.admin.mustChangePassword).toBe(true);
    await api().patch(`/admin/team/${c.body.id}`).auth(boss.token, auth).send({ currentPassword: "password123", role: "TRUST_SAFETY" });
    const audit = await api().get(`/admin/audit?targetId=${c.body.id}`).auth(boss.token, auth);
    expect(audit.body.items.map((a: { action: string }) => a.action)).toEqual(["admin.role.change", "admin.create"]);
    expect(audit.body.items[0].reason).toBe("SUPPORT → TRUST_SAFETY");
  });

  it("a new admin has to choose their own password before doing anything else", async () => {
    const boss = await makeAdmin("SUPER_ADMIN");
    const auth = { type: "bearer" as const };
    const c = await api().post("/admin/team").auth(boss.token, auth).send({ currentPassword: "password123", name: "Neha Joshi", email: "neha@x.com", role: "SUPPORT", password: "first-password-1" });
    expect(c.status).toBe(201);
    expect(c.body.mustChangePassword).toBe(true);
    const row = await prisma.admin.findUniqueOrThrow({ where: { id: c.body.id } });
    expect(row.temporaryPasswordExpiresAt).toBeNull(); // the first password doesn't expire like a temporary one

    const signin = await api().post("/admin/auth/login").set(ADMIN).send({ email: "neha@x.com", password: "first-password-1" });
    expect(signin.status).toBe(200);
    expect(signin.body.admin.mustChangePassword).toBe(true);
    const t = signin.body.accessToken as string;
    expect((await api().get("/admin/auth/me").auth(t, auth)).status).toBe(200);
    const blocked = await api().get("/admin/users").auth(t, auth);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe("PASSWORD_CHANGE_REQUIRED");

    const cookie = ([] as string[]).concat((signin.headers["set-cookie"] as unknown as string[]) ?? [])[0]!;
    const changed = await api()
      .post("/admin/auth/password")
      .set(ADMIN)
      .set("Cookie", cookie)
      .auth(t, auth)
      .send({ currentPassword: "first-password-1", newPassword: "nehas-own-password" });
    expect(changed.status).toBe(204);
    expect((await api().get("/admin/users").auth(t, auth)).status).toBe(200);
    expect((await prisma.admin.findUniqueOrThrow({ where: { id: c.body.id } })).mustChangePassword).toBe(false);
    const audit = await prisma.adminAuditLog.findMany({ where: { targetId: c.body.id }, orderBy: { createdAt: "asc" } });
    expect(audit.map((a) => [a.action, a.note])).toEqual([
      ["admin.create", null],
      ["admin.password.change", "Replaced the first password"],
    ]);
  });

  it("admins added outside the console (seeds) aren't forced to change their password", async () => {
    const { token } = await makeAdmin("SUPER_ADMIN");
    const me = await api().get("/admin/auth/me").auth(token, { type: "bearer" });
    expect(me.body.admin.mustChangePassword).toBe(false);
    expect((await api().get("/admin/users").auth(token, { type: "bearer" })).status).toBe(200);
  });

  it("can't change yourself, and always keeps one active super admin", async () => {
    const boss = await makeAdmin("SUPER_ADMIN");
    const auth = { type: "bearer" as const };
    expect((await api().patch(`/admin/team/${boss.admin.id}`).auth(boss.token, auth).send({ currentPassword: "password123", role: "SUPPORT" })).status).toBe(403);
    // A second super admin can't demote the first if that would leave none... here two exist, so demoting one is fine,
    const two = await makeAdmin("SUPER_ADMIN");
    expect((await api().patch(`/admin/team/${boss.admin.id}`).auth(two.token, auth).send({ currentPassword: "password123", role: "SUPPORT" })).status).toBe(200);
    // ...and the database refuses to remove the last one even if the app check is bypassed.
    await expect(prisma.admin.update({ where: { id: two.admin.id }, data: { isActive: false } })).rejects.toThrow(/super admin/);
  });
});

describe("admin users", () => {
  it("lists, filters and counts users", async () => {
    const admin = await makeAdmin();
    await signup("OWNER", { name: "Ravi Shankar" });
    await signup("TENANT", { name: "Asha Rao" });
    await signup("TENANT", { name: "Karthik S" });
    const all = await api().get("/admin/users").auth(admin.token, { type: "bearer" });
    expect(all.status).toBe(200);
    expect(all.body.counts).toMatchObject({ owners: 1, tenants: 2, disabled: 0 });
    const tenants = await api().get("/admin/users?role=TENANT&q=asha").auth(admin.token, { type: "bearer" });
    expect(tenants.body.items.map((u: { name: string }) => u.name)).toEqual(["Asha Rao"]);
  });

  it("disabling needs a reason, signs the user out everywhere and is audited", async () => {
    const admin = await makeAdmin();
    const t = await signup("TENANT");
    const noReason = await api().post(`/admin/users/${t.user.id}/active`).auth(admin.token, { type: "bearer" }).send({ isActive: false });
    expect(noReason.status).toBe(400);

    const r = await api()
      .post(`/admin/users/${t.user.id}/active`)
      .auth(admin.token, { type: "bearer" })
      .send({ isActive: false, reason: "FAKE_ENQUIRIES", note: "Spammed 14 owners" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ isActive: false, disabledReason: "FAKE_ENQUIRIES" });

    const refresh = await api().post("/auth/refresh").set("x-homeledger-app", "tenant").set("Cookie", t.cookie);
    expect(refresh.status).toBe(401);
    const login = await api().post("/auth/login").set("x-homeledger-app", "tenant").send({ email: t.email, password: "password123" });
    expect(login.status).toBe(403);

    const again = await api().post(`/admin/users/${t.user.id}/active`).auth(admin.token, { type: "bearer" }).send({ isActive: false, reason: "OTHER" });
    expect(again.status).toBe(409);

    const audit = await api().get(`/admin/audit?targetId=${t.user.id}`).auth(admin.token, { type: "bearer" });
    expect(audit.body.items).toHaveLength(1);
    expect(audit.body.items[0]).toMatchObject({ action: "user.disable", reason: "FAKE_ENQUIRIES", note: "Spammed 14 owners" });

    const enable = await api().post(`/admin/users/${t.user.id}/active`).auth(admin.token, { type: "bearer" }).send({ isActive: true });
    expect(enable.body.isActive).toBe(true);
  });

  it("admins aren't users, so they never show up in the users list", async () => {
    const a = await makeAdmin();
    await signup("TENANT");
    const all = await api().get("/admin/users").auth(a.token, { type: "bearer" });
    expect(all.body.total).toBe(1);
    expect((await api().get(`/admin/users/${a.admin.id}`).auth(a.token, { type: "bearer" })).status).toBe(404);
  });

  it("shows a user's properties, leases and sessions, and can revoke sessions", async () => {
    const admin = await makeAdmin();
    const o = await signup("OWNER");
    const p = await createProperty(o.token);
    await createRentListing(o.token, p.id);
    const d = await api().get(`/admin/users/${o.user.id}`).auth(admin.token, { type: "bearer" });
    expect(d.status).toBe(200);
    expect(d.body.properties[0].listing.status).toBe("ACTIVE");
    expect(d.body.sessions.activeCount).toBe(1);

    const rv = await api().post(`/admin/users/${o.user.id}/sessions/revoke`).auth(admin.token, { type: "bearer" }).send({ note: "Lost phone" });
    expect(rv.body.revoked).toBe(1);
    const after = await api().get(`/admin/users/${o.user.id}`).auth(admin.token, { type: "bearer" });
    expect(after.body.sessions.activeCount).toBe(0);
    expect(after.body.history[0].action).toBe("user.sessions.revoke");
  });
});

describe("listing reports and takedown", () => {
  async function setup() {
    const admin = await makeAdmin();
    const o = await signup("OWNER");
    const t1 = await signup("TENANT");
    const t2 = await signup("TENANT");
    const p = await createProperty(o.token);
    const l = await createRentListing(o.token, p.id);
    return { admin, o, t1, t2, l };
  }

  it("tenants report once; owners can't report their own listing", async () => {
    const { o, t1, l } = await setup();
    const r = await api().post(`/listings/${l.id}/report`).auth(t1.token, { type: "bearer" }).send({ reason: "MISLEADING_PHOTOS", details: "Different flat" });
    expect(r.status).toBe(201);
    const dup = await api().post(`/listings/${l.id}/report`).auth(t1.token, { type: "bearer" }).send({ reason: "WRONG_PRICE" });
    expect(dup.status).toBe(409);
    const own = await api().post(`/listings/${l.id}/report`).auth(o.token, { type: "bearer" }).send({ reason: "OTHER" });
    expect(own.status).toBe(400);
  });

  it("shows reported listings first and takes one down with a reason the owner can see", async () => {
    const { admin, o, t1, t2, l } = await setup();
    await api().post(`/listings/${l.id}/report`).auth(t1.token, { type: "bearer" }).send({ reason: "MISLEADING_PHOTOS" });
    await api().post(`/listings/${l.id}/report`).auth(t2.token, { type: "bearer" }).send({ reason: "FAKE_LISTING" });

    const list = await api().get("/admin/listings?tab=REPORTED").auth(admin.token, { type: "bearer" });
    expect(list.body.counts.reported).toBe(1);
    expect(list.body.items[0]).toMatchObject({ id: l.id, openReports: 2 });

    const td = await api().post(`/admin/listings/${l.id}/takedown`).auth(admin.token, { type: "bearer" }).send({ reason: "MISLEADING_PHOTOS", note: "Photos from Sarjapur" });
    expect(td.status).toBe(200);
    expect(td.body.listing.status).toBe("ARCHIVED");
    expect(td.body.reports.every((r: { status: string }) => r.status === "ACTIONED")).toBe(true);

    // Gone from search, and the owner sees why.
    const search = await api().get("/listings?city=Bengaluru");
    expect(search.body.items.find((x: { id: string }) => x.id === l.id)).toBeUndefined();
    const ownerView = await api().get(`/listings/${l.id}`).auth(o.token, { type: "bearer" });
    expect(ownerView.body.takedown).toMatchObject({ reason: "MISLEADING_PHOTOS" });
    const publicView = await api().get(`/listings/${l.id}`);
    expect(publicView.status).toBe(404);

    const twice = await api().post(`/admin/listings/${l.id}/takedown`).auth(admin.token, { type: "bearer" }).send({ reason: "OTHER" });
    expect(twice.status).toBe(409);

    const restore = await api().post(`/admin/listings/${l.id}/restore`).auth(admin.token, { type: "bearer" }).send({});
    expect(restore.body.listing.status).toBe("PAUSED");
    expect(restore.body.history.map((h: { action: string }) => h.action)).toEqual(["listing.restore", "listing.takedown"]);
  });

  it("dismisses reports without touching the listing", async () => {
    const { admin, t1, l } = await setup();
    await api().post(`/listings/${l.id}/report`).auth(t1.token, { type: "bearer" }).send({ reason: "WRONG_PRICE" });
    const d = await api().post(`/admin/listings/${l.id}/reports/dismiss`).auth(admin.token, { type: "bearer" }).send({ note: "Price confirmed" });
    expect(d.status).toBe(200);
    expect(d.body.listing.status).toBe("ACTIVE");
    expect(d.body.reports[0].status).toBe("DISMISSED");
    const none = await api().post(`/admin/listings/${l.id}/reports/dismiss`).auth(admin.token, { type: "bearer" }).send({});
    expect(none.status).toBe(409);
  });
});

describe("admin stats and audit", () => {
  it("returns platform counts and 31 days of sign-ups", async () => {
    const admin = await makeAdmin();
    const o = await signup("OWNER");
    await signup("TENANT");
    const p = await createProperty(o.token);
    await createRentListing(o.token, p.id);
    const s = await api().get("/admin/stats").auth(admin.token, { type: "bearer" });
    expect(s.status).toBe(200);
    expect(s.body.users).toMatchObject({ owners: 1, tenants: 1 });
    expect(s.body.admins).toEqual({ active: 1 });
    expect(s.body.listings.live).toBe(1);
    expect(s.body.signups).toHaveLength(31);
    expect(s.body.signups.at(-1)).toMatchObject({ owners: 1, tenants: 1 });
    expect(s.body.liveListingsByCity).toEqual([{ city: "Bengaluru", count: 1 }]);
  });

  it("the audit log can't be edited or deleted", async () => {
    const admin = await makeAdmin();
    const t = await signup("TENANT");
    await api().post(`/admin/users/${t.user.id}/sessions/revoke`).auth(admin.token, { type: "bearer" }).send({});
    await expect(prisma.adminAuditLog.updateMany({ data: { note: "edited" } })).rejects.toThrow(/append-only/);
    await expect(prisma.adminAuditLog.deleteMany({})).rejects.toThrow(/append-only/);
  });
});
