import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { addDays, istToday } from "../lib/dates";
import { billLease, voidInvoice } from "../modules/billing/service";
import { api, asIfDaysAgo, createProperty, createRentListing, resetDb, signup } from "./helpers";

const day = (offset: number) => new Date(Date.now() + 330 * 60_000 + offset * 86_400_000).toISOString().slice(0, 10);

async function activeLease() {
  const owner = await signup("OWNER");
  const tenant = await signup("TENANT");
  const property = await createProperty(owner.token);
  const listing = await createRentListing(owner.token, property.id);
  const created = await api()
    .post("/leases")
    .auth(owner.token, { type: "bearer" })
    .send({ listingId: listing.id, tenantEmail: tenant.email, startDate: day(-40), endDate: day(300), rentPaise: 30_000_00, depositPaise: 60_000_00, maintenancePaise: 0, rentDueDay: 5 });
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  await api().post(`/leases/${created.body.id}/send`).auth(owner.token, { type: "bearer" });
  const acc = await asIfDaysAgo(40, () => api().post(`/leases/${created.body.id}/accept`).auth(tenant.token, { type: "bearer" }));
  if (acc.status !== 200) throw new Error(JSON.stringify(acc.body));
  await billLease(await prisma.lease.findUniqueOrThrow({ where: { id: created.body.id } }));
  return { owner, tenant, leaseId: created.body.id as string };
}

/** The latest rent invoice, made open and due in 5 days so tests don't depend on today's date. */
async function openRentInvoice(leaseId: string) {
  const inv = await prisma.rentInvoice.findFirstOrThrow({ where: { leaseId, kind: "RENT" }, orderBy: { periodStart: "desc" } });
  return prisma.rentInvoice.update({ where: { id: inv.id }, data: { dueDate: addDays(istToday(), 5) } });
}

async function ledgerBalanced() {
  const all = await prisma.ledgerEntry.aggregate({ _sum: { amountPaise: true } });
  expect(all._sum.amountPaise ?? 0).toBe(0);
}

/** What the tenant owes on the lease per the ledger. */
async function receivable(leaseId: string) {
  const r = await prisma.ledgerEntry.aggregate({ where: { leaseId, account: "TENANT_RECEIVABLE" }, _sum: { amountPaise: true } });
  return r._sum.amountPaise ?? 0;
}

describe("utility bills on rent invoices", () => {
  beforeEach(resetDb);

  it("adds a bill to an open rent invoice, shows it to both sides and posts it to the ledger", async () => {
    const { owner, tenant, leaseId } = await activeLease();
    const inv = await openRentInvoice(leaseId);
    const before = await receivable(leaseId);

    const add = await api()
      .post("/utility-charges")
      .auth(owner.token, { type: "bearer" })
      .send({ leaseId, invoiceId: inv.id, kind: "ELECTRICITY", amountPaise: 1_850_00, note: "1 to 30 Nov, 212 units" });
    expect(add.status).toBe(201);
    expect(add.body).toMatchObject({ invoiceId: inv.id, label: "Electricity · 1 to 30 Nov, 212 units", amountPaise: 1_850_00, removable: true });

    const seen = await api().get(`/invoices/${inv.id}`).auth(tenant.token, { type: "bearer" });
    expect(seen.body).toMatchObject({ utilitiesPaise: 1_850_00, totalPaise: inv.totalPaise + 1_850_00, outstandingPaise: inv.totalPaise + 1_850_00 });
    expect(seen.body.utilities).toHaveLength(1);
    expect(seen.body.utilities[0].kind).toBe("ELECTRICITY");

    const list = await api().get(`/utility-charges?leaseId=${leaseId}`).auth(tenant.token, { type: "bearer" });
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ pendingPaise: 0 });
    expect(list.body.items).toHaveLength(1);

    expect(await receivable(leaseId)).toBe(before + 1_850_00);
    await ledgerBalanced();
    const note = await prisma.notification.findFirst({ where: { userId: tenant.user.id, type: "invoice.utility_added" } });
    expect(note?.title).toContain("Electricity");
  });

  it("only lets the lease's owner add bills, and checks the input", async () => {
    const { owner, tenant, leaseId } = await activeLease();
    const inv = await openRentInvoice(leaseId);
    const other = await signup("OWNER");
    const body = { leaseId, invoiceId: inv.id, kind: "WATER", amountPaise: 300_00 };
    expect((await api().post("/utility-charges").auth(tenant.token, { type: "bearer" }).send(body)).status).toBe(403);
    expect((await api().post("/utility-charges").auth(other.token, { type: "bearer" }).send(body)).status).toBe(404);
    expect((await api().get(`/utility-charges?leaseId=${leaseId}`).auth(other.token, { type: "bearer" })).status).toBe(404);
    expect((await api().post("/utility-charges").auth(owner.token, { type: "bearer" }).send({ ...body, kind: "OTHER" })).status).toBe(400);
    expect((await api().post("/utility-charges").auth(owner.token, { type: "bearer" }).send({ ...body, amountPaise: 0 })).status).toBe(400);
  });

  it("won't add a bill to a past-due, paid or deposit invoice", async () => {
    const { owner, leaseId } = await activeLease();
    const inv = await openRentInvoice(leaseId);
    await prisma.rentInvoice.update({ where: { id: inv.id }, data: { dueDate: addDays(istToday(), -1) } });
    const late = await api().post("/utility-charges").auth(owner.token, { type: "bearer" }).send({ leaseId, invoiceId: inv.id, kind: "WATER", amountPaise: 300_00 });
    expect(late.status).toBe(409);
    expect(late.body.error.message).toMatch(/past its due date/);

    const dep = await prisma.rentInvoice.findFirstOrThrow({ where: { leaseId, kind: "DEPOSIT" } });
    await prisma.rentInvoice.update({ where: { id: dep.id }, data: { dueDate: addDays(istToday(), 5) } });
    expect((await api().post("/utility-charges").auth(owner.token, { type: "bearer" }).send({ leaseId, invoiceId: dep.id, kind: "WATER", amountPaise: 300_00 })).status).toBe(409);
  });

  it("keeps a bill waiting and adds it to the next rent invoice when that is issued", async () => {
    const { owner, tenant, leaseId } = await activeLease();
    const add = await api().post("/utility-charges").auth(owner.token, { type: "bearer" }).send({ leaseId, kind: "SOCIETY", amountPaise: 2_000_00 });
    expect(add.status).toBe(201);
    expect(add.body).toMatchObject({ invoiceId: null, invoiceNumber: null, removable: true });
    expect((await api().get(`/utility-charges?leaseId=${leaseId}`).auth(owner.token, { type: "bearer" })).body.pendingPaise).toBe(2_000_00);

    const latest = await prisma.rentInvoice.findFirstOrThrow({ where: { leaseId, kind: "RENT" }, orderBy: { periodStart: "desc" } });
    const lease = await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } });
    expect(await billLease(lease, addDays(istToday(), 40))).toBeGreaterThan(0);

    const next = await prisma.rentInvoice.findFirstOrThrow({ where: { leaseId, kind: "RENT", periodStart: { gt: latest.periodStart } }, orderBy: { periodStart: "asc" } });
    expect(next.utilitiesPaise).toBe(2_000_00);
    expect(next.totalPaise).toBe(next.rentPaise + next.maintenancePaise + 2_000_00 - next.creditPaise);
    // Only the first new invoice takes it.
    expect(await prisma.rentInvoice.count({ where: { leaseId, utilitiesPaise: { gt: 0 } } })).toBe(1);
    const dto = await api().get(`/invoices/${next.id}`).auth(tenant.token, { type: "bearer" });
    expect(dto.body.utilities[0]).toMatchObject({ kind: "SOCIETY", invoiceNumber: dto.body.number });
    await ledgerBalanced();
  });

  it("removes a bill and reverses it, but not once the tenant has paid into it", async () => {
    const { owner, leaseId } = await activeLease();
    const inv = await openRentInvoice(leaseId);
    const before = await receivable(leaseId);
    const add = await api().post("/utility-charges").auth(owner.token, { type: "bearer" }).send({ leaseId, invoiceId: inv.id, kind: "GAS", amountPaise: 900_00 });
    const del = await api().delete(`/utility-charges/${add.body.id}`).auth(owner.token, { type: "bearer" });
    expect(del.status).toBe(204);
    const after = await prisma.rentInvoice.findUniqueOrThrow({ where: { id: inv.id } });
    expect(after).toMatchObject({ utilitiesPaise: 0, totalPaise: inv.totalPaise });
    expect(await receivable(leaseId)).toBe(before);

    // Owner records all but 500 paise: removing a 900-rupee bill would leave the invoice overpaid.
    const again = await api().post("/utility-charges").auth(owner.token, { type: "bearer" }).send({ leaseId, invoiceId: inv.id, kind: "GAS", amountPaise: 900_00 });
    const paid = await api().post(`/invoices/${inv.id}/offline`).auth(owner.token, { type: "bearer" }).send({ amountPaise: inv.totalPaise + 900_00 - 500, method: "CASH", paidOn: day(0) });
    expect(paid.status).toBe(201);
    const blocked = await api().delete(`/utility-charges/${again.body.id}`).auth(owner.token, { type: "bearer" });
    expect(blocked.status).toBe(409);
    await ledgerBalanced();
  });

  it("marks the invoice paid when removing a bill leaves only what was already paid", async () => {
    const { owner, leaseId } = await activeLease();
    const inv = await openRentInvoice(leaseId);
    const add = await api().post("/utility-charges").auth(owner.token, { type: "bearer" }).send({ leaseId, invoiceId: inv.id, kind: "WATER", amountPaise: 400_00 });
    await api().post(`/invoices/${inv.id}/offline`).auth(owner.token, { type: "bearer" }).send({ amountPaise: inv.totalPaise, method: "CASH", paidOn: day(0) });
    expect((await prisma.rentInvoice.findUniqueOrThrow({ where: { id: inv.id } })).status).toBe("PARTLY_PAID");
    expect((await api().delete(`/utility-charges/${add.body.id}`).auth(owner.token, { type: "bearer" })).status).toBe(204);
    const after = await prisma.rentInvoice.findUniqueOrThrow({ where: { id: inv.id } });
    expect(after.status).toBe("PAID");
    expect(after.paidAt).not.toBeNull();
    await ledgerBalanced();
  });

  it("voiding an invoice reverses its utility bills with it", async () => {
    const { owner, leaseId } = await activeLease();
    const inv = await openRentInvoice(leaseId);
    const before = await receivable(leaseId);
    await api().post("/utility-charges").auth(owner.token, { type: "bearer" }).send({ leaseId, invoiceId: inv.id, kind: "ELECTRICITY", amountPaise: 1_200_00 });
    const fresh = await prisma.rentInvoice.findUniqueOrThrow({ where: { id: inv.id } });
    expect(await prisma.$transaction((tx) => voidInvoice(tx, fresh, "Waived"))).toBe(true);
    expect(await receivable(leaseId)).toBe(before - inv.totalPaise);
    await ledgerBalanced();
  });

  it("lists utility bills on their own line in the owner's income report", async () => {
    const { owner, leaseId } = await activeLease();
    const inv = await openRentInvoice(leaseId);
    await api().post("/utility-charges").auth(owner.token, { type: "bearer" }).send({ leaseId, invoiceId: inv.id, kind: "ELECTRICITY", amountPaise: 1_000_00 });
    const fy = (d: Date) => (d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1);
    const r = await api().get(`/reports/income?fy=${fy(inv.periodStart)}`).auth(owner.token, { type: "bearer" });
    expect(r.status).toBe(200);
    expect(r.body.totals.utilitiesBilledPaise).toBe(1_000_00);
    const csv = await api().get(`/reports/income?fy=${fy(inv.periodStart)}&format=csv`).auth(owner.token, { type: "bearer" });
    expect(csv.text).toContain("Utility bills (INR)");
  });
});
