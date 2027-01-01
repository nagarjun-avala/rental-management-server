/*
 * History seed: two years of life on HomeLedger, for trying every feature with realistic data.
 *
 *   npm run db:seed:history            (empty database only)
 *   npm run db:seed:history -- --reset (wipes every table first)
 *
 * 5 owners, 18 tenants and one admin per role. It starts 25 months ago and walks forward one day at a time on a moved
 * clock (prisma/history/clock.ts), doing everything through the real API in this process (sign-ups, listings,
 * enquiries, leases, rent and proofs, tickets, repair bills, move-outs, deposits, disputes, reviews, KYC, messages,
 * admin moderation) and running the daily jobs each night (billing, late fees, SLA, auto-confirm, review windows,
 * KYC expiry, weekly HomeTrust). So every row has the dates it would have had, and the ledger and scores add up.
 *
 * Logins, password "password123" for everyone: owner@homeledger.dev (Ravi, owner app), tenant@homeledger.dev (Priya,
 * tenant app), kavya@homeledger.dev (both apps), admin@ / trust@ / support@ / finance@homeledger.dev (admin app).
 * The full cast is printed at the end. Local development or a test/preview database only (see prisma/history/env.ts).
 */
import "./history/clock"; // keep first: moves Date for everything imported after it
import "./history/env"; // refuses production and remote databases; app test mode, email off
import bcrypt from "bcryptjs";
import request from "supertest";
import type { AdminRole, Role } from "../generated/prisma/client";
import { createApp } from "../app";
import { prisma } from "../lib/prisma";
import { storage } from "../lib/storage";
import { setCacheStore } from "../lib/cache";
import { closeRateLimitRedis } from "../lib/rate-limit";
import { signAccessToken, signAdminToken } from "../lib/tokens";
import { addDays, istToday, utcDay, ymd } from "../lib/dates";
import { render, header, footer } from "../lib/pdf";
import { flushScoreRefreshes } from "../modules/scores/hooks";
import { settleSavedSearchAlerts } from "../modules/saved-searches/alerts";
import { runBilling, settle } from "../modules/billing/service";
import { runTicketSla } from "../modules/maintenance/jobs";
import { runScoreRefreshAll } from "../modules/scores/jobs";
import { runTrustDaily } from "../jobs/tasks";
import { runDueSchedules } from "../modules/reports/admin-reports";
import { inviteToken } from "../modules/invites/service";
import { istAt, realNow, resetClock, setNow } from "./history/clock";
import { housePhoto, problemPhoto, receiptImage } from "./history/images";

const PASSWORD = "password123";
const ADMIN_TEMP_PASSWORD = "Welcome-HomeLedger-2025";
const app = createApp();

// ---------------------------------------------------------------------------------------------------------------
// Calendar: everything is relative to today, so a run next month still ends "now".
// ---------------------------------------------------------------------------------------------------------------
const TODAY = istToday(realNow());
/** Day `d` of the month `k` months before this one. */
const mo = (k: number, d = 1) => utcDay(TODAY.getUTCFullYear(), TODAY.getUTCMonth() - k, d);
const daysAgo = (n: number) => addDays(TODAY, -n);
const addMonthsKeepDay = (d: Date, n: number) => utcDay(d.getUTCFullYear(), d.getUTCMonth() + n, d.getUTCDate());
const START = mo(25, 1);
/** Online (card/UPI through the gateway) rent ran until a year ago; since then rent goes to owners directly with proof. */
const ONLINE_UNTIL = mo(12, 1);

// Seeded randomness, so re-runs tell much the same story.
let rngState = 20250101;
function rand() {
  rngState = (rngState + 0x6d2b79f5) | 0;
  let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const int = (a: number, b: number) => a + Math.floor(rand() * (b - a + 1));
const chance = (p: number) => rand() < p;
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const hhmm = (h1: number, h2: number) => `${String(int(h1, h2)).padStart(2, "0")}:${String(int(0, 59)).padStart(2, "0")}`;

// ---------------------------------------------------------------------------------------------------------------
// Agenda: things that happen at a moment. The day loop runs them in time order; an event can add later ones.
// ---------------------------------------------------------------------------------------------------------------
type Job = { at: Date; seq: number; label: string; fn: () => Promise<unknown> };
const agenda: Job[] = [];
let seq = 0;
function at(when: Date, label: string, fn: () => Promise<unknown>) {
  const job = { at: when, seq: seq++, label, fn };
  let lo = 0;
  let hi = agenda.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const m = agenda[mid]!;
    if (m.at.getTime() < when.getTime() || (m.at.getTime() === when.getTime() && m.seq < job.seq)) lo = mid + 1;
    else hi = mid;
  }
  agenda.splice(lo, 0, job);
}
const on = (day: Date, time: string, label: string, fn: () => Promise<unknown>) => at(istAt(day, time), label, fn);
const later = (hours: number, label: string, fn: () => Promise<unknown>) => at(new Date(Date.now() + hours * 3_600_000), label, fn);

const failures: string[] = [];
async function runJob(j: Job) {
  setNow(j.at);
  try {
    await j.fn();
  } catch (e) {
    const msg = `${ymd(j.at)} ${j.label}: ${e instanceof Error ? e.message : String(e)}`;
    failures.push(msg);
    if (process.env.SEED_VERBOSE) console.warn("  ! " + msg);
  }
  await settleBackground();
}

async function settleBackground() {
  await flushScoreRefreshes();
  await settleSavedSearchAlerts();
}

// ---------------------------------------------------------------------------------------------------------------
// People and the API
// ---------------------------------------------------------------------------------------------------------------
interface User {
  key: string;
  id: string;
  name: string;
  email: string;
  phone: string;
  role: Role;
}
interface Staff {
  key: string;
  id: string;
  name: string;
  email: string;
  role: AdminRole;
}
type Actor = User | Staff;
const isStaff = (a: Actor): a is Staff => !("phone" in a);

const people = new Map<string, User>();
const staff = new Map<string, Staff>();
const P = (key: string) => {
  const u = people.get(key);
  if (!u) throw new Error(`Unknown person ${key}`);
  return u;
};
const A = (key: string) => {
  const s = staff.get(key);
  if (!s) throw new Error(`Unknown admin ${key}`);
  return s;
};

class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function tokenFor(a: Actor) {
  if (isStaff(a)) return signAdminToken({ sub: a.id, adminRole: a.role });
  return signAccessToken({ sub: a.id, role: a.role, app: a.role === "OWNER" ? "owner" : "tenant" });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
async function api(who: Actor | null, method: "get" | "post" | "put" | "patch" | "delete", path: string, body?: unknown): Promise<Json> {
  let req = request(app)[method](path);
  if (who) {
    req = req.set("Authorization", `Bearer ${tokenFor(who)}`);
    req = req.set("x-homeledger-app", isStaff(who) ? "admin" : who.role === "OWNER" ? "owner" : "tenant");
  }
  const res = body === undefined ? await req : await req.send(body as object);
  await settleBackground();
  if (res.status >= 400) {
    const details = res.body?.error?.details ? ` ${JSON.stringify(res.body.error.details).slice(0, 300)}` : "";
    const msg = (res.body?.error?.message ?? res.body?.message ?? JSON.stringify(res.body).slice(0, 300)) + details;
    throw new ApiError(res.status, `${method.toUpperCase()} ${path} -> ${res.status} ${msg}`);
  }
  return res.body;
}
const GET = (who: Actor, path: string) => api(who, "get", path);
const POST = (who: Actor, path: string, body: unknown = {}) => api(who, "post", path, body);
const PUT = (who: Actor, path: string, body: unknown = {}) => api(who, "put", path, body);
const PATCH = (who: Actor, path: string, body: unknown = {}) => api(who, "patch", path, body);

/** Puts a file where an upload URL would have sent it (local disk or the S3 bucket, whichever storage is set up). */
async function upload(key: string, body: Buffer, contentType: string) {
  await storage.write(key, body, contentType);
}

async function kycPdf(title: string, lines: string[]) {
  return render(title, (doc) => {
    header(doc, title, "Sample document for the HomeLedger history seed");
    doc.font("Helvetica").fontSize(12);
    for (const l of lines) doc.text(l).moveDown(0.4);
    doc.moveDown().fontSize(10).fillColor("#666").text("This file stands in for an uploaded document. It is not a real ID.");
    footer(doc, "Seed data");
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Cast
// ---------------------------------------------------------------------------------------------------------------
type OwnerStyle = { confirmDays: [number, number]; ackHours: [number, number]; fixDays: [number, number]; ignoreTicket: number };
const OWNER_STYLE: Record<string, OwnerStyle> = {
  ravi: { confirmDays: [0, 1], ackHours: [1, 6], fixDays: [1, 3], ignoreTicket: 0 },
  kavya: { confirmDays: [0, 1], ackHours: [2, 10], fixDays: [1, 4], ignoreTicket: 0 },
  fatima: { confirmDays: [0, 2], ackHours: [3, 20], fixDays: [2, 5], ignoreTicket: 0.03 },
  suresh: { confirmDays: [1, 2], ackHours: [4, 30], fixDays: [2, 6], ignoreTicket: 0.05 },
  anil: { confirmDays: [2, 6], ackHours: [20, 90], fixDays: [4, 14], ignoreTicket: 0.15 },
};

const OWNERS = [
  { key: "ravi", name: "Ravi Sharma", email: "owner@homeledger.dev", phone: "9845001122", joined: mo(25, 3), upi: "ravi.sharma@okhdfcbank" },
  { key: "suresh", name: "Suresh Iyer", email: "suresh@homeledger.dev", phone: "9840112233", joined: mo(25, 8), upi: "suresh.iyer@okicici" },
  { key: "anil", name: "Anil Mehta", email: "anil@homeledger.dev", phone: "9822334455", joined: mo(25, 14), upi: "anilmehta@oksbi" },
  { key: "fatima", name: "Fatima Sheikh", email: "fatima@homeledger.dev", phone: "9820445566", joined: mo(22, 10), upi: "fatima.sheikh@okaxis" },
  { key: "kavya", name: "Kavya Reddy", email: "kavya@homeledger.dev", phone: "9866778899", joined: mo(20, 5), upi: "kavya.reddy@oksbi" },
] as const;

const TENANTS = [
  { key: "asha", name: "Asha Rao", email: "asha@homeledger.dev", phone: "9886012345", joined: mo(25, 18) },
  { key: "aditya", name: "Aditya Krishnan", email: "aditya@homeledger.dev", phone: "9841023456", joined: mo(25, 20) },
  { key: "deepa", name: "Deepa Kulkarni", email: "deepa@homeledger.dev", phone: "9823034567", joined: mo(25, 22) },
  { key: "rahul", name: "Rahul Verma", email: "rahul@homeledger.dev", phone: "9880045678", joined: mo(24, 10) },
  { key: "neha", name: "Neha Joshi", email: "neha@homeledger.dev", phone: "9822056789", joined: mo(24, 25) },
  { key: "rohit", name: "Rohit Malhotra", email: "rohit@homeledger.dev", phone: "9819067890", joined: mo(22, 2) },
  { key: "vikram", name: "Vikram Singh", email: "vikram@homeledger.dev", phone: "9886078901", joined: mo(23, 2) },
  { key: "manoj", name: "Manoj Kulkarni", email: "manoj@homeledger.dev", phone: "9849089012", joined: mo(20, 8) },
  { key: "imran", name: "Imran Khan", email: "imran@homeledger.dev", phone: "9820090123", joined: mo(21, 1) },
  { key: "tanvi", name: "Tanvi Desai", email: "tanvi@homeledger.dev", phone: "9833101234", joined: mo(20, 1) },
  { key: "sanjay", name: "Sanjay Pillai", email: "sanjay@homeledger.dev", phone: "9840112345", joined: mo(16, 5) },
  { key: "priya", name: "Priya Nair", email: "tenant@homeledger.dev", phone: "9845123456", joined: mo(14, 10) },
  { key: "meghna", name: "Meghna Iyer", email: "meghna@homeledger.dev", phone: "9841134567", joined: mo(14, 12) },
  { key: "karthik", name: "Karthik Subramanian", email: "karthik@homeledger.dev", phone: "9823145678", joined: mo(13, 5) },
  { key: "sneha", name: "Sneha Patil", email: "sneha@homeledger.dev", phone: "9880156789", joined: mo(13, 1) },
  { key: "kavyaT", name: "Kavya Reddy", email: "kavya@homeledger.dev", phone: "9866778899", joined: mo(11, 3) },
  { key: "lakshmi", name: "Lakshmi Menon", email: "lakshmi@homeledger.dev", phone: "9820167890", joined: mo(12, 1) },
  // Pooja signs up from Fatima's invite (see the Andheri story), not here.
] as const;

const ADMINS = [
  { key: "meera", name: "Meera Iyer", email: "admin@homeledger.dev", role: "SUPER_ADMIN" },
  { key: "arjun", name: "Arjun Kapoor", email: "trust@homeledger.dev", role: "TRUST_SAFETY" },
  { key: "sana", name: "Sana Das", email: "support@homeledger.dev", role: "SUPPORT" },
  { key: "kabir", name: "Kabir Menon", email: "finance@homeledger.dev", role: "FINANCE" },
] as const;

async function register(key: string, name: string, email: string, phone: string, role: Role) {
  const res = await request(app)
    .post("/auth/register")
    .set("x-homeledger-app", role === "OWNER" ? "owner" : "tenant")
    .send({ name, email, phone, password: PASSWORD, role, acceptTerms: true, acceptPrivacy: true, acceptHomeTrust: true });
  if (res.status !== 201) throw new Error(`register ${email}: ${res.status} ${JSON.stringify(res.body)}`);
  const u: User = { key, id: res.body.user.id, name, email, phone, role };
  people.set(key, u);
  await settleBackground();
  return u;
}

async function login(u: User) {
  await request(app).post("/auth/login").set("x-homeledger-app", u.role === "OWNER" ? "owner" : "tenant").send({ email: u.email, password: PASSWORD });
}

// ---------------------------------------------------------------------------------------------------------------
// Homes
// ---------------------------------------------------------------------------------------------------------------
interface Home {
  key: string;
  owner: string;
  id?: string;
  listingId?: string;
  title: string;
  type: "APARTMENT" | "INDEPENDENT_HOUSE" | "VILLA" | "STUDIO" | "PG_ROOM" | "PLOT";
  address: string;
  locality: string;
  city: string;
  state: string;
  pincode: string;
  lat: number;
  lng: number;
  bedrooms: number;
  bathrooms: number;
  area: number;
  floor?: number;
  totalFloors?: number;
  furnishing: "UNFURNISHED" | "SEMI_FURNISHED" | "FULLY_FURNISHED";
  amenities: string[];
  rent: number;
  deposit: number;
  maint: number;
  pref: "ANY" | "FAMILY" | "BACHELORS" | "WORKING_PROFESSIONALS" | "STUDENTS";
  pets: boolean;
  description: string;
  rules: string[];
  sale?: number;
}
const H = (rupees: number) => rupees * 100;

const HOMES: Home[] = [
  // Ravi, Bengaluru
  { key: "indiranagar", owner: "ravi", title: "2BHK near Indiranagar Metro", type: "APARTMENT", address: "Flat 302, Lake View Residency, 12th Main", locality: "Indiranagar", city: "Bengaluru", state: "Karnataka", pincode: "560038", lat: 12.9719, lng: 77.6412, bedrooms: 2, bathrooms: 2, area: 1150, floor: 3, totalFloors: 6, furnishing: "SEMI_FURNISHED", amenities: ["Lift", "Power backup", "Covered parking", "Security"], rent: 38_000, deposit: 1_50_000, maint: 2_500, pref: "ANY", pets: true, description: "Bright corner flat, 5 minutes' walk from Indiranagar metro. Modular kitchen, wardrobes in both bedrooms.", rules: ["No smoking indoors", "Quiet hours after 10 PM"] },
  { key: "whitefield", owner: "ravi", title: "3BHK family home, Whitefield", type: "INDEPENDENT_HOUSE", address: "No. 14, Palm Meadows Road", locality: "Whitefield", city: "Bengaluru", state: "Karnataka", pincode: "560066", lat: 12.9698, lng: 77.7499, bedrooms: 3, bathrooms: 3, area: 1800, furnishing: "UNFURNISHED", amenities: ["Garden", "Car parking", "Borewell", "Power backup"], rent: 55_000, deposit: 2_00_000, maint: 0, pref: "FAMILY", pets: false, description: "Independent house with a small garden, near ITPL and good schools.", rules: ["Families only", "No subletting"] },
  { key: "hsr", owner: "ravi", title: "1BHK in HSR Layout Sector 2", type: "APARTMENT", address: "Flat 104, Green Nest, 27th Main", locality: "HSR Layout", city: "Bengaluru", state: "Karnataka", pincode: "560102", lat: 12.9121, lng: 77.6446, bedrooms: 1, bathrooms: 1, area: 620, floor: 1, totalFloors: 4, furnishing: "FULLY_FURNISHED", amenities: ["Lift", "Wi-Fi ready", "Power backup"], rent: 24_000, deposit: 75_000, maint: 1_500, pref: "WORKING_PROFESSIONALS", pets: false, description: "Fully furnished 1BHK with a washing machine, fridge and a work desk. Close to the 27th Main cafes.", rules: ["No smoking indoors"] },
  { key: "koramangala", owner: "ravi", title: "Single room in Koramangala PG", type: "PG_ROOM", address: "Room 6, Comfort Stay, 5th Block", locality: "Koramangala", city: "Bengaluru", state: "Karnataka", pincode: "560095", lat: 12.9352, lng: 77.6245, bedrooms: 1, bathrooms: 1, area: 180, furnishing: "FULLY_FURNISHED", amenities: ["Meals", "Housekeeping", "Wi-Fi"], rent: 14_000, deposit: 28_000, maint: 0, pref: "STUDENTS", pets: false, description: "Private room with attached bath, two meals a day and weekly cleaning.", rules: ["Gate closes at 11 PM", "No guests overnight"] },
  // Suresh, Chennai
  { key: "adyar", owner: "suresh", title: "2BHK in Adyar, near the beach", type: "APARTMENT", address: "Flat 2B, Sea Breeze Apartments, 4th Avenue", locality: "Adyar", city: "Chennai", state: "Tamil Nadu", pincode: "600020", lat: 13.0012, lng: 80.2565, bedrooms: 2, bathrooms: 2, area: 1050, floor: 2, totalFloors: 4, furnishing: "SEMI_FURNISHED", amenities: ["Lift", "Covered parking", "Water purifier"], rent: 28_000, deposit: 1_00_000, maint: 2_000, pref: "ANY", pets: false, description: "Airy 2BHK, 10 minutes from Elliot's Beach. Metro water and borewell.", rules: ["No smoking indoors"] },
  { key: "omr", owner: "suresh", title: "3BHK on OMR, Thoraipakkam", type: "APARTMENT", address: "Tower C-1104, Lakeside Towers, OMR", locality: "Thoraipakkam", city: "Chennai", state: "Tamil Nadu", pincode: "600097", lat: 12.9416, lng: 80.2362, bedrooms: 3, bathrooms: 3, area: 1600, floor: 11, totalFloors: 18, furnishing: "SEMI_FURNISHED", amenities: ["Swimming pool", "Gym", "Clubhouse", "Lift", "Power backup"], rent: 42_000, deposit: 1_50_000, maint: 4_500, pref: "FAMILY", pets: true, description: "Gated community with a pool and clubhouse, close to the IT corridor.", rules: ["No subletting"] },
  // Anil, Pune
  { key: "baner", owner: "anil", title: "Furnished studio in Baner", type: "STUDIO", address: "Unit 508, Skyline Studios, Baner Road", locality: "Baner", city: "Pune", state: "Maharashtra", pincode: "411045", lat: 18.559, lng: 73.7868, bedrooms: 1, bathrooms: 1, area: 450, floor: 5, totalFloors: 9, furnishing: "FULLY_FURNISHED", amenities: ["Lift", "Gym", "Power backup"], rent: 18_000, deposit: 54_000, maint: 1_200, pref: "WORKING_PROFESSIONALS", pets: false, description: "Compact furnished studio near Baner high street. Bed, sofa, fridge and microwave included.", rules: ["No smoking", "No parties"] },
  { key: "kothrud", owner: "anil", title: "2BHK in Kothrud near Karve Road", type: "APARTMENT", address: "Flat 7, Shanti Kunj, Karve Road", locality: "Kothrud", city: "Pune", state: "Maharashtra", pincode: "411038", lat: 18.5074, lng: 73.8077, bedrooms: 2, bathrooms: 2, area: 980, floor: 2, totalFloors: 5, furnishing: "SEMI_FURNISHED", amenities: ["Covered parking", "Water storage"], rent: 22_000, deposit: 66_000, maint: 1_000, pref: "FAMILY", pets: false, description: "Quiet society near Karve Road with shops and schools within walking distance.", rules: ["Vegetarians preferred"] },
  { key: "hinjewadi", owner: "anil", title: "3BHK in Hinjewadi Phase 1", type: "APARTMENT", address: "B-902, Megapolis Sparklet, Phase 1", locality: "Hinjewadi", city: "Pune", state: "Maharashtra", pincode: "411057", lat: 18.5913, lng: 73.7389, bedrooms: 3, bathrooms: 2, area: 1350, floor: 9, totalFloors: 14, furnishing: "UNFURNISHED", amenities: ["Lift", "Clubhouse", "Power backup", "Play area"], rent: 30_000, deposit: 90_000, maint: 3_000, pref: "ANY", pets: true, description: "New 3BHK near the Rajiv Gandhi Infotech Park.", rules: [] },
  // Fatima, Mumbai
  { key: "andheri", owner: "fatima", title: "1BHK in Andheri West, Lokhandwala", type: "APARTMENT", address: "Flat 1203, Harmony Heights, Lokhandwala", locality: "Andheri West", city: "Mumbai", state: "Maharashtra", pincode: "400053", lat: 19.1413, lng: 72.8296, bedrooms: 1, bathrooms: 1, area: 550, floor: 12, totalFloors: 20, furnishing: "SEMI_FURNISHED", amenities: ["Lift", "Security", "Power backup"], rent: 42_000, deposit: 1_50_000, maint: 0, pref: "WORKING_PROFESSIONALS", pets: false, description: "Sea-facing 1BHK in Lokhandwala. Electricity billed to the tenant with the rent.", rules: ["No smoking indoors"] },
  { key: "powai", owner: "fatima", title: "2BHK in Powai, Hiranandani Gardens", type: "APARTMENT", address: "A-704, Rosebay, Hiranandani Gardens", locality: "Powai", city: "Mumbai", state: "Maharashtra", pincode: "400076", lat: 19.1176, lng: 72.906, bedrooms: 2, bathrooms: 2, area: 1000, floor: 7, totalFloors: 21, furnishing: "FULLY_FURNISHED", amenities: ["Swimming pool", "Gym", "Lift", "Covered parking"], rent: 65_000, deposit: 2_50_000, maint: 5_000, pref: "ANY", pets: true, description: "Furnished 2BHK with lake view, walking distance to the Hiranandani high street.", rules: ["No subletting"] },
  // Kavya, Hyderabad
  { key: "kondapur", owner: "kavya", title: "2BHK in Kondapur, near Botanical Garden", type: "APARTMENT", address: "Flat 604, Aparna Cyberzon, Kondapur", locality: "Kondapur", city: "Hyderabad", state: "Telangana", pincode: "500084", lat: 17.4615, lng: 78.3571, bedrooms: 2, bathrooms: 2, area: 1250, floor: 6, totalFloors: 12, furnishing: "SEMI_FURNISHED", amenities: ["Lift", "Power backup", "Covered parking", "Gym"], rent: 32_000, deposit: 96_000, maint: 3_000, pref: "ANY", pets: true, description: "East-facing flat on the 6th floor of a gated society, 10 minutes from HITEC City.", rules: ["No smoking indoors"] },
  { key: "gachibowli", owner: "kavya", title: "4BHK villa for sale in Gachibowli", type: "VILLA", address: "Villa 22, Lumbini Springs, Gachibowli", locality: "Gachibowli", city: "Hyderabad", state: "Telangana", pincode: "500032", lat: 17.4401, lng: 78.3489, bedrooms: 4, bathrooms: 4, area: 3200, furnishing: "SEMI_FURNISHED", amenities: ["Garden", "Clubhouse", "Security"], rent: 0, deposit: 0, maint: 0, pref: "ANY", pets: true, description: "Gated community villa with a private garden.", rules: [], sale: 3_25_00_000 },
  { key: "jubilee", owner: "kavya", title: "Residential plot in Jubilee Hills", type: "PLOT", address: "Plot 41, Road No. 36", locality: "Jubilee Hills", city: "Hyderabad", state: "Telangana", pincode: "500033", lat: 17.4326, lng: 78.4071, bedrooms: 0, bathrooms: 0, area: 2400, furnishing: "UNFURNISHED", amenities: [], rent: 0, deposit: 0, maint: 0, pref: "ANY", pets: false, description: "East-facing 267 sq yd plot with clear title, GHMC approved layout.", rules: [], sale: 4_10_00_000 },
];
const homes = new Map(HOMES.map((h, i) => [h.key, Object.assign(h, { variant: i })]));
const home = (key: string) => homes.get(key)!;

async function createHome(h: Home) {
  const owner = P(h.owner);
  const p = await POST(owner, "/properties", {
    title: h.title, type: h.type, addressLine1: h.address, locality: h.locality, city: h.city, state: h.state, pincode: h.pincode,
    latitude: h.lat, longitude: h.lng, bedrooms: h.bedrooms, bathrooms: h.bathrooms, areaSqft: h.area, floor: h.floor, totalFloors: h.totalFloors,
    furnishing: h.furnishing, amenities: h.amenities,
  });
  h.id = p.id;
  const variant = HOMES.indexOf(h);
  for (let view = 0; view < 3; view++) {
    const img = housePhoto(variant, view);
    const r = await POST(owner, `/properties/${h.id}/photos/upload-url`, { contentType: "image/png", sizeBytes: img.length });
    const photo = await prisma.propertyPhoto.findUniqueOrThrow({ where: { id: r.photoId } });
    await upload(photo.storageKey, img, "image/png");
    await POST(owner, `/properties/${h.id}/photos/${r.photoId}/confirm`);
  }
}

/** A fresh listing for the home, published now (or left as a draft). */
async function listHome(h: Home, opts: { availableFrom: Date; minScore?: number | null; draft?: boolean; rent?: number }) {
  const owner = P(h.owner);
  const body = h.sale
    ? { kind: "SALE", propertyId: h.id, title: h.title, description: h.description, availableFrom: ymd(opts.availableFrom), houseRules: h.rules, salePricePaise: H(h.sale), priceNegotiable: true }
    : {
        kind: "RENT", propertyId: h.id, title: h.title, description: h.description, availableFrom: ymd(opts.availableFrom), houseRules: h.rules,
        rentPaise: H(opts.rent ?? h.rent), depositPaise: H(h.deposit), maintenancePaise: H(h.maint), minLeaseMonths: 11, preferredTenants: h.pref, petsAllowed: h.pets,
        minScore: opts.minScore ?? null,
      };
  const l = await POST(owner, "/listings", body);
  h.listingId = l.id;
  if (!opts.draft) await POST(owner, `/listings/${l.id}/status`, { status: "ACTIVE" });
  return l.id as string;
}

// ---------------------------------------------------------------------------------------------------------------
// Leases: the whole life of a tenancy, from listing to deposit refund and ratings
// ---------------------------------------------------------------------------------------------------------------
type Profile = "punctual" | "good" | "late" | "slipping" | "stops";
interface LeasePlan {
  key: string;
  home: string;
  tenant: string;
  start: Date;
  months: number;
  profile: Profile;
  rent?: number;
  dueDay?: number;
  lateFee?: { perDay: number; cap: { type: "NONE" } | { type: "PERCENT_OF_RENT"; bps: number } | { type: "FIXED"; paise: number } };
  /** Other tenants who enquire about the home before it is let (the owner replies to some, rejects others). */
  rivals?: string[];
  /** Lease comes from an invite instead of an enquiry (the tenant has no account yet). */
  invite?: { name: string; email: string; phone: string };
  /** Relist and enquiries start this many days before the lease starts (default 40). */
  leadDays?: number;
  /** Publish a new listing for the home first (false when the listing is already live). */
  relist?: boolean;
  minScore?: number;
  online?: boolean;
  utilities?: "ELECTRICITY" | "WATER";
  renew?: { months: number; rentBump: number; profile?: Profile };
  notice?: { by: "tenant" | "owner"; on: Date; moveOut: Date; reason: string };
  /** What happens after move-out. */
  moveOut?: { deductions?: { category: string; label: string; rupees: number; note?: string }[]; dispute?: { note: string; outcome: "OWNER" | "TENANT" | "SPLIT"; keepRupees?: number; admin: string }; acceptAfter?: number; refundAfter?: number | null; tenantSilent?: boolean };
  reviews?: { owner?: { rating: number; answers: Record<string, number>; comment: string; afterDays: number }; tenant?: { rating: number; answers: Record<string, number>; home: number; homeAnswers: Record<string, number>; comment: string; afterDays: number } };
  stopFrom?: Date;
  slipFrom?: Date;
}
interface LeaseRun {
  plan: LeasePlan;
  id: string;
  owner: User;
  tenant: User;
  home: Home;
  profile: Profile;
  online: boolean;
  renewalOf?: LeaseRun;
}
const runs = new Map<string, LeaseRun>();
const runById = new Map<string, LeaseRun>();

function leaseTerms(p: LeasePlan, start: Date, months: number, rent: number) {
  const h = home(p.home);
  const end = addDays(addMonthsKeepDay(start, months), -1);
  const lf = p.lateFee ?? { perDay: 0, cap: { type: "NONE" as const } };
  return {
    startDate: ymd(start), endDate: ymd(end), rentPaise: H(rent), depositPaise: H(h.deposit), maintenancePaise: H(h.maint),
    rentDueDay: p.dueDay ?? 5, noticePeriodDays: 30, lockInMonths: 3, escalationBps: 500, lateFeeGraceDays: 3, lateFeePerDayPaise: H(lf.perDay),
    lateFeeCapType: lf.cap.type, lateFeeCapBps: lf.cap.type === "PERCENT_OF_RENT" ? lf.cap.bps : 0, lateFeeCapPaise: lf.cap.type === "FIXED" ? lf.cap.paise : 0,
    repairCreditCapBps: 3000, ackHoursUrgent: 6, ackHoursNormal: 48, depositRefundDays: 30,
    terms: "11-month leave and licence agreement. Rent is paid in advance by the due day each month; the deposit is refundable at move-out less agreed deductions. Either side may end the agreement with 30 days' notice after the 3-month lock-in.",
  };
}

const ENQUIRY_LINES = [
  "Hi, I'm interested in this place. Is it still available? I can visit this weekend.",
  "Looking to move in next month with my family. Could we schedule a visit?",
  "I work nearby and the location suits me. Is the rent negotiable for a longer stay?",
  "Is parking included? I'd like to see the flat on Saturday morning.",
  "Moving to the city for a new job. Would you be open to a video call walkthrough first?",
];

function scheduleLease(p: LeasePlan) {
  const h = home(p.home);
  const lead = p.leadDays ?? 40;
  const listOn = addDays(p.start, -lead);
  if (p.relist !== false)
    on(listOn, "10:00", `list ${p.home} for ${p.key}`, () => listHome(h, { availableFrom: p.start, minScore: p.minScore ?? null }));
  // Enquiries: rivals first and last, the future tenant in between.
  const enquiries = new Map<string, string>();
  const enquire = (who: string, dayOffset: number, share: boolean) =>
    on(addDays(listOn, dayOffset), hhmm(8, 22), `enquiry ${who} -> ${p.home}`, async () => {
      const t = P(who);
      const listing = await prisma.listing.findUniqueOrThrow({ where: { id: h.listingId! } });
      const score = (await prisma.user.findUniqueOrThrow({ where: { id: t.id } })).trustScore;
      const below = listing.minScore != null && (score ?? 0) < listing.minScore;
      const e = await POST(t, `/listings/${h.listingId}/enquiries`, {
        message: pick(ENQUIRY_LINES), phone: t.phone, moveInDate: ymd(p.start), shareScore: share,
        ...(below ? { offerKind: chance(0.5) ? "GUARANTOR" : "HIGHER_DEPOSIT", offerNote: "New to HomeLedger, so my score is still building. Happy to add a guarantor or pay one more month's deposit." } : {}),
      });
      enquiries.set(who, e.id);
    });
  if (!p.invite) {
    (p.rivals ?? []).forEach((r, i) => enquire(r, 4 + i * 2, chance(0.5)));
    enquire(p.tenant, 3, chance(0.7));
    // Owner replies: shortlists the tenant, answers or turns down the rest.
    on(addDays(listOn, 9), hhmm(9, 20), `owner replies on ${p.home}`, async () => {
      const owner = P(h.owner);
      for (const [who, id] of enquiries)
        await PATCH(owner, `/enquiries/${id}`, { status: who === p.tenant ? "SHORTLISTED" : chance(0.5) ? "RESPONDED" : "REJECTED" }).catch(() => undefined);
    });
  }
  const sendOn = addDays(p.start, -Math.min(14, Math.max(4, lead - 12)));
  const rent = p.rent ?? h.rent;
  if (p.invite) {
    const inv = p.invite;
    on(sendOn, "11:00", `invite ${inv.email} to ${p.home}`, async () => {
      const owner = P(h.owner);
      const i = await POST(owner, "/invites", { listingId: h.listingId, name: inv.name, email: inv.email, phone: inv.phone, ...leaseTerms(p, p.start, p.months, rent) });
      // The invitee signs up from the link two days later, then claims and accepts.
      on(addDays(sendOn, 2), "19:30", `invitee joins: ${inv.email}`, async () => {
        const t = await register(p.tenant, inv.name, inv.email, inv.phone, "TENANT");
        const claimed = await POST(t, `/invites/link/${inviteToken(i.id)}/claim`);
        later(1, `accept invite lease ${p.key}`, async () => {
          await POST(t, `/leases/${claimed.leaseId}/accept`);
          started(p, claimed.leaseId);
        });
      });
    });
  } else {
    on(sendOn, "11:00", `lease ${p.key}: create and send`, async () => {
      const owner = P(h.owner);
      const t = P(p.tenant);
      const l = await POST(owner, "/leases", { listingId: h.listingId, tenantEmail: t.email, enquiryId: enquiries.get(p.tenant), ...leaseTerms(p, p.start, p.months, rent) });
      await POST(owner, `/leases/${l.id}/send`);
      later(int(20, 40), `accept lease ${p.key}`, async () => {
        await POST(t, `/leases/${l.id}/accept`);
        started(p, l.id);
      });
    });
  }
}

const ROOMS = [
  ["Living room", "Walls and paint"], ["Living room", "Sofa"], ["Kitchen", "Chimney and hob"], ["Kitchen", "Sink and tap"], ["Bedroom 1", "Wardrobe"],
  ["Bedroom 1", "Fan and lights"], ["Bathroom", "Geyser"], ["Bathroom", "Tiles and fittings"], ["Balcony", "Grill and door"],
] as const;

async function inspection(run: LeaseRun, kind: "MOVE_IN" | "MOVE_OUT", damaged: number, tenantSigns: boolean) {
  const path = `/leases/${run.id}/inspections/${kind.toLowerCase().replace("_", "-")}`;
  const items = [];
  for (const [i, [room, item]] of ROOMS.entries()) {
    const bad = i < damaged;
    const photoKeys: string[] = [];
    if (bad || i === 0) {
      const img = problemPhoto(i + (kind === "MOVE_OUT" ? 5 : 0));
      const r = await POST(run.owner, `${path}/photo-url`, { contentType: "image/png", sizeBytes: img.length });
      await upload(r.key, img, "image/png");
      photoKeys.push(r.key);
    }
    items.push({ room, item, condition: bad ? (i % 2 ? "DAMAGED" : "FAIR") : "GOOD", note: bad ? "Marks and wear beyond normal use" : "", photoKeys });
  }
  await PUT(run.owner, path, { items });
  await POST(run.owner, `${path}/sign`);
  if (tenantSigns) later(int(3, 20), `tenant signs ${kind} ${run.plan.key}`, () => POST(run.tenant, `${path}/sign`));
}

function started(p: LeasePlan, leaseId: string, renewalOf?: LeaseRun) {
  const h = home(p.home);
  const run: LeaseRun = { plan: p, id: leaseId, owner: P(h.owner), tenant: P(p.tenant), home: h, profile: p.profile, online: !!p.online, renewalOf };
  runs.set(renewalOf ? `${p.key}:renewal` : p.key, run);
  runById.set(leaseId, run);
  if (renewalOf) return run;
  // Move-in checklist a day after the start, a welcome message, and the owner's one-off costs of letting.
  on(addDays(p.start, 1), hhmm(10, 18), `move-in inspection ${p.key}`, () => inspection(run, "MOVE_IN", 0, true));
  on(addDays(p.start, -2), hhmm(9, 21), `welcome chat ${p.key}`, () => chat(run, [
    ["tenant", "Hi! Thanks for accepting. What time can I collect the keys on move-in day?"],
    ["owner", "Welcome! Any time after 10 AM works. The society office has your name for the gate pass."],
    ["tenant", "Perfect, see you then."],
  ]));
  on(addDays(p.start, -3), "12:00", `agreement stamp duty ${p.key}`, () =>
    POST(run.owner, "/owner-expenses", { propertyId: h.id, category: "LEGAL", amountPaise: H(int(1, 3) * 500 + 1_000), spentOn: ymd(addDays(p.start, -3)), note: "Stamp duty and registration for the new agreement" }));
  if (chance(0.4))
    on(addDays(p.start, 2), "16:00", `brokerage ${p.key}`, () =>
      POST(run.owner, "/owner-expenses", { propertyId: h.id, category: "BROKERAGE", amountPaise: H(Math.round(((p.rent ?? h.rent) / 2) / 100) * 100), spentOn: ymd(addDays(p.start, 2)), note: "Half a month's brokerage" }));
  const end = addDays(addMonthsKeepDay(p.start, p.months), -1);
  // Renewal offered two months before the end; accepted a few days later.
  if (p.renew) {
    const r = p.renew;
    on(addDays(end, -60), "11:30", `renewal offer ${p.key}`, async () => {
      const newRent = Math.round(((p.rent ?? h.rent) * (1 + r.rentBump)) / 100) * 100;
      const next = await POST(run.owner, `/leases/${leaseId}/renew`, leaseTerms(p, addDays(end, 1), r.months, newRent));
      await POST(run.owner, `/leases/${next.id}/send`);
      await chat(run, [["owner", `I've sent the renewal for another ${r.months} months at ₹${newRent.toLocaleString("en-IN")}. The deposit carries over.`]]);
      later(int(30, 90), `accept renewal ${p.key}`, async () => {
        await chat(run, [["tenant", "Thanks, accepted. Happy to stay on!"]]);
        await POST(run.tenant, `/leases/${next.id}/accept`);
        const rr = started({ ...p, profile: r.profile ?? p.profile }, next.id, run);
        rr.profile = r.profile ?? p.profile;
      });
    });
    return run;
  }
  if (p.notice) {
    const n = p.notice;
    on(n.on, hhmm(10, 20), `notice ${p.key}`, () => POST(n.by === "tenant" ? run.tenant : run.owner, `/leases/${leaseId}/notice`, { moveOut: undefined, moveOutDate: ymd(n.moveOut), reason: n.reason }));
  }
  const last = p.notice?.moveOut ?? end;
  // The listing goes up again while a tenant on notice is still there; otherwise after they leave (see the next plan).
  scheduleMoveOut(run, last);
  return run;
}

function scheduleMoveOut(run: LeaseRun, lastDay: Date) {
  const p = run.plan;
  const mo2 = p.moveOut ?? {};
  if (lastDay >= TODAY) return;
  on(addDays(lastDay, 1), hhmm(10, 17), `move-out inspection ${p.key}`, () => inspection(run, "MOVE_OUT", (mo2.deductions?.length ?? 0) > 0 ? 2 : 0, !mo2.tenantSilent));
  on(addDays(lastDay, 2), hhmm(11, 19), `deposit proposal ${p.key}`, async () => {
    const deductions = (mo2.deductions ?? []).map((d) => ({ category: d.category, label: d.label, amountPaise: H(d.rupees), note: d.note ?? "" }));
    await POST(run.owner, `/leases/${run.id}/deposit/propose`, { deductions });
  });
  if (mo2.dispute) {
    const d = mo2.dispute;
    on(addDays(lastDay, 4), hhmm(9, 21), `deposit dispute ${p.key}`, async () => {
      const s = await prisma.depositSettlement.findUniqueOrThrow({ where: { leaseId: run.id } });
      const disp = await POST(run.tenant, "/disputes", { kind: "DEPOSIT_DEDUCTION", subjectId: s.id, statement: d.note });
      later(30, `dispute reply ${p.key}`, () => POST(run.owner, `/disputes/${disp.id}/events`, { body: "The walls needed a full repaint and the inspection photos show the damage. The deduction is the painter's quote." }));
      later(50, `assign dispute ${p.key}`, () => POST(A(d.admin), `/admin/disputes/${disp.id}/assign`, { adminId: A(d.admin).id }));
      later(70, `admin note ${p.key}`, () => POST(A(d.admin), `/admin/disputes/${disp.id}/events`, { body: "Thanks both. I've compared the move-in and move-out checklists and photos and will decide this week." }));
      later(24 * 6, `resolve dispute ${p.key}`, async () => {
        await POST(A(d.admin), `/admin/disputes/${disp.id}/resolve`, {
          outcome: d.outcome, amountPaise: d.keepRupees != null ? H(d.keepRupees) : undefined,
          note: d.outcome === "SPLIT" ? "Some repainting was due to normal wear after a year; the owner keeps part of the amount." : "Decided on the inspection photos and the quotes.",
        });
        if (mo2.refundAfter !== null) later(24 * 3, `deposit refunded ${p.key}`, () => POST(run.owner, `/leases/${run.id}/deposit/refunded`, { method: "BANK_TRANSFER", reference: `NEFT${int(100000, 999999)}` }));
      });
    });
  } else if (!mo2.tenantSilent) {
    const acceptAfter = mo2.acceptAfter ?? int(1, 3);
    on(addDays(lastDay, 2 + acceptAfter), hhmm(9, 22), `deposit accepted ${p.key}`, () => POST(run.tenant, `/leases/${run.id}/deposit/accept`));
    if (mo2.refundAfter !== null) {
      const refundAfter = mo2.refundAfter ?? int(2, 6);
      on(addDays(lastDay, 2 + acceptAfter + refundAfter), hhmm(10, 18), `deposit refunded ${p.key}`, () =>
        POST(run.owner, `/leases/${run.id}/deposit/refunded`, { method: pick(["UPI", "BANK_TRANSFER"]), reference: `${int(100000000000, 999999999999)}` }));
    }
  }
  const rv = p.reviews;
  if (rv?.owner) {
    const o = rv.owner;
    on(addDays(lastDay, o.afterDays), hhmm(9, 22), `owner rates ${p.key}`, () => POST(run.owner, "/reviews", { kind: "TENANCY", leaseId: run.id, rating: o.rating, answers: o.answers, comment: o.comment }));
  }
  if (rv?.tenant) {
    const t = rv.tenant;
    on(addDays(lastDay, t.afterDays), hhmm(9, 22), `tenant rates ${p.key}`, () =>
      POST(run.tenant, "/reviews", { kind: "TENANCY", leaseId: run.id, rating: t.rating, answers: t.answers, comment: t.comment, homeRating: t.home, homeAnswers: t.homeAnswers }));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------------------------------------------
async function chat(run: { owner: User; tenant: User }, lines: [("owner" | "tenant"), string][]) {
  const c = await POST(run.tenant, "/conversations", { userId: run.owner.id });
  for (const [who, body] of lines) {
    setNow(new Date(Date.now() + int(3, 90) * 60_000));
    await POST(who === "owner" ? run.owner : run.tenant, `/conversations/${c.id}/messages`, { body });
    await POST(who === "owner" ? run.owner : run.tenant, `/conversations/${c.id}/read`).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Rent: each tenant pays in their own way, each owner confirms at their own pace
// ---------------------------------------------------------------------------------------------------------------
interface PayPlan {
  day: Date;
  parts: number[];
  done: number;
  busy: boolean;
  rejectFirst: boolean;
}
const payPlans = new Map<string, PayPlan | null>();
const confirmPlans = new Set<string>();
/** Scripted: the owner rejects the first proof for these invoice periods (lease key + yyyy-mm). */
const REJECT_FIRST = new Set<string>();

function delayFor(profile: Profile, run: LeaseRun, periodStart: Date): number | null {
  switch (profile) {
    case "punctual":
      return int(-4, 0);
    case "good":
      return chance(0.1) ? int(3, 8) : int(-2, 1);
    case "late":
      return chance(0.3) ? int(-1, 1) : int(2, 14);
    case "slipping":
      if (run.plan.slipFrom && periodStart >= run.plan.slipFrom) return int(6, 18);
      return chance(0.1) ? int(3, 6) : int(-2, 0);
    case "stops":
      if (run.plan.stopFrom && periodStart >= run.plan.stopFrom) return null;
      return chance(0.2) ? int(2, 7) : int(-1, 1);
  }
}

async function dailyRent(day: Date) {
  const open = await prisma.rentInvoice.findMany({
    where: { status: { in: ["ISSUED", "PARTLY_PAID"] }, lease: { status: { in: ["ACTIVE", "NOTICE", "ENDED"] } } },
    include: { lease: { select: { id: true, tenant: { select: { isActive: true } } } }, payments: { where: { status: { in: ["CREATED", "PENDING_CONFIRMATION"] } } } },
    orderBy: { dueDate: "asc" },
  });
  for (const inv of open) {
    const run = runById.get(inv.leaseId);
    if (!run || !inv.lease.tenant.isActive || inv.payments.length) continue;
    if (!payPlans.has(inv.id)) {
      const issued = istToday(inv.issuedAt);
      let plan: PayPlan | null = null;
      if (inv.kind === "DEPOSIT" || inv.backdated) plan = { day: addDays(issued, int(0, 1)), parts: [1], done: 0, busy: false, rejectFirst: false };
      else {
        const d = delayFor(run.profile, run, inv.periodStart);
        if (d != null) {
          const payDay = addDays(inv.dueDate, d);
          const split = (run.profile === "late" && chance(0.25)) || (run.profile === "slipping" && run.plan.slipFrom && inv.periodStart >= run.plan.slipFrom && chance(0.6));
          plan = { day: payDay < issued ? issued : payDay, parts: split ? [0.5, 1] : [1], done: 0, busy: false, rejectFirst: REJECT_FIRST.has(`${run.plan.key}:${ymd(inv.periodStart).slice(0, 7)}`) };
        }
      }
      payPlans.set(inv.id, plan);
    }
    const plan = payPlans.get(inv.id);
    if (!plan || plan.busy || plan.day > day) continue;
    plan.busy = true;
    on(day, hhmm(8, 22), `pay ${run.plan.key} #${inv.seq}`, () => payInvoice(run, inv.id, plan));
  }
  // Owners confirm what tenants reported, at their own pace.
  const pending = await prisma.payment.findMany({ where: { status: "PENDING_CONFIRMATION" }, include: { lease: { select: { ownerId: true } } } });
  for (const pay of pending) {
    if (confirmPlans.has(pay.id)) continue;
    const run = runById.get(pay.leaseId);
    if (!run) continue;
    confirmPlans.add(pay.id);
    const style = OWNER_STYLE[run.owner.key]!;
    const plan = payPlans.get(pay.invoiceId);
    const reject = !!plan?.rejectFirst;
    if (plan) plan.rejectFirst = false;
    const when = addDays(day, int(...style.confirmDays));
    on(when, hhmm(9, 21), `${reject ? "reject" : "confirm"} payment ${run.plan.key}`, async () => {
      if (reject) {
        await POST(run.owner, `/payments/${pay.id}/reject`, { reason: "The amount on the screenshot doesn't match what reached my account. Please check and send it again." });
        if (plan) {
          plan.busy = false;
          plan.day = addDays(when, 1);
        }
      } else await POST(run.owner, `/payments/${pay.id}/confirm`);
    });
  }
}

async function payInvoice(run: LeaseRun, invoiceId: string, plan: PayPlan) {
  const inv = await prisma.rentInvoice.findUniqueOrThrow({ where: { id: invoiceId } });
  if (inv.status !== "ISSUED" && inv.status !== "PARTLY_PAID") return;
  const outstanding = inv.totalPaise - inv.paidPaise;
  // Past the plan (a late fee landed after the last part, or a proof was rejected): pay whatever is left.
  const share = plan.parts[plan.done] ?? 1;
  const amount = share >= 1 ? outstanding : Math.round((inv.totalPaise * share) / 100) * 100;
  const payout = await prisma.payoutAccount.findUnique({ where: { userId: run.owner.id } });
  const online = run.online && new Date() < ONLINE_UNTIL && payout?.status === "ACTIVE" && share >= 1;
  if (online) {
    await POST(run.tenant, `/invoices/${invoiceId}/checkout`);
    const p = await prisma.payment.findFirstOrThrow({ where: { invoiceId, status: "CREATED" }, orderBy: { createdAt: "desc" } });
    if (chance(0.06)) {
      await POST(run.tenant, `/payments/${p.id}/mock-complete`, { outcome: "failure", method: "CARD" });
      plan.busy = false;
      plan.day = addDays(istToday(), 1);
      return;
    }
    await POST(run.tenant, `/payments/${p.id}/mock-complete`, { outcome: "success", method: pick(["UPI", "UPI", "CARD", "NETBANKING"]) });
    later(int(20, 30), `settle ${p.id}`, async () => {
      const fresh = await prisma.payment.findUniqueOrThrow({ where: { id: p.id } });
      if (fresh.status === "CAPTURED") await settle(fresh, `trf_${p.id.slice(-12)}`, 0, new Date());
    });
    plan.done = plan.parts.length;
    return;
  }
  const method = chance(0.08) ? "CASH" : chance(0.1) ? "BANK_TRANSFER" : "UPI";
  let proofKey: string | undefined;
  if (method !== "CASH") {
    const img = receiptImage(int(0, 3));
    const r = await POST(run.tenant, `/invoices/${invoiceId}/proof-upload-url`, { contentType: "image/png", sizeBytes: img.length });
    await upload(r.key, img, "image/png");
    proofKey = r.key;
  }
  await POST(run.tenant, `/invoices/${invoiceId}/offline`, {
    amountPaise: amount, method, paidOn: ymd(istToday()), proofKey,
    reference: method === "UPI" ? String(int(100000000000, 999999999999)) : method === "BANK_TRANSFER" ? `IMPS${int(10000000, 99999999)}` : undefined,
  });
  plan.done++;
  if (plan.done < plan.parts.length) {
    plan.day = addDays(istToday(), int(4, 9));
  }
  plan.busy = false;
}

// ---------------------------------------------------------------------------------------------------------------
// Repairs: tickets on live leases, handled in each owner's style
// ---------------------------------------------------------------------------------------------------------------
const TICKETS = [
  { category: "PLUMBING", urgency: "NORMAL", title: "Kitchen tap leaking", description: "The tap under the kitchen sink drips all day and the cabinet base is getting wet." },
  { category: "PLUMBING", urgency: "HIGH", title: "Bathroom drain blocked", description: "Water collects in the shower area and drains very slowly." },
  { category: "APPLIANCE", urgency: "HIGH", title: "Geyser not heating", description: "No hot water since last night. The geyser light comes on but the water stays cold." },
  { category: "ELECTRICAL", urgency: "URGENT", title: "Power socket sparking", description: "The socket near the study table sparked when I plugged in the laptop charger. I've switched it off at the board." },
  { category: "ELECTRICAL", urgency: "LOW", title: "Bedroom fan wobbles", description: "The fan in the second bedroom shakes at high speed." },
  { category: "CARPENTRY", urgency: "NORMAL", title: "Wardrobe door hinge broken", description: "One wardrobe door has come off its top hinge." },
  { category: "PEST", urgency: "NORMAL", title: "Cockroaches in the kitchen", description: "Seeing cockroaches every night near the sink. Could we get pest control done?" },
  { category: "PAINTING", urgency: "LOW", title: "Damp patch on bedroom wall", description: "A damp patch has appeared near the window after the rains and the paint is peeling." },
  { category: "APPLIANCE", urgency: "NORMAL", title: "Washing machine not draining", description: "The washing machine stops mid-cycle with water still inside." },
  { category: "SECURITY", urgency: "HIGH", title: "Main door lock jammed", description: "The key turns only halfway in the main door lock. Worried it will fail completely." },
  { category: "OTHER", urgency: "LOW", title: "Balcony light not working", description: "The balcony light stopped working; changing the bulb didn't help." },
] as const;
const nextTicket = new Map<string, Date>();
const vendorsOf = new Map<string, string[]>();

async function dailyTickets(day: Date) {
  const live = await prisma.lease.findMany({ where: { status: { in: ["ACTIVE", "NOTICE"] }, startDate: { lte: day } }, select: { id: true, moveOutDate: true } });
  for (const l of live) {
    const run = runById.get(l.id);
    if (!run) continue;
    if (l.moveOutDate && l.moveOutDate <= addDays(day, 10)) continue;
    const key = run.plan.key;
    if (!nextTicket.has(key)) nextTicket.set(key, addDays(day, int(15, 60)));
    if (nextTicket.get(key)! > day) continue;
    nextTicket.set(key, addDays(day, int(35, 100)));
    const tpl = pick(TICKETS);
    on(day, hhmm(7, 22), `ticket ${key}: ${tpl.title}`, () => raiseTicket(run, tpl));
  }
}

async function raiseTicket(run: LeaseRun, tpl: (typeof TICKETS)[number]) {
  const t = await POST(run.tenant, "/tickets", { leaseId: run.id, category: tpl.category, urgency: tpl.urgency, title: tpl.title, description: tpl.description });
  if (chance(0.45)) {
    const img = problemPhoto(int(0, 20));
    const r = await POST(run.tenant, `/tickets/${t.id}/photos/upload-url`, { contentType: "image/png", sizeBytes: img.length });
    const photo = await prisma.ticketPhoto.findUniqueOrThrow({ where: { id: r.photoId } });
    await upload(photo.storageKey, img, "image/png");
    await POST(run.tenant, `/tickets/${t.id}/photos/${r.photoId}/confirm`);
  }
  const style = OWNER_STYLE[run.owner.key]!;
  if (chance(0.05)) {
    later(int(1, 3), `cancel ticket ${t.id}`, () => POST(run.tenant, `/tickets/${t.id}/cancel`, { reason: "Sorted it myself, it was just a loose fitting." }));
    return;
  }
  if (chance(style.ignoreTicket)) {
    later(int(60, 90), `nudge ${t.id}`, () => POST(run.tenant, `/tickets/${t.id}/comments`, { body: "Any update on this? It's been a few days." }));
    return; // left open: shows up as breached on the board
  }
  const ack = int(...style.ackHours) * (tpl.urgency === "URGENT" ? 0.3 : 1);
  if (ack > 48) later(40, `nudge ${t.id}`, () => POST(run.tenant, `/tickets/${t.id}/comments`, { body: "Hi, could someone take a look at this please?" }));
  later(ack, `ack ticket ${t.id}`, async () => {
    await POST(run.owner, `/tickets/${t.id}/acknowledge`);
    const vendors = vendorsOf.get(run.owner.key) ?? [];
    const fixIn = int(...style.fixDays) * 24;
    if (vendors.length && chance(0.6)) {
      await POST(run.owner, `/tickets/${t.id}/schedule`, { vendorId: pick(vendors), scheduledAt: new Date(Date.now() + Math.max(6, fixIn - 4) * 3_600_000).toISOString() });
      await POST(run.owner, `/tickets/${t.id}/comments`, { body: "I've booked someone to come and fix it. They'll call you before coming." });
    }
    later(fixIn, `fixed ${t.id}`, async () => {
      await POST(run.owner, `/tickets/${t.id}/fixed`, { note: pick(["Replaced the part.", "Fixed and tested.", "Done, let me know if it happens again.", ""]) });
      const r = rand();
      if (r < 0.1) {
        later(int(10, 40), `reopen ${t.id}`, async () => {
          await POST(run.tenant, `/tickets/${t.id}/reopen`, { reason: "It's started again after two days." });
          later(int(20, 60), `refix ${t.id}`, async () => {
            await POST(run.owner, `/tickets/${t.id}/fixed`, { note: "Replaced the whole unit this time." });
            later(int(10, 30), `confirm ${t.id}`, () => POST(run.tenant, `/tickets/${t.id}/confirm`));
          });
        });
      } else if (r < 0.8) {
        later(int(4, 40), `confirm ${t.id}`, async () => {
          await POST(run.tenant, `/tickets/${t.id}/confirm`);
          if (chance(0.4))
            later(int(2, 48), `rate ticket ${t.id}`, () => POST(run.tenant, "/reviews", { kind: "TICKET", leaseId: run.id, ticketId: t.id, rating: run.owner.key === "anil" ? int(1, 3) : int(4, 5), answers: { quality: int(3, 5), speed: run.owner.key === "anil" ? int(1, 2) : int(4, 5) } }));
          if (chance(0.25))
            later(int(2, 48), `owner rates ticket ${t.id}`, () => POST(run.owner, "/reviews", { kind: "TICKET", leaseId: run.id, ticketId: t.id, rating: int(4, 5), answers: { cooperation: int(4, 5) } }));
        });
      } // else: tenant never confirms; the daily job auto-confirms after a week
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Owner costs and utility bills, month by month
// ---------------------------------------------------------------------------------------------------------------
async function monthlyOwnerCosts(day: Date) {
  const d = day.getUTCDate();
  const m = day.getUTCMonth();
  for (const h of HOMES) {
    if (!h.id || h.sale) continue;
    const owner = P(h.owner);
    const add = (category: string, rupees: number, note: string) =>
      on(day, hhmm(10, 20), `expense ${h.key} ${category}`, () => POST(owner, "/owner-expenses", { propertyId: h.id, category, amountPaise: H(rupees), spentOn: ymd(day), note }));
    if (d === 7 && h.type === "APARTMENT" && h.maint === 0) add("SOCIETY_FEES", int(25, 45) * 100, "Monthly society maintenance");
    if (d === 10 && m % 3 === 0 && h.type === "APARTMENT" && h.maint > 0) add("SOCIETY_FEES", int(60, 90) * 100, "Quarterly sinking fund");
    if (d === 20 && m === 4) add("PROPERTY_TAX", int(60, 180) * 100, `Property tax ${day.getUTCFullYear()}-${String((day.getUTCFullYear() + 1) % 100).padStart(2, "0")}`);
    if (d === 12 && m === 7 && h.type !== "PG_ROOM") add("INSURANCE", int(30, 70) * 100, "Home insurance renewal");
    if (d === 15 && h.owner === "fatima" && h.key === "powai") add("LOAN_INTEREST", 38_500, "Home loan interest");
    if (d === 18 && chance(0.06)) add("REPAIRS", int(15, 120) * 100, pick(["Repainted the grill", "Replaced the water tank float valve", "Deep cleaning between tenants", "New curtains rods"]));
  }
  // Utility bills the owners pass on with the next rent invoice.
  if (d === 24)
    for (const run of runs.values()) {
      if (!run.plan.utilities) continue;
      const l = await prisma.lease.findUnique({ where: { id: run.id }, select: { status: true, startDate: true } });
      if (!l || !["ACTIVE", "NOTICE"].includes(l.status) || l.startDate > day) continue;
      if (run.plan.utilities === "WATER" && m % 2) continue;
      on(day, hhmm(10, 20), `utility ${run.plan.key}`, () =>
        POST(run.owner, "/utility-charges", {
          leaseId: run.id, kind: run.plan.utilities, note: run.plan.utilities === "ELECTRICITY" ? `BEST bill, ${day.toLocaleDateString("en-IN", { month: "short", timeZone: "UTC" })}` : "Tanker water share",
          amountPaise: H(run.plan.utilities === "ELECTRICITY" ? int(9, 28) * 100 + (m >= 2 && m <= 5 ? 900 : 0) : int(4, 8) * 100),
        }));
    }
}

// ---------------------------------------------------------------------------------------------------------------
// KYC: uploads and the admin review queue
// ---------------------------------------------------------------------------------------------------------------
type KycType = "ID_AADHAAR" | "ID_PAN" | "ID_PASSPORT" | "INCOME_PROOF" | "EMPLOYER_LETTER" | "OWNERSHIP_PROOF";
function kyc(day: Date, who: string, type: KycType, fields: Record<string, unknown>, decision?: { afterHours: number; admin: string; approve: boolean; reason?: string; expiresInDays?: number; legalName?: string }) {
  on(day, hhmm(9, 22), `kyc ${who} ${type}`, async () => {
    const u = P(who);
    const buf = await kycPdf(type.replace(/_/g, " "), [`Name: ${u.name}`, ...Object.entries(fields).filter(([k]) => k !== "propertyKey").map(([k, v]) => `${k}: ${String(v)}`)]);
    const r = await POST(u, "/kyc/documents/upload-url", { type, contentType: "application/pdf", sizeBytes: buf.length });
    await upload(r.key, buf, "application/pdf");
    const { propertyKey, ...rest } = fields as { propertyKey?: string };
    const d = await POST(u, "/kyc/documents", { type, key: r.key, ...rest, ...(propertyKey ? { propertyId: home(propertyKey).id } : {}) });
    if (decision)
      later(decision.afterHours, `kyc decide ${who} ${type}`, () =>
        POST(A(decision.admin), `/admin/kyc/documents/${d.id}/decide`, decision.approve
          ? { decision: "APPROVE", legalName: decision.legalName ?? u.name, ...(decision.expiresInDays ? { expiresAt: ymd(addDays(istToday(), decision.expiresInDays)) } : {}) }
          : { decision: "REJECT", reason: decision.reason ?? "The photo is too blurry to read. Please upload a clearer scan." }));
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The story
// ---------------------------------------------------------------------------------------------------------------
function planStory() {
  // --- The team: Meera (first super admin) adds the others; each picks their own password at first sign-in.
  on(START, "09:30", "admins", async () => {
    const m = ADMINS[0];
    const a = await prisma.admin.create({ data: { email: m.email, name: m.name, role: m.role, passwordHash: await bcrypt.hash(PASSWORD, 12) } });
    staff.set(m.key, { key: m.key, id: a.id, name: m.name, email: m.email, role: m.role });
    await prisma.platformSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
    for (const x of ADMINS.slice(1)) {
      const created = await POST(A("meera"), "/admin/team", { name: x.name, email: x.email, role: x.role, password: ADMIN_TEMP_PASSWORD, currentPassword: PASSWORD });
      staff.set(x.key, { key: x.key, id: created.id, name: x.name, email: x.email, role: x.role });
      later(int(3, 30), `first sign-in ${x.key}`, async () => {
        await request(app).post("/admin/auth/login").set("x-homeledger-app", "admin").send({ email: x.email, password: ADMIN_TEMP_PASSWORD });
        await api(A(x.key), "post", "/admin/auth/password", { currentPassword: ADMIN_TEMP_PASSWORD, newPassword: `${x.key}-HomeLedger-2025` });
      });
    }
  });
  // Staff sign in now and then (last sign-in times, sessions in the team list).
  for (let k = 24; k >= 0; k -= 2)
    for (const x of ADMINS) on(mo(k, int(2, 26)), hhmm(9, 11), `admin login ${x.key}`, () => request(app).post("/admin/auth/login").set("x-homeledger-app", "admin").send({ email: x.email, password: x.key === "meera" ? PASSWORD : `${x.key}-HomeLedger-2025` }));

  // --- Owners join, add homes, vendors, UPI IDs.
  const VENDORS: Record<string, [string, string, string][]> = {
    ravi: [["Ravi Plumbing Works", "Plumber", "9845012345"], ["Sunil Electricals", "Electrician", "9886054321"], ["CleanNest Services", "Cleaning", "8050011223"]],
    suresh: [["Murugan Plumbing", "Plumber", "9841055667"], ["Chennai Pest Care", "Pest control", "9840066778"]],
    anil: [["Shinde Electricals", "Electrician", "9822077889"]],
    fatima: [["Mumbai Fix-It", "Handyman", "9820088990"], ["Cool Breeze AC Service", "AC repair", "9821099001"], ["Joseph Carpentry", "Carpenter", "9819011223"]],
    kavya: [["Sai Home Services", "Handyman", "9866022334"], ["HydClean", "Cleaning", "9866033445"]],
  };
  for (const o of OWNERS) {
    on(o.joined, "11:00", `owner joins ${o.key}`, async () => {
      const u = await register(o.key, o.name, o.email, o.phone, "OWNER");
      await PUT(u, "/payout-account/upi", { upiId: o.upi });
      for (const [name, trade, phone] of VENDORS[o.key] ?? []) {
        const v = await POST(u, "/vendors", { name, trade, phone, notes: trade === "Plumber" ? "Comes the same day for leaks" : "" });
        vendorsOf.set(o.key, [...(vendorsOf.get(o.key) ?? []), v.id]);
      }
    });
    for (const h of HOMES.filter((x) => x.owner === o.key)) on(addDays(o.joined, 1), hhmm(10, 20), `home ${h.key}`, () => createHome(h));
  }

  // --- Tenants join.
  for (const t of TENANTS) on(t.joined, hhmm(8, 23), `tenant joins ${t.key}`, () => register(t.key, t.name, t.email, t.phone, "TENANT"));
  // People sign in now and then.
  for (let k = 24; k >= 0; k--)
    on(mo(k, 15), "08:00", "monthly sign-ins", async () => {
      for (const u of people.values()) if (chance(0.5)) await login(u);
    });

  // --- Ravi turns on online rent (finance admin links the Razorpay account); used until online rent was switched off.
  on(addDays(OWNERS[0].joined, 3), "15:00", "ravi payout account", () => PUT(P("ravi"), "/payout-account", { beneficiaryName: "Ravi Sharma", accountNumber: "50100234564821", confirmAccountNumber: "50100234564821", ifsc: "HDFC0000240" }));
  on(addDays(OWNERS[0].joined, 5), "12:00", "activate ravi payout", async () => {
    const acc = await prisma.payoutAccount.findUniqueOrThrow({ where: { userId: P("ravi").id } });
    await POST(A("kabir"), `/admin/payments/payout-accounts/${acc.id}`, { action: "activate", linkedAccountId: "acc_RaviSharma0001" });
  });
  on(mo(19, 3), "12:00", "kavya payout account", () => PUT(P("kavya"), "/payout-account", { beneficiaryName: "Kavya Reddy", accountNumber: "30211876509", confirmAccountNumber: "30211876509", ifsc: "SBIN0020112" }));

  // --- Sale listings (Kavya): the plot sells, the villa stays on the market.
  on(mo(19, 20), "10:00", "list jubilee plot", () => listHome(home("jubilee"), { availableFrom: mo(19, 20) }));
  on(mo(18, 2), "10:00", "list gachibowli villa", () => listHome(home("gachibowli"), { availableFrom: mo(17, 1) }));
  on(mo(3, 14), "17:00", "plot sold", () => POST(P("kavya"), `/listings/${home("jubilee").listingId}/status`, { status: "SOLD" }));
  on(mo(16, 4), "20:00", "report villa price", () => POST(P("rohit"), `/listings/${home("gachibowli").listingId}/report`, { reason: "WRONG_PRICE", details: "The agent quoted ₹3.6 crore on the phone, not the listed price." }));
  on(mo(16, 6), "11:00", "dismiss villa report", () => POST(A("arjun"), `/admin/listings/${home("gachibowli").listingId}/reports/dismiss`, { note: "Price on the listing is the owner's asking price; negotiation is allowed." }));

  // ============================ Ravi ============================
  scheduleLease({
    key: "L1-asha-indiranagar", home: "indiranagar", tenant: "asha", start: mo(24, 5), months: 11, profile: "punctual", online: true, rivals: ["aditya"], leadDays: 17,
    moveOut: { deductions: [{ category: "CLEANING", label: "Deep cleaning", rupees: 3_000 }] },
    reviews: {
      owner: { rating: 5, answers: { payments: 5, care: 5, conduct: 5 }, comment: "Paid on time every month and left the flat spotless. Would happily rent to Asha again.", afterDays: 4 },
      tenant: { rating: 5, answers: { maintenance: 5, honesty: 5, deposit: 5 }, home: 5, homeAnswers: { condition: 5, utilities: 4, area: 5 }, comment: "Exactly as listed, and repairs were sorted within a day or two. Deposit back in a week.", afterDays: 6 },
    },
  });
  scheduleLease({
    key: "L2-priya-indiranagar", home: "indiranagar", tenant: "priya", start: mo(12, 1), months: 11, profile: "good", online: true, rivals: ["sneha", "karthik"], leadDays: 26,
    renew: { months: 11, rentBump: 0.05 },
  });
  scheduleLease({
    key: "L3-rahul-whitefield", home: "whitefield", tenant: "rahul", start: mo(22, 1), months: 11, profile: "late", online: true, rivals: ["neha"], leadDays: 30,
    lateFee: { perDay: 200, cap: { type: "FIXED", paise: H(2_000) } },
    moveOut: {
      deductions: [{ category: "PAINTING", label: "Repaint two bedrooms", rupees: 15_000, note: "Crayon and nail marks on all walls" }, { category: "DAMAGE", label: "Broken kitchen cabinet door", rupees: 8_000 }],
      dispute: { note: "The walls only have normal wear after a year with kids. The cabinet door was already loose when we moved in, as the move-in checklist shows.", outcome: "SPLIT", keepRupees: 12_000, admin: "kabir" },
    },
    reviews: {
      owner: { rating: 2, answers: { payments: 1, care: 3, conduct: 3 }, comment: "Rent was late almost every month and I had to chase each time. The house needed repainting after.", afterDays: 5 },
      tenant: { rating: 3, answers: { maintenance: 4, honesty: 4, deposit: 2 }, home: 4, homeAnswers: { condition: 4, utilities: 3, area: 5 }, comment: "Good house and fast repairs, but the deposit deductions felt high.", afterDays: 9 },
    },
  });
  scheduleLease({
    key: "L4-sneha-whitefield", home: "whitefield", tenant: "sneha", start: mo(10, 1), months: 11, profile: "punctual", rivals: ["karthik", "kavyaT"], leadDays: 26,
    lateFee: { perDay: 200, cap: { type: "FIXED", paise: H(2_000) } },
    notice: { by: "tenant", on: daysAgo(12), moveOut: addDays(addMonthsKeepDay(mo(10, 1), 11), -1), reason: "Moving to Pune for a new job." },
  });
  scheduleLease({
    key: "L5-vikram-hsr", home: "hsr", tenant: "vikram", start: mo(19, 1), months: 11, profile: "good", online: true, rivals: ["imran"], leadDays: 35,
    reviews: { tenant: { rating: 4, answers: { maintenance: 4, honesty: 4, deposit: 5 }, home: 4, homeAnswers: { condition: 4, utilities: 4, area: 5 }, comment: "Compact and well furnished. Ravi replies quickly.", afterDays: 3 } },
  });
  scheduleLease({ key: "L6-manoj-hsr", home: "hsr", tenant: "manoj", start: mo(5, 15), months: 11, profile: "good", rivals: ["karthik"], leadDays: 60 });
  // Koramangala room: listed, a few enquiries, paused.
  on(mo(6, 2), "10:00", "list koramangala", () => listHome(home("koramangala"), { availableFrom: mo(5, 1) }));
  on(mo(6, 5), "21:00", "enquiry koramangala", () => POST(P("karthik"), `/listings/${home("koramangala").listingId}/enquiries`, { message: "Is the room still available? I'm a student at Christ University.", moveInDate: ymd(mo(5, 1)) }));
  on(mo(2, 10), "10:00", "pause koramangala", () => POST(P("ravi"), `/listings/${home("koramangala").listingId}/status`, { status: "PAUSED" }));
  on(mo(1, 3), "19:00", "report koramangala", () => POST(P("meghna"), `/listings/${home("koramangala").listingId}/report`, { reason: "OFF_PLATFORM_PAYMENT", details: "The manager asked for a cash advance before the visit." }).catch(() => undefined));
  // Whitefield relisted while Sneha is on notice.
  on(daysAgo(10), "10:00", "relist whitefield", () => listHome(home("whitefield"), { availableFrom: addMonthsKeepDay(mo(10, 1), 11), minScore: 700, rent: 57_000 }));
  on(daysAgo(7), "20:30", "kavya enquiry whitefield", () => POST(P("kavyaT"), `/listings/${home("whitefield").listingId}/enquiries`, { message: "Looking for a family home near my office in Whitefield from next month.", moveInDate: ymd(mo(-1, 5)), shareScore: true, offerKind: "GUARANTOR", offerNote: "Little rental history on HomeLedger yet. My father can stand guarantor." }));
  on(daysAgo(5), "18:00", "aditya enquiry whitefield", () => POST(P("aditya"), `/listings/${home("whitefield").listingId}/enquiries`, { message: "Relocating to Bengaluru with family. Can we visit on Sunday?", moveInDate: ymd(mo(-1, 1)), shareScore: true }));
  on(daysAgo(2), "12:00", "ravi replies aditya", async () => {
    const e = await prisma.enquiry.findFirst({ where: { listingId: home("whitefield").listingId!, fromUserId: P("aditya").id } });
    if (e) await PATCH(P("ravi"), `/enquiries/${e.id}`, { status: "SHORTLISTED" });
  });
  // Ravi lets tenants use a bit more repair credit on the house.
  on(mo(9, 12), "16:00", "whitefield cap", () => PUT(P("ravi"), `/properties/${home("whitefield").id}/repair-credit-cap`, { repairCreditCapBps: 4000 }));
  // Online rent refund: Asha's card was charged twice by the bank; finance refunds the online payment, she pays again by UPI.
  on(mo(16, 9), "15:00", "refund asha", async () => {
    const run = runs.get("L1-asha-indiranagar");
    if (!run) return;
    const p = await prisma.payment.findFirst({ where: { leaseId: run.id, status: "CAPTURED", invoice: { kind: "RENT" } }, orderBy: { createdAt: "desc" } });
    if (p) await POST(A("kabir"), `/admin/payments/${p.id}/refund`, { reason: "Bank debited the tenant twice; refunding this payment, the tenant pays again by UPI." });
  });

  // ============================ Suresh ============================
  // Deepa is offered Adyar first but declines (she takes Anil's studio in Pune).
  on(mo(25, 24), "10:00", "list adyar", () => listHome(home("adyar"), { availableFrom: mo(24, 15) }));
  on(mo(25, 26), "21:00", "deepa enquiry adyar", () => POST(P("deepa"), `/listings/${home("adyar").listingId}/enquiries`, { message: "Is it close to the IIT gate? I might be moving for work.", moveInDate: ymd(mo(24, 15)) }));
  on(mo(25, 28), "11:00", "lease to deepa", async () => {
    const l = await POST(P("suresh"), "/leases", { listingId: home("adyar").listingId, tenantEmail: P("deepa").email, ...leaseTerms({ key: "x", home: "adyar", tenant: "deepa", start: mo(24, 15), months: 11, profile: "good" }, mo(24, 15), 11, home("adyar").rent) });
    await POST(P("suresh"), `/leases/${l.id}/send`);
    on(mo(24, 2), "19:00", "deepa declines", () => POST(P("deepa"), `/leases/${l.id}/decline`));
  });
  scheduleLease({
    key: "L14-aditya-adyar", home: "adyar", tenant: "aditya", start: mo(24, 15), months: 11, profile: "good", relist: false, leadDays: 12,
    reviews: {
      owner: { rating: 4, answers: { payments: 4, care: 4, conduct: 5 }, comment: "Good tenant, polite and kept the flat clean.", afterDays: 2 },
      tenant: { rating: 4, answers: { maintenance: 3, honesty: 5, deposit: 5 }, home: 4, homeAnswers: { condition: 4, utilities: 3, area: 5 }, comment: "Lovely area. Repairs took a few days but were done properly.", afterDays: 8 },
    },
  });
  scheduleLease({
    key: "L15-meghna-adyar", home: "adyar", tenant: "meghna", start: mo(12, 1), months: 11, profile: "good", rivals: ["tanvi"], leadDays: 16,
    moveOut: { refundAfter: null },
    reviews: {
      owner: { rating: 5, answers: { payments: 5, care: 5, conduct: 5 }, comment: "Excellent tenant. Always on time and very easy to deal with.", afterDays: 3 },
      tenant: { rating: 4, answers: { maintenance: 4, honesty: 4, deposit: 4 }, home: 4, homeAnswers: { condition: 4, utilities: 4, area: 5 }, comment: "Nice flat near the beach. Suresh is fair.", afterDays: 5 },
    },
  });
  // OMR: reported for misleading photos, taken down, fixed and restored; then Sanjay's tenancy goes wrong.
  on(mo(18, 5), "10:00", "list omr", () => listHome(home("omr"), { availableFrom: mo(17, 1) }));
  on(mo(17, 8), "21:00", "report omr tanvi", () => POST(P("tanvi"), `/listings/${home("omr").listingId}/report`, { reason: "MISLEADING_PHOTOS", details: "Visited on Saturday. The photos are of the show flat, not this unit; no pool view." }));
  on(mo(17, 10), "20:00", "report omr vikram", () => POST(P("vikram"), `/listings/${home("omr").listingId}/report`, { reason: "MISLEADING_PHOTOS", details: "Same here, the flat is on the 3rd floor, not the 11th." }));
  on(mo(17, 12), "11:30", "take down omr", () => POST(A("arjun"), `/admin/listings/${home("omr").listingId}/takedown`, { reason: "MISLEADING_PHOTOS", note: "Two reports that the photos are of another unit. Please upload photos of this flat." }));
  on(mo(16, 2), "12:00", "restore omr", () => POST(A("arjun"), `/admin/listings/${home("omr").listingId}/restore`, { note: "Owner replaced the photos and corrected the description." }));
  on(mo(16, 3), "18:00", "suresh fixes omr", async () => {
    await PATCH(P("suresh"), `/listings/${home("omr").listingId}`, { description: "Gated community with a pool and clubhouse. Photos updated to show this unit (3rd floor, garden side)." });
    await POST(P("suresh"), `/listings/${home("omr").listingId}/status`, { status: "ACTIVE" });
  });
  scheduleLease({
    key: "L16-sanjay-omr", home: "omr", tenant: "sanjay", start: mo(14, 1), months: 11, profile: "stops", stopFrom: mo(7, 1), relist: false, leadDays: 20,
    lateFee: { perDay: 300, cap: { type: "PERCENT_OF_RENT", bps: 1500 } },
    notice: { by: "owner", on: mo(7, 12), moveOut: mo(6, 15), reason: "Rent unpaid for June and July despite reminders." },
    moveOut: { deductions: [{ category: "UNPAID_RENT", label: "Unpaid rent, June to move-out", rupees: 60_000 }, { category: "DAMAGE", label: "Broken bathroom fittings", rupees: 6_500 }], tenantSilent: true, refundAfter: null },
    reviews: { owner: { rating: 1, answers: { payments: 1, care: 2, conduct: 1 }, comment: "Stopped paying rent after seven months and stopped answering calls.", afterDays: 6 } },
  });
  on(mo(6, 20), "15:00", "disable sanjay", () => POST(A("arjun"), `/admin/users/${P("sanjay").id}/active`, { isActive: false, reason: "FRAUD", note: "Forged salary slips found on two rental applications; unpaid rent on OMR." }));
  on(mo(6, 21), "11:00", "serious event sanjay", () => POST(A("meera"), `/admin/scores/users/${P("sanjay").id}/serious-events`, { kind: "UNPAID_COURT_DUES", severity: 0.2, occurredOn: ymd(mo(6, 18)), reason: "Small causes court order for unpaid rent on the OMR flat, not yet paid." }));
  on(mo(3, 1), "10:00", "relist omr", () => listHome(home("omr"), { availableFrom: mo(2, 1), rent: 40_000 }));
  on(daysAgo(9), "11:00", "invite for omr", () => POST(P("suresh"), "/invites", { listingId: home("omr").listingId, name: "Nikhil Rao", email: "nikhil.rao@example.com", ...leaseTerms({ key: "x", home: "omr", tenant: "x", start: mo(-1, 1), months: 11, profile: "good" }, mo(-1, 1), 11, 40_000) }));

  // ============================ Anil ============================
  scheduleLease({
    key: "L7-deepa-baner", home: "baner", tenant: "deepa", start: mo(23, 1), months: 11, profile: "good", rivals: ["rahul"], leadDays: 25,
    moveOut: { deductions: [{ category: "CLEANING", label: "Cleaning and pest control", rupees: 2_500 }], refundAfter: 45 },
    reviews: {
      owner: { rating: 4, answers: { payments: 4, care: 4, conduct: 4 }, comment: "Paid regularly. A few complaints, but fine overall.", afterDays: 12 },
      tenant: { rating: 1, answers: { maintenance: 1, honesty: 3, deposit: 1 }, home: 3, homeAnswers: { condition: 3, utilities: 2, area: 5 }, comment: "Worst landlord ever, a total crook. Repairs took weeks and he sat on my deposit for a month and a half.", afterDays: 14 },
    },
  });
  scheduleLease({
    key: "L8-karthik-baner", home: "baner", tenant: "karthik", start: mo(11, 1), months: 11, profile: "good", rivals: ["lakshmi"], leadDays: 28,
    moveOut: { deductions: [{ category: "CLEANING", label: "Cleaning", rupees: 1_500 }], tenantSilent: true, refundAfter: null },
    reviews: { owner: { rating: 4, answers: { payments: 4, care: 4, conduct: 5 }, comment: "Quiet and tidy tenant.", afterDays: 1 } },
  });
  scheduleLease({
    key: "L9-neha-kothrud", home: "kothrud", tenant: "neha", start: mo(21, 1), months: 11, profile: "good", rivals: ["rohit"], leadDays: 30, utilities: "WATER",
    lateFee: { perDay: 100, cap: { type: "PERCENT_OF_RENT", bps: 1000 } },
    renew: { months: 11, rentBump: 0.05, profile: "slipping" }, slipFrom: mo(3, 1),
  });
  REJECT_FIRST.add(`L9-neha-kothrud:${ymd(mo(2, 1)).slice(0, 7)}`);
  on(mo(2, 1), "10:00", "list hinjewadi draft", () => listHome(home("hinjewadi"), { availableFrom: mo(-1, 1), draft: true }));
  on(mo(1, 10), "10:00", "publish hinjewadi", () => POST(P("anil"), `/listings/${home("hinjewadi").listingId}/status`, { status: "ACTIVE" }));
  on(mo(1, 12), "19:00", "rohit enquiry hinjewadi", () => POST(P("rohit"), `/listings/${home("hinjewadi").listingId}/enquiries`, { message: "Back in Pune for work. Could I see the flat this week?", moveInDate: ymd(mo(-1, 1)), shareScore: true }));
  on(daysAgo(3), "11:00", "lease to rohit", async () => {
    const e = await prisma.enquiry.findFirst({ where: { listingId: home("hinjewadi").listingId!, fromUserId: P("rohit").id } });
    const l = await POST(P("anil"), "/leases", { listingId: home("hinjewadi").listingId, tenantEmail: P("rohit").email, enquiryId: e?.id, ...leaseTerms({ key: "x", home: "hinjewadi", tenant: "rohit", start: mo(-1, 1), months: 11, profile: "good" }, mo(-1, 1), 11, home("hinjewadi").rent) });
    await POST(P("anil"), `/leases/${l.id}/send`);
  });
  // Deepa's repair bill: Anil rejects it, she escalates, trust & safety decides for her.
  on(mo(18, 14), "19:00", "deepa repair bill", async () => {
    const run = runs.get("L7-deepa-baner")!;
    const img = receiptImage(2);
    const r = await POST(run.tenant, "/expenses/bill-upload-url", { leaseId: run.id, contentType: "image/png", sizeBytes: img.length });
    await upload(r.key, img, "image/png");
    const e = await POST(run.tenant, "/expenses", { leaseId: run.id, description: "Replaced the burnt geyser heating element", vendorName: "Pune Electric Works", paidOn: ymd(mo(18, 12)), amountPaise: H(2_400), billKey: r.key });
    on(mo(18, 19), "22:00", "anil rejects bill", () => POST(run.owner, `/expenses/${e.id}/review`, { decision: "reject", note: "I wasn't told before the repair." }));
    on(mo(18, 21), "09:00", "deepa escalates", async () => {
      const d = await POST(run.tenant, "/disputes", { kind: "REPAIR_EXPENSE", subjectId: e.id, statement: "The geyser broke on a Sunday and the owner didn't answer the ticket for three days. I had no hot water, so I got it fixed. The ticket shows when I raised it." });
      on(mo(18, 22), "11:00", "assign bill dispute", () => POST(A("arjun"), `/admin/disputes/${d.id}/assign`, { adminId: A("arjun").id }));
      on(mo(18, 24), "16:00", "resolve bill dispute", () => POST(A("arjun"), `/admin/disputes/${d.id}/resolve`, { outcome: "TENANT", note: "The ticket was open for three days without a reply; an urgent repair by the tenant is reasonable. Full credit on the next rent." }));
    });
  });
  // Anil reports Deepa's abusive review; trust & safety hides the comment. Rahul reports Ravi's review; dismissed.
  on(mo(11, 20), "21:00", "anil reports review", async () => {
    const r = await prisma.review.findFirst({ where: { raterId: P("deepa").id, rateeId: P("anil").id, kind: "TENANCY", visibleAt: { not: null } } });
    if (!r) throw new Error("Deepa's review isn't visible yet");
    await POST(P("anil"), `/reviews/${r.id}/report`, { reason: "This calls me a crook. That's abusive and not true." });
    on(mo(11, 22), "12:00", "hide review", () => POST(A("arjun"), `/admin/reviews/${r.id}/hide`, { reason: "Personal abuse (name-calling). The star rating stays." }));
  });
  on(mo(9, 12), "21:00", "rahul reports review", async () => {
    const r = await prisma.review.findFirst({ where: { raterId: P("ravi").id, rateeId: P("rahul").id, kind: "TENANCY", visibleAt: { not: null } } });
    if (!r) throw new Error("Ravi's review of Rahul isn't visible yet");
    await POST(P("rahul"), `/reviews/${r.id}/report`, { reason: "Unfair. We paid every month, sometimes a few days late, always with a message first." });
    on(mo(9, 15), "12:00", "dismiss review report", () => POST(A("arjun"), `/admin/reviews/${r.id}/dismiss`, {}));
  });

  // ============================ Fatima ============================
  scheduleLease({
    key: "L10-rohit-andheri", home: "andheri", tenant: "rohit", start: mo(20, 1), months: 11, profile: "good", rivals: ["vikram"], leadDays: 45, utilities: "ELECTRICITY",
    notice: { by: "tenant", on: mo(14, 20), moveOut: mo(12, 0), reason: "Moving back to Pune." },
    reviews: {
      owner: { rating: 4, answers: { payments: 4, care: 5, conduct: 4 }, comment: "Looked after the flat well and gave proper notice.", afterDays: 4 },
      tenant: { rating: 5, answers: { maintenance: 5, honesty: 5, deposit: 5 }, home: 4, homeAnswers: { condition: 4, utilities: 4, area: 5 }, comment: "Great location and a very responsive owner.", afterDays: 7 },
    },
  });
  on(mo(11, 2), "10:00", "list andheri", () => listHome(home("andheri"), { availableFrom: mo(8, 1) }));
  on(mo(10, 5), "11:00", "cancelled invite", async () => {
    const i = await POST(P("fatima"), "/invites", { listingId: home("andheri").listingId, name: "Zoya Ansari", email: "zoya.ansari@example.com", ...leaseTerms({ key: "x", home: "andheri", tenant: "x", start: mo(8, 1), months: 11, profile: "good" }, mo(8, 1), 11, 42_000) });
    on(mo(10, 9), "18:00", "cancel invite", () => POST(P("fatima"), `/invites/${i.id}/cancel`));
  });
  scheduleLease({
    key: "L11-pooja-andheri", home: "andheri", tenant: "pooja", start: mo(8, 1), months: 11, profile: "punctual", relist: false, leadDays: 14, utilities: "ELECTRICITY",
    invite: { name: "Pooja Bhatt", email: "pooja@homeledger.dev", phone: "9833178901" },
  });
  scheduleLease({
    key: "L12-imran-powai", home: "powai", tenant: "imran", start: mo(17, 1), months: 11, profile: "good", rivals: ["tanvi", "vikram"], leadDays: 40,
    moveOut: { deductions: [{ category: "UNPAID_BILLS", label: "Last electricity bill", rupees: 2_500 }] },
    reviews: {
      owner: { rating: 5, answers: { payments: 5, care: 4, conduct: 5 }, comment: "Reliable tenant, always reachable.", afterDays: 2 },
      tenant: { rating: 4, answers: { maintenance: 4, honesty: 5, deposit: 4 }, home: 5, homeAnswers: { condition: 5, utilities: 4, area: 5 }, comment: "Beautiful flat with a great view.", afterDays: 10 },
    },
  });
  scheduleLease({ key: "L13-lakshmi-powai", home: "powai", tenant: "lakshmi", start: mo(5, 1), months: 11, profile: "punctual", rivals: ["karthik"], leadDays: 25 });
  // Lakshmi's repair bills: one approved (credit off the next rent), one partly approved, one withdrawn; a ticket dispute she withdraws.
  const lakshmiBill = (day: Date, desc: string, rupees: number, review: null | { decision: string; amountPaise?: number; note?: string } | "withdraw") =>
    on(day, "19:30", `lakshmi bill ${desc}`, async () => {
      const run = runs.get("L13-lakshmi-powai")!;
      const img = receiptImage(int(0, 3));
      const r = await POST(run.tenant, "/expenses/bill-upload-url", { leaseId: run.id, contentType: "image/png", sizeBytes: img.length });
      await upload(r.key, img, "image/png");
      const e = await POST(run.tenant, "/expenses", { leaseId: run.id, description: desc, vendorName: "Powai Hardware & Services", paidOn: ymd(addDays(day, -1)), amountPaise: H(rupees), billKey: r.key });
      if (review === "withdraw") later(20, "withdraw bill", () => POST(run.tenant, `/expenses/${e.id}/withdraw`));
      else if (review) later(int(20, 60), "review bill", () => POST(run.owner, `/expenses/${e.id}/review`, review));
    });
  lakshmiBill(mo(4, 8), "AC gas refill and service", 3_200, { decision: "approve", note: "Thanks for sorting it." });
  lakshmiBill(mo(3, 11), "New mixer tap for the kitchen", 4_800, { decision: "partly", amountPaise: H(3_000), note: "A standard tap costs about ₹3,000; the premium one was your choice." });
  lakshmiBill(mo(2, 6), "Curtain rod replacement", 900, "withdraw");
  lakshmiBill(daysAgo(4), "Bathroom exhaust fan replaced", 1_850, null);
  on(mo(1, 18), "20:00", "ticket dispute", async () => {
    const run = runs.get("L13-lakshmi-powai")!;
    const t = await prisma.ticket.findFirst({ where: { leaseId: run.id }, orderBy: { createdAt: "desc" } });
    if (!t) return;
    const d = await POST(run.tenant, "/disputes", { kind: "TICKET", subjectId: t.id, statement: "The repair was marked fixed but the problem is back. I'd like HomeLedger to look at it." });
    on(mo(1, 20), "10:00", "withdraw ticket dispute", () => POST(run.tenant, `/disputes/${d.id}/withdraw`));
  });

  // ============================ Kavya (owner) ============================
  scheduleLease({
    key: "L17-manoj-kondapur", home: "kondapur", tenant: "manoj", start: mo(18, 1), months: 11, profile: "good", rivals: ["imran"], leadDays: 40, online: false,
    reviews: {
      owner: { rating: 5, answers: { payments: 5, care: 5, conduct: 5 }, comment: "Model tenant.", afterDays: 3 },
      tenant: { rating: 5, answers: { maintenance: 5, honesty: 5, deposit: 5 }, home: 5, homeAnswers: { condition: 5, utilities: 5, area: 4 }, comment: "Kavya is the best landlord I've had.", afterDays: 4 },
    },
  });
  on(mo(2, 5), "10:00", "relist kondapur", () => listHome(home("kondapur"), { availableFrom: mo(0, 20), minScore: 700 }));
  on(mo(2, 8), "21:00", "imran enquiry kondapur", () => POST(P("imran"), `/listings/${home("kondapur").listingId}/enquiries`, { message: "Moving to Hyderabad for work. Could I see the flat this weekend?", moveInDate: ymd(mo(0, 20)), shareScore: true }));
  on(mo(2, 12), "20:00", "vikram enquiry kondapur", () => POST(P("vikram"), `/listings/${home("kondapur").listingId}/enquiries`, { message: "Is the society pet friendly? I have a small dog.", moveInDate: ymd(mo(0, 20)), shareScore: true }));
  on(mo(1, 2), "12:00", "kavya replies kondapur", async () => {
    for (const [who, status] of [["imran", "SHORTLISTED"], ["vikram", "REJECTED"]] as const) {
      const e = await prisma.enquiry.findFirst({ where: { listingId: home("kondapur").listingId!, fromUserId: P(who).id } });
      if (e) await PATCH(P("kavya"), `/enquiries/${e.id}`, { status });
    }
  });
  on(mo(1, 4), "12:00", "vikram revokes share", async () => {
    const e = await prisma.enquiry.findFirst({ where: { listingId: home("kondapur").listingId!, fromUserId: P("vikram").id } });
    if (e) await api(P("vikram"), "delete", `/enquiries/${e.id}/share-score`);
  });
  on(daysAgo(6), "21:00", "karthik enquiry kondapur", () => POST(P("karthik"), `/listings/${home("kondapur").listingId}/enquiries`, { message: "My lease in Pune just ended and I'm moving to Hyderabad. Is the flat still available?", moveInDate: ymd(mo(-1, 5)), shareScore: true }));
  on(daysAgo(5), "22:00", "karthik chats kavya", () => chat({ owner: P("kavya"), tenant: P("karthik") }, [["tenant", "Hi Kavya, I sent an enquiry for Kondapur. Is a visit on Saturday possible?"], ["owner", "Hi Karthik, yes, Saturday at 11 works."]]));

  // ============================ Everyone else ============================
  // Tanvi: searches, saves, enquires, then closes her account.
  on(mo(18, 16), "22:00", "tanvi saved search", () => POST(P("tanvi"), "/saved-searches", { name: "Chennai 2-3BHK under ₹45k", filters: { kind: "RENT", city: "Chennai", maxPrice: H(45_000), minBedrooms: 2 }, alerts: true }));
  on(mo(4, 2), "20:00", "tanvi closes account", () => POST(P("tanvi"), "/auth/me/close", { password: PASSWORD, confirm: "DELETE" }));
  // Saved searches and saved homes.
  on(mo(14, 12), "21:00", "priya saved search", () => POST(P("priya"), "/saved-searches", { name: "Bengaluru 2BHK under ₹45k", filters: { kind: "RENT", city: "Bengaluru", maxPrice: H(45_000), minBedrooms: 2 }, alerts: true }));
  on(mo(10, 4), "21:00", "kavyaT saved search", () => POST(P("kavyaT"), "/saved-searches", { name: "Whitefield family homes", filters: { kind: "RENT", q: "Whitefield", minBedrooms: 3, preferredTenants: "FAMILY" }, alerts: true }));
  on(mo(12, 20), "21:00", "karthik saved search", () => POST(P("karthik"), "/saved-searches", { name: "Hyderabad near HITEC City", filters: { kind: "RENT", city: "Hyderabad", maxPrice: H(40_000) }, alerts: true }));
  on(mo(5, 2), "21:00", "lakshmi saved search", () => POST(P("lakshmi"), "/saved-searches", { name: "Mumbai furnished", filters: { kind: "RENT", city: "Mumbai", furnishing: ["FULLY_FURNISHED"] }, alerts: false }));
  for (const [who, h, k] of [["priya", "whitefield", 0], ["kavyaT", "whitefield", 0], ["karthik", "kondapur", 0], ["imran", "kondapur", 1], ["aditya", "gachibowli", 3], ["rohit", "hinjewadi", 0], ["meghna", "omr", 2]] as const)
    on(k === 0 ? daysAgo(int(1, 8)) : mo(k, int(2, 25)), hhmm(19, 23), `save home ${who}`, () => PUT(P(who), `/saved-homes/${home(h).listingId}`));
  // Notification settings and account changes.
  on(mo(13, 1), "20:00", "priya prefs", () => PUT(P("priya"), "/notifications/preferences", { email: { REVIEWS: false, SAVED_SEARCHES: false } }));
  on(mo(8, 11), "20:00", "rahul prefs", () => PUT(P("rahul"), "/notifications/preferences", { email: { MESSAGES: false } }));
  on(mo(10, 3), "21:00", "priya password", () => POST(P("priya"), "/auth/password/change", { currentPassword: PASSWORD, newPassword: PASSWORD + "!" }).then(() => POST(P("priya"), "/auth/password/change", { currentPassword: PASSWORD + "!", newPassword: PASSWORD })));
  on(mo(5, 9), "11:00", "support signs priya out", () => POST(A("sana"), `/admin/users/${P("priya").id}/sessions/revoke`, { note: "Lost her phone; asked support to sign her out everywhere." }));
  on(mo(9, 14), "16:00", "disable vikram", () => POST(A("arjun"), `/admin/users/${P("vikram").id}/active`, { isActive: false, reason: "ABUSE", note: "Reported for abusive messages to an owner; disabled while we look into it." }));
  on(mo(9, 17), "12:00", "enable vikram", () => POST(A("arjun"), `/admin/users/${P("vikram").id}/active`, { isActive: true, note: "Misunderstanding, both sides confirmed. Re-enabled." }));
  // Platform settings: the repair credit cap briefly lowered to 25%, then back to 30%.
  on(mo(9, 2), "12:00", "cap 25", () => PUT(A("meera"), "/admin/settings", { repairCreditCapBps: 2500 }));
  on(mo(8, 2), "12:00", "cap 30", () => PUT(A("meera"), "/admin/settings", { repairCreditCapBps: 3000 }));
  // Reports: on-demand runs and a weekly schedule.
  on(mo(6, 3), "10:00", "collections report", () => POST(A("meera"), "/admin/reports/collections/run", { months: 12 }));
  on(mo(3, 4), "10:00", "disputes report", () => POST(A("arjun"), "/admin/reports/disputes/run", { months: 12 }));
  on(mo(1, 5), "10:00", "kyc report", () => POST(A("meera"), "/admin/reports/kyc_funnel/run", { months: 6 }));
  on(mo(2, 1), "09:00", "weekly collections schedule", () => POST(A("meera"), "/admin/reports/schedules", { key: "collections", frequency: "WEEKLY", recipients: ["finance@homeledger.dev"], enabled: true }));
  on(mo(2, 1), "09:05", "monthly growth schedule", async () => {
    const s = await POST(A("meera"), "/admin/reports/schedules", { key: "growth", frequency: "MONTHLY", recipients: ["admin@homeledger.dev"], enabled: true });
    on(mo(1, 6), "10:00", "pause growth schedule", () => PATCH(A("meera"), `/admin/reports/schedules/${s.id}`, { enabled: false }));
  });

  // --- HomeTrust appeals.
  on(mo(14, 8), "21:00", "rahul appeal", async () => {
    const ev = await prisma.scoreEvent.findFirst({ where: { userId: P("rahul").id, category: "PAYMENT_RELIABILITY", outcome: { lt: 0.7 }, voidedAt: null }, orderBy: { occurredAt: "asc" } });
    if (!ev) throw new Error("no late-payment event for Rahul yet");
    const ap = await POST(P("rahul"), "/scores/appeals", { eventId: ev.id, statement: "I paid this by UPI on the due date; the owner confirmed it two days later. The bank reference is on the payment." });
    on(mo(14, 12), "12:00", "uphold rahul appeal", () => POST(A("arjun"), `/admin/scores/appeals/${ap.id}/decide`, { decision: "UPHOLD", correction: "CORRECT", note: "The UPI reference shows the payment on the due date." }));
  });
  on(mo(4, 6), "21:00", "meghna appeal", async () => {
    const ev = await prisma.scoreEvent.findFirst({ where: { userId: P("meghna").id, voidedAt: null }, orderBy: [{ outcome: "asc" }, { occurredAt: "desc" }] });
    if (!ev) throw new Error("no event to appeal for Meghna");
    const ap = await POST(P("meghna"), "/scores/appeals", { eventId: ev.id, statement: "I think this is wrong. I always pay on time and this looks like a mistake in the system." });
    on(mo(4, 9), "12:00", "reject meghna appeal", () => POST(A("arjun"), `/admin/scores/appeals/${ap.id}/decide`, { decision: "REJECT", note: "The payment was recorded after the due date and the owner's confirmation matches." }));
  });
  on(daysAgo(3), "22:00", "neha appeal", async () => {
    const ev = await prisma.scoreEvent.findFirst({ where: { userId: P("neha").id, category: "PAYMENT_RELIABILITY", voidedAt: null, outcome: { lt: 0.8 } }, orderBy: { occurredAt: "desc" } });
    if (!ev) throw new Error("no late-payment event for Neha");
    await POST(P("neha"), "/scores/appeals", { eventId: ev.id, statement: "The owner took five days to confirm my UPI payment. I paid on time; the screenshot is attached to the payment." });
  });

  // --- KYC and references.
  kyc(addDays(OWNERS[0].joined, 2), "ravi", "ID_PAN", { pan: "ABCPS1234F" }, { afterHours: 20, admin: "arjun", approve: true, legalName: "Ravi Kumar Sharma" });
  kyc(addDays(OWNERS[0].joined, 3), "ravi", "OWNERSHIP_PROOF", { propertyKey: "indiranagar", note: "Sale deed, 2019" }, { afterHours: 26, admin: "arjun", approve: true });
  kyc(addDays(OWNERS[1].joined, 2), "suresh", "ID_PAN", { pan: "BKRPI5678L" }, { afterHours: 30, admin: "arjun", approve: true });
  kyc(mo(18, 7), "suresh", "OWNERSHIP_PROOF", { propertyKey: "omr", note: "Allotment letter" }, { afterHours: 40, admin: "arjun", approve: false, reason: "The name on the allotment letter doesn't match the account. Please upload the sale deed." });
  kyc(mo(17, 18), "suresh", "OWNERSHIP_PROOF", { propertyKey: "omr", note: "Sale deed" }, { afterHours: 22, admin: "arjun", approve: true });
  kyc(addDays(OWNERS[2].joined, 3), "anil", "ID_PAN", { pan: "CQMPM9012K" }, { afterHours: 50, admin: "arjun", approve: false, reason: "The PAN card image is cut off. Please upload the full card." });
  kyc(mo(23, 20), "anil", "ID_PAN", { pan: "CQMPM9012K" }, { afterHours: 30, admin: "arjun", approve: true });
  kyc(daysAgo(2), "anil", "OWNERSHIP_PROOF", { propertyKey: "hinjewadi", note: "Possession letter from the builder" });
  kyc(addDays(OWNERS[3].joined, 2), "fatima", "ID_PAN", { pan: "DFSPS3456M" }, { afterHours: 18, admin: "arjun", approve: true, legalName: "Fatima Zehra Sheikh" });
  kyc(addDays(OWNERS[3].joined, 3), "fatima", "OWNERSHIP_PROOF", { propertyKey: "powai", note: "Registered sale agreement" }, { afterHours: 30, admin: "meera", approve: true });
  kyc(addDays(OWNERS[4].joined, 2), "kavya", "ID_PAN", { pan: "EKRPR7890N" }, { afterHours: 12, admin: "arjun", approve: true });
  kyc(mo(24, 20), "asha", "ID_PAN", { pan: "BXRPR4567K" }, { afterHours: 20, admin: "arjun", approve: true });
  kyc(mo(24, 22), "asha", "INCOME_PROOF", { monthlyIncomePaise: H(1_20_000), employer: "Wipro" }, { afterHours: 24, admin: "arjun", approve: true, expiresInDays: 365 });
  kyc(mo(23, 5), "rahul", "ID_AADHAAR", { last4: "7731" }, { afterHours: 40, admin: "arjun", approve: false, reason: "Please upload a masked Aadhaar (first 8 digits hidden)." });
  kyc(mo(23, 9), "rahul", "ID_AADHAAR", { last4: "7731" }, { afterHours: 20, admin: "arjun", approve: true });
  kyc(mo(22, 25), "neha", "EMPLOYER_LETTER", { monthlyIncomePaise: H(85_000), employer: "Persistent Systems" }, { afterHours: 30, admin: "arjun", approve: true, expiresInDays: 365 });
  kyc(mo(15, 20), "sanjay", "ID_PASSPORT", { last4: "4412" }, { afterHours: 20, admin: "arjun", approve: true });
  kyc(mo(15, 22), "sanjay", "INCOME_PROOF", { monthlyIncomePaise: H(2_50_000), employer: "Sunrise Exports" }, { afterHours: 30, admin: "arjun", approve: true });
  kyc(mo(13, 20), "priya", "ID_AADHAAR", { last4: "4821" }, { afterHours: 26, admin: "arjun", approve: true });
  kyc(mo(13, 22), "priya", "INCOME_PROOF", { monthlyIncomePaise: H(1_40_000), employer: "Infosys" }, { afterHours: 30, admin: "arjun", approve: true, expiresInDays: 300 });
  kyc(daysAgo(6), "priya", "INCOME_PROOF", { monthlyIncomePaise: H(1_55_000), employer: "Infosys" });
  kyc(mo(12, 25), "karthik", "ID_PASSPORT", { last4: "9A21" }, { afterHours: 20, admin: "arjun", approve: true, expiresInDays: 900 });
  kyc(mo(6, 20), "lakshmi", "ID_PAN", { pan: "GHLPM2345Q" }, { afterHours: 40, admin: "arjun", approve: true });
  kyc(daysAgo(1), "lakshmi", "EMPLOYER_LETTER", { monthlyIncomePaise: H(2_10_000), employer: "Tata Consultancy Services" });
  kyc(mo(7, 20), "pooja", "ID_AADHAAR", { last4: "1189" });
  kyc(mo(11, 25), "sneha", "ID_AADHAAR", { last4: "5530" }, { afterHours: 30, admin: "arjun", approve: true });
  kyc(mo(19, 20), "manoj", "ID_PAN", { pan: "FMKPK6789R" }, { afterHours: 50, admin: "arjun", approve: true });
  const reference = (day: Date, who: string, name: string, relation: string, phone: string, outcome: "confirm" | "decline" | null) =>
    on(day, hhmm(10, 21), `reference ${who}`, async () => {
      const r = await POST(P(who), "/kyc/references", { name, relation, phone });
      // The person opens the link from their SMS/email; the token only lives in that link, so record the answer directly.
      if (outcome) later(int(20, 70), `reference answer ${who}`, () => prisma.reference.update({ where: { id: r.id }, data: outcome === "confirm" ? { confirmedAt: new Date(), note: "Good tenant, always paid on time." } : { declinedAt: new Date() } }));
    });
  reference(mo(24, 21), "asha", "Kiran Shetty", "Previous landlord", "+91 98860 12345", "confirm");
  reference(mo(13, 21), "priya", "Anand Rao", "Previous landlord", "+91 98450 22334", "confirm");
  reference(mo(13, 23), "priya", "Sunita Menon", "Manager at Infosys", "+91 98450 33445", "decline");
  reference(mo(6, 20), "manoj", "Kavya Reddy", "Previous landlord", "+91 98667 78899", null);

  // --- The repair board as it stands today: one ticket in each open column.
  const board = (key: string, ago: number, tpl: number, stage: "ACKNOWLEDGED" | "SCHEDULED" | "FIXED" | "REOPENED") =>
    on(daysAgo(ago), hhmm(8, 11), `board ticket ${key} ${stage}`, async () => {
      const run = runs.get(`${key}:renewal`) ?? runs.get(key);
      if (!run) throw new Error(`no lease ${key}`);
      const x = TICKETS[tpl]!;
      const t = await POST(run.tenant, "/tickets", { leaseId: run.id, category: x.category, urgency: x.urgency, title: x.title, description: x.description });
      later(3, "board ack", async () => {
        await POST(run.owner, `/tickets/${t.id}/acknowledge`);
        if (stage === "ACKNOWLEDGED") return POST(run.owner, `/tickets/${t.id}/comments`, { body: "Noted, I'll arrange someone this week." });
        const vendors = vendorsOf.get(run.owner.key) ?? [];
        if (stage === "SCHEDULED") return POST(run.owner, `/tickets/${t.id}/schedule`, { vendorId: vendors[0] ?? null, scheduledAt: new Date(Date.now() + 3 * 86_400_000).toISOString() });
        later(20, "board fixed", async () => {
          await POST(run.owner, `/tickets/${t.id}/fixed`, { note: "Fixed, please check." });
          if (stage === "REOPENED") later(10, "board reopen", () => POST(run.tenant, `/tickets/${t.id}/reopen`, { reason: "Still happening, it started again this morning." }));
        });
      });
    });
  board("L2-priya-indiranagar", 4, 6, "ACKNOWLEDGED");
  board("L6-manoj-hsr", 3, 2, "SCHEDULED");
  board("L13-lakshmi-powai", 3, 5, "FIXED");
  board("L11-pooja-andheri", 6, 1, "REOPENED");
  // Manoj's bill that Ravi turns down (still under warranty), and Neha disputing a late fee (finance is looking at it).
  on(mo(1, 20), "19:00", "manoj bill", async () => {
    const run = runs.get("L6-manoj-hsr")!;
    const img = receiptImage(1);
    const r = await POST(run.tenant, "/expenses/bill-upload-url", { leaseId: run.id, contentType: "image/png", sizeBytes: img.length });
    await upload(r.key, img, "image/png");
    const e = await POST(run.tenant, "/expenses", { leaseId: run.id, description: "Fridge compressor repair", vendorName: "Cool Point Services", paidOn: ymd(mo(1, 19)), amountPaise: H(3_500), billKey: r.key });
    later(26, "ravi rejects bill", () => POST(run.owner, `/expenses/${e.id}/review`, { decision: "reject", note: "The fridge is under warranty; the service centre would have fixed it for free." }));
  });
  on(daysAgo(8), "21:00", "neha disputes late fee", async () => {
    const run = runs.get("L9-neha-kothrud:renewal")!;
    const inv = await prisma.rentInvoice.findFirst({ where: { leaseId: run.id, lateFeePaise: { gt: 0 } }, orderBy: { periodStart: "desc" } });
    if (!inv) throw new Error("no late fee on Neha's lease");
    const d = await POST(run.tenant, "/disputes", { kind: "RENT_CHARGE", subjectId: inv.id, statement: "I paid on the 8th by UPI and sent the screenshot the same day. The owner confirmed it days later, so the late fee shouldn't apply." });
    on(daysAgo(6), "11:00", "assign neha dispute", () => POST(A("kabir"), `/admin/disputes/${d.id}/assign`, { adminId: A("kabir").id }));
    on(daysAgo(5), "15:00", "owner replies neha dispute", () => POST(run.owner, `/disputes/${d.id}/events`, { body: "The money reached my account on the 11th, after the grace days." }));
  });

  // --- A few longer conversations during tenancies.
  on(mo(20, 14), "20:00", "rahul late chat", () => chat(runs.get("L3-rahul-whitefield")!, [["owner", "Hi Rahul, rent was due on the 5th. Any update?"], ["tenant", "Sorry Ravi, salary is delayed this month. I'll pay by the 15th."], ["owner", "OK, please note the late fee applies after the grace days."]]));
  on(mo(7, 3), "19:00", "sanjay chat", () => chat(runs.get("L16-sanjay-omr")!, [["owner", "Sanjay, June rent is still pending. Please pay or let me know what's happening."], ["owner", "Sanjay? Please reply."]]));
  on(mo(3, 18), "21:00", "neha chat", () => chat(runs.get("L9-neha-kothrud:renewal") ?? runs.get("L9-neha-kothrud")!, [["tenant", "Anil ji, I've had some medical expenses. Can I pay this month in two parts?"], ["owner", "OK, but please clear it before the 20th."]]));
  on(mo(6, 10), "18:00", "pooja chat", () => chat(runs.get("L11-pooja-andheri")!, [["owner", "Hi Pooja, the electricity bill this month is higher because of the AC. It's added to next month's rent."], ["tenant", "Thanks for letting me know!"]]));
  on(daysAgo(1), "20:00", "sneha chat", () => chat(runs.get("L4-sneha-whitefield")!, [["tenant", "Hi Ravi, when would you like to do the move-out inspection?"], ["owner", "How about the 31st at 11 AM?"]]));
}

// ---------------------------------------------------------------------------------------------------------------
// Nightly jobs and the day loop
// ---------------------------------------------------------------------------------------------------------------
async function nightly(day: Date) {
  setNow(istAt(day, "02:00"));
  await runBilling(day);
  await runTicketSla();
  await runTrustDaily();
  await runDueSchedules();
  if (day.getUTCDay() === 1 || day.getTime() === TODAY.getTime()) {
    setNow(istAt(day, "03:00"));
    await runScoreRefreshAll();
  }
  await settleBackground();
}

async function wipe() {
  const tables = await prisma.$queryRawUnsafe<{ tablename: string }[]>(`SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename <> '_prisma_migrations'`);
  // Append-only triggers block DELETE, not TRUNCATE.
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} RESTART IDENTITY CASCADE`);
}

async function main() {
  const reset = process.argv.includes("--reset");
  if (await prisma.user.count()) {
    if (!reset) {
      console.error("The database already has data. Run with --reset to wipe every table first (npm run db:seed:history -- --reset).");
      process.exitCode = 1;
      return;
    }
    console.log("Wiping every table...");
  }
  if (reset) await wipe();
  planStory();
  console.log(`Simulating ${ymd(START)} to ${ymd(TODAY)} (this takes a few minutes)...`);
  const t0 = Date.now();
  for (let day = START; day <= TODAY; day = addDays(day, 1)) {
    await nightly(day);
    if (people.size) {
      setNow(istAt(day, "06:00"));
      await dailyRent(day);
      await dailyTickets(day);
      await monthlyOwnerCosts(day);
    }
    const dayEnd = istAt(addDays(day, 1), "00:00");
    while (agenda.length && agenda[0]!.at < dayEnd) await runJob(agenda.shift()!);
    if (day.getUTCDate() === 1) console.log(`  ${ymd(day).slice(0, 7)}  ${failures.length} skipped steps so far`);
  }
  // Whatever was scheduled for later today runs now.
  while (agenda.length && agenda[0]!.at <= realNow()) await runJob(agenda.shift()!);
  resetClock();
  await finish();
  console.log(`Done in ${Math.round((Date.now() - t0) / 1000)}s.`);
  await summary();
}

/** Nothing seeded may be emailed later; people have read their older notifications; admins get the easy dev password. */
async function finish() {
  await prisma.emailDelivery.updateMany({ where: { status: { in: ["QUEUED", "SENDING"] } }, data: { status: "SKIPPED", error: "History seed: not sent" } });
  await prisma.$executeRawUnsafe(
    `UPDATE "notifications" SET "readAt" = "createdAt" + (random() * interval '30 hours') WHERE "readAt" IS NULL AND "createdAt" < now() - interval '5 days'`,
  );
  await prisma.admin.updateMany({ data: { passwordHash: await bcrypt.hash(PASSWORD, 12), mustChangePassword: false, temporaryPasswordExpiresAt: null } });
  await runScoreRefreshAll();
  await settleBackground();
}

async function summary() {
  const count = async (t: string) => Number((await prisma.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${t}"`))[0]!.n);
  const tables = ["users", "properties", "listings", "enquiries", "leases", "rent_invoices", "payments", "ledger_transactions", "tickets", "repair_expenses", "disputes", "deposit_settlements", "reviews", "kyc_documents", "score_events", "score_snapshots", "score_appeals", "notifications", "messages", "owner_expenses", "utility_charges", "admin_audit_log", "report_runs"];
  const counts = await Promise.all(tables.map(async (t) => `${t} ${await count(t)}`));
  console.log(counts.join(" · "));
  console.log(`\nPassword for every account: ${PASSWORD}`);
  console.log("Admins (admin app):  " + ADMINS.map((a) => `${a.email} (${a.role})`).join(", "));
  console.log("Owners (owner app):  " + OWNERS.map((o) => `${o.email} (${o.name})`).join(", "));
  console.log("Tenants (tenant app): " + [...people.values()].filter((u) => u.role === "TENANT").map((u) => u.email).join(", "));
  if (failures.length) {
    console.log(`\n${failures.length} story steps were skipped (the app refused them at that moment):`);
    for (const f of failures.slice(0, 60)) console.log("  - " + f);
  }
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => Promise.all([prisma.$disconnect(), setCacheStore(null), closeRateLimitRedis()]));
