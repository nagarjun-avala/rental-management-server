import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/lib/prisma";
import { api, createProperty, createRentListing, makeAdmin, resetDb, signup } from "./helpers";

const ADMIN = { "x-homeledger-app": "admin" };

beforeEach(resetDb);

describe("admin auth", () => {
  it("only admins can sign in to the admin app, and admins only there", async () => {
    const owner = await signup("OWNER");
    const asOwner = await api().post("/auth/login").set(ADMIN).send({ email: owner.email, password: "password123" });
    expect(asOwner.status).toBe(401); // don't reveal that the account exists

    const admin = await makeAdmin("ops@example.com");
    expect(admin.token).toBeTruthy();
    const inOwnerApp = await api().post("/auth/login").set("x-homeledger-app", "owner").send({ email: "ops@example.com", password: "password123" });
    expect(inOwnerApp.status).toBe(403);
  });

  it("refuses sign-up through the admin app", async () => {
    const r = await api().post("/auth/register").set(ADMIN).send({ name: "Sneaky", email: "s@x.com", password: "password123", role: "OWNER" });
    expect(r.status).toBe(403);
  });

  it("blocks owner and tenant tokens from admin routes", async () => {
    const t = await signup("TENANT");
    const r = await api().get("/admin/users").auth(t.token, { type: "bearer" });
    expect(r.status).toBe(403);
    const anon = await api().get("/admin/stats");
    expect(anon.status).toBe(401);
  });

  it("uses its own refresh cookie", async () => {
    await prisma.user.create({
      data: { name: "Ops", email: "ops2@example.com", role: "ADMIN", passwordHash: await (await import("bcryptjs")).default.hash("password123", 4) },
    });
    const r = await api().post("/auth/login").set(ADMIN).send({ email: "ops2@example.com", password: "password123" });
    const cookie = ([] as string[]).concat(r.headers["set-cookie"] ?? [])[0];
    expect(cookie).toMatch(/^hl_rt_admin=/);
    const refreshed = await api().post("/auth/refresh").set(ADMIN).set("Cookie", cookie);
    expect(refreshed.status).toBe(200);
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

  it("cannot disable an admin or yourself", async () => {
    const a = await makeAdmin();
    const b = await makeAdmin();
    const self = await api().post(`/admin/users/${a.user.id}/active`).auth(a.token, { type: "bearer" }).send({ isActive: false, reason: "OTHER" });
    expect(self.status).toBe(403);
    const other = await api().post(`/admin/users/${b.user.id}/active`).auth(a.token, { type: "bearer" }).send({ isActive: false, reason: "OTHER" });
    expect(other.status).toBe(403);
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
    expect(s.body.users).toMatchObject({ owners: 1, tenants: 1, admins: 1 });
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
