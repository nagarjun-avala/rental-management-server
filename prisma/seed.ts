/* Dev seed: demo users and a few listings. Safe to re-run (upserts users, skips if properties exist). */
import bcrypt from "bcryptjs";
import { PrismaClient, type Role } from "../generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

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
  await user("admin@homeledger.dev", "Meera Iyer", "ADMIN");
  const owner = await user("owner@homeledger.dev", "Ravi Sharma", "OWNER");
  await user("tenant@homeledger.dev", "Priya Nair", "TENANT");

  if (await prisma.property.count({ where: { ownerId: owner.id } })) {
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
  console.log(
    `Seeded. Logins (password "${PASSWORD}"): owner@homeledger.dev (owner app), tenant@homeledger.dev (tenant app), admin@homeledger.dev (admin app)`,
  );
}

main().finally(() => prisma.$disconnect());
