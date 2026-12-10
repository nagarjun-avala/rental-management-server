import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../lib/prisma";
import { sendQueuedEmails } from "../lib/email-outbox";
import { unsubscribeToken } from "../lib/email-template";
import { PermanentEmailError, setMailTransport, type EmailMessage } from "../lib/mailer";
import { notify } from "../lib/notify";
import { sendRentReminders } from "../modules/billing/notifications";
import { istToday, addDays } from "../lib/dates";
import { api, createProperty, createRentListing, makeAdmin, resetDb, signup } from "./helpers";

const day = (offset: number) => new Date(Date.now() + 330 * 60_000 + offset * 86_400_000).toISOString().slice(0, 10);

let outbox: EmailMessage[] = [];
let failNext: Error | null = null;
const fake = {
  name: "fake",
  async send(msg: EmailMessage) {
    if (failNext) {
      const e = failNext;
      failNext = null;
      throw e;
    }
    outbox.push(msg);
    return { id: `msg_${outbox.length}` };
  },
};

beforeEach(async () => {
  await resetDb();
  outbox = [];
  failNext = null;
  setMailTransport(fake);
});
afterEach(() => setMailTransport(undefined));

async function sentLease() {
  const owner = await signup("OWNER");
  const tenant = await signup("TENANT");
  const property = await createProperty(owner.token);
  const listing = await createRentListing(owner.token, property.id);
  const created = await api()
    .post("/leases")
    .auth(owner.token, { type: "bearer" })
    .send({ listingId: listing.id, tenantEmail: tenant.email, startDate: day(20), endDate: day(365), rentPaise: 30_000_00, depositPaise: 60_000_00, maintenancePaise: 0, rentDueDay: 5 });
  expect(created.status).toBe(201);
  const sent = await api().post(`/leases/${created.body.id}/send`).auth(owner.token, { type: "bearer" });
  expect(sent.status).toBe(200);
  return { owner, tenant, leaseId: created.body.id as string };
}

describe("email notifications", () => {
  it("emails a notification once, with a link into the right app", async () => {
    const { tenant, leaseId } = await sentLease();
    const n = await prisma.notification.findFirstOrThrow({ where: { userId: tenant.user.id, type: "lease.sent" }, include: { email: true } });
    expect(n.email?.status).toBe("QUEUED");

    expect(await sendQueuedEmails()).toMatchObject({ sent: 1, failed: 0 });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.to).toBe(tenant.email);
    expect(outbox[0]!.subject).toBe(n.title);
    expect(outbox[0]!.html).toContain(`http://localhost:3000/leases/${leaseId}`);
    expect(outbox[0]!.text).toContain("Email settings: http://localhost:3000/settings/notifications");
    // Leases are essential: no unsubscribe header.
    expect(outbox[0]!.headers?.["List-Unsubscribe"]).toBeUndefined();
    const d = await prisma.emailDelivery.findUniqueOrThrow({ where: { notificationId: n.id } });
    expect(d).toMatchObject({ status: "SENT", providerId: "msg_1", attempts: 1 });

    // Nothing left to send.
    expect(await sendQueuedEmails()).toMatchObject({ sent: 0 });
    expect(outbox).toHaveLength(1);
  });

  it("owners' emails link to the owner app, and HTML in names is escaped", async () => {
    const { owner, tenant, leaseId } = await sentLease();
    await prisma.user.update({ where: { id: tenant.user.id }, data: { name: "<b>Ravi</b>" } });
    const acc = await api().post(`/leases/${leaseId}/accept`).auth(tenant.token, { type: "bearer" });
    expect(acc.status).toBe(200);
    await sendQueuedEmails();
    const mail = outbox.find((m) => m.to === owner.email)!;
    expect(mail.subject).toContain("accepted the lease");
    expect(mail.html).toContain(`http://localhost:3001/leases/${leaseId}`);
    expect(mail.html).toContain("&lt;b&gt;Ravi&lt;/b&gt;");
    expect(mail.html).not.toContain("<b>Ravi</b>");
    // The deposit invoice went to the tenant.
    expect(outbox.some((m) => m.to === tenant.email && m.subject.startsWith("Security deposit"))).toBe(true);
  });

  it("queues nothing when no email provider is set up, but the bell still works", async () => {
    setMailTransport(null);
    const { tenant } = await sentLease();
    expect(await prisma.notification.count({ where: { userId: tenant.user.id } })).toBe(1);
    expect(await prisma.emailDelivery.count()).toBe(0);
    expect(await sendQueuedEmails()).toMatchObject({ sent: 0 });
  });

  it("users can turn optional categories off, but not essential ones", async () => {
    const tenant = await signup("TENANT");
    const get = await api().get("/notifications/preferences").auth(tenant.token, { type: "bearer" });
    expect(get.status).toBe(200);
    expect(get.body.emailAddress).toBe(tenant.email);
    expect(get.body.emailDelivery).toBe(true);
    expect(get.body.categories.every((c: { email: boolean }) => c.email)).toBe(true);

    const put = await api().put("/notifications/preferences").auth(tenant.token, { type: "bearer" }).send({ email: { MAINTENANCE: false, PAYMENTS: false } });
    expect(put.status).toBe(200);
    const by = Object.fromEntries(put.body.categories.map((c: { category: string; email: boolean }) => [c.category, c.email]));
    expect(by).toMatchObject({ MAINTENANCE: false, PAYMENTS: true, RENT_REMINDERS: true });

    await notify([
      { userId: tenant.user.id, type: "ticket.acknowledged", title: "Owner acknowledged TKT-1" },
      { userId: tenant.user.id, type: "payment.confirmed", title: "Owner confirmed your payment" },
    ]);
    expect(await prisma.notification.count({ where: { userId: tenant.user.id } })).toBe(2);
    await sendQueuedEmails();
    expect(outbox.map((m) => m.subject)).toEqual(["Owner confirmed your payment"]);

    const bad = await api().put("/notifications/preferences").auth(tenant.token, { type: "bearer" }).send({ email: { NOPE: false } });
    expect(bad.status).toBe(400);
  });

  it("an opt-out after queueing skips the email", async () => {
    const tenant = await signup("TENANT");
    await notify({ userId: tenant.user.id, type: "ticket.fixed", title: "Fixed" });
    await api().put("/notifications/preferences").auth(tenant.token, { type: "bearer" }).send({ email: { MAINTENANCE: false } });
    expect(await sendQueuedEmails()).toMatchObject({ sent: 0, skipped: 1 });
    expect(outbox).toHaveLength(0);
  });

  it("one-click unsubscribe from an optional email", async () => {
    const tenant = await signup("TENANT");
    await notify({ userId: tenant.user.id, type: "rent.due_soon", title: "Rent is due tomorrow" });
    await sendQueuedEmails();
    const header = outbox[0]!.headers?.["List-Unsubscribe"];
    expect(header).toMatch(/^<http:\/\/localhost:4000\/email\/unsubscribe\?t=.+>$/);
    expect(outbox[0]!.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    const path = header!.slice(1, -1).replace("http://localhost:4000", "");

    const page = await api().get(path);
    expect(page.status).toBe(200);
    expect(page.text).toContain("Stop emails about rent reminders?");
    // Opening the page doesn't unsubscribe (link scanners open links).
    expect(await prisma.notificationPreference.count()).toBe(0);

    const done = await api().post(path).type("form").send("List-Unsubscribe=One-Click");
    expect(done.status).toBe(200);
    expect(await prisma.notificationPreference.findFirst({ where: { userId: tenant.user.id } })).toMatchObject({ category: "RENT_REMINDERS", email: false });

    // Tampered or essential-category tokens don't unsubscribe.
    expect((await api().post(`/email/unsubscribe?t=${unsubscribeToken(tenant.user.id, "RENT_REMINDERS").slice(0, -2)}xx`)).status).toBe(400);
    await api().post(`/email/unsubscribe?t=${unsubscribeToken(tenant.user.id, "PAYMENTS")}`);
    expect(await prisma.notificationPreference.count({ where: { category: "PAYMENTS" } })).toBe(0);
  });

  it("retries a failed send with backoff, and gives up on a permanent error", async () => {
    const tenant = await signup("TENANT");
    await notify({ userId: tenant.user.id, type: "payment.confirmed", title: "Confirmed" });
    failNext = new Error("SMTP timeout");
    expect(await sendQueuedEmails()).toMatchObject({ sent: 0, failed: 1 });
    let d = await prisma.emailDelivery.findFirstOrThrow();
    expect(d).toMatchObject({ status: "QUEUED", attempts: 1, error: "SMTP timeout" });
    expect(d.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    // Not due yet.
    expect(await sendQueuedEmails()).toMatchObject({ sent: 0, failed: 0 });
    await prisma.emailDelivery.update({ where: { id: d.id }, data: { nextAttemptAt: new Date() } });
    expect(await sendQueuedEmails()).toMatchObject({ sent: 1 });

    await notify({ userId: tenant.user.id, type: "payment.confirmed", title: "Confirmed again" });
    failNext = new PermanentEmailError("Resend 422: invalid to address");
    await sendQueuedEmails();
    d = await prisma.emailDelivery.findFirstOrThrow({ where: { notification: { title: "Confirmed again" } } });
    expect(d).toMatchObject({ status: "FAILED", attempts: 1 });
  });

  it("emails a disabled account only about the account itself", async () => {
    const tenant = await signup("TENANT");
    const { token } = await makeAdmin();
    const r = await api().post(`/admin/users/${tenant.user.id}/active`).auth(token, { type: "bearer" }).send({ isActive: false, reason: "ABUSE" });
    expect(r.status).toBe(200);
    await notify({ userId: tenant.user.id, type: "review.received", title: "Someone rated you" });
    await sendQueuedEmails();
    expect(outbox.map((m) => m.subject)).toEqual(["Your HomeLedger account was disabled"]);
    expect(outbox[0]!.text).toContain("Abusive behaviour");
  });

  it("direct payment: owner is asked to confirm, tenant gets the receipt or the rejection", async () => {
    const { owner, tenant, leaseId } = await sentLease();
    await api().post(`/leases/${leaseId}/accept`).auth(tenant.token, { type: "bearer" });
    const inv = await prisma.rentInvoice.findFirstOrThrow({ where: { leaseId, kind: "DEPOSIT" } });
    outbox = [];
    await prisma.emailDelivery.deleteMany();

    const pay = (amountPaise: number) =>
      api().post(`/invoices/${inv.id}/offline`).auth(tenant.token, { type: "bearer" }).send({ amountPaise, method: "CASH", paidOn: day(0) });
    const p1 = await pay(10_000_00);
    expect(p1.status).toBe(201);
    await sendQueuedEmails();
    expect(outbox.map((m) => [m.to, m.subject])).toEqual([[owner.email, expect.stringMatching(/^Confirm ₹10,000 from /)]]);

    await api().post(`/payments/${p1.body.payment.id}/confirm`).auth(owner.token, { type: "bearer" });
    const p2 = await pay(5_000_00);
    await api().post(`/payments/${p2.body.payment.id}/reject`).auth(owner.token, { type: "bearer" }).send({ reason: "Not received" });
    outbox = [];
    await sendQueuedEmails();
    const toTenant = outbox.filter((m) => m.to === tenant.email).map((m) => m.subject);
    expect(toTenant).toEqual([expect.stringContaining("confirmed your payment of ₹10,000"), expect.stringContaining("didn't confirm your payment of ₹5,000")]);
    expect(outbox.find((m) => m.subject.includes("didn't confirm"))!.text).toContain("Reason: Not received");
  });

  it("rent reminders: due in 3 days and overdue, once each", async () => {
    const { tenant, owner, leaseId } = await sentLease();
    await api().post(`/leases/${leaseId}/accept`).auth(tenant.token, { type: "bearer" });
    const inv = await prisma.rentInvoice.findFirstOrThrow({ where: { leaseId, kind: "DEPOSIT" } });
    const today = istToday();

    await prisma.rentInvoice.update({ where: { id: inv.id }, data: { dueDate: addDays(today, 2) } });
    expect(await sendRentReminders(today)).toBe(1);
    expect(await sendRentReminders(today)).toBe(0);
    const soon = await prisma.notification.findFirstOrThrow({ where: { type: "rent.due_soon" } });
    expect(soon).toMatchObject({ userId: tenant.user.id });
    expect(soon.title).toBe("Security deposit is due in 2 days: ₹60,000");

    await prisma.rentInvoice.update({ where: { id: inv.id }, data: { dueDate: addDays(today, -1) } });
    expect(await sendRentReminders(today)).toBe(1);
    expect(await sendRentReminders(today)).toBe(0);
    const late = await prisma.notification.findMany({ where: { type: "rent.overdue" } });
    expect(late.map((n) => n.userId).sort()).toEqual([owner.user.id, tenant.user.id].sort());

    // Long-overdue invoices (e.g. when email is first switched on) don't get a reminder.
    await prisma.rentInvoice.update({ where: { id: inv.id }, data: { overdueSentAt: null, dueDate: addDays(today, -20) } });
    expect(await sendRentReminders(today)).toBe(0);
  });
});
