import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { api, CONSENTS, createProperty, createRentListing, makeAdmin, resetDb, signup } from "./helpers";

const TENANT = { "x-homeledger-app": "tenant" };
const OWNER = { "x-homeledger-app": "owner" };
const auth = (s: { token: string }) => ({ Authorization: `Bearer ${s.token}` });
const daysFromNow = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);

async function tenancySetup() {
  const owner = await signup("OWNER");
  const tenant = await signup("TENANT", { phone: "9845000001" });
  const property = await createProperty(owner.token);
  const listing = await createRentListing(owner.token, property.id);
  const enquiry = await api().post(`/listings/${listing.id}/enquiries`).set(auth(tenant)).send({ message: "Hi, I'm Meera, call me on 9845000001", shareScore: true });
  expect(enquiry.status).toBe(201);
  const lease = await api().post("/leases").set(auth(owner)).send({ listingId: listing.id, tenantEmail: tenant.email, startDate: daysFromNow(10), endDate: daysFromNow(345), rentPaise: 30_000_00, depositPaise: 60_000_00, noticePeriodDays: 30 });
  expect(lease.status).toBe(201);
  await api().post(`/leases/${lease.body.id}/send`).set(auth(owner)).expect(200);
  return { owner, tenant, property, listing, enquiryId: enquiry.body.id as string, leaseId: lease.body.id as string };
}

describe("download my data", () => {
  beforeEach(resetDb);

  it("exports the account's data as a JSON file, without secrets or other people's enquiries", async () => {
    const { owner, tenant } = await tenancySetup();
    const res = await api().get("/auth/me/export").set(auth(tenant));
    expect(res.status).toBe(200);
    expect(res.headers["content-disposition"]).toMatch(/attachment; filename="homeledger-tenant-data-\d{4}-\d{2}-\d{2}\.json"/);
    expect(res.body.account).toMatchObject({ id: tenant.user.id, email: tenant.email, phone: "9845000001" });
    expect(res.body.consents).toHaveLength(3);
    expect(res.body.enquiriesSent).toHaveLength(1);
    expect(res.body.leases).toHaveLength(1);
    expect(res.body.homeTrust.shares).toHaveLength(1);
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/passwordHash|tokenHash/);

    const o = await api().get("/auth/me/export").set(auth(owner));
    expect(o.body.properties).toHaveLength(1);
    expect(o.body.enquiriesSent).toHaveLength(0);
    expect(JSON.stringify(o.body)).not.toContain("call me on 9845000001");
  });
});

describe("withdraw consent and close the account", () => {
  beforeEach(resetDb);

  it("refuses while a lease is open, and lists what to settle", async () => {
    const { tenant, leaseId } = await tenancySetup();
    const check = await api().get("/auth/me/close").set(auth(tenant));
    expect(check.body.canClose).toBe(false);
    expect(check.body.blockers).toEqual([expect.objectContaining({ kind: "LEASE", link: `/leases/${leaseId}` })]);
    const res = await api().post("/auth/me/close").set(auth(tenant)).set(TENANT).send({ password: "password123", confirm: "DELETE" });
    expect(res.status).toBe(409);
    expect(res.body.error.details.blockers).toHaveLength(1);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: tenant.user.id } })).closedAt).toBeNull();
  });

  it("needs the password and the typed confirmation", async () => {
    const t = await signup("TENANT");
    expect((await api().post("/auth/me/close").set(auth(t)).set(TENANT).send({ password: "wrong-password", confirm: "DELETE" })).status).toBe(400);
    expect((await api().post("/auth/me/close").set(auth(t)).set(TENANT).send({ password: "password123", confirm: "delete" })).status).toBe(400);
    expect((await api().post("/auth/me/close").set(auth(t)).set(OWNER).send({ password: "password123", confirm: "DELETE" })).status).toBe(400);
  });

  it("erases the tenant's personal data and keeps the lease under 'Deleted user'", async () => {
    const { owner, tenant, enquiryId, leaseId } = await tenancySetup();
    await prisma.lease.update({ where: { id: leaseId }, data: { status: "CANCELLED" } });
    await prisma.kycProfile.create({ data: { userId: tenant.user.id, pan: "ABCDE1234F", legalName: "Meera Iyer", monthlyIncomePaise: 90_000_00 } });
    await prisma.pushDevice.create({ data: { userId: tenant.user.id, token: "ExponentPushToken[closedaccount123]", platform: "android" } });

    const res = await api().post("/auth/me/close").set(auth(tenant)).set(TENANT).send({ password: "password123", confirm: "DELETE" });
    expect(res.status).toBe(204);

    const u = await prisma.user.findUniqueOrThrow({ where: { id: tenant.user.id } });
    expect(u).toMatchObject({ name: "Deleted user", phone: null, isActive: false, disabledReason: "USER_REQUEST" });
    expect(u.email).toBe(`deleted-${u.id}@deleted.invalid`);
    expect(u.closedAt).toBeTruthy();
    expect(await prisma.refreshToken.count({ where: { userId: u.id } })).toBe(0);
    expect(await prisma.pushDevice.count({ where: { userId: u.id } })).toBe(0);
    expect(await prisma.kycProfile.findUniqueOrThrow({ where: { userId: u.id } })).toMatchObject({ pan: null, legalName: null, monthlyIncomePaise: null });

    // Consents withdrawn, proof details blanked, rows kept.
    const consents = await prisma.consentRecord.findMany({ where: { userId: u.id } });
    expect(consents).toHaveLength(3);
    for (const c of consents) expect(c).toMatchObject({ ip: null, userAgent: null, withdrawnAt: expect.any(Date) });

    // Enquiry text gone, score no longer shared; the lease still exists for the owner.
    const e = await prisma.enquiry.findUniqueOrThrow({ where: { id: enquiryId }, include: { scoreShare: true } });
    expect(e.message).not.toContain("Meera");
    expect(e.phone).toBeNull();
    expect(e.scoreShare?.revokedAt).toBeTruthy();
    expect((await api().get(`/leases/${leaseId}`).set(auth(owner))).body.tenant.name).toBe("Deleted user");

    // Logged for admins, without an admin actor.
    const audit = await prisma.adminAuditLog.findFirstOrThrow({ where: { action: "user.account.close", targetId: u.id } });
    expect(audit.adminId).toBeNull();

    // The old sign-in no longer works, and the email is free for a new account.
    expect((await api().post("/auth/login").set(TENANT).send({ email: tenant.email, password: "password123" })).status).toBe(401);
    expect((await api().post("/auth/register").set(TENANT).send({ name: "Meera Again", email: tenant.email, password: "password123", role: "TENANT", ...CONSENTS })).status).toBe(201);

    // Admins can't bring it back.
    const admin = await makeAdmin();
    const re = await api().post(`/admin/users/${u.id}/active`).set({ Authorization: `Bearer ${admin.token}` }).send({ isActive: true });
    expect(re.status).toBe(409);
  });

  it("takes an owner's live listings down", async () => {
    const owner = await signup("OWNER");
    const property = await createProperty(owner.token);
    const listing = await createRentListing(owner.token, property.id);
    expect((await api().get("/listings?kind=RENT")).body.items).toHaveLength(1);
    await api().post("/auth/me/close").set(auth(owner)).set(OWNER).send({ password: "password123", confirm: "DELETE" }).expect(204);
    expect((await prisma.listing.findUniqueOrThrow({ where: { id: listing.id } })).status).toBe("ARCHIVED");
    expect((await api().get("/listings?kind=RENT")).body.items).toHaveLength(0);
  });
});
