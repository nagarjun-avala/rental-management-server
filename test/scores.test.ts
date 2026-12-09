import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { computeScore, type EngineEvent } from "../modules/scores/engine";
import { invoiceOutcome } from "../modules/scores/events";
import { flushScoreRefreshes } from "../modules/scores/hooks";
import { runScoreRefreshAll } from "../modules/scores/jobs";
import { billLease } from "../modules/billing/service";
import { api, asIfDaysAgo, createProperty, createRentListing, makeAdmin, resetDb, signup } from "./helpers";

type Tok = { token: string };
const auth = (t: Tok) => ({ Authorization: `Bearer ${t.token}` });
const istDay = (offset = 0) => new Date(Date.now() + 330 * 60_000 + offset * 86_400_000).toISOString().slice(0, 10);
const NOW = new Date("2026-12-01T00:00:00Z");
const monthsAgo = (m: number) => new Date(NOW.getTime() - m * 30.4375 * 86_400_000);
const ev = (category: EngineEvent["category"], outcome: number, m = 1, extra: Partial<EngineEvent> = {}): EngineEvent => ({ category, outcome, weight: 1, severity: null, occurredAt: monthsAgo(m), ...extra });

describe("HomeTrust engine (whiteboard formula)", () => {
  it("scores a new user at the neutral 660 with low confidence", () => {
    const r = computeScore("TENANT", [], NOW);
    expect(r.score).toBe(660);
    expect(r.confidence).toBe(0);
    expect(r.band).toBe("Good");
    expect(computeScore("OWNER", [], NOW).score).toBe(660);
  });

  it("follows the category formula s = (Σwx + k·0.6) / (Σw + k) with 12-month half-life", () => {
    // One perfect payment today: s = (1 + 1.8) / (1 + 3) = 0.7
    const r = computeScore("TENANT", [ev("PAYMENT_RELIABILITY", 1, 0)], NOW);
    expect(r.categories.find((c) => c.category === "PAYMENT_RELIABILITY")!.s).toBeCloseTo(0.7, 6);
    // The same event a year old weighs half: s = (0.5 + 1.8) / 3.5
    const old = computeScore("TENANT", [ev("PAYMENT_RELIABILITY", 1, 12)], NOW);
    expect(old.categories.find((c) => c.category === "PAYMENT_RELIABILITY")!.s).toBeCloseTo(2.3 / 3.5, 3);
    expect(old.score).toBeLessThan(r.score);
    // confidence = 1 − e^(−Σw/6)
    expect(r.confidence).toBeCloseTo(1 - Math.exp(-1 / 6), 6);
  });

  it("lets a collapsed category pull the score down through the geometric mean", () => {
    const good = Array.from({ length: 12 }, (_, i) => ev("PAYMENT_RELIABILITY", 1, i + 0.5));
    const bad = Array.from({ length: 12 }, (_, i) => ev("PAYMENT_RELIABILITY", 0, i + 0.5));
    const rGood = computeScore("TENANT", good, NOW);
    const rBad = computeScore("TENANT", bad, NOW);
    expect(rGood.score).toBeGreaterThan(700);
    expect(rBad.G).toBeLessThan(rBad.A);
    // Without the geometric part the drop would be smaller.
    const linearOnly = 300 + 600 * rBad.A;
    expect(rBad.score).toBeLessThan(linearOnly);
  });

  it("caps serious events at a 50% penalty and decays them over 36 months", () => {
    const many = [0.3, 0.3, 0.3].map((s) => ev("SERIOUS", 0, 0, { severity: s }));
    const r = computeScore("TENANT", many, NOW);
    expect(r.P).toBe(0.5);
    expect(r.score).toBe(Math.round(300 + 600 * 0.6 * 0.5));
    const old = computeScore("TENANT", [ev("SERIOUS", 0, 36, { severity: 0.3 })], NOW);
    expect(old.P).toBeCloseTo(0.15, 3);
  });

  it("adds a trend only when both windows have events, clamped to ±20", () => {
    expect(computeScore("TENANT", [ev("PAYMENT_RELIABILITY", 1, 1)], NOW).trend).toBe(0);
    const improving = [...Array.from({ length: 6 }, (_, i) => ev("PAYMENT_RELIABILITY", 0, 4 + i)), ...Array.from({ length: 3 }, (_, i) => ev("PAYMENT_RELIABILITY", 1, i + 0.2))];
    const r = computeScore("TENANT", improving, NOW);
    expect(r.trend).toBeGreaterThan(0);
    expect(r.trend).toBeLessThanOrEqual(20);
  });

  it("maps rent lateness to outcomes (hts-1.0)", () => {
    const due = new Date("2026-11-05T00:00:00Z");
    const at = (d: string) => new Date(`${d}T06:00:00Z`);
    expect(invoiceOutcome(due, at("2026-11-04"), 3, 0)!.outcome).toBe(1);
    expect(invoiceOutcome(due, at("2026-11-08"), 3, 0)!.outcome).toBe(0.9);
    expect(invoiceOutcome(due, at("2026-11-12"), 3, 0)!.outcome).toBe(0.7);
    expect(invoiceOutcome(due, at("2026-11-20"), 3, 0)!.outcome).toBe(0.4);
    expect(invoiceOutcome(due, at("2026-12-20"), 3, 0)!.outcome).toBe(0);
    expect(invoiceOutcome(due, at("2026-12-20"), 3, 0.6)!.outcome).toBe(0.5);
    expect(invoiceOutcome(due, null, 3, 0, new Date("2026-11-20T00:00:00Z"))).toBeNull();
    expect(invoiceOutcome(due, null, 3, 0, new Date("2026-12-10T00:00:00Z"))!.outcome).toBe(0);
  });
});

async function lease(opts: { start?: string; minScore?: number } = {}) {
  const owner = await signup("OWNER");
  const tenant = await signup("TENANT");
  const property = await createProperty(owner.token);
  const listing = await createRentListing(owner.token, property.id, opts.minScore ? { minScore: opts.minScore } : {});
  const created = await api()
    .post("/leases")
    .set(auth(owner))
    .send({ listingId: listing.id, tenantEmail: tenant.email, startDate: opts.start ?? istDay(-40), endDate: istDay(300), rentPaise: 25_000_00, depositPaise: 50_000_00, maintenancePaise: 0, rentDueDay: 5 });
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  await api().post(`/leases/${created.body.id}/send`).set(auth(owner));
  // The tenant accepted on the start day, so rent since then is on the normal schedule (not backdated).
  const startedDaysAgo = Math.max(0, Math.round((Date.now() + 330 * 60_000 - new Date(`${opts.start ?? istDay(-40)}T00:00:00Z`).getTime()) / 86_400_000));
  const acc = await asIfDaysAgo(startedDaysAgo, () => api().post(`/leases/${created.body.id}/accept`).set(auth(tenant)));
  if (acc.status !== 200) throw new Error(JSON.stringify(acc.body));
  await billLease(await prisma.lease.findUniqueOrThrow({ where: { id: created.body.id } }));
  return { owner, tenant, lease: acc.body as { id: string }, listing };
}

/** A rent invoice due 10 to 28 days ago (not yet 30 days overdue, so still open to a lateness outcome). */
const pastDueInvoice = (leaseId: string) =>
  prisma.rentInvoice.findFirst({ where: { leaseId, kind: "RENT", dueDate: { lt: new Date(Date.now() - 10 * 86_400_000), gt: new Date(Date.now() - 28 * 86_400_000) } }, orderBy: { dueDate: "asc" } });

describe("HomeTrust live scoring", () => {
  beforeEach(resetDb);

  it("turns a late rent payment into an event with a reason, and moves the score", async () => {
    const { owner, tenant, lease: l } = await lease({ start: istDay(-27) });
    const before = await api().get("/scores/me").set(auth(tenant));
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ role: "TENANT", score: 660, lowConfidence: true, modelVersion: "hts-1.0" });
    expect(before.body.categories).toHaveLength(7);

    const inv = await pastDueInvoice(l.id);
    expect(inv).toBeTruthy();
    const paidOn = new Date(inv!.dueDate.getTime() + 5 * 86_400_000).toISOString().slice(0, 10);
    const pay = await api().post(`/invoices/${inv!.id}/offline`).set(auth(owner)).send({ amountPaise: inv!.totalPaise, method: "UPI", paidOn });
    expect(pay.status).toBe(201);
    await flushScoreRefreshes();

    const events = await api().get("/scores/me/events").set(auth(tenant));
    const e = events.body.items.find((x: { category: string; reason: string }) => x.category === "PAYMENT_RELIABILITY" && /late/.test(x.reason));
    expect(e).toMatchObject({ outcome: 0.7, weight: 0.9 });
    expect(e.reason).toMatch(/paid 5 days late/);
    expect(e.impact).toBeGreaterThan(0); // 0.7 is still above the neutral 0.6

    const after = await api().get("/scores/me").set(auth(tenant));
    expect(after.body.score).not.toBe(660);
    const me = await prisma.user.findUniqueOrThrow({ where: { id: tenant.user.id } });
    expect(me.trustScore).toBe(after.body.score);
    const hist = await api().get("/scores/me/history").set(auth(tenant));
    expect(hist.body.points).toHaveLength(12);
    expect(hist.body.points.at(-1).score).toBe(after.body.score);
  });

  it("backfill is idempotent and the event log is append-only", async () => {
    const { owner } = await lease();
    const ticket = await prisma.ticket.count();
    expect(ticket).toBe(0);
    const r1 = await runScoreRefreshAll();
    const r2 = await runScoreRefreshAll();
    expect(r1.users).toBeGreaterThanOrEqual(2);
    expect(r2.newEvents).toBe(0);

    const [e] = await prisma.$queryRaw<{ id: string }[]>`INSERT INTO score_events (id, "userId", role, category, outcome, "occurredAt", "sourceTable", "sourceId", reason)
      VALUES ('t1', ${owner.user.id}, 'OWNER', 'LISTING_HONESTY', 1, now(), 'test', 'x', 'test') RETURNING id`;
    await expect(prisma.scoreEvent.update({ where: { id: e!.id }, data: { outcome: 0 } })).rejects.toThrow(/append-only/);
    await expect(prisma.scoreEvent.delete({ where: { id: e!.id } })).rejects.toThrow(/append-only/);
    await prisma.scoreEvent.update({ where: { id: e!.id }, data: { voidedAt: new Date(), voidReason: "ok" } });
    await expect(prisma.scoreEvent.update({ where: { id: e!.id }, data: { voidReason: "again" } })).rejects.toThrow(/append-only/);
  });

  it("owner response times feed Maintenance response", async () => {
    const { owner, tenant, lease: l } = await lease();
    const t = await api().post("/tickets").set(auth(tenant)).send({ leaseId: l.id, category: "PLUMBING", urgency: "URGENT", title: "Pipe burst", description: "Water everywhere" });
    await api().post(`/tickets/${t.body.id}/acknowledge`).set(auth(owner));
    await flushScoreRefreshes();
    const s = await api().get("/scores/me").set(auth(owner));
    const mr = s.body.categories.find((c: { category: string }) => c.category === "MAINTENANCE_RESPONSE");
    expect(mr.events).toBe(1);
    expect(mr.value).toBe(70);
    const events = await api().get("/scores/me/events").set(auth(owner));
    expect(events.body.items[0].reason).toMatch(/acknowledged in 0 hours \(in time\)/);
  });
});

describe("HomeTrust sharing, minimum score and search", () => {
  beforeEach(resetDb);

  it("shares a tenant's score per enquiry only, and lets them revoke it", async () => {
    const owner = await signup("OWNER");
    const tenant = await signup("TENANT");
    const property = await createProperty(owner.token);
    const listing = await createRentListing(owner.token, property.id, { minScore: 700 });
    expect(listing.minScore).toBe(700);
    await api().get("/scores/me").set(auth(tenant)); // 660

    const e = await api().post(`/listings/${listing.id}/enquiries`).set(auth(tenant)).send({ message: "Hello, interested in this home", shareScore: false, offerKind: "GUARANTOR", offerNote: "My father can stand guarantor" });
    expect(e.status).toBe(201);
    expect(e.body).toMatchObject({ scoreShared: false, scoreAtApply: null, offerKind: "GUARANTOR" });
    expect((await api().get(`/enquiries/${e.body.id}/applicant-score`).set(auth(owner))).status).toBe(403);

    const sh = await api().post(`/enquiries/${e.body.id}/share-score`).set(auth(tenant));
    expect(sh.body.scoreShared).toBe(true);
    const seen = await api().get(`/enquiries/${e.body.id}/applicant-score`).set(auth(owner));
    expect(seen.status).toBe(200);
    expect(seen.body).toMatchObject({ via: "enquiry", tenant: { id: tenant.user.id }, score: { score: 660 } });
    expect(seen.body.score.categories).toHaveLength(7);

    // Another owner can't see it.
    const other = await signup("OWNER");
    expect((await api().get(`/enquiries/${e.body.id}/applicant-score`).set(auth(other))).status).toBe(404);

    await api().delete(`/enquiries/${e.body.id}/share-score`).set(auth(tenant));
    expect((await api().get(`/enquiries/${e.body.id}/applicant-score`).set(auth(owner))).status).toBe(403);
    const recv = await api().get("/enquiries/received").set(auth(owner));
    expect(recv.body.items[0]).toMatchObject({ scoreShared: false, offerKind: "GUARANTOR", listing: { minScore: 700 } });
  });

  it("filters search to homes the tenant qualifies for", async () => {
    const owner = await signup("OWNER");
    const tenant = await signup("TENANT");
    const p1 = await createProperty(owner.token);
    const p2 = await createProperty(owner.token, { title: "Second home" });
    const p3 = await createProperty(owner.token, { title: "Third home" });
    await createRentListing(owner.token, p1.id, { minScore: 800 });
    await createRentListing(owner.token, p2.id, { minScore: 600 });
    await createRentListing(owner.token, p3.id);
    expect((await api().get("/listings").query({ kind: "RENT" })).body.total).toBe(3);
    // No score yet: only homes without a minimum.
    expect((await api().get("/listings").query({ kind: "RENT", qualifies: "true" }).set(auth(tenant))).body.total).toBe(1);
    await api().get("/scores/me").set(auth(tenant)); // 660
    expect((await api().get("/listings").query({ kind: "RENT", qualifies: "true" }).set(auth(tenant))).body.total).toBe(2);
    expect((await api().get("/listings").query({ kind: "RENT", qualifyScore: 820 })).body.total).toBe(3);
  });

  it("shows the current tenant's score to the owner through the lease", async () => {
    const { owner, lease: l } = await lease();
    const r = await api().get(`/leases/${l.id}/tenant-score`).set(auth(owner));
    expect(r.status).toBe(200);
    expect(r.body.via).toBe("lease");
    expect(r.body.history.leases).toBe(1);
  });
});

describe("HomeTrust appeals and serious events (admin)", () => {
  beforeEach(resetDb);

  it("upholding an appeal voids the event, recomputes and audits", async () => {
    const { owner, tenant, lease: l } = await lease({ start: istDay(-27) });
    const inv = await pastDueInvoice(l.id);
    const paidOn = new Date(inv!.dueDate.getTime() + 9 * 86_400_000).toISOString().slice(0, 10);
    await api().post(`/invoices/${inv!.id}/offline`).set(auth(owner)).send({ amountPaise: inv!.totalPaise, method: "CASH", paidOn });
    await flushScoreRefreshes();
    const events = await api().get("/scores/me/events").set(auth(tenant));
    const late = events.body.items.find((x: { outcome: number }) => x.outcome === 0.4);
    expect(late).toBeTruthy();
    const scoreBefore = (await api().get("/scores/me").set(auth(tenant))).body.score;

    const ap = await api().post("/scores/appeals").set(auth(tenant)).send({ eventId: late.id, statement: "I paid in cash on the due date, the owner recorded it late." });
    expect(ap.status).toBe(201);
    expect(ap.body.no).toMatch(/^APL-\d{6}$/);
    expect((await api().post("/scores/appeals").set(auth(tenant)).send({ eventId: late.id, statement: "Second try at the same event, please." })).status).toBe(409);

    const support = await makeAdmin("SUPPORT");
    expect((await api().get("/admin/scores/appeals?status=OPEN").set(auth(support))).body.items).toHaveLength(1);
    expect((await api().post(`/admin/scores/appeals/${ap.body.id}/decide`).set(auth(support)).send({ decision: "UPHOLD", note: "Receipt shows due date" })).status).toBe(403);

    const ts = await makeAdmin("TRUST_SAFETY");
    const d = await api().post(`/admin/scores/appeals/${ap.body.id}/decide`).set(auth(ts)).send({ decision: "UPHOLD", note: "Cash receipt dated on the due date" });
    expect(d.status).toBe(200);
    expect(d.body.status).toBe("UPHELD");
    const e = await prisma.scoreEvent.findUniqueOrThrow({ where: { id: late.id } });
    expect(e.voidedAt).toBeTruthy();
    expect(e.voidedByAppealId).toBe(ap.body.id);
    const scoreAfter = (await api().get("/scores/me").set(auth(tenant))).body.score;
    expect(scoreAfter).toBeGreaterThan(scoreBefore);
    expect(await prisma.adminAuditLog.count({ where: { action: "score.appeal.uphold" } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: tenant.user.id, type: "score.appeal.upheld" } })).toBe(1);

    const u = await api().get(`/admin/scores/users/${tenant.user.id}`).set(auth(support));
    expect(u.body.score.score).toBe(scoreAfter);
    expect(u.body.appeals[0].status).toBe("UPHELD");
  });

  it("upholding an appeal on a slightly late payment corrects it to on time (the score goes up, not down)", async () => {
    const { owner, tenant, lease: l } = await lease({ start: istDay(-27) });
    const inv = await pastDueInvoice(l.id);
    const paidOn = new Date(inv!.dueDate.getTime() + 1 * 86_400_000).toISOString().slice(0, 10);
    await api().post(`/invoices/${inv!.id}/offline`).set(auth(owner)).send({ amountPaise: inv!.totalPaise, method: "UPI", paidOn });
    await flushScoreRefreshes();
    const ev = (await api().get("/scores/me/events").set(auth(tenant))).body.items.find((x: { outcome: number }) => x.outcome === 0.9);
    expect(ev).toBeTruthy();
    const before = (await api().get("/scores/me").set(auth(tenant))).body.score;
    const ap = await api().post("/scores/appeals").set(auth(tenant)).send({ eventId: ev.id, statement: "UPI went through on the due date; bank delay." });
    const ts = await makeAdmin("TRUST_SAFETY");
    expect((await api().post(`/admin/scores/appeals/${ap.body.id}/decide`).set(auth(ts)).send({ decision: "UPHOLD", note: "Bank statement shows the due date" })).status).toBe(200);
    const after = (await api().get("/scores/me").set(auth(tenant))).body.score;
    expect(after).toBeGreaterThan(before);
    const fixed = await prisma.scoreEvent.findFirstOrThrow({ where: { userId: tenant.user.id, sourceId: { contains: ":appeal:" } } });
    expect(fixed).toMatchObject({ outcome: 1, weight: ev.weight });
    expect(fixed.reason).toMatch(/^Rent for .+ counted as paid on time \(appeal APL-\d{6}\)$/);
    expect((await prisma.adminAuditLog.findFirstOrThrow({ where: { action: "score.appeal.uphold" } })).reason).toBe("CORRECT");
  });

  it("only a super admin records a serious event, capped and audited", async () => {
    const tenant = await signup("TENANT");
    const ts = await makeAdmin("TRUST_SAFETY");
    const body = { kind: "FRAUD", severity: 0.3, occurredOn: istDay(-1), reason: "Forged salary slips confirmed by employer" };
    expect((await api().post(`/admin/scores/users/${tenant.user.id}/serious-events`).set(auth(ts)).send(body)).status).toBe(403);
    const sa = await makeAdmin("SUPER_ADMIN");
    expect((await api().post(`/admin/scores/users/${tenant.user.id}/serious-events`).set(auth(sa)).send(body)).status).toBe(201);
    const s = (await api().get("/scores/me").set(auth(tenant))).body;
    expect(s.seriousPenalty).toBeCloseTo(0.3, 2);
    expect(s.score).toBe(Math.round(300 + 600 * 0.6 * 0.7));
    expect(await prisma.adminAuditLog.count({ where: { action: "score.serious_event" } })).toBe(1);

    const stats = await api().get("/admin/scores/stats").set(auth(ts));
    expect(stats.status).toBe(200);
    expect(stats.body.roles.find((r: { role: string }) => r.role === "TENANT").scored).toBe(1);
    expect(stats.body.seriousEvents90d).toBe(1);
    const mv = await api().get("/admin/scores/movements").set(auth(ts));
    expect(mv.status).toBe(200);
  });

  it("restoring a taken-down listing voids the takedown event", async () => {
    const owner = await signup("OWNER");
    const p = await createProperty(owner.token);
    const l = await createRentListing(owner.token, p.id);
    const ts = await makeAdmin("TRUST_SAFETY");
    const td = await api().post(`/admin/listings/${l.id}/takedown`).set(auth(ts)).send({ reason: "FAKE_LISTING", note: "Photos copied from another site" });
    expect(td.status).toBe(200);
    await flushScoreRefreshes();
    const ev1 = await prisma.scoreEvent.findFirstOrThrow({ where: { userId: owner.user.id, category: "LISTING_HONESTY" } });
    expect(ev1.outcome).toBe(0);
    const down = (await api().get("/scores/me").set(auth(owner))).body.score;
    expect(down).toBeLessThan(660);
    await api().post(`/admin/listings/${l.id}/restore`).set(auth(ts)).send({ note: "Owner sent original photos" });
    await flushScoreRefreshes();
    expect((await prisma.scoreEvent.findUniqueOrThrow({ where: { id: ev1.id } })).voidedAt).toBeTruthy();
    expect((await api().get("/scores/me").set(auth(owner))).body.score).toBe(660);
  });
});
