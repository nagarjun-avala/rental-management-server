import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { storage } from "../lib/storage";
import { expireDocuments, trimStoredPans } from "../modules/kyc/service";
import { runDueSchedules } from "../modules/reports/admin-reports";
import { revealDueReviews } from "../modules/reviews/routes";
import { flushScoreRefreshes } from "../modules/scores/hooks";
import { affordabilityOutcome } from "../modules/scores/trust-events";
import { api, createProperty, createRentListing, makeAdmin, resetDb, signup } from "./helpers";

type Tok = { token: string };
const auth = (t: Tok) => ({ Authorization: `Bearer ${t.token}` });
const istDay = (offset = 0) => new Date(Date.now() + 330 * 60_000 + offset * 86_400_000).toISOString().slice(0, 10);
const DAY = 86_400_000;

async function lease(opts: { rentPaise?: number; start?: string } = {}) {
  const owner = await signup("OWNER");
  const tenant = await signup("TENANT");
  const property = await createProperty(owner.token);
  const listing = await createRentListing(owner.token, property.id);
  const created = await api()
    .post("/leases")
    .set(auth(owner))
    .send({ listingId: listing.id, tenantEmail: tenant.email, startDate: opts.start ?? istDay(-40), endDate: istDay(300), rentPaise: opts.rentPaise ?? 25_000_00, depositPaise: 50_000_00, maintenancePaise: 0, rentDueDay: 5, terms: "No smoking indoors." });
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  await api().post(`/leases/${created.body.id}/send`).set(auth(owner));
  const acc = await api().post(`/leases/${created.body.id}/accept`).set(auth(tenant));
  if (acc.status !== 200) throw new Error(JSON.stringify(acc.body));
  return { owner, tenant, lease: acc.body as { id: string }, listing, property };
}

async function endedLease() {
  const x = await lease();
  const end = await api().post(`/leases/${x.lease.id}/end`).set(auth(x.owner));
  expect(end.status).toBe(200);
  return x;
}

/** A file that starts with the JPEG signature, so the server's type check accepts it. */
const jpegFile = (text: string) => Buffer.concat([Buffer.from("ffd8ffe0", "hex"), Buffer.from(text)]);

async function upload(user: Tok, type: string, text = `doc-${Math.random()}`) {
  const up = await api().post("/kyc/documents/upload-url").set(auth(user)).send({ type, contentType: "image/jpeg", sizeBytes: jpegFile(text).length });
  expect(up.status).toBe(201);
  expect(up.body.key).toMatch(/^kyc\//);
  const u = new URL(up.body.upload.url);
  expect((await api().put(u.pathname + u.search).set("Content-Type", "image/jpeg").send(jpegFile(text))).status).toBe(200);
  return up.body.key as string;
}
async function submit(user: Tok, type: string, extra: Record<string, unknown> = {}, text?: string) {
  const key = await upload(user, type, text);
  return api().post("/kyc/documents").set(auth(user)).send({ type, key, ...extra });
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const binaryParser = (res: any, cb: (err: Error | null, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  res.on("data", (c: Buffer) => chunks.push(c));
  res.on("end", () => cb(null, Buffer.concat(chunks)));
};

describe("Phase 5 reviews (double-blind, weighted)", () => {
  beforeEach(resetDb);

  it("keeps ratings sealed until both sides rate, refuses duplicates, then feeds scores with rater weighting", async () => {
    const { owner, tenant, lease: l } = await endedLease();
    // Owner's HomeTrust score sets the weight of their rating.
    await api().get("/scores/me").set(auth(owner));
    const pendingO = await api().get("/reviews/me").set(auth(owner));
    expect(pendingO.body.pending).toHaveLength(1);
    expect(pendingO.body.pending[0]).toMatchObject({ kind: "TENANCY", ratee: { id: tenant.user.id }, otherSideDone: false });
    expect(pendingO.body.pending[0].questions.map((q: { key: string }) => q.key)).toEqual(["payments", "care", "conduct"]);

    const r1 = await api().post("/reviews").set(auth(owner)).send({ kind: "TENANCY", leaseId: l.id, rating: 5, answers: { payments: 5, care: 4 }, comment: "Paid every month on time, left the flat spotless." });
    expect(r1.status).toBe(201);
    expect(r1.body.visibleAt).toBeNull();
    expect((await api().post("/reviews").set(auth(owner)).send({ kind: "TENANCY", leaseId: l.id, rating: 4 })).status).toBe(409);
    expect((await api().post("/reviews").set(auth(owner)).send({ kind: "TENANCY", leaseId: l.id, rating: 4, answers: { bogus: 3 } })).status).toBe(400);

    // Tenant can't see it yet, but knows the other side is done.
    const t1 = await api().get("/reviews/me").set(auth(tenant));
    expect(t1.body.received).toHaveLength(0);
    expect(t1.body.pending[0].otherSideDone).toBe(true);
    const pub1 = await api().get(`/users/${tenant.user.id}/reviews`);
    expect(pub1.body.count).toBe(0);

    const r2 = await api().post("/reviews").set(auth(tenant)).send({ kind: "TENANCY", leaseId: l.id, rating: 3, answers: { maintenance: 2, honesty: 4, deposit: 3 }, comment: "Slow on repairs." });
    expect(r2.status).toBe(201);
    expect(r2.body.visibleAt).not.toBeNull();
    await flushScoreRefreshes();

    const t2 = await api().get("/reviews/me").set(auth(tenant));
    expect(t2.body.received).toHaveLength(1);
    expect(t2.body.received[0]).toMatchObject({ rating: 5, comment: expect.stringMatching(/spotless/) });
    expect(t2.body.pending).toHaveLength(0);

    // Score events: tenant got OWNER_RATINGS 1.0 weighted by owner score / 900.
    const ev = await prisma.scoreEvent.findFirstOrThrow({ where: { userId: tenant.user.id, category: "OWNER_RATINGS" } });
    expect(ev.outcome).toBe(1);
    const ownerRow = await prisma.user.findUniqueOrThrow({ where: { id: owner.user.id } });
    expect(ev.weight).toBeCloseTo((ownerRow.trustScore ?? 660) / 900, 2);
    const ownerEv = await prisma.scoreEvent.findFirstOrThrow({ where: { userId: owner.user.id, category: "TENANT_RATINGS" } });
    expect(ownerEv.outcome).toBe(0.5);
    const s = await api().get("/scores/me").set(auth(tenant));
    expect(s.body.categories.find((c: { category: string }) => c.category === "OWNER_RATINGS")).toMatchObject({ events: 1, ready: true });
  });

  it("reveals a one-sided review when the window closes; a tenant's ratings are seen only by their owners and owners with an open enquiry", async () => {
    const { owner, tenant, lease: l } = await endedLease();
    await api().post("/reviews").set(auth(owner)).send({ kind: "TENANCY", leaseId: l.id, rating: 4, comment: "Good tenant overall." });
    expect(await revealDueReviews(new Date(Date.now() + 10 * DAY))).toBe(0);
    expect(await revealDueReviews(new Date(Date.now() + 31 * DAY))).toBe(1);
    await flushScoreRefreshes();

    // Signed out, or an unrelated owner: nothing at all, not even stars.
    const anon = await api().get(`/users/${tenant.user.id}/reviews`);
    expect(anon.body).toMatchObject({ average: null, count: 0, ratingsVisible: false, commentsVisible: false, access: null, items: [] });
    const other = await signup("OWNER");
    const stranger = await api().get(`/users/${tenant.user.id}/reviews`).set(auth(other));
    expect(stranger.body).toMatchObject({ ratingsVisible: false, count: 0, items: [] });
    expect((await api().get(`/users/${tenant.user.id}/trust`).set(auth(other))).body.rating).toBeNull();
    // Another tenant: nothing.
    const otherTenant = await signup("TENANT");
    expect((await api().get(`/users/${tenant.user.id}/reviews`).set(auth(otherTenant))).body.ratingsVisible).toBe(false);

    // The tenant themself, and the owner who leased to them (lease ended), see ratings and comments.
    const self = await api().get(`/users/${tenant.user.id}/reviews`).set(auth(tenant));
    expect(self.body).toMatchObject({ access: "self", average: 4, count: 1 });
    const past = await api().get(`/users/${tenant.user.id}/reviews`).set(auth(owner));
    expect(past.body).toMatchObject({ access: "lease", ratingsVisible: true, average: 4, count: 1 });
    expect(past.body.items[0].comment).toBe("Good tenant overall.");

    // Another owner with an open enquiry from this tenant can see them...
    const p = await createProperty(other.token);
    const lst = await createRentListing(other.token, p.id);
    const e = await api().post(`/listings/${lst.id}/enquiries`).set(auth(tenant)).send({ message: "Hello, I'd like to see this home" });
    expect(e.status).toBe(201);
    const seen = await api().get(`/users/${tenant.user.id}/reviews`).set(auth(other));
    expect(seen.body).toMatchObject({ access: "enquiry", ratingsVisible: true, commentsVisible: true });
    expect(seen.body.items[0].comment).toBe("Good tenant overall.");
    const recv = await api().get("/enquiries/received").set(auth(other));
    expect(recv.body.items[0].applicantTrust).toMatchObject({ rating: { average: 4, count: 1 } });

    // ...until they decline it.
    expect((await api().patch(`/enquiries/${e.body.id}`).set(auth(other)).send({ status: "REJECTED" })).status).toBe(200);
    expect((await api().get(`/users/${tenant.user.id}/reviews`).set(auth(other))).body.ratingsVisible).toBe(false);
    const recv2 = await api().get("/enquiries/received").set(auth(other));
    expect(recv2.body.items[0].applicantTrust.rating).toBeNull();
    // Window closed: tenant can no longer rate.
    expect((await api().get("/reviews/me").set(auth(tenant))).body.pending).toHaveLength(1); // real clock: still open
  });

  it("shows an owner's ratings and comments to everyone, and the home's rating on search cards", async () => {
    const { owner, tenant, lease: l, listing, property } = await endedLease();
    const pend = await api().get("/reviews/me").set(auth(tenant));
    expect(pend.body.pending[0].homeQuestions.map((q: { key: string }) => q.key)).toEqual(["condition", "utilities", "area"]);
    // Owners can't rate the home; only tenancy ratings carry a home rating.
    expect((await api().post("/reviews").set(auth(owner)).send({ kind: "TENANCY", leaseId: l.id, rating: 4, homeRating: 5 })).status).toBe(400);
    expect((await api().post("/reviews").set(auth(tenant)).send({ kind: "TENANCY", leaseId: l.id, rating: 4, homeAnswers: { condition: 4 } })).status).toBe(400);
    expect((await api().post("/reviews").set(auth(tenant)).send({ kind: "TENANCY", leaseId: l.id, rating: 4, homeRating: 4, homeAnswers: { pool: 4 } })).status).toBe(400);

    const r = await api().post("/reviews").set(auth(tenant)).send({
      kind: "TENANCY", leaseId: l.id, rating: 4, answers: { maintenance: 4, deposit: 5 }, homeRating: 5, homeAnswers: { condition: 5, utilities: 4, area: 5 }, comment: "Bright flat, quick repairs.",
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ homeRating: 5, homeAnswers: { condition: 5 }, property: { id: property.id } });
    // Sealed until the window closes (the owner hasn't rated).
    expect((await prisma.property.findUniqueOrThrow({ where: { id: property.id } })).homeRatingCount).toBe(0);
    expect(await revealDueReviews(new Date(Date.now() + 31 * DAY))).toBe(1);

    // Owner ratings and comments are public, also signed out.
    const pub = await api().get(`/users/${owner.user.id}/reviews`);
    expect(pub.body).toMatchObject({ access: "public", ratingsVisible: true, average: 4, count: 1 });
    expect(pub.body.items[0]).toMatchObject({ comment: "Bright flat, quick repairs.", homeRating: 5 });
    expect((await api().get(`/users/${owner.user.id}/trust`)).body.rating).toMatchObject({ average: 4, count: 1 });

    // The home's rating: on search cards (with the owner's rating), detail and its reviews page.
    // The ended lease's listing is LET, so list the home again to search it.
    const fresh = await createRentListing(owner.token, property.id);
    const other = await signup("OWNER");
    const p2 = await createProperty(other.token);
    const unrated = await createRentListing(other.token, p2.id);
    const s1 = await api().get("/listings").query({ kind: "RENT", sort: "rating" });
    expect(s1.body.items.map((i: { id: string }) => i.id).slice(0, 2)).toEqual([fresh.id, unrated.id]);
    expect(s1.body.items[0]).toMatchObject({ homeRating: { average: 5, count: 1 }, ownerRating: { average: 4, count: 1 } });
    expect(s1.body.items[1]).toMatchObject({ homeRating: { average: null, count: 0 }, ownerRating: { average: null, count: 0 } });
    const f4 = await api().get("/listings").query({ kind: "RENT", minHomeRating: 4 });
    expect(f4.body.items.map((i: { id: string }) => i.id)).toEqual([fresh.id]);
    const f4u = await api().get("/listings").query({ kind: "RENT", minHomeRating: 4, includeUnrated: "true" });
    expect(f4u.body.items.map((i: { id: string }) => i.id).sort()).toEqual([fresh.id, unrated.id].sort());
    // Owner rating filter (public, D5.2): the owner rated 4 passes 4★+, not 4.5★+; unrated owners only on request.
    const o4 = await api().get("/listings").query({ kind: "RENT", minOwnerRating: 4 });
    expect(o4.body.items.map((i: { id: string }) => i.id)).toEqual([fresh.id]);
    expect((await api().get("/listings").query({ kind: "RENT", minOwnerRating: 4.5 })).body.items).toEqual([]);
    const o45u = await api().get("/listings").query({ kind: "RENT", minOwnerRating: 4.5, includeUnratedOwners: "true" });
    expect(o45u.body.items.map((i: { id: string }) => i.id)).toEqual([unrated.id]);
    const o4u = await api().get("/listings").query({ kind: "RENT", minOwnerRating: 4, includeUnratedOwners: "true", minHomeRating: 4 });
    expect(o4u.body.items.map((i: { id: string }) => i.id)).toEqual([fresh.id]);
    expect((await api().get("/listings").query({ kind: "RENT", minOwnerRating: 6 })).status).toBe(400);
    const d = await api().get(`/listings/${fresh.id}`);
    expect(d.body).toMatchObject({ homeRating: { average: 5, count: 1 }, ownerRating: { average: 4, count: 1 } });
    const hr = await api().get(`/listings/${fresh.id}/reviews`);
    expect(hr.status).toBe(200);
    expect(hr.body).toMatchObject({ propertyId: property.id, average: 5, count: 1, distribution: [1, 0, 0, 0, 0] });
    expect(hr.body.questions.map((q: { key: string; average: number }) => [q.key, q.average])).toEqual([["condition", 5], ["utilities", 4], ["area", 5]]);
    expect(hr.body.items[0]).toMatchObject({ comment: "Bright flat, quick repairs.", rater: { id: tenant.user.id } });
    expect(listing.id).not.toBe(fresh.id);
  });

  it("rates a confirmed ticket, and admins can hide a reported comment while the rating still counts", async () => {
    const { owner, tenant, lease: l } = await lease();
    const t = await api().post("/tickets").set(auth(tenant)).send({ leaseId: l.id, category: "PLUMBING", urgency: "NORMAL", title: "Tap leaking", description: "Kitchen tap drips" });
    await api().post(`/tickets/${t.body.id}/acknowledge`).set(auth(owner));
    await api().post(`/tickets/${t.body.id}/fixed`).set(auth(owner)).send({ note: "Washer replaced" });
    expect((await api().post("/reviews").set(auth(tenant)).send({ kind: "TICKET", leaseId: l.id, ticketId: t.body.id, rating: 4 })).status).toBe(409);
    const c = await api().post(`/tickets/${t.body.id}/confirm`).set(auth(tenant));
    expect(c.status).toBe(200);
    const pend = await api().get("/reviews/me").set(auth(tenant));
    expect(pend.body.pending[0]).toMatchObject({ kind: "TICKET", ticketId: t.body.id });
    await api().post("/reviews").set(auth(tenant)).send({ kind: "TICKET", leaseId: l.id, ticketId: t.body.id, rating: 2, answers: { quality: 2, speed: 3 }, comment: "The owner is a liar and a cheat" });
    const ro = await api().post("/reviews").set(auth(owner)).send({ kind: "TICKET", leaseId: l.id, ticketId: t.body.id, rating: 5, answers: { cooperation: 5 } });
    expect(ro.body.visibleAt).not.toBeNull();

    const mine = await api().get("/reviews/me").set(auth(owner));
    const rid = mine.body.received[0].id;
    expect((await api().post(`/reviews/${rid}/report`).set(auth(tenant)).send({ reason: "Not my review to report" })).status).toBe(404);
    expect((await api().post(`/reviews/${rid}/report`).set(auth(owner)).send({ reason: "Personal insults, not about the repair" })).status).toBe(201);

    const support = await makeAdmin("SUPPORT");
    const q = await api().get("/admin/reviews").set(auth(support));
    expect(q.body).toMatchObject({ total: 1, openReports: 1 });
    expect((await api().post(`/admin/reviews/${rid}/hide`).set(auth(support)).send({ reason: "Personal insults" })).status).toBe(403);
    const ts = await makeAdmin("TRUST_SAFETY");
    const h = await api().post(`/admin/reviews/${rid}/hide`).set(auth(ts)).send({ reason: "Personal insults" });
    expect(h.status).toBe(200);
    expect(h.body).toMatchObject({ hidden: true, comment: "The owner is a liar and a cheat" });
    const pub = await api().get(`/users/${owner.user.id}/reviews`).set(auth(tenant));
    expect(pub.body.items[0]).toMatchObject({ hidden: true, comment: null, rating: 2 });
    await flushScoreRefreshes();
    const ev = await prisma.scoreEvent.findFirstOrThrow({ where: { userId: owner.user.id, category: "TENANT_RATINGS" } });
    expect(ev.outcome).toBe(0.25);
    const tenantRow = await prisma.user.findUniqueOrThrow({ where: { id: tenant.user.id } });
    expect(ev.weight).toBeCloseTo(((tenantRow.trustScore ?? 660) / 900) * 0.5, 2);
    const audit = await prisma.adminAuditLog.findFirstOrThrow({ where: { action: "review.hide" } });
    expect(audit.targetId).toBe(rid);
  });
});

describe("Phase 5 KYC, references and badges", () => {
  beforeEach(resetDb);

  it("tenant ID + income approved by trust & safety: badges, Verification and Affordability move", async () => {
    const { tenant } = await lease({ rentPaise: 25_000_00 });
    expect((await api().post("/kyc/documents/upload-url").set(auth(tenant)).send({ type: "OWNERSHIP_PROOF", contentType: "image/jpeg", sizeBytes: 10 })).status).toBe(400);
    expect((await submit(tenant, "ID_AADHAAR", {})).status).toBe(400); // last4 needed
    const id = await submit(tenant, "ID_AADHAAR", { last4: "1234" });
    expect(id.status).toBe(201);
    expect(id.body).toMatchObject({ status: "PENDING", last4: "1234", label: "Aadhaar (masked)" });
    expect((await submit(tenant, "ID_AADHAAR", { last4: "1234" })).status).toBe(409);
    const inc = await submit(tenant, "INCOME_PROOF", { monthlyIncomePaise: 1_00_000_00, employer: "Acme" });
    expect(inc.status).toBe(201);

    const me1 = await api().get("/kyc/me").set(auth(tenant));
    expect(me1.body.steps.map((s: { status: string }) => s.status)).toEqual(["PENDING", "PENDING", "TODO"]);

    const support = await makeAdmin("SUPPORT");
    const queue = await api().get("/admin/kyc").set(auth(support));
    expect(queue.status).toBe(200);
    expect(queue.body.stats.pending).toBe(2);
    expect(queue.body.items[0].fileUrl).toBeTruthy();
    expect(queue.body.items[0].flags.join(" ")).toMatch(/masked/);
    expect((await api().post(`/admin/kyc/documents/${id.body.id}/decide`).set(auth(support)).send({ decision: "APPROVE" })).status).toBe(403);

    const ts = await makeAdmin("TRUST_SAFETY");
    expect((await api().post(`/admin/kyc/documents/${id.body.id}/decide`).set(auth(ts)).send({ decision: "REJECT" })).status).toBe(400);
    const a1 = await api().post(`/admin/kyc/documents/${id.body.id}/decide`).set(auth(ts)).send({ decision: "APPROVE", legalName: "Tenant Kumar" });
    expect(a1.status).toBe(200);
    expect(a1.body).toMatchObject({ status: "APPROVED", verifiedBy: "manual" });
    const a2 = await api().post(`/admin/kyc/documents/${inc.body.id}/decide`).set(auth(ts)).send({ decision: "APPROVE" });
    expect(a2.body.expiresAt).toBeTruthy(); // income proof counts for 12 months
    expect((await api().post(`/admin/kyc/documents/${inc.body.id}/decide`).set(auth(ts)).send({ decision: "APPROVE" })).status).toBe(409);
    await flushScoreRefreshes();

    const me2 = await api().get("/kyc/me").set(auth(tenant));
    expect(me2.body.badges).toEqual(expect.arrayContaining(["ID_VERIFIED", "INCOME_VERIFIED"]));
    expect(me2.body.profile).toMatchObject({ legalName: "Tenant Kumar", monthlyIncomePaise: 1_00_000_00 });
    const evs = await prisma.scoreEvent.findMany({ where: { userId: tenant.user.id, category: { in: ["VERIFICATION", "AFFORDABILITY"] } } });
    expect(evs.find((e) => e.category === "VERIFICATION")!.outcome).toBe(1);
    const aff = evs.find((e) => e.category === "AFFORDABILITY")!;
    expect(aff.outcome).toBe(1); // 25k of 1L = 25%
    expect(aff.reason).toMatch(/25% of monthly income/);
    expect(await prisma.adminAuditLog.count({ where: { action: "kyc.approve" } })).toBe(2);

    // Expiry voids the event and removes the badge.
    await prisma.kycDocument.update({ where: { id: inc.body.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await expireDocuments()).toBe(1);
    await flushScoreRefreshes();
    const voided = await prisma.scoreEvent.findUniqueOrThrow({ where: { id: aff.id } });
    expect(voided.voidReason).toMatch(/expired/);
    expect((await api().get("/kyc/me").set(auth(tenant))).body.badges).not.toContain("INCOME_VERIFIED");
  });

  it("rejection reason reaches the user, who can upload again", async () => {
    const tenant = await signup("TENANT");
    const d = await submit(tenant, "ID_PASSPORT", { last4: "K123" });
    const ts = await makeAdmin("TRUST_SAFETY");
    await api().post(`/admin/kyc/documents/${d.body.id}/decide`).set(auth(ts)).send({ decision: "REJECT", reason: "The photo is blurred" });
    const me = await api().get("/kyc/me").set(auth(tenant));
    expect(me.body.steps[0]).toMatchObject({ status: "REJECTED", note: "The photo is blurred" });
    const n = await prisma.notification.findFirstOrThrow({ where: { userId: tenant.user.id, type: "kyc.rejected" } });
    expect(n.body).toMatch(/blurred/);
    expect((await submit(tenant, "ID_PASSPORT", { last4: "K123" })).status).toBe(201);
    expect(await prisma.adminAuditLog.count({ where: { action: "kyc.reject" } })).toBe(1);
  });

  it("references confirm through a public link and count toward Verification", async () => {
    const tenant = await signup("TENANT");
    const r = await api().post("/kyc/references").set(auth(tenant)).send({ name: "Mr Rao", relation: "Previous landlord", phone: "+91 98450 00000" });
    expect(r.status).toBe(201);
    const token = r.body.confirmUrl.split("/references/")[1];
    expect((await api().post("/kyc/references").set(auth(tenant)).send({ name: "No contact", relation: "Friend" })).status).toBe(400);
    const pub = await api().get(`/references/${token}`);
    expect(pub.body).toMatchObject({ tenantName: tenant.user.name, name: "Mr Rao", status: "WAITING" });
    expect((await api().post(`/references/${token}`).send({ decision: "CONFIRM" })).status).toBe(200);
    expect((await api().post(`/references/${token}`).send({ decision: "CONFIRM" })).status).toBe(409);
    expect((await api().get("/references/not-a-real-token-at-all-xx")).status).toBe(404);
    await flushScoreRefreshes();
    const me = await api().get("/kyc/me").set(auth(tenant));
    expect(me.body.badges).toContain("REFERENCES");
    expect(me.body.references[0].status).toBe("CONFIRMED");
    const ev = await prisma.scoreEvent.findFirstOrThrow({ where: { userId: tenant.user.id, sourceTable: "references" } });
    expect(ev).toMatchObject({ category: "VERIFICATION", outcome: 1, weight: 0.5 });
  });

  it("stores a tenant's PAN only as its last 4 characters and a hash, and still flags the same PAN on another account", async () => {
    const tenant = await signup("TENANT");
    const owner = await signup("OWNER");
    const ts = await makeAdmin("TRUST_SAFETY");
    const o = await submit(owner, "ID_PAN", { pan: "ABCDE1234F" });
    await api().post(`/admin/kyc/documents/${o.body.id}/decide`).set(auth(ts)).send({ decision: "APPROVE" }).expect(200);
    expect((await prisma.kycProfile.findUniqueOrThrow({ where: { userId: owner.user.id } })).pan).toBe("ABCDE1234F");

    const t = await submit(tenant, "ID_PAN", { pan: "abcde1234f" });
    expect(t.status).toBe(201);
    expect(t.body).toMatchObject({ last4: "234F", details: { panMasked: "XXXXXX234F" } });
    const row = await prisma.kycDocument.findUniqueOrThrow({ where: { id: t.body.id } });
    expect(JSON.stringify(row)).not.toContain("ABCDE1234F");
    expect((row.extracted as { panHash?: string }).panHash).toBeTruthy();
    const queue = await api().get("/admin/kyc").set(auth(ts));
    expect(queue.body.items.find((i: { id: string }) => i.id === t.body.id).flags).toContain("PAN already verified on another account");
    await api().post(`/admin/kyc/documents/${t.body.id}/decide`).set(auth(ts)).send({ decision: "APPROVE" }).expect(200);
    expect((await prisma.kycProfile.findUniqueOrThrow({ where: { userId: tenant.user.id } })).pan).toBeNull();
  });

  it("trims full PANs left on tenants' documents and profiles from before", async () => {
    const tenant = await signup("TENANT");
    const owner = await signup("OWNER");
    const legacy = (userId: string, pan: string) =>
      prisma.kycDocument.create({ data: { userId, type: "ID_PAN", key: `kyc/${userId}/pan.jpg`, contentType: "image/jpeg", sha256: userId, last4: pan.slice(-4), extracted: { pan } } });
    const td = await legacy(tenant.user.id, "BXRPR4567K");
    const od = await legacy(owner.user.id, "ABCPS1234F");
    await prisma.kycProfile.create({ data: { userId: tenant.user.id, pan: "BXRPR4567K" } });
    expect(await trimStoredPans()).toEqual({ documents: 1, profiles: 1 });
    const t = (await prisma.kycDocument.findUniqueOrThrow({ where: { id: td.id } })).extracted as Record<string, string>;
    expect(t.pan).toBeUndefined();
    expect(t.panHash).toBeTruthy();
    const o = (await prisma.kycDocument.findUniqueOrThrow({ where: { id: od.id } })).extracted as Record<string, string>;
    expect(o).toMatchObject({ pan: "ABCPS1234F", panHash: expect.any(String) });
    expect((await prisma.kycProfile.findUniqueOrThrow({ where: { userId: tenant.user.id } })).pan).toBeNull();
    expect(await trimStoredPans()).toEqual({ documents: 0, profiles: 0 });
  });

  it("owner PAN + ownership approved: Compliance and KYC, listing badges, PAN on receipts", async () => {
    const { owner, tenant, lease: l, listing, property } = await lease({ rentPaise: 25_000_00 });
    expect((await submit(owner, "ID_PAN", { pan: "abcde1234" })).status).toBe(400);
    const pan = await submit(owner, "ID_PAN", { pan: "abcde1234f" });
    expect(pan.body).toMatchObject({ last4: "234F", details: { panMasked: "ABXXXXX34F" } });
    const own = await submit(owner, "OWNERSHIP_PROOF", { propertyId: property.id });
    expect(own.body.details.propertyTitle).toBe(property.title);
    const ts = await makeAdmin("TRUST_SAFETY");
    for (const d of [pan.body, own.body]) expect((await api().post(`/admin/kyc/documents/${d.id}/decide`).set(auth(ts)).send({ decision: "APPROVE" })).status).toBe(200);
    await flushScoreRefreshes();
    const s = await api().get("/scores/me").set(auth(owner));
    expect(s.body.categories.find((c: { category: string }) => c.category === "COMPLIANCE_KYC").events).toBe(2);
    const lst = await api().get(`/listings/${listing.id}`);
    expect(lst.body.ownerTrust.badges).toEqual(expect.arrayContaining(["PAN_VERIFIED", "OWNERSHIP_VERIFIED"]));

    // Pay one month so there's a receipt.
    const inv = await prisma.rentInvoice.findFirstOrThrow({ where: { leaseId: l.id, kind: "RENT" }, orderBy: { periodStart: "asc" } });
    await api().post(`/invoices/${inv.id}/offline`).set(auth(owner)).send({ amountPaise: inv.totalPaise, method: "UPI", paidOn: istDay(0) });
    const fy = inv.periodStart.getUTCMonth() >= 3 ? inv.periodStart.getUTCFullYear() : inv.periodStart.getUTCFullYear() - 1;
    const list = await api().get(`/receipts?leaseId=${l.id}&fy=${fy}`).set(auth(tenant));
    expect(list.body).toMatchObject({ panRequired: true, panAvailable: true });
    expect(list.body.items[0]).toMatchObject({ invoiceId: inv.id, amountPaise: inv.rentPaise });
    const pdf = await api().get(`/receipts/${inv.id}.pdf`).set(auth(tenant)).buffer(true).parse(binaryParser);
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect((pdf.body as Buffer).subarray(0, 4).toString()).toBe("%PDF");
    expect((await api().get(`/receipts/${inv.id}.pdf`).set(auth(await signup("TENANT")))).status).toBe(404);
    const annual = await api().get(`/receipts/annual.pdf?leaseId=${l.id}&fy=${fy}`).set(auth(tenant)).buffer(true).parse(binaryParser);
    expect((annual.body as Buffer).subarray(0, 4).toString()).toBe("%PDF");
  });
});

describe("Phase 5 agreement, owner income report and admin reports", () => {
  beforeEach(resetDb);

  it("generates the agreement on acceptance for both sides", async () => {
    const { owner, tenant, lease: l } = await lease();
    const row = await prisma.lease.findUniqueOrThrow({ where: { id: l.id } });
    expect(row.agreementKey).toMatch(new RegExp(`^agreements/${l.id}/[0-9a-f-]{36}\\.pdf$`));
    for (const who of [owner, tenant]) {
      const r = await api().get(`/leases/${l.id}/agreement`).set(auth(who));
      expect(r.status).toBe(200);
      const u = new URL(r.body.url);
      const file = await api().get(u.pathname).buffer(true).parse(binaryParser);
      expect((file.body as Buffer).subarray(0, 4).toString()).toBe("%PDF");
    }
    expect((await api().get(`/leases/${l.id}/agreement`).set(auth(await signup("OWNER")))).status).toBe(404);
  });

  it("moves an agreement stored at the old guessable key to a random key", async () => {
    const { owner, lease: l } = await lease();
    const legacy = `agreements/${l.id}.pdf`;
    const current = (await prisma.lease.findUniqueOrThrow({ where: { id: l.id } })).agreementKey!;
    await storage.write(legacy, Buffer.from("%PDF-old"), "application/pdf");
    await prisma.lease.update({ where: { id: l.id }, data: { agreementKey: legacy } });
    const r = await api().get(`/leases/${l.id}/agreement`).set(auth(owner));
    expect(r.status).toBe(200);
    const key = (await prisma.lease.findUniqueOrThrow({ where: { id: l.id } })).agreementKey!;
    expect(key).not.toBe(legacy);
    expect(key).not.toBe(current);
    expect(key).toMatch(new RegExp(`^agreements/${l.id}/[0-9a-f-]{36}\\.pdf$`));
    expect(await storage.head(legacy)).toBeNull();
  });

  it("owner income report as JSON and CSV", async () => {
    const { owner, lease: l, property } = await lease({ start: istDay(-40) });
    const inv = await prisma.rentInvoice.findFirstOrThrow({ where: { leaseId: l.id, kind: "RENT" }, orderBy: { periodStart: "asc" } });
    await api().post(`/invoices/${inv.id}/offline`).set(auth(owner)).send({ amountPaise: inv.totalPaise, method: "UPI", paidOn: istDay(0) });
    const fy = inv.periodStart.getUTCMonth() >= 3 ? inv.periodStart.getUTCFullYear() : inv.periodStart.getUTCFullYear() - 1;
    const r = await api().get(`/reports/income?fy=${fy}`).set(auth(owner));
    expect(r.status).toBe(200);
    const row = r.body.rows.find((x: { propertyId: string }) => x.propertyId === property.id);
    expect(row.receivedPaise).toBeGreaterThanOrEqual(inv.totalPaise);
    expect(row.occupiedDays).toBeGreaterThan(0);
    // The home was added today with a lease backdated 40 days: tracked from the lease start, so no vacant days.
    expect(row.vacantDays).toBe(0);
    // A home added today with no lease is vacant for today only, not since 1 April.
    const empty = await createProperty(owner.token);
    const today = istDay(0);
    const fyNow = Number(today.slice(5, 7)) >= 4 ? Number(today.slice(0, 4)) : Number(today.slice(0, 4)) - 1;
    const r2 = await api().get(`/reports/income?fy=${fyNow}&propertyId=${empty.id}`).set(auth(owner));
    expect(r2.body.rows).toHaveLength(1);
    expect(r2.body.rows[0]).toMatchObject({ occupiedDays: 0, vacantDays: 1 });
    const csv = await api().get(`/reports/income?fy=${fy}&format=csv`).set(auth(owner));
    expect(csv.headers["content-type"]).toMatch(/text\/csv/);
    expect(csv.text.split("\n")[0]).toMatch(/^Property,Rent billed/);
    expect((await api().get("/reports/income").set(auth(await signup("TENANT")))).status).toBe(403);
  });

  it("renders all six admin reports, exports CSV, and runs a schedule (super admin only)", async () => {
    await lease();
    const fin = await makeAdmin("FINANCE");
    const over = await api().get("/admin/reports").set(auth(fin));
    expect(over.status).toBe(200);
    expect(over.body.reports).toHaveLength(6);
    expect(over.body.cities[0]).toMatchObject({ city: "Bengaluru", activeLeases: 1 });
    for (const key of ["collections", "occupancy", "kyc_funnel", "disputes", "score_fairness", "growth"]) {
      const r = await api().get(`/admin/reports/${key}?months=3`).set(auth(fin));
      expect(r.status, key).toBe(200);
      expect(r.body.columns.length, key).toBeGreaterThan(2);
    }
    const run = await api().post("/admin/reports/occupancy/run").set(auth(fin)).send({});
    expect(run.status).toBe(201);
    expect(run.body.run).toMatchObject({ status: "DONE", rowCount: 1 });
    const csv = await api().get(new URL(run.body.run.downloadUrl).pathname);
    expect(csv.text).toMatch(/City,Homes/);

    expect((await api().get("/admin/reports").set(auth(await makeAdmin("SUPPORT")))).status).toBe(403);
    expect((await api().post("/admin/reports/schedules").set(auth(fin)).send({ key: "collections", frequency: "WEEKLY", recipients: ["ops@example.com"] })).status).toBe(403);
    const sup = await makeAdmin("SUPER_ADMIN");
    const s = await api().post("/admin/reports/schedules").set(auth(sup)).send({ key: "collections", frequency: "WEEKLY", recipients: ["ops@example.com"] });
    expect(s.status).toBe(201);
    expect(new Date(s.body.nextRunAt).getTime()).toBeGreaterThan(Date.now());
    expect(await runDueSchedules(new Date(Date.now() + 8 * DAY))).toMatchObject({ ran: 1 });
    expect(await runDueSchedules(new Date(Date.now() + 8 * DAY))).toMatchObject({ ran: 0 });
    const runs = await prisma.reportRun.findMany({ where: { scheduleId: s.body.id } });
    expect(runs[0]!.status).toBe("DONE");
    expect(await prisma.adminAuditLog.count({ where: { action: "report.schedule" } })).toBe(1);
  });

  it("maps rent-to-income to affordability outcomes", () => {
    expect(affordabilityOutcome(30_000_00, 1_00_000_00).outcome).toBe(1);
    expect(affordabilityOutcome(40_000_00, 1_00_000_00).outcome).toBe(0.8);
    expect(affordabilityOutcome(50_000_00, 1_00_000_00).outcome).toBe(0.5);
    expect(affordabilityOutcome(60_000_00, 1_00_000_00).outcome).toBe(0.2);
    expect(affordabilityOutcome(null, 1_00_000_00).outcome).toBe(0.8);
  });
});
