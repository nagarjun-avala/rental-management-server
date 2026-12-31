import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { setMailTransport, type EmailMessage } from "../lib/mailer";
import { sendQueuedEmails } from "../lib/email-outbox";
import { runBilling } from "../modules/billing/service";
import { api, createProperty, createRentListing, resetDb, signup } from "./helpers";

const DAY = 86_400_000;
// Calendar dates in India time, like the server (istToday). UTC dates are a day behind from 18:30 UTC.
const daysFromNow = (d: number) => new Date(Date.now() + 330 * 60_000 + d * DAY).toISOString().slice(0, 10);
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const tokenOf = (url: string) => url.split("/invite/")[1]!;

const terms = (over: Record<string, unknown> = {}) => ({
  startDate: daysFromNow(5),
  endDate: daysFromNow(340),
  rentPaise: 30_000_00,
  depositPaise: 90_000_00,
  ...over,
});

async function setup() {
  const owner = await signup("OWNER");
  const property = await createProperty(owner.token);
  const listing = await createRentListing(owner.token, property.id);
  return { owner, property, listing };
}

describe("tenant invites", () => {
  beforeEach(async () => {
    await resetDb();
    setMailTransport(undefined);
  });

  it("emails a link, and the lease reaches the tenant once they join with that email", async () => {
    const { owner, listing } = await setup();
    const sent: EmailMessage[] = [];
    setMailTransport({ name: "test", send: async (m) => (sent.push(m), { id: "x" }) });
    const res = await api().post("/invites").set(auth(owner.token)).send({ listingId: listing.id, email: "Newbie@Example.com", name: "New Bie", ...terms() });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: "PENDING", email: "newbie@example.com", emailed: true });
    await sendQueuedEmails();
    const mail = sent.find((m) => m.to === "newbie@example.com")!;
    expect(mail.text).toContain(res.body.url);
    expect(mail.text).not.toContain("Email settings");

    const token = tokenOf(res.body.url);
    const preview = await api().get(`/invites/link/${token}`);
    expect(preview.body).toMatchObject({ status: "PENDING", emailHint: "ne***@example.com", rentPaise: 30_000_00 });

    const stranger = await signup("TENANT");
    expect((await api().post(`/invites/link/${token}/claim`).set(auth(stranger.token))).status).toBe(403);
    expect((await api().post(`/invites/link/${token}/claim`).set(auth(owner.token))).status).toBe(403);

    const tenant = await signup("TENANT", { email: "newbie@example.com" });
    const claim = await api().post(`/invites/link/${token}/claim`).set(auth(tenant.token));
    expect(claim.status).toBe(200);
    // Opening the link again is harmless.
    expect((await api().post(`/invites/link/${token}/claim`).set(auth(tenant.token))).body.leaseId).toBe(claim.body.leaseId);
    const lease = await api().get(`/leases/${claim.body.leaseId}`).set(auth(tenant.token));
    expect(lease.body).toMatchObject({ status: "PENDING_TENANT", rentPaise: 30_000_00 });
    expect((await api().post(`/leases/${claim.body.leaseId}/accept`).set(auth(tenant.token))).body.status).toBe("ACTIVE");
    // Contact details are erased once used.
    const row = await prisma.tenantInvite.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(row).toMatchObject({ status: "ACCEPTED", email: null, leaseId: claim.body.leaseId });
  });

  it("checks the mobile number for a phone-only invite", async () => {
    const { owner, listing } = await setup();
    const res = await api().post("/invites").set(auth(owner.token)).send({ listingId: listing.id, phone: "+919845012345", ...terms() });
    expect(res.body).toMatchObject({ phone: "9845012345", emailed: false });
    const token = tokenOf(res.body.url);
    const wrong = await signup("TENANT", { phone: "9000000000" });
    expect((await api().post(`/invites/link/${token}/claim`).set(auth(wrong.token))).status).toBe(403);
    const right = await signup("TENANT", { phone: "9845012345" });
    expect((await api().post(`/invites/link/${token}/claim`).set(auth(right.token))).status).toBe(200);
  });

  it("refuses bad invites, forged links and cancelled ones", async () => {
    const { owner, listing } = await setup();
    const existing = await signup("TENANT");
    const post = (body: Record<string, unknown>) => api().post("/invites").set(auth(owner.token)).send({ listingId: listing.id, ...terms(), ...body });
    expect((await post({ email: existing.email })).status).toBe(409);
    expect((await post({})).status).toBe(400);
    expect((await post({ email: owner.email })).status).toBe(400);
    const res = await post({ email: "later@example.com" });
    expect(res.status).toBe(201);
    expect((await post({ email: "other@example.com" })).status).toBe(409);
    const token = tokenOf(res.body.url);
    expect((await api().get(`/invites/link/${res.body.id}.forged`)).status).toBe(404);
    const other = await signup("OWNER");
    expect((await api().post(`/invites/${res.body.id}/cancel`).set(auth(other.token))).status).toBe(404);
    expect((await api().post(`/invites/${res.body.id}/cancel`).set(auth(owner.token))).body).toMatchObject({ status: "CANCELLED", url: null, email: null });
    const tenant = await signup("TENANT", { email: "later@example.com" });
    expect((await api().post(`/invites/link/${token}/claim`).set(auth(tenant.token))).status).toBe(409);
    expect((await post({ email: "other@example.com" })).status).toBe(201);
  });
});

describe("lease renewal", () => {
  beforeEach(resetDb);

  /** An active lease ending in `endsIn` days, deposit paid. */
  async function active(endsIn = 30) {
    const s = await setup();
    const tenant = await signup("TENANT");
    const created = await api()
      .post("/leases")
      .set(auth(s.owner.token))
      .send({ listingId: s.listing.id, tenantEmail: tenant.email, ...terms({ startDate: daysFromNow(-200), endDate: daysFromNow(endsIn) }) });
    expect(created.status).toBe(201);
    await api().post(`/leases/${created.body.id}/send`).set(auth(s.owner.token));
    expect((await api().post(`/leases/${created.body.id}/accept`).set(auth(tenant.token))).status).toBe(200);
    await prisma.rentInvoice.updateMany({ where: { leaseId: created.body.id, kind: "DEPOSIT" }, data: { status: "PAID", paidPaise: 90_000_00 } });
    return { ...s, tenant, id: created.body.id as string };
  }

  const next = (endsIn = 30, over: Record<string, unknown> = {}) => terms({ startDate: daysFromNow(endsIn + 1), endDate: daysFromNow(endsIn + 335), rentPaise: 32_000_00, ...over });

  it("renews with edited terms, bills only the extra deposit and settles it all at the end", async () => {
    const { owner, tenant, id, property } = await active();
    const draft = await api().post(`/leases/${id}/renew`).set(auth(owner.token)).send(next(30, { depositPaise: 96_000_00 }));
    expect(draft.status).toBe(201);
    expect(draft.body).toMatchObject({ status: "DRAFT", renewedFromId: id, rentPaise: 32_000_00 });
    // The tenant doesn't see a draft.
    expect((await api().get(`/leases/${id}`).set(auth(tenant.token))).body.renewal).toBeNull();
    expect((await api().post(`/leases/${id}/renew`).set(auth(owner.token)).send(next())).status).toBe(409);

    expect((await api().post(`/leases/${draft.body.id}/send`).set(auth(owner.token))).status).toBe(200);
    const accepted = await api().post(`/leases/${draft.body.id}/accept`).set(auth(tenant.token));
    expect(accepted.body).toMatchObject({ status: "ACTIVE", depositCarried: true });
    const old = await api().get(`/leases/${id}`).set(auth(owner.token));
    expect(old.body).toMatchObject({ status: "ACTIVE", renewed: true, renewal: { id: draft.body.id, status: "ACTIVE" } });

    const deposit = await prisma.rentInvoice.findMany({ where: { leaseId: draft.body.id, kind: "DEPOSIT" } });
    expect(deposit.map((d) => d.depositPaise)).toEqual([6_000_00]);
    // The old lease can't be noticed or ended now.
    expect((await api().post(`/leases/${id}/end`).set(auth(owner.token))).status).toBe(409);
    expect((await api().post(`/leases/${id}/notice`).set(auth(tenant.token)).send({ moveOutDate: daysFromNow(30) })).status).toBe(409);

    // After its end date the old lease ends, and the home stays let.
    await runBilling(new Date(`${daysFromNow(32)}T00:00:00Z`));
    expect((await prisma.lease.findUniqueOrThrow({ where: { id } })).status).toBe("ENDED");
    expect((await prisma.listing.findFirstOrThrow({ where: { propertyId: property.id } })).status).toBe("LET");
    expect((await api().get(`/leases/${id}/deposit`).set(auth(owner.token))).body.canPropose).toBe(false);
    expect((await api().post(`/leases/${id}/deposit/propose`).set(auth(owner.token)).send({ deductions: [] })).status).toBe(409);
    // Once the renewal has started, ending it settles the whole carried deposit.
    await prisma.lease.update({ where: { id: draft.body.id }, data: { startDate: new Date(daysFromNow(-1)) } });
    await api().post(`/leases/${draft.body.id}/end`).set(auth(owner.token));
    expect((await api().get(`/leases/${draft.body.id}/deposit`).set(auth(owner.token))).body).toMatchObject({ depositPaise: 90_000_00, canPropose: true });
  });

  it("can call off an accepted renewal before it starts", async () => {
    const { owner, tenant, id } = await active();
    const draft = await api().post(`/leases/${id}/renew`).set(auth(owner.token)).send(next(30, { depositPaise: 96_000_00 }));
    await api().post(`/leases/${draft.body.id}/send`).set(auth(owner.token));
    await api().post(`/leases/${draft.body.id}/accept`).set(auth(tenant.token));
    expect((await api().post(`/leases/${draft.body.id}/cancel`).set(auth(tenant.token))).status).toBe(403);
    const cancelled = await api().post(`/leases/${draft.body.id}/cancel`).set(auth(owner.token));
    expect(cancelled.body.status).toBe("CANCELLED");
    expect((await api().get(`/leases/${id}`).set(auth(owner.token))).body).toMatchObject({ renewed: false, renewal: null });
    expect(await prisma.rentInvoice.count({ where: { leaseId: draft.body.id, status: { not: "VOID" } } })).toBe(0);
  });

  it("renews an ended lease", async () => {
    const { owner, tenant, id } = await active();
    await api().post(`/leases/${id}/end`).set(auth(owner.token));
    const draft = await api().post(`/leases/${id}/renew`).set(auth(owner.token)).send(next(0));
    expect(draft.status).toBe(201);
    await api().post(`/leases/${draft.body.id}/send`).set(auth(owner.token));
    expect((await api().post(`/leases/${draft.body.id}/accept`).set(auth(tenant.token))).body).toMatchObject({ status: "ACTIVE", depositCarried: true });
  });

  it("enforces the renewal rules", async () => {
    const { owner, tenant, id } = await active(200);
    const renew = (body: Record<string, unknown>) => api().post(`/leases/${id}/renew`).set(auth(owner.token)).send(body);
    expect((await renew(next(200))).status).toBe(409);
    await prisma.lease.update({ where: { id }, data: { endDate: new Date(daysFromNow(30)) } });
    expect((await renew(next(10))).status).toBe(400); // starts before the current one ends
    expect((await renew(next(30, { depositPaise: 50_000_00 }))).status).toBe(400);
    expect((await api().post(`/leases/${id}/renew`).set(auth(tenant.token)).send(next())).status).toBe(403);
    // Notice calls off an offered renewal.
    const draft = await renew(next());
    await api().post(`/leases/${draft.body.id}/send`).set(auth(owner.token));
    await prisma.lease.update({ where: { id }, data: { noticePeriodDays: 0 } });
    expect((await api().post(`/leases/${id}/notice`).set(auth(tenant.token)).send({ moveOutDate: daysFromNow(20) })).status).toBe(200);
    expect((await prisma.lease.findUniqueOrThrow({ where: { id: draft.body.id } })).status).toBe("CANCELLED");
    expect((await renew(next())).status).toBe(409);
  });
});
