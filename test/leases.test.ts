import { beforeEach, describe, expect, it } from "vitest";
import { api, createProperty, createRentListing, resetDb, signup } from "./helpers";

const daysFromNow = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);

describe("enquiries and leases", () => {
  beforeEach(resetDb);

  async function setup() {
    const owner = await signup("OWNER");
    const tenant = await signup("TENANT");
    const property = await createProperty(owner.token);
    const listing = await createRentListing(owner.token, property.id);
    return { owner, tenant, property, listing };
  }

  it("tenant enquires once; owner sees it", async () => {
    const { owner, tenant, listing } = await setup();
    const e = await api()
      .post(`/listings/${listing.id}/enquiries`)
      .auth(tenant.token, { type: "bearer" })
      .send({ message: "Interested, can I visit Saturday?", moveInDate: "2027-01-05" });
    expect(e.status).toBe(201);
    expect((await api().post(`/listings/${listing.id}/enquiries`).auth(tenant.token, { type: "bearer" }).send({ message: "Again please" })).status).toBe(409);
    expect((await api().post(`/listings/${listing.id}/enquiries`).auth(owner.token, { type: "bearer" }).send({ message: "Owner try" })).status).toBe(403);
    const rec = await api().get("/enquiries/received").auth(owner.token, { type: "bearer" });
    expect(rec.body.items).toHaveLength(1);
    const sent = await api().get("/enquiries/sent").auth(tenant.token, { type: "bearer" });
    expect(sent.body.items[0].listing.id).toBe(listing.id);
    const upd = await api().patch(`/enquiries/${e.body.id}`).auth(owner.token, { type: "bearer" }).send({ status: "SHORTLISTED" });
    expect(upd.body.status).toBe("SHORTLISTED");
  });

  it("runs the full lease lifecycle", async () => {
    const { owner, tenant, listing } = await setup();
    const leaseBody = {
      listingId: listing.id,
      tenantEmail: tenant.email,
      startDate: daysFromNow(10),
      endDate: daysFromNow(10 + 335),
      rentPaise: 35_000_00,
      depositPaise: 1_05_000_00,
      noticePeriodDays: 30,
    };
    const created = await api().post("/leases").auth(owner.token, { type: "bearer" }).send(leaseBody);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ status: "DRAFT", rentDueDay: 5, repairCreditCapBps: 3000 });
    const id = created.body.id;

    // Tenant can't see drafts
    expect((await api().get(`/leases/${id}`).auth(tenant.token, { type: "bearer" })).status).toBe(404);
    expect((await api().get("/leases").auth(tenant.token, { type: "bearer" })).body.items).toHaveLength(0);
    // Tenant can't accept a draft
    expect((await api().post(`/leases/${id}/accept`).auth(tenant.token, { type: "bearer" })).status).toBe(409);

    const edited = await api().patch(`/leases/${id}`).auth(owner.token, { type: "bearer" }).send({ rentDueDay: 1 });
    expect(edited.body.rentDueDay).toBe(1);

    const sent = await api().post(`/leases/${id}/send`).auth(owner.token, { type: "bearer" });
    expect(sent.body.status).toBe("PENDING_TENANT");
    // No edits once sent
    expect((await api().patch(`/leases/${id}`).auth(owner.token, { type: "bearer" }).send({ rentDueDay: 2 })).status).toBe(409);

    // A stranger can't see it
    const stranger = await signup("TENANT");
    expect((await api().get(`/leases/${id}`).auth(stranger.token, { type: "bearer" })).status).toBe(404);
    expect((await api().post(`/leases/${id}/accept`).auth(stranger.token, { type: "bearer" })).status).toBe(404);

    const accepted = await api().post(`/leases/${id}/accept`).auth(tenant.token, { type: "bearer" });
    expect(accepted.body.status).toBe("ACTIVE");
    expect(accepted.body.tenantAcceptedAt).toBeTruthy();
    expect(accepted.body.property.addressLine1).toBeTruthy();

    // Listing is now LET and no longer searchable
    const l = await api().get(`/listings/${listing.id}`);
    expect(l.body.status).toBe("LET");
    expect((await api().get("/listings")).body.items).toHaveLength(0);

    // Notice must respect the notice period
    const early = await api().post(`/leases/${id}/notice`).auth(tenant.token, { type: "bearer" }).send({ moveOutDate: daysFromNow(5) });
    expect(early.status).toBe(400);
    const notice = await api().post(`/leases/${id}/notice`).auth(tenant.token, { type: "bearer" }).send({ moveOutDate: daysFromNow(40), reason: "Relocating" });
    expect(notice.body).toMatchObject({ status: "NOTICE", noticeGivenById: tenant.user.id });

    const ended = await api().post(`/leases/${id}/end`).auth(owner.token, { type: "bearer" });
    expect(ended.body.status).toBe("ENDED");
    expect((await api().get(`/listings/${listing.id}`).auth(owner.token, { type: "bearer" })).body.status).toBe("ARCHIVED");
  });

  it("allows only one open lease per property", async () => {
    const { owner, tenant, listing } = await setup();
    const t2 = await signup("TENANT");
    const body = (email: string) => ({ listingId: listing.id, tenantEmail: email, startDate: daysFromNow(5), endDate: daysFromNow(300), rentPaise: 3_000_000, depositPaise: 0 });
    const a = await api().post("/leases").auth(owner.token, { type: "bearer" }).send(body(tenant.email));
    const b = await api().post("/leases").auth(owner.token, { type: "bearer" }).send(body(t2.email));
    expect((await api().post(`/leases/${a.body.id}/send`).auth(owner.token, { type: "bearer" })).status).toBe(200);
    const second = await api().post(`/leases/${b.body.id}/send`).auth(owner.token, { type: "bearer" });
    expect(second.status).toBe(409);
    // Tenant declines the first; now the second can be sent
    expect((await api().post(`/leases/${a.body.id}/decline`).auth(tenant.token, { type: "bearer" })).body.status).toBe("CANCELLED");
    expect((await api().post(`/leases/${b.body.id}/send`).auth(owner.token, { type: "bearer" })).status).toBe(200);
  });

  it("validates lease input", async () => {
    const { owner, listing } = await setup();
    const owner2 = await signup("OWNER");
    const base = { listingId: listing.id, startDate: daysFromNow(5), endDate: daysFromNow(300), rentPaise: 3_000_000, depositPaise: 0 };
    expect((await api().post("/leases").auth(owner.token, { type: "bearer" }).send({ ...base, tenantEmail: "nobody@example.com" })).status).toBe(400);
    expect((await api().post("/leases").auth(owner.token, { type: "bearer" }).send({ ...base, tenantEmail: owner2.email })).status).toBe(400);
    expect(
      (await api().post("/leases").auth(owner.token, { type: "bearer" }).send({ ...base, tenantEmail: "x@example.com", endDate: daysFromNow(1) })).status,
    ).toBe(400);
    const t = await signup("TENANT");
    expect((await api().post("/leases").auth(owner2.token, { type: "bearer" }).send({ ...base, tenantEmail: t.email })).status).toBe(403);
  });
});
