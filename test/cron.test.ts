import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { config } from "../config";
import { prisma } from "../lib/prisma";
import { TASK_NAMES } from "../jobs/tasks";
import { cronSecretMatches, runningCronTasks } from "../modules/cron/routes";
import { api, asIfDaysAgo, createProperty, createRentListing, resetDb, signup } from "./helpers";

const SECRET = "cron-test-0123456789abcdefghijklmnopqrstuvwxyz";
const day = (offset: number) => new Date(Date.now() + 330 * 60_000 + offset * 86_400_000).toISOString().slice(0, 10);

/** A lease the tenant accepted 40 days ago, with no billing run since (what a missing worker leaves behind). */
async function unbilledLease() {
  const owner = await signup("OWNER");
  const tenant = await signup("TENANT");
  const property = await createProperty(owner.token);
  const listing = await createRentListing(owner.token, property.id);
  const created = await api()
    .post("/leases")
    .auth(owner.token, { type: "bearer" })
    .send({ listingId: listing.id, tenantEmail: tenant.email, startDate: day(-40), endDate: day(300), rentPaise: 30_000_00, depositPaise: 60_000_00, maintenancePaise: 0, rentDueDay: 5, lateFeeGraceDays: 3, lateFeePerDayPaise: 100_00 });
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  await api().post(`/leases/${created.body.id}/send`).auth(owner.token, { type: "bearer" });
  const acc = await asIfDaysAgo(40, () => api().post(`/leases/${created.body.id}/accept`).auth(tenant.token, { type: "bearer" }));
  if (acc.status !== 200) throw new Error(JSON.stringify(acc.body));
  return created.body.id as string;
}

const call = (task: string, auth?: string) => {
  const r = api().post(`/cron/${task}`);
  return auth === undefined ? r : r.set("Authorization", auth);
};

describe("cron secret check", () => {
  it("accepts only the exact bearer secret", () => {
    expect(cronSecretMatches(`Bearer ${SECRET}`, SECRET)).toBe(true);
    expect(cronSecretMatches(`Bearer ${SECRET}x`, SECRET)).toBe(false);
    expect(cronSecretMatches(SECRET, SECRET)).toBe(false);
    expect(cronSecretMatches("Bearer ", SECRET)).toBe(false);
    expect(cronSecretMatches(undefined, SECRET)).toBe(false);
    expect(cronSecretMatches("Bearer ", "")).toBe(false);
    expect(cronSecretMatches(`Bearer ${SECRET}`, undefined)).toBe(false);
  });
});

describe("POST /cron/:task", () => {
  beforeEach(resetDb);
  afterEach(() => {
    config.CRON_SECRET = undefined;
  });

  it("is absent while CRON_SECRET is unset", async () => {
    config.CRON_SECRET = undefined;
    expect((await call("daily-billing", `Bearer ${SECRET}`)).status).toBe(404);
  });

  it("refuses a missing or wrong secret and unknown tasks", async () => {
    config.CRON_SECRET = SECRET;
    expect((await call("daily-billing")).status).toBe(401);
    expect((await call("daily-billing", "Bearer wrong-secret")).status).toBe(401);
    expect((await call("daily-billing", SECRET)).status).toBe(401);
    // A user's access token is not the cron secret.
    const owner = await signup("OWNER");
    expect((await call("daily-billing", `Bearer ${owner.token}`)).status).toBe(401);
    const unknown = await call("drop-tables", `Bearer ${SECRET}`);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.message).toContain("daily-billing");
  });

  it("runs daily billing, and a second (or overlapping) run issues nothing twice", async () => {
    config.CRON_SECRET = SECRET;
    const leaseId = await unbilledLease();
    const before = await prisma.rentInvoice.count({ where: { leaseId } }); // issued at acceptance

    const first = await call("daily-billing", `Bearer ${SECRET}`);
    expect(first.status).toBe(200);
    expect(first.body.task).toBe("daily-billing");
    expect(first.body.result.invoicesCreated).toBeGreaterThan(0);
    const invoices = await prisma.rentInvoice.count({ where: { leaseId } });
    expect(invoices).toBe(before + first.body.result.invoicesCreated);
    const ledger = await prisma.ledgerTransaction.count();

    // Two at once: one runs, the other is told it is already running (or runs after it); either way nothing doubles.
    const [a, b] = await Promise.all([call("daily-billing", `Bearer ${SECRET}`), call("daily-billing", `Bearer ${SECRET}`)]);
    for (const r of [a, b]) expect([200, 409]).toContain(r.status);
    for (const r of [a, b]) if (r.status === 200) expect(r.body.result.invoicesCreated).toBe(0);
    expect(await prisma.rentInvoice.count({ where: { leaseId } })).toBe(invoices);
    expect(await prisma.ledgerTransaction.count()).toBe(ledger);
    expect(runningCronTasks()).toEqual([]);
  });

  it("runs every scheduled task", async () => {
    config.CRON_SECRET = SECRET;
    for (const task of TASK_NAMES) {
      const r = await call(task, `Bearer ${SECRET}`);
      expect(r.status, task).toBe(200);
      expect(r.body.task).toBe(task);
      expect(r.body.result).toBeDefined();
    }
  });
});
