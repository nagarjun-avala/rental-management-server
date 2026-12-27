/*
 * Dev seed: demo users and a few listings. Safe to re-run (upserts users, skips if properties exist).
 * Local development only. Production uses its own minimal seed, which is not in git.
 */
import "./seed-env"; // keep first: turns email off before config loads
import "./seed-guard"; // refuses production and remote databases (known demo passwords)
import bcrypt from "bcryptjs";
import { refreshHomeRatings } from "../modules/reviews/routes";
import { PaymentMethod, PrismaClient, type Role } from "../generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { CONSENT_PURPOSES, CONSENT_VERSIONS } from "../contracts";

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { addDays, istToday, monthStart, utcDay } from "../lib/dates";
import { prisma as appPrisma } from "../lib/prisma";
import { setCacheStore } from "../lib/cache";
import { closeRateLimitRedis } from "../lib/rate-limit";
import { runScoreRefreshAll } from "../modules/scores/jobs";
import { generateAgreement } from "../modules/documents/service";
import { panFields, rebuildProfile } from "../modules/kyc/service";
import { nextRunAt } from "../modules/reports/admin-reports";
import { footer, header, render } from "../lib/pdf";
import {
  accrueLateFees,
  billLease,
  capture,
  confirmOffline,
  settle,
} from "../modules/billing/service";

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

const PASSWORD = "password123";
const SEED_STARTED = new Date();

async function user(email: string, name: string, role: Role) {
  const u = await prisma.user.upsert({
    where: { email_role: { email, role } },
    update: {},
    create: {
      email,
      name,
      role,
      passwordHash: await bcrypt.hash(PASSWORD, 12),
    },
  });
  // Demo accounts get the sign-up consents (as if they ticked the boxes), so the apps don't ask again on sign-in.
  const consented = await prisma.consentRecord.findMany({ where: { userId: u.id }, select: { purpose: true, version: true } });
  const missing = CONSENT_PURPOSES.filter((p) => !consented.some((c) => c.purpose === p && c.version === CONSENT_VERSIONS[p]));
  if (missing.length)
    await prisma.consentRecord.createMany({
      data: missing.map((purpose) => ({ userId: u.id, purpose, version: CONSENT_VERSIONS[purpose], app: role === "OWNER" ? "owner" : "tenant" })),
    });
  return u;
}

async function main() {
  // HomeLedger staff live in the admins table, not users.
  for (const [email, name, role] of [
    ["admin@homeledger.dev", "Meera Iyer", "SUPER_ADMIN"],
    ["trust@homeledger.dev", "Arjun Kapoor", "TRUST_SAFETY"],
    ["support@homeledger.dev", "Sana Das", "SUPPORT"],
    ["finance@homeledger.dev", "Kabir Menon", "FINANCE"],
  ] as const) {
    await prisma.admin.upsert({
      where: { email },
      update: {},
      create: {
        email,
        name,
        role,
        passwordHash: await bcrypt.hash(PASSWORD, 12),
      },
    });
  }
  const owner = await user("owner@homeledger.dev", "Ravi Sharma", "OWNER");
  await user("tenant@homeledger.dev", "Priya Nair", "TENANT");

  if (await prisma.property.count({ where: { ownerId: owner.id } })) {
    await seedPhase2();
    await seedPhase3();
    await seedPhase4();
    await seedPhase5();
    await seedSameEmailBothRoles();
    await finish();
    console.log("Seed data already present.");
    return;
  }
  const homes = [
    {
      title: "2BHK near Indiranagar Metro",
      type: "APARTMENT",
      locality: "Indiranagar",
      city: "Bengaluru",
      state: "Karnataka",
      pincode: "560038",
      bedrooms: 2,
      bathrooms: 2,
      areaSqft: 1150,
      furnishing: "SEMI_FURNISHED",
      rent: 38_000,
      deposit: 1_50_000,
      pets: true,
      pref: "ANY",
    },
    {
      title: "3BHK family home, Whitefield",
      type: "INDEPENDENT_HOUSE",
      locality: "Whitefield",
      city: "Bengaluru",
      state: "Karnataka",
      pincode: "560066",
      bedrooms: 3,
      bathrooms: 3,
      areaSqft: 1800,
      furnishing: "UNFURNISHED",
      rent: 55_000,
      deposit: 2_00_000,
      pets: false,
      pref: "FAMILY",
    },
    {
      title: "Furnished studio in Baner",
      type: "STUDIO",
      locality: "Baner",
      city: "Pune",
      state: "Maharashtra",
      pincode: "411045",
      bedrooms: 1,
      bathrooms: 1,
      areaSqft: 450,
      furnishing: "FULLY_FURNISHED",
      rent: 18_000,
      deposit: 54_000,
      pets: false,
      pref: "WORKING_PROFESSIONALS",
    },
  ] as const;
  for (const h of homes) {
    const p = await prisma.property.create({
      data: {
        ownerId: owner.id,
        title: h.title,
        type: h.type,
        addressLine1: "Demo address",
        locality: h.locality,
        city: h.city,
        state: h.state,
        pincode: h.pincode,
        bedrooms: h.bedrooms,
        bathrooms: h.bathrooms,
        areaSqft: h.areaSqft,
        furnishing: h.furnishing,
        amenities: ["Lift", "Power backup", "Parking"],
      },
    });
    await prisma.listing.create({
      data: {
        propertyId: p.id,
        kind: "RENT",
        status: "ACTIVE",
        title: h.title,
        description: `Well-kept home in ${h.locality}.`,
        availableFrom: new Date("2027-01-01"),
        houseRules: ["No smoking indoors", "Quiet hours after 10 PM"],
        rentPaise: h.rent * 100,
        depositPaise: h.deposit * 100,
        maintenancePaise: 2_500_00,
        minLeaseMonths: 11,
        preferredTenants: h.pref,
        petsAllowed: h.pets,
        pricePaise: BigInt(h.rent * 100),
        publishedAt: new Date(),
      },
    });
  }
  const villa = await prisma.property.create({
    data: {
      ownerId: owner.id,
      title: "4BHK villa, Gachibowli",
      type: "VILLA",
      addressLine1: "Demo address",
      locality: "Gachibowli",
      city: "Hyderabad",
      state: "Telangana",
      pincode: "500032",
      bedrooms: 4,
      bathrooms: 4,
      areaSqft: 3200,
      furnishing: "SEMI_FURNISHED",
      amenities: ["Garden", "Clubhouse"],
    },
  });
  await prisma.listing.create({
    data: {
      propertyId: villa.id,
      kind: "SALE",
      status: "ACTIVE",
      title: "4BHK villa for sale in Gachibowli",
      description: "Gated community villa.",
      availableFrom: new Date("2027-02-01"),
      houseRules: [],
      salePricePaise: BigInt(3_25_00_000 * 100),
      priceNegotiable: true,
      pricePaise: BigInt(3_25_00_000 * 100),
      publishedAt: new Date(),
    },
  });
  // A couple of extra tenants and listing reports so the admin console has something to review.
  const asha = await user("asha@homeledger.dev", "Asha Rao", "TENANT");
  const manoj = await user("manoj@homeledger.dev", "Manoj Kulkarni", "TENANT");
  const whitefield = await prisma.listing.findFirstOrThrow({
    where: { title: "3BHK family home, Whitefield" },
  });
  await prisma.listingReport.createMany({
    data: [
      {
        listingId: whitefield.id,
        reporterId: asha.id,
        reason: "MISLEADING_PHOTOS",
        details:
          "Visited on 1 Dec. The kitchen and balcony are different, and there is no lift.",
      },
      {
        listingId: whitefield.id,
        reporterId: manoj.id,
        reason: "WRONG_PRICE",
        details: "Owner said ₹62,000 on the phone.",
      },
    ],
  });
  await seedPhase2();
  await seedPhase3();
  await seedPhase4();
  await seedPhase5();
  await seedSameEmailBothRoles();
  await finish();
  console.log(
    `Seeded. Logins (password "${PASSWORD}"): owner@homeledger.dev (owner app), tenant@homeledger.dev (tenant app), ` +
      `kavya@homeledger.dev (both apps: one email, a tenant account and an owner account), ` +
      `admin@homeledger.dev / trust@ / support@ / finance@ (admin app: super admin, trust and safety, support, finance; two-factor off)`,
  );
}

/**
 * Phase 2 demo: the owner's payout account, two active leases with five months of rent history
 * (online via the mock Route gateway, one paid late, one paid to the owner directly),
 * an overdue invoice with a late fee and a tenant-reported payment waiting for the owner.
 * Runs once (skips if any lease exists).
 */
async function seedPhase2() {
  if (await prisma.lease.count()) return;
  const owner = await prisma.user.findUniqueOrThrow({
    where: { email_role: { email: "owner@homeledger.dev", role: "OWNER" } },
  });
  const priya = await prisma.user.findUniqueOrThrow({
    where: { email_role: { email: "tenant@homeledger.dev", role: "TENANT" } },
  });
  const asha = await prisma.user.findUnique({
    where: { email_role: { email: "asha@homeledger.dev", role: "TENANT" } },
  });
  if (!asha) return;
  await prisma.payoutAccount.upsert({
    where: { userId: owner.id },
    update: {},
    create: {
      userId: owner.id,
      status: "ACTIVE",
      beneficiaryName: owner.name,
      bankAccountLast4: "4821",
      ifsc: "HDFC0000240",
      linkedAccountId: "acc_mockDemoOwner01",
      activatedAt: new Date(),
    },
  });
  const today = istToday();
  const thisMonth = monthStart(today);
  const monthsAgo = (n: number, d = 1) =>
    utcDay(thisMonth.getUTCFullYear(), thisMonth.getUTCMonth() - n, d);

  async function lease(
    listingTitle: string,
    tenantId: string,
    startMonthsAgo: number,
    extra: { rentDueDay: number; lateFeePerDayPaise: number; lateFeeCapType?: "NONE" | "PERCENT_OF_RENT" | "FIXED"; lateFeeCapBps?: number },
  ) {
    const listing = await prisma.listing.findFirstOrThrow({
      where: { title: listingTitle },
    });
    const start = monthsAgo(startMonthsAgo);
    const l = await prisma.lease.create({
      data: {
        status: "ACTIVE",
        listingId: listing.id,
        propertyId: listing.propertyId,
        ownerId: owner.id,
        tenantId,
        startDate: start,
        endDate: addDays(
          utcDay(start.getUTCFullYear(), start.getUTCMonth() + 11, 1),
          -1,
        ),
        rentPaise: listing.rentPaise!,
        depositPaise: listing.depositPaise!,
        maintenancePaise: listing.maintenancePaise ?? 0,
        lateFeeGraceDays: 3,
        ...extra,
        sentAt: addDays(start, -10),
        tenantAcceptedAt: addDays(start, -8),
        terms: "Standard 11-month leave and licence agreement.",
      },
    });
    await prisma.listing.update({
      where: { id: listing.id },
      data: { status: "LET" },
    });
    await billLease(l, today, { backdate: true });
    return l;
  }

  async function payOnline(invoiceId: string, at: Date, method: PaymentMethod) {
    const inv = await prisma.rentInvoice.findUniqueOrThrow({
      where: { id: invoiceId },
      include: { lease: true },
    });
    const amount = inv.totalPaise - inv.paidPaise;
    const p = await prisma.payment.create({
      data: {
        invoiceId,
        leaseId: inv.leaseId,
        payerId: inv.lease.tenantId,
        channel: "ONLINE",
        status: "CREATED",
        amountPaise: amount,
        gateway: "MOCK",
        gatewayOrderId: `order_seed${inv.seq}`,
        transferAccount: "acc_mockDemoOwner01",
        createdAt: at,
      },
    });
    await capture(p, {
      gatewayPaymentId: `pay_seed${inv.seq}`,
      method,
      amountPaise: amount,
      feePaise: Math.round(amount * 0.0236),
      at,
    });
    await settle(
      await prisma.payment.findUniqueOrThrow({ where: { id: p.id } }),
      `trf_seed${inv.seq}`,
      0,
      addDays(at, 1),
    );
  }
  async function payOffline(
    invoiceId: string,
    at: Date,
    confirm: boolean,
    recordedById: string,
    amount?: number,
  ) {
    const inv = await prisma.rentInvoice.findUniqueOrThrow({
      where: { id: invoiceId },
      include: { lease: true },
    });
    const p = await prisma.payment.create({
      data: {
        invoiceId,
        leaseId: inv.leaseId,
        payerId: inv.lease.tenantId,
        channel: "OFFLINE",
        method: "UPI",
        status: "PENDING_CONFIRMATION",
        amountPaise: amount ?? inv.totalPaise - inv.paidPaise,
        reference: `UPI${inv.seq}4471`,
        recordedById,
        paidAt: at,
        createdAt: at,
      },
    });
    if (confirm) await prisma.$transaction((tx) => confirmOffline(tx, p));
  }

  // Priya: Indiranagar, 5 months in, due on the 5th, pays online (October one day late, August paid to the owner directly).
  const l1 = await lease("2BHK near Indiranagar Metro", priya.id, 5, {
    rentDueDay: 5,
    lateFeePerDayPaise: 0,
  });
  const inv1 = await prisma.rentInvoice.findMany({
    where: { leaseId: l1.id },
    orderBy: [{ kind: "desc" }, { periodStart: "asc" }],
  });
  for (const inv of inv1) {
    if (inv.dueDate >= thisMonth) continue; // this month's stays open
    const late =
      inv.kind === "RENT" &&
      inv.periodStart.getUTCMonth() === monthsAgo(2).getUTCMonth();
    const direct =
      inv.kind === "RENT" &&
      inv.periodStart.getUTCMonth() === monthsAgo(4).getUTCMonth();
    const at = new Date(
      addDays(inv.dueDate, late ? 1 : -1).getTime() + 10 * 3_600_000,
    );
    if (direct) await payOffline(inv.id, at, true, priya.id);
    else
      await payOnline(
        inv.id,
        at,
        inv.kind === "DEPOSIT" ? "NETBANKING" : "UPI",
      );
  }

  // Asha: Baner studio, 2 months in, due on the 1st, ₹100/day late fee capped at 10% of the month's rent. Last month paid; this month overdue,
  // with ₹10,000 she says she paid by UPI waiting for the owner's confirmation.
  const l2 = await lease("Furnished studio in Baner", asha.id, 2, {
    rentDueDay: 1,
    lateFeePerDayPaise: 100_00,
    lateFeeCapType: "PERCENT_OF_RENT",
    lateFeeCapBps: 1000,
  });
  const inv2 = await prisma.rentInvoice.findMany({
    where: { leaseId: l2.id },
    orderBy: [{ kind: "desc" }, { periodStart: "asc" }],
  });
  for (const inv of inv2) {
    if (inv.dueDate >= thisMonth) continue;
    await payOnline(
      inv.id,
      new Date(inv.dueDate.getTime() + 9 * 3_600_000),
      "CARD",
    );
  }
  await accrueLateFees(today);
  const open2 = await prisma.rentInvoice.findFirst({
    where: { leaseId: l2.id, status: "ISSUED", dueDate: { lt: today } },
  });
  if (open2)
    await payOffline(open2.id, addDays(today, -1), false, asha.id, 10_000_00);
  console.log(
    "Seeded Phase 2: payout account, 2 leases with invoices, payments and ledger.",
  );
}

/**
 * Same email, both roles: Kavya Reddy has a tenant account and an owner account with kavya@homeledger.dev (separate
 * accounts, same password here for convenience). Her owner account lists a 2BHK in Kondapur, with Manoj's enquiry
 * on it; her tenant account has an enquiry on Ravi's Whitefield home, offering a guarantor (no HomeTrust history yet).
 * The two accounts never deal with each other (lib/same-person.ts). Also gives the demo owners a UPI ID for direct
 * rent payments and turns off one optional email category for Priya. Safe to run again.
 */
async function seedSameEmailBothRoles() {
  const kavyaOwner = await user("kavya@homeledger.dev", "Kavya Reddy", "OWNER");
  const kavyaTenant = await user("kavya@homeledger.dev", "Kavya Reddy", "TENANT");
  for (const [email, upi] of [
    ["owner@homeledger.dev", "ravi.sharma@okhdfcbank"],
    ["kavya@homeledger.dev", "kavya.reddy@oksbi"],
  ] as const)
    await prisma.user.updateMany({ where: { email, role: "OWNER", rentUpiId: null }, data: { rentUpiId: upi } });
  // Starting scores for the new accounts, so the enquiries below record the score they applied with.
  if (kavyaOwner.trustScore == null || kavyaTenant.trustScore == null) await runScoreRefreshAll();

  let kondapur = await prisma.listing.findFirst({ where: { property: { ownerId: kavyaOwner.id } } });
  if (!kondapur) {
    const p = await prisma.property.create({
      data: {
        ownerId: kavyaOwner.id,
        title: "2BHK in Kondapur, near Botanical Garden",
        type: "APARTMENT",
        addressLine1: "Demo address",
        locality: "Kondapur",
        city: "Hyderabad",
        state: "Telangana",
        pincode: "500084",
        bedrooms: 2,
        bathrooms: 2,
        areaSqft: 1250,
        furnishing: "SEMI_FURNISHED",
        amenities: ["Lift", "Power backup", "Covered parking", "Gym"],
      },
    });
    kondapur = await prisma.listing.create({
      data: {
        propertyId: p.id,
        kind: "RENT",
        status: "ACTIVE",
        title: p.title,
        description: "East-facing flat on the 6th floor of a gated society, 10 minutes from HITEC City.",
        availableFrom: addDays(istToday(), 20),
        houseRules: ["No smoking indoors"],
        rentPaise: 32_000_00,
        depositPaise: 96_000_00,
        maintenancePaise: 3_000_00,
        minLeaseMonths: 11,
        preferredTenants: "ANY",
        petsAllowed: true,
        pricePaise: BigInt(32_000_00),
        publishedAt: new Date(),
      },
    });
  }
  const manoj = await prisma.user.findUnique({ where: { email_role: { email: "manoj@homeledger.dev", role: "TENANT" } } });
  if (manoj)
    await prisma.enquiry.upsert({
      where: { listingId_fromUserId: { listingId: kondapur.id, fromUserId: manoj.id } },
      update: {},
      create: {
        listingId: kondapur.id,
        fromUserId: manoj.id,
        message: "Moving to Hyderabad for work next month. Could I see the flat this weekend?",
        moveInDate: addDays(istToday(), 25),
        scoreAtApply: manoj.trustScore,
      },
    });
  const whitefield = await prisma.listing.findFirst({ where: { title: "3BHK family home, Whitefield", status: "ACTIVE" } });
  if (whitefield)
    await prisma.enquiry.upsert({
      where: { listingId_fromUserId: { listingId: whitefield.id, fromUserId: kavyaTenant.id } },
      update: {},
      create: {
        listingId: whitefield.id,
        fromUserId: kavyaTenant.id,
        scoreAtApply: (await prisma.user.findUniqueOrThrow({ where: { id: kavyaTenant.id } })).trustScore,
        message: "Looking for a family home near my office in Whitefield from next month.",
        moveInDate: addDays(istToday(), 30),
        offerKind: whitefield.minScore != null ? "GUARANTOR" : null,
        offerNote: whitefield.minScore != null ? "No rental history on HomeLedger yet. My father can stand guarantor." : null,
      },
    });
  // Settings → Notifications: Priya keeps rating and HomeTrust emails off (in-app notifications still arrive).
  const priya = await prisma.user.findUnique({ where: { email_role: { email: "tenant@homeledger.dev", role: "TENANT" } } });
  if (priya)
    await prisma.notificationPreference.upsert({
      where: { userId_category: { userId: priya.id, category: "REVIEWS" } },
      update: {},
      create: { userId: priya.id, category: "REVIEWS", email: false },
    });
}

/**
 * Seeded history must not go out as email. seed-env.ts turns sending off for this process; a running API or worker
 * would still pick up queued rows, so mark this run's queued ones skipped. (A running API's cached listing pages
 * expire on their own within a minute; see README "Caching".)
 */
async function finish() {
  const skipped = await prisma.emailDelivery.updateMany({
    where: { status: "QUEUED", createdAt: { gte: SEED_STARTED } },
    data: { status: "SKIPPED", error: "Demo seed data: not sent" },
  });
  if (skipped.count) console.log(`Skipped ${skipped.count} queued emails for seeded history.`);
}

// The billing helpers use the app's own client (lib/prisma); close both, and the read cache's Redis connection
// (REDIS_URL in .env), and the rate limiters' Redis connection (opened when the route modules load), or Node keeps
// running after the seed is done.
main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => Promise.all([prisma.$disconnect(), appPrisma.$disconnect(), setCacheStore(null), closeRateLimitRedis()]));
/**
 * Phase 3 demo: the owner's vendors, tickets in every board column (one past its response time),
 * and on local storage a repair bill from Asha waiting for review. Runs once (skips if any ticket exists).
 */
async function seedPhase3() {
  if (await prisma.ticket.count()) return;
  const owner = await prisma.user.findUniqueOrThrow({ where: { email_role: { email: "owner@homeledger.dev", role: "OWNER" } } });
  const leases = await prisma.lease.findMany({ where: { ownerId: owner.id, status: "ACTIVE" }, include: { tenant: true }, orderBy: { createdAt: "asc" } });
  if (!leases.length) return;
  await prisma.platformSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
  const [ravi, sunil] = await Promise.all([
    prisma.vendor.create({ data: { ownerId: owner.id, name: "Ravi Plumbing Works", trade: "Plumber", phone: "9845012345", notes: "Comes same day for leaks" } }),
    prisma.vendor.create({ data: { ownerId: owner.id, name: "Sunil Electricals", trade: "Electrician", phone: "9886054321" } }),
    prisma.vendor.create({ data: { ownerId: owner.id, name: "CleanNest Services", trade: "Cleaning", phone: "8050011223" } }),
  ]);
  const H = 3_600_000;
  const now = Date.now();
  type T = { lease: (typeof leases)[number]; title: string; category: "PLUMBING" | "ELECTRICAL" | "APPLIANCE" | "CARPENTRY"; urgency: "URGENT" | "HIGH" | "NORMAL" | "LOW"; hoursAgo: number; ack: number; resolve: number; status: "OPEN" | "ACKNOWLEDGED" | "SCHEDULED" | "FIXED" | "CONFIRMED"; vendorId?: string; description: string };
  const l1 = leases[0]!;
  const l2 = leases[1] ?? leases[0]!;
  const rows: T[] = [
    { lease: l1, title: "Kitchen tap leaking", category: "PLUMBING", urgency: "NORMAL", hoursAgo: 30, ack: 48, resolve: 336, status: "SCHEDULED", vendorId: ravi.id, description: "The cold tap under the kitchen sink drips all day." },
    { lease: l2, title: "Geyser not heating", category: "APPLIANCE", urgency: "HIGH", hoursAgo: 30, ack: 24, resolve: 120, status: "OPEN", description: "No hot water since yesterday evening." },
    { lease: l1, title: "Bedroom fan wobbles", category: "ELECTRICAL", urgency: "LOW", hoursAgo: 5, ack: 72, resolve: 720, status: "ACKNOWLEDGED", description: "Fan in the second bedroom shakes at high speed." },
    { lease: l1, title: "Bathroom door latch broken", category: "CARPENTRY", urgency: "NORMAL", hoursAgo: 24 * 5, ack: 48, resolve: 336, status: "FIXED", vendorId: undefined, description: "Latch doesn't catch." },
    { lease: l2, title: "Power socket sparking", category: "ELECTRICAL", urgency: "URGENT", hoursAgo: 24 * 20, ack: 4, resolve: 48, status: "CONFIRMED", vendorId: sunil.id, description: "Socket near the desk sparked when plugging in." },
  ];
  for (const r of rows) {
    const created = new Date(now - r.hoursAgo * H);
    const acked = r.status === "OPEN" ? null : new Date(created.getTime() + 3 * H);
    const fixed = r.status === "FIXED" || r.status === "CONFIRMED" ? new Date(created.getTime() + 26 * H) : null;
    const t = await prisma.ticket.create({
      data: {
        leaseId: r.lease.id,
        propertyId: r.lease.propertyId,
        raisedById: r.lease.tenantId,
        category: r.category,
        urgency: r.urgency,
        title: r.title,
        description: r.description,
        status: r.status,
        vendorId: r.vendorId,
        scheduledAt: r.status === "SCHEDULED" ? new Date(now + 20 * H) : null,
        ackDueAt: new Date(created.getTime() + r.ack * H),
        resolveDueAt: new Date(created.getTime() + r.resolve * H),
        acknowledgedAt: acked,
        fixedAt: fixed,
        confirmedAt: r.status === "CONFIRMED" ? new Date(created.getTime() + 40 * H) : null,
        ackBreachedAt: !acked && created.getTime() + r.ack * H < now ? new Date(created.getTime() + r.ack * H) : null,
        createdAt: created,
      },
    });
    const ev = (kind: string, at: Date | null, actorId: string | null, body = "") => (at ? [{ ticketId: t.id, kind, actorId, body, createdAt: at }] : []);
    await prisma.ticketEvent.createMany({
      data: [
        ...ev("RAISED", created, r.lease.tenantId, r.description),
        ...ev("ACKNOWLEDGED", acked, owner.id),
        ...(r.status === "SCHEDULED" ? ev("SCHEDULED", new Date(created.getTime() + 4 * H), owner.id, "Ravi Plumbing Works (Plumber) visits tomorrow") : []),
        ...ev("FIXED", fixed, owner.id, "Done"),
        ...(r.status === "CONFIRMED" ? ev("CONFIRMED", new Date(created.getTime() + 40 * H), r.lease.tenantId) : []),
        ...(!acked && created.getTime() + r.ack * H < now ? ev("SLA_BREACHED", new Date(created.getTime() + r.ack * H), null, "Not acknowledged in time") : []),
      ],
    });
  }

  // A repair bill waiting for the owner (local storage only: the seed writes the file itself).
  if ((process.env.STORAGE_DRIVER ?? "local") === "local") {
    const key = `bills/${l2.id}/seed-${crypto.randomUUID()}.png`;
    const file = path.resolve(process.env.LOCAL_UPLOAD_DIR ?? ".uploads", key);
    await fs.mkdir(path.dirname(file), { recursive: true });
    // 1x1 PNG stands in for a bill photo.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    await fs.writeFile(file, png);
    await prisma.repairExpense.create({
      data: {
        leaseId: l2.id,
        tenantId: l2.tenantId,
        description: "Washing machine drain pipe replaced",
        vendorName: "Anand Hardware",
        paidOn: addDays(istToday(), -2),
        amountPaise: 850_00,
        billKey: key,
        billContentType: "image/png",
        billSha256: crypto.createHash("sha256").update(png).update(key).digest("hex"),
        reviewDueAt: new Date(now + 5 * 24 * H),
        createdAt: new Date(now - 2 * 24 * H),
      },
    });
  }
  await prisma.notification.createMany({
    data: [
      { userId: owner.id, type: "ticket.raised", title: "Geyser not heating", body: `${l2.tenant.name} raised a ticket. Acknowledge within 24 hours.`, link: "/maintenance" },
      { userId: owner.id, type: "expense.submitted", title: `${l2.tenant.name} sent a repair bill: ₹850`, body: "Review it within 7 days or it's approved automatically.", link: "/maintenance" },
    ],
  });
  console.log("Seeded Phase 3: vendors, tickets on the board, a repair bill waiting for review.");
}

/**
 * Phase 4 demo: a minimum score on one live rent listing, then the HomeTrust backfill (events from all the
 * history above, replayed month-ends for the chart, today's scores), and one open appeal on a late-rent event.
 * Safe to run again (events are unique per source; the appeal is added once).
 */
async function seedPhase4() {
  const owner = await prisma.user.findUniqueOrThrow({ where: { email_role: { email: "owner@homeledger.dev", role: "OWNER" } } });
  const live = await prisma.listing.findFirst({ where: { kind: "RENT", status: "ACTIVE", property: { ownerId: owner.id }, minScore: null }, orderBy: { createdAt: "asc" } });
  if (live && !(await prisma.listing.count({ where: { minScore: { not: null } } }))) await prisma.listing.update({ where: { id: live.id }, data: { minScore: 700 } });
  const r = await runScoreRefreshAll(new Date(), { history: true });
  if (!(await prisma.scoreAppeal.count())) {
    const ev = await prisma.scoreEvent.findFirst({ where: { role: "TENANT", voidedAt: null, outcome: { lt: 1 }, category: "PAYMENT_RELIABILITY" }, orderBy: { outcome: "asc" } });
    if (ev) await prisma.scoreAppeal.create({ data: { userId: ev.userId, eventId: ev.id, statement: "I paid the full amount by UPI on the due date. The bank reference is in the payment note; it only showed up a day later.", attachments: [] } });
  }
  console.log(`Seeded Phase 4: HomeTrust scores for ${r.users} users (${r.newEvents} events), a minimum score on one listing, one open appeal.`);
}

/**
 * Phase 5 demo: Priya's earlier tenancy with Ravi ended 5 days ago (Ravi already rated her, sealed until she
 * rates him), KYC documents waiting in the admin queue (Priya's ID and income, Ravi's PAN and ownership proof),
 * Asha verified with a confirmed reference, agreement PDFs for current leases, and a weekly report schedule.
 * Runs once (skips if any KYC document exists). Local storage only for the sample files.
 */
async function seedPhase5() {
  if (await prisma.kycDocument.count()) return;
  if ((process.env.STORAGE_DRIVER ?? "local") !== "local") return;
  const owner = await prisma.user.findUniqueOrThrow({ where: { email_role: { email: "owner@homeledger.dev", role: "OWNER" } } });
  const priya = await prisma.user.findUniqueOrThrow({ where: { email_role: { email: "tenant@homeledger.dev", role: "TENANT" } } });
  const asha = await prisma.user.findUnique({ where: { email_role: { email: "asha@homeledger.dev", role: "TENANT" } } });
  const admin = await prisma.admin.findUniqueOrThrow({ where: { email: "trust@homeledger.dev" } });
  const H = 3_600_000;
  const now = Date.now();
  const today = istToday();

  // Sample files: a one-page PDF that says what it stands in for.
  async function sample(userId: string, title: string) {
    const buf = await render(title, (doc) => {
      header(doc, title, "Sample document for the HomeLedger demo seed");
      doc.font("Helvetica").fontSize(12).text("This file stands in for an uploaded KYC document. It is not a real ID.");
      footer(doc, "Seed data");
    });
    const key = `kyc/${userId}/seed-${crypto.randomUUID()}.pdf`;
    const file = path.resolve(process.env.LOCAL_UPLOAD_DIR ?? ".uploads", key);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, buf);
    return { key, sha256: crypto.createHash("sha256").update(buf).digest("hex") };
  }
  const doc = async (userId: string, type: "ID_AADHAAR" | "ID_PAN" | "INCOME_PROOF" | "OWNERSHIP_PROOF", hoursAgo: number, extra: { last4?: string; extracted?: object; approved?: boolean }) => {
    const f = await sample(userId, type.replace("_", " "));
    return prisma.kycDocument.create({
      data: {
        userId, type, key: f.key, sha256: f.sha256, contentType: "application/pdf", last4: extra.last4 ?? null, extracted: extra.extracted ?? {},
        createdAt: new Date(now - hoursAgo * H),
        ...(extra.approved ? { status: "APPROVED", reviewedAt: new Date(now - (hoursAgo - 2) * H), reviewedByAdminId: admin.id, verifiedBy: "manual" } : {}),
      },
    });
  };
  await doc(priya.id, "ID_AADHAAR", 26, { last4: "4821" });
  await doc(priya.id, "INCOME_PROOF", 5, { extracted: { monthlyIncomePaise: 1_40_000_00, employer: "Infosys" } });
  const prop = await prisma.property.findFirst({ where: { ownerId: owner.id }, orderBy: { createdAt: "asc" } });
  await doc(owner.id, "ID_PAN", 30, { last4: "234F", extracted: panFields("OWNER", "ABCPS1234F") });
  await doc(owner.id, "OWNERSHIP_PROOF", 3, { extracted: prop ? { propertyId: prop.id, propertyTitle: prop.title, note: "Property tax receipt 2026-27" } : {} });
  if (asha) {
    await doc(asha.id, "ID_PAN", 200, { last4: "567K", extracted: panFields("TENANT", "BXRPR4567K"), approved: true });
    await prisma.kycProfile.upsert({ where: { userId: asha.id }, create: { userId: asha.id, legalName: "Asha Rao" }, update: {} });
    await rebuildProfile(asha.id, prisma as never);
    await prisma.reference.create({ data: { tenantId: asha.id, name: "Kiran Shetty", relation: "Previous landlord", phone: "+91 98860 12345", tokenHash: crypto.randomBytes(32).toString("hex"), confirmedAt: new Date(now - 150 * H) } });
  }

  // Priya's earlier tenancy with Ravi, ended 5 days ago.
  const oldListing = await prisma.listing.findFirst({ where: { kind: "RENT", property: { ownerId: owner.id }, status: { in: ["ARCHIVED", "PAUSED", "ACTIVE"] } }, orderBy: { createdAt: "desc" } });
  if (oldListing) {
    const ended = await prisma.lease.create({
      data: {
        status: "ENDED", listingId: oldListing.id, propertyId: oldListing.propertyId, ownerId: owner.id, tenantId: priya.id,
        startDate: utcDay(today.getUTCFullYear() - 1, today.getUTCMonth(), 1), endDate: addDays(today, -5), rentPaise: 28_000_00, depositPaise: 84_000_00,
        sentAt: new Date(now - 400 * 24 * H), tenantAcceptedAt: new Date(now - 399 * 24 * H), endedAt: new Date(now - 5 * 24 * H), moveOutDate: addDays(today, -5),
      },
    });
    await prisma.review.create({
      data: {
        kind: "TENANCY", leaseId: ended.id, raterId: owner.id, rateeId: priya.id, raterRole: "OWNER", rating: 5,
        answers: { payments: 5, care: 5, conduct: 4 }, comment: "Paid on time every month and left the flat in great shape.", raterScore: owner.trustScore,
        windowClosesAt: new Date(ended.endedAt!.getTime() + 30 * 24 * H), submittedAt: new Date(now - 2 * 24 * H),
      },
    });
  }
  // Reviews: an older tenancy of Asha's with Ravi, rated both ways (visible), with a rating of the home itself.
  if (oldListing && asha) {
    const older = await prisma.lease.create({
      data: {
        status: "ENDED", listingId: oldListing.id, propertyId: oldListing.propertyId, ownerId: owner.id, tenantId: asha.id,
        startDate: utcDay(today.getUTCFullYear() - 3, today.getUTCMonth(), 1), endDate: utcDay(today.getUTCFullYear() - 2, today.getUTCMonth(), 1), rentPaise: 26_000_00, depositPaise: 78_000_00,
        sentAt: new Date(now - 1100 * 24 * H), tenantAcceptedAt: new Date(now - 1099 * 24 * H), endedAt: new Date(now - 730 * 24 * H), moveOutDate: addDays(today, -730),
      },
    });
    const closes = new Date(older.endedAt!.getTime() + 30 * 24 * H);
    const seen = new Date(now - 720 * 24 * H);
    await prisma.review.createMany({
      data: [
        {
          kind: "TENANCY", leaseId: older.id, raterId: asha.id, rateeId: owner.id, raterRole: "TENANT", rating: 4, answers: { maintenance: 4, honesty: 5, deposit: 4 },
          homeRating: 5, homeAnswers: { condition: 5, utilities: 4, area: 5 }, comment: "Exactly as listed, and repairs were sorted within a day or two. Full deposit back in a week.",
          windowClosesAt: closes, submittedAt: new Date(now - 725 * 24 * H), visibleAt: seen,
        },
        {
          kind: "TENANCY", leaseId: older.id, raterId: owner.id, rateeId: asha.id, raterRole: "OWNER", rating: 4, answers: { payments: 4, care: 5, conduct: 4 },
          comment: "Looked after the flat well. Two payments were a few days late, both times with notice.", windowClosesAt: closes, submittedAt: new Date(now - 722 * 24 * H), visibleAt: seen,
        },
      ],
    });
    await refreshHomeRatings([oldListing.propertyId]);
  }
  // Agreements for leases that are live now.
  for (const l of await prisma.lease.findMany({ where: { status: { in: ["ACTIVE", "NOTICE"] }, agreementKey: null }, select: { id: true } })) await generateAgreement(l.id);
  const sup = await prisma.admin.findUniqueOrThrow({ where: { email: "admin@homeledger.dev" } });
  await prisma.reportSchedule.create({ data: { key: "collections", frequency: "WEEKLY", recipients: ["finance@homeledger.dev"], nextRunAt: nextRunAt("WEEKLY"), createdByAdminId: sup.id } });
  await runScoreRefreshAll();
  console.log("Seeded Phase 5: KYC documents in the queue, an ended tenancy to rate, agreement PDFs, a weekly report schedule.");
}
