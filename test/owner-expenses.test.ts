import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { billLease } from "../modules/billing/service";
import { api, asIfDaysAgo, createProperty, createRentListing, resetDb, signup } from "./helpers";

const day = (offset: number) => new Date(Date.now() + 330 * 60_000 + offset * 86_400_000).toISOString().slice(0, 10);
const today = day(0);
const fyNow = Number(today.slice(5, 7)) >= 4 ? Number(today.slice(0, 4)) : Number(today.slice(0, 4)) - 1;

async function activeLease() {
  const owner = await signup("OWNER");
  const tenant = await signup("TENANT");
  const property = await createProperty(owner.token);
  const listing = await createRentListing(owner.token, property.id);
  const created = await api()
    .post("/leases")
    .auth(owner.token, { type: "bearer" })
    .send({ listingId: listing.id, tenantEmail: tenant.email, startDate: day(-10), endDate: day(300), rentPaise: 30_000_00, depositPaise: 60_000_00, maintenancePaise: 0, rentDueDay: 5 });
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  await api().post(`/leases/${created.body.id}/send`).auth(owner.token, { type: "bearer" });
  const acc = await asIfDaysAgo(10, () => api().post(`/leases/${created.body.id}/accept`).auth(tenant.token, { type: "bearer" }));
  if (acc.status !== 200) throw new Error(JSON.stringify(acc.body));
  await billLease(await prisma.lease.findUniqueOrThrow({ where: { id: created.body.id } }));
  return { owner, tenant, property, leaseId: created.body.id as string };
}

describe("owner expenses and profit report", () => {
  beforeEach(resetDb);

  it("records, lists, edits and removes expenses; only the owner of the home can", async () => {
    const { owner, tenant, property } = await activeLease();
    const add = await api()
      .post("/owner-expenses")
      .auth(owner.token, { type: "bearer" })
      .send({ propertyId: property.id, category: "PROPERTY_TAX", amountPaise: 8_400_00, spentOn: today, note: "Half-year 2" });
    expect(add.status).toBe(201);
    expect(add.body).toMatchObject({ propertyId: property.id, propertyTitle: property.title, label: "Property tax · Half-year 2", amountPaise: 8_400_00, spentOn: today });
    await api().post("/owner-expenses").auth(owner.token, { type: "bearer" }).send({ propertyId: property.id, category: "SOCIETY_FEES", amountPaise: 3_000_00, spentOn: today });

    const list = await api().get("/owner-expenses").auth(owner.token, { type: "bearer" });
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ fy: fyNow, totalPaise: 11_400_00, byCategory: { PROPERTY_TAX: 8_400_00, SOCIETY_FEES: 3_000_00 } });
    expect(list.body.items).toHaveLength(2);
    const byCat = await api().get(`/owner-expenses?category=SOCIETY_FEES&propertyId=${property.id}`).auth(owner.token, { type: "bearer" });
    expect(byCat.body.items).toHaveLength(1);

    const edit = await api().patch(`/owner-expenses/${add.body.id}`).auth(owner.token, { type: "bearer" }).send({ amountPaise: 9_000_00, note: null });
    expect(edit.status).toBe(200);
    expect(edit.body).toMatchObject({ amountPaise: 9_000_00, label: "Property tax", note: null });

    // Tenants can't use it; another owner can't see, change or add to this home.
    expect((await api().get("/owner-expenses").auth(tenant.token, { type: "bearer" })).status).toBe(403);
    const other = await signup("OWNER");
    expect((await api().get("/owner-expenses").auth(other.token, { type: "bearer" })).body.items).toHaveLength(0);
    expect((await api().patch(`/owner-expenses/${add.body.id}`).auth(other.token, { type: "bearer" }).send({ amountPaise: 1 })).status).toBe(404);
    expect((await api().delete(`/owner-expenses/${add.body.id}`).auth(other.token, { type: "bearer" })).status).toBe(404);
    expect((await api().post("/owner-expenses").auth(other.token, { type: "bearer" }).send({ propertyId: property.id, category: "REPAIRS", amountPaise: 100, spentOn: today })).status).toBe(404);

    expect((await api().delete(`/owner-expenses/${add.body.id}`).auth(owner.token, { type: "bearer" })).status).toBe(204);
    expect((await api().get("/owner-expenses").auth(owner.token, { type: "bearer" })).body.totalPaise).toBe(3_000_00);
  });

  it("rejects bad input: future date, OTHER without a note, zero amount, empty edit", async () => {
    const owner = await signup("OWNER");
    const p = await createProperty(owner.token);
    const post = (body: Record<string, unknown>) => api().post("/owner-expenses").auth(owner.token, { type: "bearer" }).send({ propertyId: p.id, category: "REPAIRS", amountPaise: 500_00, spentOn: today, ...body });
    expect((await post({ spentOn: day(2) })).status).toBe(400);
    expect((await post({ category: "OTHER" })).status).toBe(400);
    expect((await post({ amountPaise: 0 })).status).toBe(400);
    expect((await post({ spentOn: "2026-02-31x" })).status).toBe(400);
    const ok = await post({ category: "OTHER", note: "Pest control" });
    expect(ok.status).toBe(201);
    expect((await api().patch(`/owner-expenses/${ok.body.id}`).auth(owner.token, { type: "bearer" }).send({})).status).toBe(400);
    expect((await api().patch(`/owner-expenses/${ok.body.id}`).auth(owner.token, { type: "bearer" }).send({ note: "" })).status).toBe(400);
  });

  it("profit report sets rent received against expenses, by home and month, with the house property view", async () => {
    const { owner, tenant, property, leaseId } = await activeLease();
    const inv = await prisma.rentInvoice.findFirstOrThrow({ where: { leaseId, kind: "RENT" }, orderBy: { periodStart: "asc" } });
    const pay = await api().post(`/invoices/${inv.id}/offline`).auth(owner.token, { type: "bearer" }).send({ amountPaise: inv.totalPaise, method: "UPI", paidOn: today });
    expect(pay.status).toBeLessThan(300);
    const second = await createProperty(owner.token, { title: "1BHK Koramangala" });
    for (const [pid, category, amountPaise] of [
      // Kept below the first (prorated) rent invoice, at least ~₹9,600, so net annual value stays positive on any day.
      [property.id, "PROPERTY_TAX", 2_000_00],
      [property.id, "LOAN_INTEREST", 5_000_00],
      [second.id, "SOCIETY_FEES", 2_500_00],
    ] as const) {
      const r = await api().post("/owner-expenses").auth(owner.token, { type: "bearer" }).send({ propertyId: pid, category, amountPaise, spentOn: today });
      expect(r.status).toBe(201);
    }

    const r = await api().get(`/reports/profit?fy=${fyNow}`).auth(owner.token, { type: "bearer" });
    expect(r.status).toBe(200);
    const a = r.body.rows.find((x: { propertyId: string }) => x.propertyId === property.id);
    const b = r.body.rows.find((x: { propertyId: string }) => x.propertyId === second.id);
    expect(a).toMatchObject({ receivedPaise: inv.totalPaise, incomePaise: inv.totalPaise, expensesPaise: 7_000_00, profitPaise: inv.totalPaise - 7_000_00 });
    expect(b).toMatchObject({ incomePaise: 0, expensesPaise: 2_500_00, profitPaise: -2_500_00 });
    expect(r.body.totals).toMatchObject({ incomePaise: inv.totalPaise, expensesPaise: 9_500_00, byCategory: { PROPERTY_TAX: 2_000_00, LOAN_INTEREST: 5_000_00, SOCIETY_FEES: 2_500_00 } });
    const thisMonth = r.body.months.find((m: { month: string }) => m.month === today.slice(0, 7));
    expect(thisMonth).toMatchObject({ incomePaise: inv.totalPaise, expensesPaise: 9_500_00 });
    expect(r.body.months.length).toBeLessThanOrEqual(12);
    const nav = inv.totalPaise - 2_000_00;
    expect(r.body.taxView).toMatchObject({ netAnnualValuePaise: nav, standardDeductionPaise: Math.round(nav * 0.3), loanInterestPaise: 5_000_00, incomeFromHousePropertyPaise: nav - Math.round(nav * 0.3) - 5_000_00 });

    // One home only.
    const one = await api().get(`/reports/profit?fy=${fyNow}&propertyId=${second.id}`).auth(owner.token, { type: "bearer" });
    expect(one.body.rows).toHaveLength(1);
    expect(one.body.totals.profitPaise).toBe(-2_500_00);

    const csv = await api().get(`/reports/profit?fy=${fyNow}&format=csv`).auth(owner.token, { type: "bearer" });
    expect(csv.headers["content-type"]).toMatch(/text\/csv/);
    expect(csv.text.split("\n")[0]).toMatch(/^Property,Received \(INR\)/);
    expect(csv.text).toMatch(/\nTotal,/);
    const pdf = await api().get(`/reports/profit?fy=${fyNow}&format=pdf`).auth(owner.token, { type: "bearer" }).buffer(true);
    expect(pdf.headers["content-type"]).toBe("application/pdf");

    expect((await api().get("/reports/profit").auth(tenant.token, { type: "bearer" })).status).toBe(403);
    const other = await signup("OWNER");
    expect((await api().get(`/reports/profit?propertyId=${property.id}`).auth(other.token, { type: "bearer" })).status).toBe(404);
  });

  it("exports expenses with the owner's data and deletes them when the account closes", async () => {
    const owner = await signup("OWNER");
    const p = await createProperty(owner.token);
    await api().post("/owner-expenses").auth(owner.token, { type: "bearer" }).send({ propertyId: p.id, category: "INSURANCE", amountPaise: 4_200_00, spentOn: today });
    const exp = await api().get("/auth/me/export").auth(owner.token, { type: "bearer" });
    expect(exp.status).toBe(200);
    expect(exp.body.ownerExpenses).toHaveLength(1);
    const { closeAccount } = await import("../modules/privacy/service");
    await closeAccount(owner.user.id, "password123", { app: "owner" });
    expect(await prisma.ownerExpense.count({ where: { ownerId: owner.user.id } })).toBe(0);
  });
});
