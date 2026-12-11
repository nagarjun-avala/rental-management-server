import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setMailTransport } from "../lib/mailer";
import { prisma } from "../lib/prisma";
import { api, createProperty, createRentListing, makeAdmin, resetDb, signup, CONSENTS } from "./helpers";

const OWNER = { "x-homeledger-app": "owner" };
const TENANT = { "x-homeledger-app": "tenant" };
const bearer = { type: "bearer" } as const;
const daysFromNow = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);

/** One person, one email: a tenant account and an owner account (email is unique per role). */
describe("same email as tenant and owner", () => {
  beforeEach(async () => {
    await resetDb();
    setMailTransport({ name: "fake", send: async () => ({ id: "msg" }) });
  });
  afterEach(() => setMailTransport(undefined));

  it("a tenant can create an owner account with the same email; each app signs in to its own account", async () => {
    const t = await signup("TENANT", { email: "ravi@example.com", password: "tenant-pass-1" });
    const o = await signup("OWNER", { email: "Ravi@Example.com", password: "owner-pass-12" });
    expect(o.user.id).not.toBe(t.user.id);
    expect(o.user).toMatchObject({ email: "ravi@example.com", role: "OWNER" });

    const asTenant = await api().post("/auth/login").set(TENANT).send({ email: "ravi@example.com", password: "tenant-pass-1" });
    expect(asTenant.status).toBe(200);
    expect(asTenant.body.user).toMatchObject({ id: t.user.id, role: "TENANT" });
    const asOwner = await api().post("/auth/login").set(OWNER).send({ email: "ravi@example.com", password: "owner-pass-12" });
    expect(asOwner.status).toBe(200);
    expect(asOwner.body.user).toMatchObject({ id: o.user.id, role: "OWNER" });
    // Passwords are per account.
    expect((await api().post("/auth/login").set(OWNER).send({ email: "ravi@example.com", password: "tenant-pass-1" })).status).toBe(401);

    // Still one account per role per email.
    const dup = await api().post("/auth/register").set(OWNER).send({ name: "Ravi", email: "ravi@example.com", password: "password123", role: "OWNER", ...CONSENTS });
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toBe("You already have an owner account with this email. Sign in instead.");
  });

  it("owner can't lease to their own tenant account, and that tenant can't enquire on the owner's listings", async () => {
    const o = await signup("OWNER", { email: "ravi@example.com" });
    const t = await signup("TENANT", { email: "ravi@example.com" });
    const listing = await createRentListing(o.token, (await createProperty(o.token)).id);

    const enq = await api().post(`/listings/${listing.id}/enquiries`).auth(t.token, bearer).send({ message: "Is it free?" });
    expect(enq.status).toBe(400);
    expect(enq.body.error.message).toMatch(/your own listing/);

    const lease = await api().post("/leases").auth(o.token, bearer).send({
      listingId: listing.id, tenantEmail: "ravi@example.com", startDate: daysFromNow(10), endDate: daysFromNow(345), rentPaise: 35_000_00, depositPaise: 1_05_000_00,
    });
    expect(lease.status).toBe(400);
    expect(lease.body.error.message).toMatch(/your own tenant account/);
    expect(await prisma.lease.count()).toBe(0);
  });

  it("an owner with a tenant account can still rent someone else's home, and lease their own to others", async () => {
    const o = await signup("OWNER", { email: "ravi@example.com" });
    const t = await signup("TENANT", { email: "ravi@example.com" });
    const otherOwner = await signup("OWNER");
    const otherTenant = await signup("TENANT");

    const theirs = await createRentListing(otherOwner.token, (await createProperty(otherOwner.token)).id);
    expect((await api().post(`/listings/${theirs.id}/enquiries`).auth(t.token, bearer).send({ message: "Interested" })).status).toBe(201);
    const rent = await api().post("/leases").auth(otherOwner.token, bearer).send({
      listingId: theirs.id, tenantEmail: "ravi@example.com", startDate: daysFromNow(10), endDate: daysFromNow(345), rentPaise: 20_000_00, depositPaise: 40_000_00,
    });
    expect(rent.status).toBe(201);
    expect(rent.body.tenantId).toBe(t.user.id);

    const mine = await createRentListing(o.token, (await createProperty(o.token)).id);
    const out = await api().post("/leases").auth(o.token, bearer).send({
      listingId: mine.id, tenantEmail: otherTenant.email, startDate: daysFromNow(10), endDate: daysFromNow(345), rentPaise: 35_000_00, depositPaise: 1_05_000_00,
    });
    expect(out.status).toBe(201);
  });

  it("a lease can't be accepted if the two sides became the same person after it was sent", async () => {
    const o = await signup("OWNER", { email: "ravi@example.com" });
    const t = await signup("TENANT");
    const listing = await createRentListing(o.token, (await createProperty(o.token)).id);
    const lease = await api().post("/leases").auth(o.token, bearer).send({
      listingId: listing.id, tenantEmail: t.email, startDate: daysFromNow(10), endDate: daysFromNow(345), rentPaise: 35_000_00, depositPaise: 1_05_000_00,
    });
    expect((await api().post(`/leases/${lease.body.id}/send`).auth(o.token, bearer)).status).toBe(200);
    await prisma.user.update({ where: { id: t.user.id }, data: { email: "ravi@example.com" } });
    const accept = await api().post(`/leases/${lease.body.id}/accept`).auth(t.token, bearer);
    expect(accept.status).toBe(400);
  });

  it("forgot password resets the account of the app it was asked from", async () => {
    const o = await signup("OWNER", { email: "ravi@example.com" });
    const t = await signup("TENANT", { email: "ravi@example.com" });
    expect((await api().post("/auth/password/forgot").set(TENANT).send({ email: "ravi@example.com" })).status).toBe(202);
    const rows = await prisma.passwordResetToken.findMany();
    expect(rows.map((r) => [r.userId, r.app])).toEqual([[t.user.id, "tenant"]]);
    expect((await api().post("/auth/password/forgot").set(OWNER).send({ email: "ravi@example.com" })).status).toBe(202);
    expect(await prisma.passwordResetToken.count({ where: { userId: o.user.id, app: "owner" } })).toBe(1);
  });

  it("admins see the linked account on a user's profile", async () => {
    const o = await signup("OWNER", { email: "ravi@example.com" });
    const t = await signup("TENANT", { email: "ravi@example.com" });
    const solo = await signup("TENANT");
    const { token } = await makeAdmin("SUPPORT");
    const a = await api().get(`/admin/users/${o.user.id}`).auth(token, bearer);
    expect(a.body.linkedAccount).toMatchObject({ id: t.user.id, role: "TENANT", isActive: true });
    const b = await api().get(`/admin/users/${t.user.id}`).auth(token, bearer);
    expect(b.body.linkedAccount).toMatchObject({ id: o.user.id, role: "OWNER" });
    expect((await api().get(`/admin/users/${solo.user.id}`).auth(token, bearer)).body.linkedAccount).toBeNull();
  });
});
