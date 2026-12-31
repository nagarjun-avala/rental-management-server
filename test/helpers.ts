import request from "supertest";
import { vi } from "vitest";
import { createApp } from "../app";
import { prisma } from "../lib/prisma";
import { flushScoreRefreshes } from "../modules/scores/hooks";

export const app = createApp();
export const api = () => request(app);

export async function resetDb() {
  // Phase 4: let background score refreshes from the last test finish before wiping their rows.
  await flushScoreRefreshes();
  await prisma.$executeRawUnsafe(
    `TRUNCATE "owner_expenses", "messages", "conversations", "report_runs", "report_schedules", "review_reports", "reviews", "kyc_documents", "kyc_profiles", "references", "score_shares", "score_appeals", "score_snapshots", "score_events", "notifications", "dispute_events", "disputes", "deposit_settlements", "inspections", "invoice_credits", "repair_credits", "repair_expenses", "ticket_events", "ticket_photos", "tickets", "vendors", "gateway_events", "ledger_entries", "ledger_transactions", "payments", "rent_invoices", "payout_accounts", "admin_audit_log", "admin_sessions", "admins", "listing_reports", "leases", "enquiries", "saved_searches", "saved_listings", "listings", "property_photos", "properties", "refresh_tokens", "users" CASCADE`,
  );
  // Platform settings back to defaults (the 30% repair credit cap).
  await prisma.$executeRawUnsafe(`UPDATE "platform_settings" SET "repairCreditCapBps" = 3000, "updatedById" = NULL`);
}

/** The three separate sign-up consent boxes, all ticked. */
export const CONSENTS = { acceptTerms: true, acceptPrivacy: true, acceptHomeTrust: true } as const;

let n = 0;
export async function signup(role: "OWNER" | "TENANT", overrides: Record<string, unknown> = {}) {
  n += 1;
  const appName = role === "OWNER" ? "owner" : "tenant";
  const body = { name: `${role} ${n}`, email: `${role.toLowerCase()}${n}@example.com`, password: "password123", role, ...CONSENTS, ...overrides };
  const res = await api().post("/auth/register").set("x-homeledger-app", appName).send(body);
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${JSON.stringify(res.body)}`);
  const cookie = ([] as string[]).concat(res.headers["set-cookie"] ?? [])[0];
  return { token: res.body.accessToken as string, user: res.body.user, cookie, email: body.email as string };
}

export const propertyBody = (over: Record<string, unknown> = {}) => ({
  title: "2BHK near Metro",
  type: "APARTMENT",
  addressLine1: "Flat 402, Lake View Apartments",
  locality: "Indiranagar",
  city: "Bengaluru",
  state: "Karnataka",
  pincode: "560038",
  bedrooms: 2,
  bathrooms: 2,
  areaSqft: 1100,
  furnishing: "SEMI_FURNISHED",
  amenities: ["Lift", "Parking"],
  ...over,
});

export async function createProperty(token: string, over: Record<string, unknown> = {}) {
  const res = await api().post("/properties").auth(token, { type: "bearer" }).send(propertyBody(over));
  if (res.status !== 201) throw new Error(JSON.stringify(res.body));
  return res.body;
}

export async function createRentListing(token: string, propertyId: string, over: Record<string, unknown> = {}, publish = true) {
  const res = await api()
    .post("/listings")
    .auth(token, { type: "bearer" })
    .send({
      kind: "RENT",
      propertyId,
      title: "Sunny 2BHK in Indiranagar",
      description: "Close to metro and parks",
      availableFrom: "2027-01-01",
      rentPaise: 35_000_00,
      depositPaise: 1_05_000_00,
      houseRules: ["No smoking"],
      ...over,
    });
  if (res.status !== 201) throw new Error(JSON.stringify(res.body));
  if (publish) {
    const p = await api().post(`/listings/${res.body.id}/status`).auth(token, { type: "bearer" }).send({ status: "ACTIVE" });
    if (p.status !== 200) throw new Error(JSON.stringify(p.body));
    return p.body;
  }
  return res.body;
}

/** Admins live in their own table and sign in through /admin/auth. */
export async function makeAdmin(role: "SUPER_ADMIN" | "TRUST_SAFETY" | "SUPPORT" | "FINANCE" = "SUPER_ADMIN", email = `admin${++n}@example.com`) {
  const bcrypt = (await import("bcryptjs")).default;
  const admin = await prisma.admin.create({
    data: { name: `Admin ${n}`, email, role, passwordHash: await bcrypt.hash("password123", 4) },
  });
  const res = await api().post("/admin/auth/login").set("x-homeledger-app", "admin").send({ email, password: "password123" });
  if (res.status !== 200) throw new Error(`admin login failed: ${res.status} ${JSON.stringify(res.body)}`);
  const cookie = ([] as string[]).concat(res.headers["set-cookie"] ?? [])[0];
  return { token: res.body.accessToken as string, admin, cookie };
}

/**
 * Runs `fn` as if it were `daysAgo` days ago (only Date is faked). Use it to accept a lease "back then",
 * so its rent is due on the normal schedule: rent that fell due before acceptance is backdated (no late
 * fees, not scored). Follow with billLease(...) to issue what fell due since.
 */
export async function asIfDaysAgo<T>(daysAgo: number, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - daysAgo * 86_400_000 });
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}
