import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { closeAccount, exportMyData } from "../modules/privacy/service";
import { api, createProperty, createRentListing, resetDb, signup } from "./helpers";

const bearer = { type: "bearer" } as const;
const list = (token: string) => api().get("/saved-homes").auth(token, bearer);
const save = (token: string, id: string) => api().put(`/saved-homes/${id}`).auth(token, bearer);
const unsave = (token: string, id: string) => api().delete(`/saved-homes/${id}`).auth(token, bearer);

describe("saved homes", () => {
  beforeEach(resetDb);

  it("saves, lists newest first, and unsaves; both are safe to repeat", async () => {
    const owner = await signup("OWNER");
    const tenant = await signup("TENANT");
    const a = await createRentListing(owner.token, (await createProperty(owner.token)).id, { title: "First home" });
    const b = await createRentListing(owner.token, (await createProperty(owner.token)).id, { title: "Second home" });

    expect((await save(tenant.token, a.id)).status).toBe(204);
    expect((await save(tenant.token, b.id)).status).toBe(204);
    expect((await save(tenant.token, b.id)).status).toBe(204); // again: no error, no duplicate

    const res = await list(tenant.token);
    expect(res.status).toBe(200);
    expect(res.body.items.map((i: { listing: { title: string } }) => i.listing.title)).toEqual(["Second home", "First home"]);
    expect(res.body.items[0]).toMatchObject({ available: true, listing: { id: b.id, ownerRating: { count: 0 } } });
    expect(res.body.items[0].listing.property.addressLine1).toBeUndefined(); // public card, no street address

    expect((await unsave(tenant.token, a.id)).status).toBe(204);
    expect((await unsave(tenant.token, a.id)).status).toBe(204);
    expect((await list(tenant.token)).body.items).toHaveLength(1);
  });

  it("only saves live homes, and keeps a saved home that is later let, marked unavailable", async () => {
    const owner = await signup("OWNER");
    const tenant = await signup("TENANT");
    const p = await createProperty(owner.token);
    const draft = await createRentListing(owner.token, p.id, {}, false);
    expect((await save(tenant.token, draft.id)).status).toBe(404);
    expect((await save(tenant.token, "nope")).status).toBe(404);

    const live = await createRentListing(owner.token, p.id);
    await save(tenant.token, live.id);
    const paused = await api().post(`/listings/${live.id}/status`).auth(owner.token, bearer).send({ status: "PAUSED" });
    expect(paused.status).toBe(200);
    const res = await list(tenant.token);
    expect(res.body.items).toEqual([expect.objectContaining({ available: false })]);
  });

  it("is for tenants only, and each tenant sees only their own", async () => {
    const owner = await signup("OWNER");
    const t1 = await signup("TENANT");
    const t2 = await signup("TENANT");
    const p = await createProperty(owner.token);
    const l = await createRentListing(owner.token, p.id);
    await save(t1.token, l.id);
    expect((await list(t2.token)).body.items).toHaveLength(0);
    expect((await save(owner.token, l.id)).status).toBe(403);
    expect((await api().get("/saved-homes")).status).toBe(401);
  });

  it("goes with the account when it is closed", async () => {
    const owner = await signup("OWNER");
    const tenant = await signup("TENANT");
    const p = await createProperty(owner.token);
    const l = await createRentListing(owner.token, p.id);
    await save(tenant.token, l.id);
    expect(((await exportMyData(tenant.user.id)) as { savedHomes: unknown[] }).savedHomes).toHaveLength(1);
    await closeAccount(tenant.user.id, "password123", { app: "tenant" });
    expect(await prisma.savedListing.count({ where: { userId: tenant.user.id } })).toBe(0);
  });
});
