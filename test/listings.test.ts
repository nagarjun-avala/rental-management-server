import { beforeEach, describe, expect, it } from "vitest";
import { api, createProperty, createRentListing, resetDb, signup } from "./helpers";

describe("properties and listings", () => {
  beforeEach(resetDb);

  it("only owners can create properties, and only see their own", async () => {
    const tenant = await signup("TENANT");
    const o1 = await signup("OWNER");
    const o2 = await signup("OWNER");
    expect((await api().post("/properties").auth(tenant.token, { type: "bearer" }).send({})).status).toBe(403);
    const p = await createProperty(o1.token);
    expect(p.photos).toEqual([]);
    expect((await api().get(`/properties/${p.id}`).auth(o2.token, { type: "bearer" })).status).toBe(403);
    const mine = await api().get("/properties").auth(o2.token, { type: "bearer" });
    expect(mine.body.items).toHaveLength(0);
  });

  it("validates property input", async () => {
    const o = await signup("OWNER");
    const res = await api().post("/properties").auth(o.token, { type: "bearer" }).send({ title: "x", pincode: "12" });
    expect(res.status).toBe(400);
    expect(res.body.error.details.fieldErrors.pincode).toBeTruthy();
  });

  it("uploads a photo through the presigned flow", async () => {
    const o = await signup("OWNER");
    const p = await createProperty(o.token);
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    const u = await api()
      .post(`/properties/${p.id}/photos/upload-url`)
      .auth(o.token, { type: "bearer" })
      .send({ contentType: "image/png", sizeBytes: png.length });
    expect(u.status).toBe(201);
    const url = new URL(u.body.upload.url);
    // Confirm before upload fails
    expect((await api().post(`/properties/${p.id}/photos/${u.body.photoId}/confirm`).auth(o.token, { type: "bearer" })).status).toBe(400);
    // Tampered signature fails
    expect((await api().put(url.pathname + url.search.replace("sig=", "sig=x")).set("Content-Type", "image/png").send(png)).status).toBe(403);
    expect((await api().put(url.pathname + url.search).set("Content-Type", "image/png").send(png)).status).toBe(200);
    const c = await api().post(`/properties/${p.id}/photos/${u.body.photoId}/confirm`).auth(o.token, { type: "bearer" });
    expect(c.status).toBe(200);
    expect(c.body.photos).toHaveLength(1);
    const img = await api().get(new URL(c.body.photos[0].url).pathname);
    expect(img.status).toBe(200);
    expect(img.headers["content-type"]).toBe("image/png");
  });

  it("creates a draft rent listing, publishes it, and hides drafts from the public", async () => {
    const o = await signup("OWNER");
    const p = await createProperty(o.token);
    const draft = await createRentListing(o.token, p.id, {}, false);
    expect(draft.status).toBe("DRAFT");
    expect((await api().get(`/listings/${draft.id}`)).status).toBe(404);
    const pub = await api().post(`/listings/${draft.id}/status`).auth(o.token, { type: "bearer" }).send({ status: "ACTIVE" });
    expect(pub.body.status).toBe("ACTIVE");
    expect(pub.body.publishedAt).toBeTruthy();
    const view = await api().get(`/listings/${draft.id}`);
    expect(view.status).toBe(200);
    expect(view.body.rentPaise).toBe(3_500_000);
    // Public view hides the street address
    expect(view.body.property.addressLine1).toBeUndefined();
    expect(view.body.property.ownerId).toBeUndefined();
    // Owner view shows it
    const ov = await api().get(`/listings/${draft.id}`).auth(o.token, { type: "bearer" });
    expect(ov.body.property.addressLine1).toBe("Flat 402, Lake View Apartments");
  });

  it("allows only one live rent listing per property", async () => {
    const o = await signup("OWNER");
    const p = await createProperty(o.token);
    await createRentListing(o.token, p.id);
    const second = await createRentListing(o.token, p.id, {}, false);
    const r = await api().post(`/listings/${second.id}/status`).auth(o.token, { type: "bearer" }).send({ status: "ACTIVE" });
    expect(r.status).toBe(409);
  });

  it("rejects rent fields on a sale listing and supports large sale prices", async () => {
    const o = await signup("OWNER");
    const p = await createProperty(o.token, { type: "VILLA" });
    const res = await api()
      .post("/listings")
      .auth(o.token, { type: "bearer" })
      .send({ kind: "SALE", propertyId: p.id, title: "Villa for sale", availableFrom: "2027-02-01", salePricePaise: 4_50_00_000_00 });
    expect(res.status).toBe(201);
    expect(res.body.salePricePaise).toBe(45_000_000_00);
    const bad = await api().patch(`/listings/${res.body.id}`).auth(o.token, { type: "bearer" }).send({ rentPaise: 100 });
    expect(bad.status).toBe(400);
  });

  it("enforces status transitions", async () => {
    const o = await signup("OWNER");
    const p = await createProperty(o.token);
    const l = await createRentListing(o.token, p.id);
    const sold = await api().post(`/listings/${l.id}/status`).auth(o.token, { type: "bearer" }).send({ status: "SOLD" });
    expect(sold.status).toBe(400);
    const pause = await api().post(`/listings/${l.id}/status`).auth(o.token, { type: "bearer" }).send({ status: "PAUSED" });
    expect(pause.body.status).toBe("PAUSED");
    expect((await api().get(`/listings/${l.id}`)).status).toBe(404);
  });
});

describe("search", () => {
  beforeEach(resetDb);

  async function seed() {
    const o = await signup("OWNER");
    const a = await createProperty(o.token, { city: "Bengaluru", locality: "Indiranagar", bedrooms: 2, furnishing: "SEMI_FURNISHED" });
    const b = await createProperty(o.token, { city: "Bengaluru", locality: "Whitefield", bedrooms: 3, type: "INDEPENDENT_HOUSE", furnishing: "UNFURNISHED" });
    const c = await createProperty(o.token, { city: "Pune", locality: "Baner", bedrooms: 1, type: "STUDIO", furnishing: "FULLY_FURNISHED" });
    const la = await createRentListing(o.token, a.id, { rentPaise: 35_000_00, petsAllowed: true, availableFrom: "2027-01-01" });
    const lb = await createRentListing(o.token, b.id, { rentPaise: 55_000_00, preferredTenants: "FAMILY", availableFrom: "2027-03-01", title: "Spacious family home" });
    const lc = await createRentListing(o.token, c.id, { rentPaise: 18_000_00, preferredTenants: "BACHELORS", availableFrom: "2026-12-15" });
    return { la, lb, lc };
  }
  const ids = (res: { body: { items: { id: string }[] } }) => res.body.items.map((i) => i.id);

  it("filters by city, price, bedrooms, type, furnishing, pets, text and date", async () => {
    const { la, lb, lc } = await seed();
    expect(ids(await api().get("/listings?city=bengaluru")).sort()).toEqual([la.id, lb.id].sort());
    expect(ids(await api().get("/listings?maxPrice=4000000"))).toEqual(expect.arrayContaining([la.id, lc.id]));
    expect(ids(await api().get("/listings?minPrice=4000000"))).toEqual([lb.id]);
    expect(ids(await api().get("/listings?minBedrooms=3"))).toEqual([lb.id]);
    expect(ids(await api().get("/listings?propertyTypes=STUDIO,VILLA"))).toEqual([lc.id]);
    expect(ids(await api().get("/listings?furnishing=FULLY_FURNISHED"))).toEqual([lc.id]);
    expect(ids(await api().get("/listings?petsAllowed=true"))).toEqual([la.id]);
    expect(ids(await api().get("/listings?q=family"))).toEqual([lb.id]);
    expect(ids(await api().get("/listings?q=whitefield"))).toEqual([lb.id]);
    expect(ids(await api().get("/listings?availableBy=2027-01-31")).sort()).toEqual([la.id, lc.id].sort());
    // FAMILY filter matches FAMILY and ANY, not BACHELORS
    expect(ids(await api().get("/listings?preferredTenants=FAMILY")).sort()).toEqual([la.id, lb.id].sort());
    expect(ids(await api().get("/listings?kind=SALE"))).toEqual([]);
  });

  it("sorts and paginates", async () => {
    const { la, lb, lc } = await seed();
    expect(ids(await api().get("/listings?sort=price_asc"))).toEqual([lc.id, la.id, lb.id]);
    expect(ids(await api().get("/listings?sort=price_desc"))).toEqual([lb.id, la.id, lc.id]);
    expect(ids(await api().get("/listings?sort=available_soonest"))).toEqual([lc.id, la.id, lb.id]);
    const p2 = await api().get("/listings?sort=price_asc&pageSize=2&page=2");
    expect(p2.body).toMatchObject({ total: 3, page: 2, pageSize: 2 });
    expect(ids(p2)).toEqual([lb.id]);
  });

  it("rejects bad filters", async () => {
    expect((await api().get("/listings?propertyTypes=CASTLE")).status).toBe(400);
    expect((await api().get("/listings?pageSize=500")).status).toBe(400);
  });

  it("saves searches for tenants", async () => {
    const t = await signup("TENANT");
    const s = await api().post("/saved-searches").auth(t.token, { type: "bearer" }).send({ name: "Blr 2BHK", filters: { city: "Bengaluru", minBedrooms: 2 } });
    expect(s.status).toBe(201);
    const list = await api().get("/saved-searches").auth(t.token, { type: "bearer" });
    expect(list.body.items[0].filters).toMatchObject({ city: "Bengaluru", minBedrooms: 2 });
    expect((await api().delete(`/saved-searches/${s.body.id}`).auth(t.token, { type: "bearer" })).status).toBe(204);
  });
});

describe("map search", () => {
  beforeEach(resetDb);

  async function seed() {
    const o = await signup("OWNER");
    // Indiranagar and Whitefield (Bengaluru), Baner (Pune) and one home with no pin.
    const a = await createProperty(o.token, { city: "Bengaluru", locality: "Indiranagar", latitude: 12.97194, longitude: 77.64115 });
    const b = await createProperty(o.token, { city: "Bengaluru", locality: "Whitefield", latitude: 12.96981, longitude: 77.74997, bedrooms: 3 });
    const c = await createProperty(o.token, { city: "Pune", locality: "Baner", latitude: 18.55902, longitude: 73.78678 });
    const d = await createProperty(o.token, { city: "Bengaluru", locality: "Jayanagar" });
    const la = await createRentListing(o.token, a.id, { rentPaise: 35_000_00 });
    const lb = await createRentListing(o.token, b.id, { rentPaise: 55_000_00 });
    const lc = await createRentListing(o.token, c.id, { rentPaise: 18_000_00 });
    const ld = await createRentListing(o.token, d.id, { rentPaise: 25_000_00 });
    return { o, a, la, lb, lc, ld };
  }
  const blr = "north=13.2&south=12.8&east=77.8&west=77.4";

  it("returns pins with rounded coordinates and counts homes without a pin", async () => {
    const { la, lb, lc } = await seed();
    const res = await api().get("/listings/map?sort=price_asc");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(3);
    expect(res.body.unpinned).toBe(1);
    expect(res.body.pins.map((p: { id: string }) => p.id)).toEqual([lc.id, la.id, lb.id]);
    expect(res.body.pins[1]).toMatchObject({ latitude: 12.97, longitude: 77.64, pricePaise: 35_000_00, locality: "Indiranagar", city: "Bengaluru", kind: "RENT" });
    expect(JSON.stringify(res.body)).not.toContain("addressLine");
  });

  it("filters the map and the list by the map box, together with other filters", async () => {
    const { la, lb } = await seed();
    const map = await api().get(`/listings/map?${blr}`);
    expect(map.body.pins.map((p: { id: string }) => p.id).sort()).toEqual([la.id, lb.id].sort());
    expect(map.body).toMatchObject({ total: 2, unpinned: 0 });
    const list = await api().get(`/listings?${blr}&minBedrooms=3`);
    expect(list.body.items.map((i: { id: string }) => i.id)).toEqual([lb.id]);
    expect(list.body.total).toBe(1);
  });

  it("rejects a partial or upside-down map box", async () => {
    expect((await api().get("/listings/map?north=13&south=12")).status).toBe(400);
    expect((await api().get("/listings?north=12&south=13&east=78&west=77")).status).toBe(400);
    expect((await api().get("/listings?north=13&south=12&east=77&west=78")).status).toBe(400);
    expect((await api().get("/listings/map?north=200&south=12&east=78&west=77")).status).toBe(400);
  });

  it("lets owners move or remove a pin, and the map follows", async () => {
    const { o, a, la } = await seed();
    expect((await api().get(`/listings/map?${blr}`)).body.total).toBe(2);
    const half = await api().patch(`/properties/${a.id}`).auth(o.token, { type: "bearer" }).send({ latitude: 12.9 });
    expect(half.status).toBe(400);
    const off = await api().patch(`/properties/${a.id}`).auth(o.token, { type: "bearer" }).send({ latitude: null, longitude: null });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ latitude: null, longitude: null });
    const after = await api().get(`/listings/map?${blr}`);
    expect(after.body.pins.map((p: { id: string }) => p.id)).not.toContain(la.id);
    expect((await api().get("/listings/map")).body.unpinned).toBe(2);
    const moved = await api().patch(`/properties/${a.id}`).auth(o.token, { type: "bearer" }).send({ latitude: 12.95, longitude: 77.6 });
    expect(moved.status).toBe(200);
    expect((await api().get(`/listings/map?${blr}`)).body.pins.map((p: { id: string }) => p.id)).toContain(la.id);
  });

  it("keeps a map box in a saved search", async () => {
    const t = await signup("TENANT");
    const s = await api().post("/saved-searches").auth(t.token, { type: "bearer" }).send({ name: "Near office", filters: { north: 13.2, south: 12.8, east: 77.8, west: 77.4 } });
    expect(s.status).toBe(201);
    expect(s.body.filters).toMatchObject({ north: 13.2, south: 12.8, east: 77.8, west: 77.4 });
  });
});
