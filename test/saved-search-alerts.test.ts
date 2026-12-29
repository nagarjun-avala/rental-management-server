import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { settleSavedSearchAlerts } from "../modules/saved-searches/alerts";
import { api, createProperty, createRentListing, resetDb, signup } from "./helpers";

const alertsFor = (userId: string) => prisma.notification.findMany({ where: { userId, type: "search.match" } });

async function save(token: string, body: Record<string, unknown>) {
  const res = await api().post("/saved-searches").auth(token, { type: "bearer" }).send(body);
  expect(res.status).toBe(201);
  return res.body;
}

async function publish(token: string, id: string, status = "ACTIVE") {
  const res = await api().post(`/listings/${id}/status`).auth(token, { type: "bearer" }).send({ status });
  expect(res.status).toBe(200);
  await settleSavedSearchAlerts();
}

describe("saved search alerts", () => {
  beforeEach(resetDb);

  it("notifies tenants whose saved search matches a newly published home, once per tenant", async () => {
    const owner = await signup("OWNER");
    const match = await signup("TENANT");
    const tooCheap = await signup("TENANT");
    const otherCity = await signup("TENANT");
    const alertsOff = await signup("TENANT");

    const s = await save(match.token, { name: "Blr 2BHK", filters: { city: "bengaluru", minBedrooms: 2 } });
    expect(s.alerts).toBe(true);
    await save(match.token, { name: "Indiranagar", filters: { locality: "Indira" } }); // also matches: still one alert
    await save(tooCheap.token, { name: "Cheap", filters: { maxPrice: 20_000_00 } });
    await save(otherCity.token, { name: "Pune", filters: { city: "Pune" } });
    await save(alertsOff.token, { name: "Quiet", filters: { city: "Bengaluru" }, alerts: false });

    const p = await createProperty(owner.token);
    const draft = await createRentListing(owner.token, p.id, {}, false);
    await settleSavedSearchAlerts();
    expect(await alertsFor(match.user.id)).toHaveLength(0); // drafts never alert

    await publish(owner.token, draft.id);
    const got = await alertsFor(match.user.id);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ title: 'New home for "Blr 2BHK"', link: `/listings/${draft.id}` });
    expect(got[0].body).toContain("Indiranagar, Bengaluru");
    expect(got[0].body).toContain("/month");
    for (const t of [tooCheap, otherCity, alertsOff]) expect(await alertsFor(t.user.id)).toHaveLength(0);

    // Pausing and going live again is not a new home.
    await publish(owner.token, draft.id, "PAUSED");
    await publish(owner.token, draft.id);
    expect(await alertsFor(match.user.id)).toHaveLength(1);
  });

  it("respects kind, the tenant's own score, and the owner's tenant account", async () => {
    const owner = await signup("OWNER", { email: "same@example.com" });
    const ownTenant = await signup("TENANT", { email: "same@example.com" });
    const saleHunter = await signup("TENANT");
    const lowScore = await signup("TENANT");
    await prisma.user.update({ where: { id: lowScore.user.id }, data: { trustScore: 600 } });

    await save(ownTenant.token, { name: "Mine", filters: { city: "Bengaluru" } });
    await save(saleHunter.token, { name: "Buy", filters: { kind: "SALE", city: "Bengaluru" } });
    await save(lowScore.token, { name: "Qualify", filters: { qualifies: true } });

    const p = await createProperty(owner.token);
    await createRentListing(owner.token, p.id, { minScore: 700 });
    await settleSavedSearchAlerts();
    for (const t of [ownTenant, saleHunter, lowScore]) expect(await alertsFor(t.user.id)).toHaveLength(0);
  });

  it("lets tenants rename a search and turn its alerts off", async () => {
    const t = await signup("TENANT");
    const other = await signup("TENANT");
    const s = await save(t.token, { name: "Blr", filters: { city: "Bengaluru" } });
    const off = await api().patch(`/saved-searches/${s.id}`).auth(t.token, { type: "bearer" }).send({ alerts: false, name: "Bengaluru" });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ alerts: false, name: "Bengaluru" });
    expect((await api().patch(`/saved-searches/${s.id}`).auth(t.token, { type: "bearer" }).send({})).status).toBe(400);
    expect((await api().patch(`/saved-searches/${s.id}`).auth(other.token, { type: "bearer" }).send({ alerts: true })).status).toBe(404);

    const owner = await signup("OWNER");
    await createRentListing(owner.token, (await createProperty(owner.token)).id);
    await settleSavedSearchAlerts();
    expect(await alertsFor(t.user.id)).toHaveLength(0);
  });

  it("shows the email category to tenants only", async () => {
    const t = await signup("TENANT");
    const o = await signup("OWNER");
    const cats = async (token: string) =>
      (await api().get("/notifications/preferences").auth(token, { type: "bearer" })).body.categories.map((c: { category: string }) => c.category);
    expect(await cats(t.token)).toContain("SAVED_SEARCHES");
    expect(await cats(o.token)).not.toContain("SAVED_SEARCHES");
    const prefs = (await api().get("/notifications/preferences").auth(t.token, { type: "bearer" })).body.categories;
    expect(prefs.find((c: { category: string }) => c.category === "SAVED_SEARCHES")).not.toHaveProperty("tenantOnly");
  });
});
