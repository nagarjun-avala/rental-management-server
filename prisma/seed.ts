/* Dev seed: demo users and a few listings. Safe to re-run (upserts users, skips if properties exist). */
import bcrypt from "bcryptjs";
import { PaymentMethod, PrismaClient, type Role } from "../generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

import { addDays, istToday, monthStart, utcDay } from "../lib/dates";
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

async function user(email: string, name: string, role: Role) {
  return prisma.user.upsert({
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
  console.log(
    `Seeded. Logins (password "${PASSWORD}"): owner@homeledger.dev (owner app), tenant@homeledger.dev (tenant app), admin@homeledger.dev / trust@ / support@ / finance@ (admin app: super admin, trust and safety, support, finance)`,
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
    where: { email: "owner@homeledger.dev" },
  });
  const priya = await prisma.user.findUniqueOrThrow({
    where: { email: "tenant@homeledger.dev" },
  });
  const asha = await prisma.user.findUnique({
    where: { email: "asha@homeledger.dev" },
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
    extra: { rentDueDay: number; lateFeePerDayPaise: number },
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

  // Asha: Baner studio, 2 months in, due on the 1st, ₹100/day late fee. Last month paid; this month overdue,
  // with ₹10,000 she says she paid by UPI waiting for the owner's confirmation.
  const l2 = await lease("Furnished studio in Baner", asha.id, 2, {
    rentDueDay: 1,
    lateFeePerDayPaise: 100_00,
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

main().finally(() => prisma.$disconnect());