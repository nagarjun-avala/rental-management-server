import { beforeEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { prisma } from "../lib/prisma";
import { accrueLateFees, billLease, runBilling } from "../modules/billing/service";
import { deriveEvents } from "../modules/scores/events";
import { api, asIfDaysAgo, createProperty, createRentListing, makeAdmin, resetDb, signup } from "./helpers";

const day = (offset: number) => {
  const t = new Date(Date.now() + 330 * 60_000 + offset * 86_400_000);
  return t.toISOString().slice(0, 10);
};
const MOCK_SECRET = "mock-gateway-secret-not-for-production";

/** A lease that started 40 days ago and that the tenant accepted then (pass acceptedDaysAgo: 0 for a backdated lease accepted today). */
async function activeLease(over: Record<string, unknown> = {}, acceptedDaysAgo = 40) {
  const owner = await signup("OWNER");
  const tenant = await signup("TENANT");
  const property = await createProperty(owner.token);
  const listing = await createRentListing(owner.token, property.id);
  const created = await api()
    .post("/leases")
    .auth(owner.token, { type: "bearer" })
    .send({
      listingId: listing.id,
      tenantEmail: tenant.email,
      startDate: day(-40),
      endDate: day(300),
      rentPaise: 30_000_00,
      depositPaise: 60_000_00,
      maintenancePaise: 0,
      rentDueDay: 5,
      lateFeeGraceDays: 3,
      lateFeePerDayPaise: 100_00,
      ...over,
    });
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  await api().post(`/leases/${created.body.id}/send`).auth(owner.token, { type: "bearer" });
  const acc = await asIfDaysAgo(acceptedDaysAgo, () => api().post(`/leases/${created.body.id}/accept`).auth(tenant.token, { type: "bearer" }));
  if (acc.status !== 200) throw new Error(JSON.stringify(acc.body));
  // Issue what fell due between acceptance and today, as the daily billing run would have.
  if (acceptedDaysAgo) await billLease(await prisma.lease.findUniqueOrThrow({ where: { id: created.body.id } }));
  return { owner, tenant, lease: acc.body };
}

const linkPayout = (token: string) =>
  api().put("/payout-account").auth(token, { type: "bearer" }).send({ beneficiaryName: "Meera Iyer", accountNumber: "123456789012", confirmAccountNumber: "123456789012", ifsc: "hdfc0001234" });

/** A file that starts with the PNG signature, so the server's type check accepts it. */
const pngFile = (text: string) => Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(text)]);

/** Uploads a payment proof through the local storage driver; returns its key. */
async function uploadProof(token: string, invoiceId: string, text = `receipt-${Math.random()}`) {
  const up = await api().post(`/invoices/${invoiceId}/proof-upload-url`).auth(token, { type: "bearer" }).send({ contentType: "image/png", sizeBytes: pngFile(text).length });
  expect(up.status).toBe(201);
  const u = new URL(up.body.upload.url);
  expect((await api().put(u.pathname + u.search).set("Content-Type", "image/png").send(pngFile(text))).status).toBe(200);
  return up.body.key as string;
}

async function ledgerBalanced() {
  const all = await prisma.ledgerEntry.aggregate({ _sum: { amountPaise: true } });
  expect(all._sum.amountPaise ?? 0).toBe(0);
}

describe("billing and payments", () => {
  beforeEach(resetDb);

  it("issues the deposit and rent already due when the tenant accepts, and posts them to the ledger", async () => {
    const { tenant, owner, lease } = await activeLease();
    const list = await api().get("/invoices").auth(tenant.token, { type: "bearer" });
    expect(list.status).toBe(200);
    const kinds = list.body.items.map((i: { kind: string }) => i.kind);
    expect(kinds).toContain("DEPOSIT");
    expect(kinds.filter((k: string) => k === "RENT").length).toBeGreaterThanOrEqual(2);
    expect(list.body.items[0].number).toMatch(/^INV-\d{6}$/);
    // Owner sees the same invoices; a stranger sees none
    expect((await api().get("/invoices").auth(owner.token, { type: "bearer" })).body.total).toBe(list.body.total);
    const stranger = await signup("TENANT");
    expect((await api().get("/invoices").auth(stranger.token, { type: "bearer" })).body.total).toBe(0);
    expect((await api().get(`/invoices/${list.body.items[0].id}`).auth(stranger.token, { type: "bearer" })).status).toBe(404);

    const st = await api().get(`/leases/${lease.id}/statement`).auth(tenant.token, { type: "bearer" });
    const owed = list.body.items.reduce((s: number, i: { totalPaise: number }) => s + i.totalPaise, 0);
    expect(st.body.balancePaise).toBe(owed);
    await ledgerBalanced();

    // Running billing again issues nothing new
    const again = await runBilling();
    expect(again.invoicesCreated).toBe(0);
  });

  it("refuses online checkout until the owner has a payout account, then pays through the mock Route gateway", async () => {
    const { tenant, owner } = await activeLease();
    const inv = (await api().get("/invoices?filter=OPEN").auth(tenant.token, { type: "bearer" })).body.items.find((i: { kind: string }) => i.kind === "RENT");
    expect(inv.onlinePayable).toBe(false);
    expect((await api().post(`/invoices/${inv.id}/checkout`).auth(tenant.token, { type: "bearer" })).status).toBe(409);

    const pa = await linkPayout(owner.token);
    expect(pa.status).toBe(200);
    expect(pa.body.account).toMatchObject({ status: "ACTIVE", bankAccountLast4: "9012", ifsc: "HDFC0001234" });
    expect(JSON.stringify(pa.body)).not.toContain("123456789012");

    const co = await api().post(`/invoices/${inv.id}/checkout`).auth(tenant.token, { type: "bearer" });
    expect(co.status).toBe(201);
    // The tenant pays a 2.72% convenience fee on top, so the owner gets the full rent.
    const fee = Math.ceil((inv.outstandingPaise * 272) / 10_000);
    expect(co.body).toMatchObject({ gateway: "MOCK", invoiceAmountPaise: inv.outstandingPaise, convenienceFeePaise: fee, amountPaise: inv.outstandingPaise + fee, currency: "INR" });
    // Same checkout comes back while it's open
    const co2 = await api().post(`/invoices/${inv.id}/checkout`).auth(tenant.token, { type: "bearer" });
    expect(co2.body.paymentId).toBe(co.body.paymentId);
    // Owner can't start a checkout
    expect((await api().post(`/invoices/${inv.id}/checkout`).auth(owner.token, { type: "bearer" })).status).toBe(403);

    // A forged signature is refused
    const bad = await api().post(`/payments/${co.body.paymentId}/verify`).auth(tenant.token, { type: "bearer" })
      .send({ razorpay_order_id: co.body.orderId, razorpay_payment_id: "pay_fake", razorpay_signature: "deadbeef" });
    expect(bad.status).toBe(400);

    const paid = await api().post(`/payments/${co.body.paymentId}/mock-complete`).auth(tenant.token, { type: "bearer" }).send({ outcome: "success", method: "UPI" });
    expect(paid.status).toBe(200);
    expect(paid.body.status).toBe("PAID");
    expect(paid.body.payments[0]).toMatchObject({ status: "CAPTURED", channel: "ONLINE", method: "UPI", transferStatus: "PROCESSED" });
    expect(paid.body.payments[0].feePaise).toBeGreaterThan(0);

    // Ledger: money went tenant -> gateway -> owner, fee booked
    const acc = await prisma.ledgerEntry.groupBy({ by: ["account"], _sum: { amountPaise: true } });
    const bal = (a: string) => acc.find((x) => x.account === a)?._sum.amountPaise ?? 0;
    expect(bal("OWNER_RECEIVED")).toBe(inv.outstandingPaise);
    expect(bal("CONVENIENCE_FEES")).toBe(-fee);
    expect(paid.body.paidPaise).toBe(inv.outstandingPaise);
    expect(paid.body.payments[0]).toMatchObject({ amountPaise: inv.outstandingPaise, convenienceFeePaise: fee });
    expect(paid.body.payments[0].transferFeePaise).toBeGreaterThan(0);
    // The fee covers Razorpay's payment and transfer fees: what's left in clearing is the platform's, never negative.
    expect(bal("GATEWAY_CLEARING")).toBeGreaterThanOrEqual(0);
    expect(bal("GATEWAY_FEES")).toBe(paid.body.payments[0].feePaise + paid.body.payments[0].transferFeePaise);
    expect(bal("GATEWAY_CLEARING")).toBe(fee - paid.body.payments[0].feePaise - paid.body.payments[0].transferFeePaise);
    await ledgerBalanced();

    // Paying again is refused
    expect((await api().post(`/invoices/${inv.id}/checkout`).auth(tenant.token, { type: "bearer" })).status).toBe(409);
  });

  it("records a failed checkout and lets the tenant try again", async () => {
    const { tenant, owner } = await activeLease();
    await linkPayout(owner.token);
    const inv = (await api().get("/invoices?filter=OPEN").auth(tenant.token, { type: "bearer" })).body.items[0];
    const co = await api().post(`/invoices/${inv.id}/checkout`).auth(tenant.token, { type: "bearer" });
    const failed = await api().post(`/payments/${co.body.paymentId}/mock-complete`).auth(tenant.token, { type: "bearer" }).send({ outcome: "failure" });
    expect(failed.body.status).toBe("ISSUED");
    expect(failed.body.payments[0].status).toBe("FAILED");
    const co2 = await api().post(`/invoices/${inv.id}/checkout`).auth(tenant.token, { type: "bearer" });
    expect(co2.body.paymentId).not.toBe(co.body.paymentId);
  });

  it("handles signed webhooks once, and rejects bad signatures", async () => {
    const { tenant, owner } = await activeLease();
    await linkPayout(owner.token);
    const inv = (await api().get("/invoices?filter=OPEN").auth(tenant.token, { type: "bearer" })).body.items[0];
    const co = await api().post(`/invoices/${inv.id}/checkout`).auth(tenant.token, { type: "bearer" });
    const body = JSON.stringify({
      event: "payment.captured",
      payload: { payment: { entity: { id: "pay_hook123", order_id: co.body.orderId, amount: co.body.amountPaise, method: "card", fee: 500 } } },
    });
    const sig = createHmac("sha256", MOCK_SECRET).update(body).digest("hex");
    const send = (s: string) => api().post("/webhooks/razorpay").set("Content-Type", "application/json").set("x-razorpay-signature", s).set("x-razorpay-event-id", "evt_1").send(body);
    // Razorpay's transfer events for order transfers carry source = order_... (real payload shape).
    const t = JSON.stringify({ event: "transfer.processed", payload: { transfer: { entity: { id: "trf_1", source: co.body.orderId, recipient: "acc_x", amount: co.body.amountPaise } } } });
    const sendTransfer = () => api().post("/webhooks/razorpay").set("Content-Type", "application/json").set("x-razorpay-signature", createHmac("sha256", MOCK_SECRET).update(t).digest("hex")).set("x-razorpay-event-id", "evt_2").send(t);
    // A transfer event that beats payment.captured is refused (500) so Razorpay retries it later.
    expect((await sendTransfer()).status).toBe(500);
    expect((await send("nope")).status).toBe(400);
    expect((await send(sig)).body).toEqual({ ok: true });
    expect((await send(sig)).body).toEqual({ ok: true, duplicate: true });
    const after = (await api().get(`/invoices/${inv.id}`).auth(tenant.token, { type: "bearer" })).body;
    expect(after.status).toBe("PAID");
    expect(after.payments[0]).toMatchObject({ status: "CAPTURED", method: "CARD", gatewayPaymentId: "pay_hook123", transferStatus: "PENDING" });

    // transfer.processed settles it to the owner
    const r = await sendTransfer();
    expect(r.status).toBe(200);
    const settled = (await api().get(`/invoices/${inv.id}`).auth(owner.token, { type: "bearer" })).body;
    expect(settled.payments[0].transferStatus).toBe("PROCESSED");
    await ledgerBalanced();
  });

  it("tenant reports a payment made to the owner; owner confirms or rejects; owner can record one directly", async () => {
    const { tenant, owner } = await activeLease();
    const open = (await api().get("/invoices?filter=OPEN").auth(tenant.token, { type: "bearer" })).body.items;
    const rent = open.find((i: { kind: string }) => i.kind === "RENT");

    // Too much, or a future date, is refused
    expect((await api().post(`/invoices/${rent.id}/offline`).auth(tenant.token, { type: "bearer" }).send({ amountPaise: rent.totalPaise + 1, method: "UPI", paidOn: day(0) })).status).toBe(400);
    expect((await api().post(`/invoices/${rent.id}/offline`).auth(tenant.token, { type: "bearer" }).send({ amountPaise: 100_00, method: "UPI", paidOn: day(2) })).status).toBe(400);

    // A tenant's UPI report needs the 12-digit UTR and a receipt
    expect((await api().post(`/invoices/${rent.id}/offline`).auth(tenant.token, { type: "bearer" }).send({ amountPaise: 10_000_00, method: "UPI", reference: "UPI123", paidOn: day(0) })).status).toBe(400);
    expect((await api().post(`/invoices/${rent.id}/offline`).auth(tenant.token, { type: "bearer" }).send({ amountPaise: 10_000_00, method: "UPI", reference: "412345678900", paidOn: day(0) })).status).toBe(400);
    const proofKey = await uploadProof(tenant.token, rent.id, "same-receipt");
    const rep = await api().post(`/invoices/${rent.id}/offline`).auth(tenant.token, { type: "bearer" }).send({ amountPaise: 10_000_00, method: "UPI", reference: "412345678900", paidOn: day(0), proofKey });
    expect(rep.status).toBe(201);
    expect(rep.body.payment).toMatchObject({ status: "PENDING_CONFIRMATION", recordedBy: "TENANT", hasProof: true });
    // Owner (and tenant) can open the proof; a stranger can't
    const proof = await api().get(`/payments/${rep.body.payment.id}/proof`).auth(owner.token, { type: "bearer" });
    expect(proof.status).toBe(200);
    expect(proof.body).toMatchObject({ contentType: "image/png" });
    const pu = new URL(proof.body.url);
    expect((await api().get(pu.pathname + pu.search)).text ?? "").toBeDefined();
    const stranger = await signup("OWNER");
    expect((await api().get(`/payments/${rep.body.payment.id}/proof`).auth(stranger.token, { type: "bearer" })).status).toBe(404);
    // The same receipt can't back a second payment
    const sameKey = await uploadProof(tenant.token, rent.id, "same-receipt");
    expect((await api().post(`/invoices/${rent.id}/offline`).auth(tenant.token, { type: "bearer" }).send({ amountPaise: 1_000_00, method: "UPI", reference: "412345678999", paidOn: day(0), proofKey: sameKey })).status).toBe(409);
    expect(rep.body.invoice).toMatchObject({ paidPaise: 0, pendingPaise: 10_000_00 });
    // Tenant can't confirm their own report
    expect((await api().post(`/payments/${rep.body.payment.id}/confirm`).auth(tenant.token, { type: "bearer" })).status).toBe(403);
    const conf = await api().post(`/payments/${rep.body.payment.id}/confirm`).auth(owner.token, { type: "bearer" });
    expect(conf.body).toMatchObject({ status: "PARTLY_PAID", paidPaise: 10_000_00 });

    const rep2 = await api().post(`/invoices/${rent.id}/offline`).auth(tenant.token, { type: "bearer" }).send({ amountPaise: 5_000_00, method: "CASH", paidOn: day(0) });
    const rej = await api().post(`/payments/${rep2.body.payment.id}/reject`).auth(owner.token, { type: "bearer" }).send({ reason: "Didn't receive this" });
    expect(rej.body.paidPaise).toBe(10_000_00);
    expect(rej.body.payments.find((p: { id: string }) => p.id === rep2.body.payment.id).status).toBe("REJECTED");

    const rest = rent.totalPaise - 10_000_00;
    const own = await api().post(`/invoices/${rent.id}/offline`).auth(owner.token, { type: "bearer" }).send({ amountPaise: rest, method: "BANK_TRANSFER", paidOn: day(0) });
    expect(own.body.payment).toMatchObject({ status: "CONFIRMED", recordedBy: "OWNER" });
    expect(own.body.invoice.status).toBe("PAID");
    await ledgerBalanced();
  });

  it("owner takes rent by UPI: tenant sees the UPI ID, reports the UTR once, owner confirms", async () => {
    const { tenant, owner } = await activeLease();
    const rentOf = async () => (await api().get("/invoices?filter=OPEN").auth(tenant.token, { type: "bearer" })).body.items.find((i: { kind: string }) => i.kind === "RENT");
    expect((await rentOf()).upi).toBeNull();

    // Only owners set it; bad UPI IDs are refused
    expect((await api().put("/payout-account/upi").auth(tenant.token, { type: "bearer" }).send({ upiId: "asha@okaxis" })).status).toBe(403);
    expect((await api().put("/payout-account/upi").auth(owner.token, { type: "bearer" }).send({ upiId: "not-a-upi-id" })).status).toBe(400);
    const set = await api().put("/payout-account/upi").auth(owner.token, { type: "bearer" }).send({ upiId: " Meera.Iyer@OKHDFCBANK " });
    expect(set.status).toBe(200);
    expect(set.body).toEqual({ upiId: "meera.iyer@okhdfcbank" });
    expect((await api().get("/payout-account/upi").auth(owner.token, { type: "bearer" })).body).toEqual({ upiId: "meera.iyer@okhdfcbank" });

    const rent = await rentOf();
    expect(rent.upi).toEqual({ payeeId: "meera.iyer@okhdfcbank", payeeName: owner.user.name });

    const report = async (utr: string, amountPaise = 10_000_00) =>
      api().post(`/invoices/${rent.id}/offline`).auth(tenant.token, { type: "bearer" }).send({ amountPaise, method: "UPI", reference: utr, paidOn: day(0), proofKey: await uploadProof(tenant.token, rent.id) });
    const r1 = await report("412345678901");
    expect(r1.status).toBe(201);
    // The same UTR can't be reported twice
    expect((await report("412345678901", 5_000_00)).status).toBe(409);
    const conf = await api().post(`/payments/${r1.body.payment.id}/confirm`).auth(owner.token, { type: "bearer" });
    expect(conf.body).toMatchObject({ status: "PARTLY_PAID", paidPaise: 10_000_00 });

    // Removing the UPI ID hides it from the tenant
    await api().put("/payout-account/upi").auth(owner.token, { type: "bearer" }).send({ upiId: null });
    expect((await rentOf()).upi).toBeNull();
    await ledgerBalanced();
  });

  it("accrues late fees after the grace period, once per day", async () => {
    const { tenant } = await activeLease();
    const overdue = (await api().get("/invoices?filter=OVERDUE").auth(tenant.token, { type: "bearer" })).body.items;
    expect(overdue.length).toBeGreaterThan(0);
    const before = overdue.find((i: { kind: string }) => i.kind === "RENT");
    expect(before.displayStatus).toBe("OVERDUE");
    await accrueLateFees();
    await accrueLateFees();
    const after = (await api().get(`/invoices/${before.id}`).auth(tenant.token, { type: "bearer" })).body;
    const expected = Math.max(0, before.daysLate - 3) * 100_00;
    expect(after.lateFeePaise).toBe(expected);
    expect(after.totalPaise).toBe(before.totalPaise + expected);
    await ledgerBalanced();
  });

  it("stops late fees at the owner's cap and shows the cap on the invoice", async () => {
    // Fixed cap of ₹250: due 35 days ago, so uncapped it would be well over ₹250.
    const { tenant } = await activeLease({ lateFeeCapType: "FIXED", lateFeeCapPaise: 250_00 });
    const rent = (await api().get("/invoices?filter=OVERDUE").auth(tenant.token, { type: "bearer" })).body.items.find((i: { kind: string; daysLate: number }) => i.kind === "RENT" && i.daysLate > 6);
    expect(rent.lateFeeCapPaise).toBe(250_00);
    await accrueLateFees();
    const after = (await api().get(`/invoices/${rent.id}`).auth(tenant.token, { type: "bearer" })).body;
    expect(after.lateFeePaise).toBe(250_00);
    expect(after.totalPaise).toBe(rent.totalPaise + 250_00);

    // Share of rent: 0.5% of that month's rent
    const pct = await activeLease({ lateFeeCapType: "PERCENT_OF_RENT", lateFeeCapBps: 50 });
    expect(pct.lease).toMatchObject({ lateFeeCapType: "PERCENT_OF_RENT", lateFeeCapBps: 50 });
    const r2 = (await api().get("/invoices?filter=OVERDUE").auth(pct.tenant.token, { type: "bearer" })).body.items.find((i: { kind: string; daysLate: number }) => i.kind === "RENT" && i.daysLate > 6);
    await accrueLateFees();
    const a2 = (await api().get(`/invoices/${r2.id}`).auth(pct.tenant.token, { type: "bearer" })).body;
    expect(a2.lateFeeCapPaise).toBe(Math.floor((r2.rentPaise * 50) / 10_000));
    expect(a2.lateFeePaise).toBe(a2.lateFeeCapPaise);
    await ledgerBalanced();
  });

  it("backdated lease: rent due before the tenant accepted is not overdue, never gets late fees and isn't scored", async () => {
    // Started 40 days ago, accepted today.
    const { tenant, owner } = await activeLease({}, 0);
    const items = (await api().get("/invoices").auth(tenant.token, { type: "bearer" })).body.items as { id: string; kind: string; backdated: boolean; dueDate: string; displayStatus: string; daysLate: number }[];
    const back = items.filter((i) => i.kind === "RENT" && i.backdated);
    expect(back.length).toBeGreaterThan(0);
    for (const i of back) expect(i).toMatchObject({ dueDate: day(0), daysLate: 0 });
    expect((await api().get("/invoices?filter=OVERDUE").auth(tenant.token, { type: "bearer" })).body.items).toHaveLength(0);

    // 40 days on, still unpaid: no late fee on the backdated months (the normal months do get one)
    const later = new Date(`${day(40)}T00:00:00Z`);
    await runBilling(later);
    const rows = await prisma.rentInvoice.findMany({ where: { lease: { tenantId: tenant.user.id }, kind: "RENT" } });
    for (const r of rows.filter((r) => r.backdated)) expect(r.lateFeePaise).toBe(0);
    expect(rows.some((r) => !r.backdated && r.lateFeePaise > 0)).toBe(true);

    // The owner records that the backdated rent was paid (late, by its new due date): no HomeTrust event for it
    const b = back[0]!;
    const full = await prisma.rentInvoice.findUniqueOrThrow({ where: { id: b.id } });
    expect((await api().post(`/invoices/${b.id}/offline`).auth(owner.token, { type: "bearer" }).send({ amountPaise: full.totalPaise, method: "CASH", paidOn: day(0) })).status).toBe(201);
    const events = await deriveEvents(tenant.user.id, "TENANT", new Date(later.getTime() + 86_400_000));
    const ids = rows.filter((r) => r.backdated).map((r) => r.id);
    expect(events.filter((e) => ids.some((id) => e.sourceId.startsWith(id)))).toHaveLength(0);
    await ledgerBalanced();
  });

  it("rejects a late fee cap type without its amount", async () => {
    const owner = await signup("OWNER");
    const tenant = await signup("TENANT");
    const property = await createProperty(owner.token);
    const listing = await createRentListing(owner.token, property.id);
    const body = { listingId: listing.id, tenantEmail: tenant.email, startDate: day(1), endDate: day(300), rentPaise: 30_000_00, depositPaise: 0, lateFeePerDayPaise: 100_00 };
    const bad = await api().post("/leases").auth(owner.token, { type: "bearer" }).send({ ...body, lateFeeCapType: "PERCENT_OF_RENT" });
    expect(bad.status).toBe(400);
    const ok = await api().post("/leases").auth(owner.token, { type: "bearer" }).send({ ...body, lateFeeCapType: "FIXED", lateFeeCapPaise: 2_000_00 });
    expect(ok.status).toBe(201);
    // A draft edit that switches type must bring the new amount
    const sw = await api().patch(`/leases/${ok.body.id}`).auth(owner.token, { type: "bearer" }).send({ lateFeeCapType: "PERCENT_OF_RENT" });
    expect(sw.status).toBe(400);
    const sw2 = await api().patch(`/leases/${ok.body.id}`).auth(owner.token, { type: "bearer" }).send({ lateFeeCapType: "PERCENT_OF_RENT", lateFeeCapBps: 1000 });
    expect(sw2.body).toMatchObject({ lateFeeCapType: "PERCENT_OF_RENT", lateFeeCapBps: 1000 });
  });

  it("owner voids an unpaid invoice and the statement follows", async () => {
    const { tenant, owner, lease } = await activeLease({ startDate: day(-10), endDate: day(400), noticePeriodDays: 0 });
    const open = (await api().get("/invoices?filter=OPEN").auth(owner.token, { type: "bearer" })).body.items;
    const dep = open.find((i: { kind: string }) => i.kind === "DEPOSIT");
    expect((await api().post(`/invoices/${dep.id}/void`).auth(tenant.token, { type: "bearer" }).send({ reason: "no" })).status).toBe(403);
    const v = await api().post(`/invoices/${dep.id}/void`).auth(owner.token, { type: "bearer" }).send({ reason: "Deposit paid before the app" });
    expect(v.body).toMatchObject({ status: "VOID", outstandingPaise: 0 });
    await ledgerBalanced();
    const st = await api().get(`/leases/${lease.id}/statement`).auth(tenant.token, { type: "bearer" });
    const stillOpen = (await api().get("/invoices?filter=OPEN").auth(owner.token, { type: "bearer" })).body.items;
    expect(st.body.balancePaise).toBe(stillOpen.reduce((s: number, i: { outstandingPaise: number }) => s + i.outstandingPaise, 0));
  });

  it("summarises collection for the owner", async () => {
    const { owner, tenant } = await activeLease();
    const s = await api().get("/invoices/summary").auth(owner.token, { type: "bearer" });
    expect(s.status).toBe(200);
    expect(s.body.collection).toHaveLength(6);
    expect((await api().get("/invoices/summary").auth(tenant.token, { type: "bearer" })).status).toBe(403);
  });

  it("admin: finance sees payments and refunds; support can read but not refund; trust and safety can't see payments", async () => {
    const { tenant, owner } = await activeLease();
    await linkPayout(owner.token);
    const inv = (await api().get("/invoices?filter=OPEN").auth(tenant.token, { type: "bearer" })).body.items[0];
    const co = await api().post(`/invoices/${inv.id}/checkout`).auth(tenant.token, { type: "bearer" });
    await api().post(`/payments/${co.body.paymentId}/mock-complete`).auth(tenant.token, { type: "bearer" }).send({});

    const fin = await makeAdmin("FINANCE");
    const sup = await makeAdmin("SUPPORT");
    const ts = await makeAdmin("TRUST_SAFETY");
    const list = await api().get("/admin/payments").auth(fin.token, { type: "bearer" });
    expect(list.status).toBe(200);
    expect(list.body.items[0]).toMatchObject({ status: "CAPTURED", payer: { id: tenant.user.id } });
    expect((await api().get(`/admin/payments?q=${list.body.items[0].invoiceNumber}`).auth(sup.token, { type: "bearer" })).body.total).toBe(1);
    expect((await api().get("/admin/payments").auth(ts.token, { type: "bearer" })).status).toBe(403);

    const stats = await api().get("/admin/payments/stats").auth(fin.token, { type: "bearer" });
    expect(stats.body.checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
    expect(stats.body.collectedPaise).toBe(co.body.invoiceAmountPaise);

    const pid = list.body.items[0].id;
    expect((await api().post(`/admin/payments/${pid}/refund`).auth(sup.token, { type: "bearer" }).send({ reason: "Duplicate" })).status).toBe(403);
    const rf = await api().post(`/admin/payments/${pid}/refund`).auth(fin.token, { type: "bearer" }).send({ reason: "Paid twice by mistake" });
    expect(rf.status).toBe(200);
    expect(rf.body).toMatchObject({ status: "REFUNDED", transferStatus: "REVERSED" });
    const after = (await api().get(`/invoices/${inv.id}`).auth(tenant.token, { type: "bearer" })).body;
    expect(after.status).toBe("ISSUED");
    expect(after.paidPaise).toBe(0);
    const stats2 = await api().get("/admin/payments/stats").auth(fin.token, { type: "bearer" });
    expect(stats2.body.checks.every((c: { ok: boolean }) => c.ok)).toBe(true);
    await ledgerBalanced();

    const audit = await api().get("/admin/audit?action=payment.refund").auth(fin.token, { type: "bearer" });
    expect(audit.body.items).toHaveLength(1);

    const run = await api().post("/admin/payments/billing/run").auth(fin.token, { type: "bearer" });
    expect(run.status).toBe(200);
    const ledger = await api().get("/admin/payments/ledger?account=GATEWAY_FEES").auth(fin.token, { type: "bearer" });
    expect(ledger.body.items.length).toBe(2); // payment fee + Route transfer fee
    const overview = await api().get("/admin/stats").auth(fin.token, { type: "bearer" });
    expect(overview.body.rent).toBeTruthy();
  });

  it("admin links a pending payout account (razorpay flow) and can suspend it", async () => {
    const owner = await signup("OWNER");
    await linkPayout(owner.token);
    // The mock activates at once; put it back to pending to exercise the finance flow.
    await prisma.payoutAccount.updateMany({ data: { status: "PENDING", linkedAccountId: null } });
    const fin = await makeAdmin("FINANCE");
    const pending = await api().get("/admin/payments/payout-accounts?status=PENDING").auth(fin.token, { type: "bearer" });
    expect(pending.body.items).toHaveLength(1);
    const id = pending.body.items[0].id;
    expect((await api().post(`/admin/payments/payout-accounts/${id}`).auth(fin.token, { type: "bearer" }).send({ action: "activate", linkedAccountId: "bad" })).status).toBe(400);
    const act = await api().post(`/admin/payments/payout-accounts/${id}`).auth(fin.token, { type: "bearer" }).send({ action: "activate", linkedAccountId: "acc_ABCdef123456" });
    expect(act.body).toMatchObject({ status: "ACTIVE", linkedAccountId: "acc_ABCdef123456" });
    const sus = await api().post(`/admin/payments/payout-accounts/${id}`).auth(fin.token, { type: "bearer" }).send({ action: "suspend", reason: "Bank details under review" });
    expect(sus.body.status).toBe("SUSPENDED");
    expect((await linkPayout(owner.token)).status).toBe(409);
  });

  it("the ledger refuses edits and unbalanced transactions at the database", async () => {
    await activeLease();
    const e = await prisma.ledgerEntry.findFirstOrThrow();
    await expect(prisma.ledgerEntry.update({ where: { id: e.id }, data: { amountPaise: 1 } })).rejects.toThrow();
    await expect(prisma.ledgerEntry.delete({ where: { id: e.id } })).rejects.toThrow();
    const tx = await prisma.ledgerTransaction.findFirstOrThrow();
    await expect(
      prisma.ledgerTransaction.create({
        data: { idemKey: "x", kind: "TEST", leaseId: tx.leaseId, memo: "bad", occurredAt: new Date(), entries: { create: [{ account: "TENANT_RECEIVABLE", amountPaise: 5, leaseId: tx.leaseId }, { account: "OWNER_RENT", amountPaise: -4, leaseId: tx.leaseId }] } },
      }),
    ).rejects.toThrow(/does not balance/);
  });
});
