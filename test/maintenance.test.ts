import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { runBilling } from "../modules/billing/service";
import { planCreditUse } from "../modules/maintenance/credit";
import { runTicketSla } from "../modules/maintenance/jobs";
import { api, createProperty, createRentListing, makeAdmin, resetDb, signup } from "./helpers";

type Tok = { token: string };
const auth = (t: Tok) => ({ Authorization: `Bearer ${t.token}` });
const istDay = (offset = 0) => new Date(Date.now() + 330 * 60_000 + offset * 86_400_000).toISOString().slice(0, 10);
/** First day of the month `n` months from now (UTC calendar). */
const monthStartIn = (n: number) => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));
};
const ymd = (d: Date) => d.toISOString().slice(0, 10);

async function lease(opts: { start?: string; end?: string; rentPaise?: number; depositPaise?: number } = {}) {
  const owner = await signup("OWNER");
  const tenant = await signup("TENANT");
  const property = await createProperty(owner.token);
  const listing = await createRentListing(owner.token, property.id);
  const created = await api()
    .post("/leases")
    .set(auth(owner))
    .send({
      listingId: listing.id,
      tenantEmail: tenant.email,
      startDate: opts.start ?? istDay(-10),
      endDate: opts.end ?? istDay(300),
      rentPaise: opts.rentPaise ?? 25_000_00,
      depositPaise: opts.depositPaise ?? 50_000_00,
      maintenancePaise: 0,
      rentDueDay: 5,
    });
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  await api().post(`/leases/${created.body.id}/send`).set(auth(owner));
  const acc = await api().post(`/leases/${created.body.id}/accept`).set(auth(tenant));
  if (acc.status !== 200) throw new Error(JSON.stringify(acc.body));
  return { owner, tenant, lease: acc.body as { id: string } };
}

/** A file that starts with the JPEG signature, so the server's type check accepts it. */
const jpegFile = (text: string) => Buffer.concat([Buffer.from("ffd8ffe0", "hex"), Buffer.from(text)]);

/** Uploads a bill through the local storage driver and logs it. */
async function logRepair(tenant: Tok, leaseId: string, amountPaise: number, fileText = `bill-${Math.random()}`, extra: Record<string, unknown> = {}) {
  const up = await api().post("/expenses/bill-upload-url").set(auth(tenant)).send({ leaseId, contentType: "image/jpeg", sizeBytes: jpegFile(fileText).length });
  expect(up.status).toBe(201);
  const u = new URL(up.body.upload.url);
  expect((await api().put(u.pathname + u.search).set("Content-Type", "image/jpeg").send(jpegFile(fileText))).status).toBe(200);
  return api().post("/expenses").set(auth(tenant)).send({ leaseId, description: "Geyser thermostat replaced", vendorName: "Ravi Electricals", paidOn: istDay(0), amountPaise, billKey: up.body.key, ...extra });
}

async function ledgerChecks() {
  const all = await prisma.ledgerEntry.aggregate({ _sum: { amountPaise: true } });
  expect(all._sum.amountPaise ?? 0).toBe(0);
  const admin = await makeAdmin("FINANCE");
  const stats = await api().get("/admin/payments/stats").set(auth(admin));
  for (const c of stats.body.checks) expect(c, c.name).toMatchObject({ ok: true });
}

describe("tickets", () => {
  beforeEach(resetDb);

  it("runs an urgent ticket from raised to confirmed, with photos, a vendor and every timestamp", async () => {
    const { owner, tenant, lease: l } = await lease();
    const raised = await api().post("/tickets").set(auth(tenant)).send({ leaseId: l.id, category: "PLUMBING", urgency: "URGENT", title: "Pipe burst under sink", description: "Water everywhere" });
    expect(raised.status).toBe(201);
    const t = raised.body;
    expect(t.number).toMatch(/^TKT-\d{6}$/);
    // Urgent: 4 hours to acknowledge, 48 to fix (lease default response promise)
    expect(new Date(t.ackDueAt).getTime() - new Date(t.createdAt).getTime()).toBeCloseTo(4 * 3_600_000, -4);
    expect(new Date(t.resolveDueAt).getTime() - new Date(t.createdAt).getTime()).toBeCloseTo(48 * 3_600_000, -4);

    // Photo: presigned upload then confirm
    const up = await api().post(`/tickets/${t.id}/photos/upload-url`).set(auth(tenant)).send({ contentType: "image/png", sizeBytes: 4 });
    expect(up.status).toBe(201);
    const u = new URL(up.body.upload.url);
    await api().put(u.pathname + u.search).set("Content-Type", "image/png").send(Buffer.from("png!"));
    const conf = await api().post(`/tickets/${t.id}/photos/${up.body.photoId}/confirm`).set(auth(tenant));
    expect(conf.body.photos).toHaveLength(1);

    // Owner sees it on the board and was notified; strangers can't see it
    const board = await api().get("/tickets?open=true").set(auth(owner));
    expect(board.body.items.map((x: { id: string }) => x.id)).toEqual([t.id]);
    const bell = await api().get("/notifications").set(auth(owner));
    expect(bell.body.unread).toBeGreaterThan(0);
    expect(bell.body.items[0].type).toBe("ticket.raised");
    const stranger = await signup("OWNER");
    expect((await api().get(`/tickets/${t.id}`).set(auth(stranger))).status).toBe(404);
    expect((await api().post(`/tickets/${t.id}/acknowledge`).set(auth(tenant))).status).toBe(403);

    expect((await api().post(`/tickets/${t.id}/acknowledge`).set(auth(owner))).body.status).toBe("ACKNOWLEDGED");
    const vendor = await api().post("/vendors").set(auth(owner)).send({ name: "Ravi Plumbing", trade: "Plumber", phone: "9800000000" });
    expect(vendor.status).toBe(201);
    const sched = await api().post(`/tickets/${t.id}/schedule`).set(auth(owner)).send({ vendorId: vendor.body.id, scheduledAt: new Date(Date.now() + 3_600_000).toISOString() });
    expect(sched.body).toMatchObject({ status: "SCHEDULED", vendor: { name: "Ravi Plumbing" } });
    expect((await api().get("/vendors").set(auth(owner))).body.items[0].openJobs).toBe(1);
    await api().post(`/tickets/${t.id}/comments`).set(auth(tenant)).send({ body: "Thanks, I'll be home" });
    expect((await api().post(`/tickets/${t.id}/fixed`).set(auth(owner)).send({ note: "Replaced the joint" })).body.status).toBe("FIXED");
    const done = await api().post(`/tickets/${t.id}/confirm`).set(auth(tenant));
    expect(done.body.status).toBe("CONFIRMED");
    for (const k of ["acknowledgedAt", "fixedAt", "confirmedAt", "scheduledAt"]) expect(done.body[k]).toBeTruthy();
    expect(done.body.events.map((e: { kind: string }) => e.kind)).toEqual(["RAISED", "ACKNOWLEDGED", "SCHEDULED", "COMMENT", "FIXED", "CONFIRMED"]);
    expect(done.body.ackBreached).toBe(false);

    const sum = await api().get("/tickets/summary").set(auth(owner));
    expect(sum.body).toMatchObject({ openTickets: 0, breached: 0 });
    expect(sum.body.medianAckHours).not.toBeNull();
  });

  it("lets the tenant reopen a fixed ticket and cancel an open one; the timeline is append-only", async () => {
    const { owner, tenant, lease: l } = await lease();
    const t = (await api().post("/tickets").set(auth(tenant)).send({ leaseId: l.id, category: "ELECTRICAL", urgency: "NORMAL", title: "Fan wobbles" })).body;
    await api().post(`/tickets/${t.id}/fixed`).set(auth(owner)).send({});
    const re = await api().post(`/tickets/${t.id}/reopen`).set(auth(tenant)).send({ reason: "Still wobbles" });
    expect(re.body).toMatchObject({ status: "REOPENED", reopenedCount: 1 });
    expect((await api().post(`/tickets/${t.id}/cancel`).set(auth(tenant)).send({ reason: "nvm" })).status).toBe(409);
    const t2 = (await api().post("/tickets").set(auth(tenant)).send({ leaseId: l.id, category: "OTHER", urgency: "LOW", title: "Paint chip" })).body;
    expect((await api().post(`/tickets/${t2.id}/cancel`).set(auth(tenant)).send({ reason: "Fixed it myself" })).body.status).toBe("CANCELLED");
    await expect(prisma.ticketEvent.deleteMany({ where: { ticketId: t.id } })).rejects.toThrow(/append-only/);
  });

  it("flags tickets past their response time", async () => {
    const { owner, tenant, lease: l } = await lease();
    const t = (await api().post("/tickets").set(auth(tenant)).send({ leaseId: l.id, category: "PLUMBING", urgency: "URGENT", title: "No water" })).body;
    await prisma.ticket.update({ where: { id: t.id }, data: { ackDueAt: new Date(Date.now() - 60_000) } });
    expect(await runTicketSla()).toEqual({ ackBreached: 1, resolveBreached: 0 });
    expect(await runTicketSla()).toEqual({ ackBreached: 0, resolveBreached: 0 });
    const got = await api().get(`/tickets/${t.id}`).set(auth(owner));
    expect(got.body.ackBreached).toBe(true);
    expect(got.body.events.at(-1).kind).toBe("SLA_BREACHED");
    const admin = await makeAdmin("SUPPORT");
    expect((await api().get("/admin/tickets?breached=true").set(auth(admin))).body.items).toHaveLength(1);
    const profile = await api().get(`/admin/users/${owner.user ? (owner as { user: { id: string } }).user.id : ""}`).set(auth(admin));
    expect(profile.body.tickets).toMatchObject({ open: 1, breached: 1 });
  });
});

describe("tenant-paid repairs and rent credit", () => {
  beforeEach(resetDb);

  it("caps credit per invoice and carries the rest: ₹12,000 on ₹25,000 rent is ₹7,500 then ₹4,500", () => {
    expect(planCreditUse([{ id: "a", remainingPaise: 12_000_00 }], 7_500_00, 25_000_00)).toEqual([{ creditId: "a", amountPaise: 7_500_00 }]);
    expect(planCreditUse([{ id: "a", remainingPaise: 4_500_00 }, { id: "b", remainingPaise: 1_000_00 }], 7_500_00, 25_000_00)).toEqual([
      { creditId: "a", amountPaise: 4_500_00 },
      { creditId: "b", amountPaise: 1_000_00 },
    ]);
    // never more than the invoice
    expect(planCreditUse([{ id: "a", remainingPaise: 9_000_00 }], 10_000_00, 3_000_00)).toEqual([{ creditId: "a", amountPaise: 3_000_00 }]);
  });

  it("approves a ₹1,500 bill and takes it off the next rent invoice, with a balanced ledger", async () => {
    const start = monthStartIn(2);
    const { owner, tenant, lease: l } = await lease({ start: ymd(start), end: ymd(new Date(start.getTime() + 300 * 86_400_000)) });
    const e = await logRepair(tenant, l.id, 1_500_00);
    expect(e.status).toBe(201);
    expect(e.body).toMatchObject({ status: "PENDING", number: expect.stringMatching(/^EXP-/), noTicketWarning: true });
    expect((await api().get(`/leases/${l.id}/credit`).set(auth(tenant))).body.pendingClaimsPaise).toBe(1_500_00);

    const r = await api().post(`/expenses/${e.body.id}/review`).set(auth(owner)).send({ decision: "approve" });
    expect(r.body).toMatchObject({ status: "APPROVED", approvedPaise: 1_500_00 });
    expect((await api().post(`/expenses/${e.body.id}/review`).set(auth(owner)).send({ decision: "approve" })).status).toBe(409);

    await runBilling(start);
    const inv = (await api().get(`/invoices?leaseId=${l.id}`).set(auth(tenant))).body.items.find((i: { kind: string }) => i.kind === "RENT");
    expect(inv).toMatchObject({ rentPaise: 25_000_00, creditPaise: 1_500_00, totalPaise: 23_500_00 });
    const credit = (await api().get(`/leases/${l.id}/credit`).set(auth(tenant))).body;
    expect(credit).toMatchObject({ grantedPaise: 1_500_00, appliedPaise: 1_500_00, remainingPaise: 0, capPaise: 7_500_00 });
    expect(credit.credits[0].invoices[0].number).toBe(inv.number);
    const st = await api().get(`/leases/${l.id}/statement`).set(auth(tenant));
    expect(st.body.lines.map((x: { kind: string }) => x.kind)).toContain("REPAIR_CREDIT_APPLIED");
    await ledgerChecks();
  });

  it("splits a ₹12,000 repair across two invoices on a ₹25,000 lease, and a voided invoice gives its credit back", async () => {
    const start = monthStartIn(2);
    const { owner, tenant, lease: l } = await lease({ start: ymd(start), end: ymd(new Date(start.getTime() + 300 * 86_400_000)) });
    const e = await logRepair(tenant, l.id, 12_000_00);
    await api().post(`/expenses/${e.body.id}/review`).set(auth(owner)).send({ decision: "approve" });
    await runBilling(start);
    const next = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
    await runBilling(next);
    const rents = (await api().get(`/invoices?leaseId=${l.id}`).set(auth(tenant))).body.items
      .filter((i: { kind: string }) => i.kind === "RENT")
      .sort((a: { periodStart: string }, b: { periodStart: string }) => a.periodStart.localeCompare(b.periodStart));
    expect(rents.map((i: { creditPaise: number }) => i.creditPaise)).toEqual([7_500_00, 4_500_00]);
    await ledgerChecks();

    // Void the second invoice: ₹4,500 is available again
    const fin = await makeAdmin("FINANCE");
    expect((await api().post(`/admin/payments/invoices/${rents[1].id}/void`).set(auth(fin)).send({ reason: "Wrong month" })).status).toBe(200);
    expect((await api().get(`/leases/${l.id}/credit`).set(auth(tenant))).body.remainingPaise).toBe(4_500_00);
    await ledgerChecks();
  });

  it("uses the admins' platform cap, and an owner's override for one property wins", async () => {
    const start = monthStartIn(2);
    const { owner, tenant, lease: l } = await lease({ start: ymd(start), end: ymd(new Date(start.getTime() + 300 * 86_400_000)) });
    const propertyId = (await prisma.lease.findUniqueOrThrow({ where: { id: l.id } })).propertyId;
    // Only super admins change it; it's audited
    const fin = await makeAdmin("FINANCE");
    expect((await api().put("/admin/settings").set(auth(fin)).send({ repairCreditCapBps: 2000 })).status).toBe(403);
    const boss = await makeAdmin("SUPER_ADMIN");
    const set = await api().put("/admin/settings").set(auth(boss)).send({ repairCreditCapBps: 2000 });
    expect(set.body).toMatchObject({ repairCreditCapBps: 2000, updatedBy: { id: boss.admin.id } });
    expect((await api().get(`/leases/${l.id}/credit`).set(auth(tenant))).body).toMatchObject({ capBps: 2000, capSource: "PLATFORM", capPaise: 5_000_00 });

    // Owner overrides for this property only; another owner can't touch it
    const other = await signup("OWNER");
    expect((await api().put(`/properties/${propertyId}/repair-credit-cap`).set(auth(other)).send({ repairCreditCapBps: 10000 })).status).toBe(403);
    const ov = await api().put(`/properties/${propertyId}/repair-credit-cap`).set(auth(owner)).send({ repairCreditCapBps: 4000 });
    expect(ov.body).toEqual({ propertyId, overrideBps: 4000, platformBps: 2000, effectiveBps: 4000 });

    const e = await logRepair(tenant, l.id, 12_000_00);
    await api().post(`/expenses/${e.body.id}/review`).set(auth(owner)).send({ decision: "approve" });
    await runBilling(start);
    const inv = (await api().get(`/invoices?leaseId=${l.id}`).set(auth(tenant))).body.items.find((i: { kind: string }) => i.kind === "RENT");
    expect(inv.creditPaise).toBe(10_000_00); // 40% of ₹25,000

    // Back to the platform default
    expect((await api().put(`/properties/${propertyId}/repair-credit-cap`).set(auth(owner)).send({ repairCreditCapBps: null })).body.effectiveBps).toBe(2000);
    await ledgerChecks();
  });

  it("refuses the same bill twice, but a withdrawn bill can be sent again", async () => {
    const { tenant, lease: l } = await lease();
    const a = await logRepair(tenant, l.id, 900_00, "same-bill");
    expect(a.status).toBe(201);
    const b = await logRepair(tenant, l.id, 900_00, "same-bill");
    expect(b.status).toBe(409);
    await api().post(`/expenses/${a.body.id}/withdraw`).set(auth(tenant));
    expect((await logRepair(tenant, l.id, 900_00, "same-bill")).status).toBe(201);
  });

  it("partly approves, the tenant escalates, and an admin decision for the tenant grants the rest", async () => {
    const { owner, tenant, lease: l } = await lease();
    const e = await logRepair(tenant, l.id, 2_000_00);
    expect((await api().post(`/expenses/${e.body.id}/review`).set(auth(owner)).send({ decision: "partly", amountPaise: 2_000_00, note: "x" })).status).toBe(400);
    await api().post(`/expenses/${e.body.id}/review`).set(auth(owner)).send({ decision: "partly", amountPaise: 1_200_00, note: "Labour looks high" });
    const d = await api().post("/disputes").set(auth(tenant)).send({ kind: "REPAIR_EXPENSE", subjectId: e.body.id, statement: "The electrician charged the standard rate." });
    expect(d.status).toBe(201);
    expect(d.body).toMatchObject({ kind: "REPAIR_EXPENSE", amountPaise: 800_00, status: "OPEN" });
    expect((await api().post("/disputes").set(auth(tenant)).send({ kind: "REPAIR_EXPENSE", subjectId: e.body.id, statement: "Again, the same complaint." })).status).toBe(409);

    const support = await makeAdmin("SUPPORT");
    const queue = await api().get("/admin/disputes?open=true").set(auth(support));
    expect(queue.body.items).toHaveLength(1);
    expect(queue.body.counts.moneyInDisputePaise).toBe(800_00);
    expect((await api().post(`/admin/disputes/${d.body.id}/resolve`).set(auth(support)).send({ outcome: "TENANT", note: "Rate is standard for the area." })).status).toBe(403);

    const ts = await makeAdmin("TRUST_SAFETY");
    const detail = await api().get(`/admin/disputes/${d.body.id}`).set(auth(ts));
    expect(detail.body.expense).toMatchObject({ amountPaise: 2_000_00, approvedPaise: 1_200_00 });
    expect((await api().post(`/admin/disputes/${d.body.id}/assign`).set(auth(ts)).send({ adminId: ts.admin.id })).body.status).toBe("UNDER_REVIEW");
    const res = await api().post(`/admin/disputes/${d.body.id}/resolve`).set(auth(ts)).send({ outcome: "TENANT", note: "Rate is standard for the area." });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "RESOLVED", outcome: "TENANT", outcomeAmountPaise: 2_000_00 });
    expect((await api().get(`/expenses/${e.body.id}`).set(auth(tenant))).body).toMatchObject({ status: "APPROVED", approvedPaise: 2_000_00 });
    expect((await api().get(`/leases/${l.id}/credit`).set(auth(tenant))).body.grantedPaise).toBe(2_000_00);
    const audit = await prisma.adminAuditLog.findMany({ where: { targetId: d.body.id } });
    expect(audit.map((a) => a.action).sort()).toEqual(["dispute.assign", "dispute.resolve"]);
    await ledgerChecks();
  });

  it("an owner's dispute goes straight to the admin queue; a split decision grants the split amount", async () => {
    const { owner, tenant, lease: l } = await lease();
    const e = await logRepair(tenant, l.id, 3_000_00);
    await api().post(`/expenses/${e.body.id}/review`).set(auth(owner)).send({ decision: "dispute", note: "This repair was never reported to me." });
    const mine = await api().get("/disputes").set(auth(tenant));
    expect(mine.body.items).toHaveLength(1);
    const admin = await makeAdmin("SUPER_ADMIN");
    const res = await api().post(`/admin/disputes/${mine.body.items[0].id}/resolve`).set(auth(admin)).send({ outcome: "SPLIT", amountPaise: 1_000_00, note: "Half the work was needed." });
    expect(res.body.outcomeAmountPaise).toBe(1_000_00);
    expect((await api().get(`/expenses/${e.body.id}`).set(auth(tenant))).body).toMatchObject({ status: "PARTLY_APPROVED", approvedPaise: 1_000_00 });
    await ledgerChecks();
  });

  it("auto-approves a bill the owner ignored for 7 days", async () => {
    const start = monthStartIn(2);
    const { tenant, lease: l } = await lease({ start: ymd(start), end: ymd(new Date(start.getTime() + 300 * 86_400_000)) });
    const e = await logRepair(tenant, l.id, 700_00);
    await prisma.repairExpense.update({ where: { id: e.body.id }, data: { reviewDueAt: new Date(Date.now() - 1000) } });
    const run = await runBilling(start);
    expect(run.expensesAutoApproved).toBe(1);
    expect((await api().get(`/expenses/${e.body.id}`).set(auth(tenant))).body).toMatchObject({ status: "APPROVED", autoApproved: true });
    // ...and the credit landed on the invoice issued in the same run
    const inv = (await api().get(`/invoices?leaseId=${l.id}`).set(auth(tenant))).body.items.find((i: { kind: string }) => i.kind === "RENT");
    expect(inv.creditPaise).toBe(700_00);
    await ledgerChecks();
  });
});

describe("move-out", () => {
  beforeEach(resetDb);

  async function payDeposit(owner: Tok, leaseId: string) {
    const dep = (await api().get(`/invoices?leaseId=${leaseId}`).set(auth(owner))).body.items.find((i: { kind: string }) => i.kind === "DEPOSIT");
    const r = await api().post(`/invoices/${dep.id}/offline`).set(auth(owner)).send({ amountPaise: dep.totalPaise, method: "BANK_TRANSFER", paidOn: istDay(0) });
    expect(r.status).toBeLessThan(300);
  }

  it("signs inspections, settles the deposit with deductions and unused credit, and records the refund", async () => {
    const { owner, tenant, lease: l } = await lease();
    await payDeposit(owner, l.id);
    const items = [{ room: "Living room", item: "Walls", condition: "GOOD" }, { room: "Kitchen", item: "Chimney", condition: "FAIR", note: "Old" }];
    expect((await api().put(`/leases/${l.id}/inspections/move-in`).set(auth(owner)).send({ items })).body.items).toHaveLength(2);
    await api().post(`/leases/${l.id}/inspections/move-in/sign`).set(auth(owner));
    const signed = await api().post(`/leases/${l.id}/inspections/move-in/sign`).set(auth(tenant));
    expect(signed.body.ownerSignedAt && signed.body.tenantSignedAt).toBeTruthy();
    expect((await api().put(`/leases/${l.id}/inspections/move-in`).set(auth(tenant)).send({ items: [] })).status).toBe(409);

    // An approved repair that never got used on an invoice
    const e = await logRepair(tenant, l.id, 2_000_00);
    await api().post(`/expenses/${e.body.id}/review`).set(auth(owner)).send({ decision: "approve" });

    expect((await api().post(`/leases/${l.id}/deposit/propose`).set(auth(owner)).send({ deductions: [] })).status).toBe(409);
    const notice = await api().post(`/leases/${l.id}/notice`).set(auth(tenant)).send({ moveOutDate: istDay(40), reason: "Moving cities" });
    expect(notice.status).toBe(200);
    // Credit may already have been used on an invoice; read what's left
    const left = (await api().get(`/leases/${l.id}/credit`).set(auth(tenant))).body.remainingPaise;
    expect((await api().post(`/leases/${l.id}/deposit/propose`).set(auth(owner)).send({ deductions: [{ category: "DAMAGE", label: "x", amountPaise: 99_000_00 }] })).status).toBe(400);
    const prop = await api().post(`/leases/${l.id}/deposit/propose`).set(auth(owner)).send({ deductions: [{ category: "CLEANING", label: "Deep cleaning", amountPaise: 3_000_00 }] });
    expect(prop.status).toBe(200);
    expect(prop.body).toMatchObject({ status: "PROPOSED", depositPaise: 50_000_00, deductionsPaise: 3_000_00, creditsPaise: left, refundPaise: 50_000_00 - 3_000_00 + left });
    const acc = await api().post(`/leases/${l.id}/deposit/accept`).set(auth(tenant));
    expect(acc.body).toMatchObject({ status: "AGREED", agreedBy: "TENANT" });
    expect((await api().get(`/leases/${l.id}/credit`).set(auth(tenant))).body.remainingPaise).toBe(0);
    const ref = await api().post(`/leases/${l.id}/deposit/refunded`).set(auth(owner)).send({ method: "UPI", reference: "UTR123" });
    expect(ref.body).toMatchObject({ status: "REFUNDED", refundReference: "UTR123" });
    const held = await prisma.ledgerEntry.aggregate({ where: { leaseId: l.id, account: "DEPOSIT_HELD" }, _sum: { amountPaise: true } });
    expect(held._sum.amountPaise).toBe(0);
    await ledgerChecks();
  });

  it("an Unpaid rent deduction pays the open rent invoices instead of charging the rent twice", async () => {
    const { owner, tenant, lease: l } = await lease({ depositPaise: 1_00_000_00 });
    await payDeposit(owner, l.id);
    await api().post(`/leases/${l.id}/notice`).set(auth(tenant)).send({ moveOutDate: istDay(40), reason: "Moving cities" });
    const open = await prisma.rentInvoice.findMany({ where: { leaseId: l.id, kind: "RENT", status: "ISSUED" }, orderBy: { dueDate: "asc" } });
    expect(open.length).toBeGreaterThan(0);
    const owed = open.reduce((s, i) => s + i.totalPaise, 0);
    expect((await api().get(`/leases/${l.id}/deposit`).set(auth(owner))).body).toMatchObject({ unpaidRentPaise: owed, rentSettledPaise: 0 });

    // Can't deduct more rent than is owed
    const tooMuch = await api().post(`/leases/${l.id}/deposit/propose`).set(auth(owner)).send({ deductions: [{ category: "UNPAID_RENT", label: "Last month", amountPaise: owed + 1_00 }] });
    expect(tooMuch.status).toBe(400);
    const prop = await api().post(`/leases/${l.id}/deposit/propose`).set(auth(owner)).send({
      deductions: [{ category: "UNPAID_RENT", label: "Rent not paid", amountPaise: owed }, { category: "CLEANING", label: "Deep cleaning", amountPaise: 3_000_00 }],
    });
    expect(prop.status).toBe(200);
    expect(prop.body).toMatchObject({ deductionsPaise: owed + 3_000_00, refundPaise: 1_00_000_00 - owed - 3_000_00 });

    // Before the tenant accepts, they pay part of one invoice directly: that part is not taken from the deposit.
    // (The biggest open invoice, and at most ₹1,000: a prorated month can be smaller than that, depending on today's date.)
    const target = open.reduce((a, b) => (b.totalPaise > a.totalPaise ? b : a));
    const paid = Math.min(1_000_00, target.totalPaise - 1_00);
    const part = await api().post(`/invoices/${target.id}/offline`).set(auth(owner)).send({ amountPaise: paid, method: "CASH", paidOn: istDay(0) });
    expect(part.status).toBe(201);

    const acc = await api().post(`/leases/${l.id}/deposit/accept`).set(auth(tenant));
    expect(acc.status).toBe(200);
    expect(acc.body).toMatchObject({ status: "AGREED", rentSettledPaise: owed - paid, deductionsPaise: owed - paid + 3_000_00, refundPaise: 1_00_000_00 - owed + paid - 3_000_00, unpaidRentPaise: 0 });
    // Every rent invoice that was open is now paid: nothing is billed twice.
    for (const i of open) expect((await prisma.rentInvoice.findUniqueOrThrow({ where: { id: i.id } })).status).toBe("PAID");
    const inv = (await api().get(`/invoices/${target.id}`).set(auth(tenant))).body;
    expect(inv).toMatchObject({ status: "PAID", outstandingPaise: 0 });
    // Only the cleaning is a deduction the owner keeps; the rent went to the receivable it was owed against.
    const kept = await prisma.ledgerEntry.aggregate({ where: { leaseId: l.id, account: "OWNER_DEDUCTIONS" }, _sum: { amountPaise: true } });
    expect(kept._sum.amountPaise).toBe(-3_000_00);
    const toRent = await prisma.ledgerTransaction.count({ where: { leaseId: l.id, kind: "DEPOSIT_TO_RENT" } });
    expect(toRent).toBe(open.length);

    await api().post(`/leases/${l.id}/deposit/refunded`).set(auth(owner)).send({ method: "UPI", reference: "UTR9" });
    const held = await prisma.ledgerEntry.aggregate({ where: { leaseId: l.id, account: "DEPOSIT_HELD" }, _sum: { amountPaise: true } });
    expect(held._sum.amountPaise).toBe(0);
    await ledgerChecks();
  });

  it("a disputed deposit is decided by an admin (split) and the settlement is fixed", async () => {
    const { owner, tenant, lease: l } = await lease();
    await payDeposit(owner, l.id);
    await api().post(`/leases/${l.id}/notice`).set(auth(owner)).send({ moveOutDate: istDay(40), reason: "Selling" });
    const prop = await api().post(`/leases/${l.id}/deposit/propose`).set(auth(owner)).send({ deductions: [{ category: "PAINTING", label: "Repaint 2 rooms", amountPaise: 10_000_00 }] });
    const sid = (await prisma.depositSettlement.findUniqueOrThrow({ where: { leaseId: l.id } })).id;
    expect(prop.body.status).toBe("PROPOSED");
    const d = await api().post("/disputes").set(auth(tenant)).send({ kind: "DEPOSIT_DEDUCTION", subjectId: sid, statement: "Painting is normal wear after 1 year." });
    expect(d.status).toBe(201);
    expect((await api().get(`/leases/${l.id}/deposit`).set(auth(tenant))).body).toMatchObject({ status: "DISPUTED", disputeId: d.body.id });
    expect((await api().post(`/leases/${l.id}/deposit/accept`).set(auth(tenant))).status).toBe(409);
    const fin = await makeAdmin("FINANCE");
    const res = await api().post(`/admin/disputes/${d.body.id}/resolve`).set(auth(fin)).send({ outcome: "SPLIT", amountPaise: 4_000_00, note: "One room needed repainting." });
    expect(res.status).toBe(200);
    expect(res.body.deposit).toMatchObject({ status: "AGREED", deductionsPaise: 4_000_00 });
    expect((await api().get(`/leases/${l.id}/deposit`).set(auth(owner))).body).toMatchObject({ agreedBy: "ADMIN", refundPaise: 46_000_00 });
    await ledgerChecks();
  });
});
