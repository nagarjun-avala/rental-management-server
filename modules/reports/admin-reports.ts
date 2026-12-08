/**
 * The six admin reports (PHASES.md 5.4), each an on-screen table plus CSV. Built on demand from live data; a run
 * (on demand or scheduled) saves the CSV under reports/ and a report_runs row.
 */
import { ADMIN_REPORTS, formatINR, type AdminReportKey, type CityPerformanceRow, type ReportColumnKind, type ReportTableDTO } from "../../contracts";
import { addMonths, istToday, monthStart, ym } from "../../lib/dates";
import { prisma } from "../../lib/prisma";
import { storage } from "../../lib/storage";
import { toCsv } from "../documents/service";

type Col = { key: string; label: string; kind: ReportColumnKind };
type Row = Record<string, string | number | null>;
const n = (v: bigint | number | null | undefined) => Number(v ?? 0);
const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
const IST = 330 * 60_000;

function monthsBack(months: number) {
  const first = addMonths(monthStart(istToday()), -(months - 1));
  return Array.from({ length: months }, (_, i) => addMonths(first, i));
}

async function collections(months: number): Promise<{ columns: Col[]; rows: Row[]; highlights: ReportTableDTO["highlights"] }> {
  const ms = monthsBack(months);
  const from = ms[0]!;
  const billed = await prisma.$queryRaw<{ m: Date; billed: bigint; invoices: bigint; overdue: bigint }[]>`
    SELECT date_trunc('month', "periodStart") AS m, sum("totalPaise") AS billed, count(*) AS invoices,
           count(*) FILTER (WHERE status IN ('ISSUED','PARTLY_PAID') AND "dueDate" < ${istToday()}) AS overdue
    FROM rent_invoices WHERE kind = 'RENT' AND status <> 'VOID' AND "periodStart" >= ${from} GROUP BY 1`;
  const paid = await prisma.$queryRaw<{ m: Date; channel: string; amt: bigint }[]>`
    SELECT date_trunc('month', p."paidAt" + interval '330 minutes') AS m, p.channel::text AS channel, sum(p."amountPaise") AS amt
    FROM payments p JOIN rent_invoices i ON i.id = p."invoiceId"
    WHERE i.kind = 'RENT' AND p.status IN ('CAPTURED','CONFIRMED') AND p."paidAt" >= ${new Date(from.getTime() - IST)} GROUP BY 1, 2`;
  const key = (d: Date) => ym(d);
  const rows = ms.map((m) => {
    const b = billed.find((x) => key(x.m) === key(m));
    const on = n(paid.find((x) => key(x.m) === key(m) && x.channel === "ONLINE")?.amt);
    const off = n(paid.find((x) => key(x.m) === key(m) && x.channel === "OFFLINE")?.amt);
    return { month: key(m), invoices: n(b?.invoices), billed: n(b?.billed), online: on, offline: off, collected: on + off, rate: pct(on + off, n(b?.billed)), overdue: n(b?.overdue) };
  });
  const tot = rows.reduce((a, r) => ({ billed: a.billed + r.billed, collected: a.collected + r.collected, online: a.online + r.online }), { billed: 0, collected: 0, online: 0 });
  return {
    columns: [
      { key: "month", label: "Month", kind: "text" }, { key: "invoices", label: "Invoices", kind: "number" }, { key: "billed", label: "Billed", kind: "money" },
      { key: "online", label: "Online", kind: "money" }, { key: "offline", label: "Direct", kind: "money" }, { key: "collected", label: "Collected", kind: "money" },
      { key: "rate", label: "Collected %", kind: "pct" }, { key: "overdue", label: "Overdue now", kind: "number" },
    ],
    rows: rows as Row[],
    highlights: [
      { label: "Billed", value: formatINR(tot.billed) },
      { label: "Collected", value: formatINR(tot.collected) },
      { label: "Paid online", value: `${pct(tot.online, tot.collected) ?? 0}%` },
    ],
  };
}

export async function cityPerformance(): Promise<CityPerformanceRow[]> {
  const thisMonth = new Date(monthStart(istToday()).getTime() - IST);
  const rows = await prisma.$queryRaw<{ city: string; live: bigint; leases: bigint; avg_rent: number | null; collected: bigint; overdue: bigint; disputes: bigint }[]>`
    SELECT p.city,
      (SELECT count(*) FROM listings l JOIN properties p2 ON p2.id = l."propertyId" WHERE p2.city = p.city AND l.status = 'ACTIVE') AS live,
      (SELECT count(*) FROM leases le JOIN properties p2 ON p2.id = le."propertyId" WHERE p2.city = p.city AND le.status IN ('ACTIVE','NOTICE')) AS leases,
      (SELECT avg(le."rentPaise")::float FROM leases le JOIN properties p2 ON p2.id = le."propertyId" WHERE p2.city = p.city AND le.status IN ('ACTIVE','NOTICE')) AS avg_rent,
      (SELECT coalesce(sum(pa."amountPaise"), 0) FROM payments pa JOIN leases le ON le.id = pa."leaseId" JOIN properties p2 ON p2.id = le."propertyId"
         WHERE p2.city = p.city AND pa.status IN ('CAPTURED','CONFIRMED') AND pa."paidAt" >= ${thisMonth}) AS collected,
      (SELECT count(*) FROM rent_invoices i JOIN leases le ON le.id = i."leaseId" JOIN properties p2 ON p2.id = le."propertyId"
         WHERE p2.city = p.city AND i.status IN ('ISSUED','PARTLY_PAID') AND i."dueDate" < ${istToday()}) AS overdue,
      (SELECT count(*) FROM disputes d JOIN leases le ON le.id = d."leaseId" JOIN properties p2 ON p2.id = le."propertyId"
         WHERE p2.city = p.city AND d.status IN ('OPEN','UNDER_REVIEW')) AS disputes
    FROM properties p WHERE p."deletedAt" IS NULL GROUP BY p.city ORDER BY 3 DESC, 2 DESC, p.city LIMIT 20`;
  return rows.map((r) => ({ city: r.city, liveListings: n(r.live), activeLeases: n(r.leases), avgRentPaise: r.avg_rent != null ? Math.round(r.avg_rent) : null, collectedPaise: n(r.collected), overdueInvoices: n(r.overdue), openDisputes: n(r.disputes) }));
}

async function occupancy() {
  const rows = await prisma.$queryRaw<{ city: string; properties: bigint; occupied: bigint; live: bigint; avg_rent: number | null }[]>`
    SELECT p.city, count(DISTINCT p.id) AS properties,
      count(DISTINCT p.id) FILTER (WHERE EXISTS (SELECT 1 FROM leases le WHERE le."propertyId" = p.id AND le.status IN ('ACTIVE','NOTICE'))) AS occupied,
      count(DISTINCT p.id) FILTER (WHERE EXISTS (SELECT 1 FROM listings l WHERE l."propertyId" = p.id AND l.status = 'ACTIVE' AND l.kind = 'RENT')) AS live,
      (SELECT avg(le."rentPaise")::float FROM leases le JOIN properties p2 ON p2.id = le."propertyId" WHERE p2.city = p.city AND le.status IN ('ACTIVE','NOTICE')) AS avg_rent
    FROM properties p WHERE p."deletedAt" IS NULL GROUP BY p.city ORDER BY 2 DESC, p.city`;
  const out: Row[] = rows.map((r) => ({ city: r.city, properties: n(r.properties), occupied: n(r.occupied), vacant: n(r.properties) - n(r.occupied), occupancy: pct(n(r.occupied), n(r.properties)), live: n(r.live), avgRent: r.avg_rent != null ? Math.round(r.avg_rent) : null }));
  const P = out.reduce((a, r) => a + Number(r.properties), 0);
  const O = out.reduce((a, r) => a + Number(r.occupied), 0);
  return {
    columns: [
      { key: "city", label: "City", kind: "text" }, { key: "properties", label: "Homes", kind: "number" }, { key: "occupied", label: "Let", kind: "number" },
      { key: "vacant", label: "Vacant", kind: "number" }, { key: "occupancy", label: "Occupancy", kind: "pct" }, { key: "live", label: "Live listings", kind: "number" },
      { key: "avgRent", label: "Average rent", kind: "money" },
    ] as Col[],
    rows: out,
    highlights: [{ label: "Homes", value: String(P) }, { label: "Occupancy", value: `${pct(O, P) ?? 0}%` }, { label: "Vacant", value: String(P - O) }],
  };
}

async function kycFunnel() {
  const rows = await prisma.$queryRaw<{ role: string; users: bigint; started: bigint; waiting: bigint; verified: bigint; second: bigint; rejected: bigint; hours: number | null }[]>`
    SELECT u.role::text AS role, count(*) AS users,
      count(*) FILTER (WHERE EXISTS (SELECT 1 FROM kyc_documents d WHERE d."userId" = u.id)) AS started,
      count(*) FILTER (WHERE EXISTS (SELECT 1 FROM kyc_documents d WHERE d."userId" = u.id AND d.status = 'PENDING')) AS waiting,
      count(*) FILTER (WHERE k."idVerifiedAt" IS NOT NULL OR k."panVerifiedAt" IS NOT NULL) AS verified,
      count(*) FILTER (WHERE (u.role = 'TENANT' AND k."incomeVerifiedAt" IS NOT NULL) OR (u.role = 'OWNER' AND k."ownershipVerifiedAt" IS NOT NULL)) AS second,
      count(*) FILTER (WHERE EXISTS (SELECT 1 FROM kyc_documents d WHERE d."userId" = u.id AND d.status = 'REJECTED')) AS rejected,
      (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM d."reviewedAt" - d."createdAt") / 3600)
         FROM kyc_documents d JOIN users u2 ON u2.id = d."userId" WHERE u2.role = u.role AND d."reviewedAt" IS NOT NULL) AS hours
    FROM users u LEFT JOIN kyc_profiles k ON k."userId" = u.id WHERE u."isActive" GROUP BY u.role ORDER BY u.role`;
  const out: Row[] = rows.map((r) => ({
    role: r.role === "OWNER" ? "Owners" : "Tenants", users: n(r.users), started: n(r.started), waiting: n(r.waiting), verified: n(r.verified),
    verifiedPct: pct(n(r.verified), n(r.users)), second: n(r.second), rejected: n(r.rejected), hours: r.hours != null ? Math.round(r.hours * 10) / 10 : null,
  }));
  const pending = await prisma.kycDocument.count({ where: { status: "PENDING" } });
  return {
    columns: [
      { key: "role", label: "Who", kind: "text" }, { key: "users", label: "Users", kind: "number" }, { key: "started", label: "Uploaded", kind: "number" },
      { key: "waiting", label: "Waiting", kind: "number" }, { key: "verified", label: "ID/PAN verified", kind: "number" }, { key: "verifiedPct", label: "Verified %", kind: "pct" },
      { key: "second", label: "Income / ownership verified", kind: "number" }, { key: "rejected", label: "Had a rejection", kind: "number" }, { key: "hours", label: "Median hours to decision", kind: "number" },
    ] as Col[],
    rows: out,
    highlights: [{ label: "Documents waiting", value: String(pending) }, ...out.map((r) => ({ label: `${r.role} verified`, value: `${r.verifiedPct ?? 0}%` }))],
  };
}

async function disputes(months: number) {
  const ms = monthsBack(months);
  const rows = await prisma.$queryRaw<{ m: Date; opened: bigint; resolved: bigint; owner: bigint; tenant: bigint; split: bigint; repair: bigint; deposit: bigint; other: bigint; days: number | null }[]>`
    SELECT date_trunc('month', "createdAt" + interval '330 minutes') AS m, count(*) AS opened,
      count(*) FILTER (WHERE status = 'RESOLVED') AS resolved,
      count(*) FILTER (WHERE outcome = 'OWNER') AS owner, count(*) FILTER (WHERE outcome = 'TENANT') AS tenant, count(*) FILTER (WHERE outcome = 'SPLIT') AS split,
      count(*) FILTER (WHERE kind = 'REPAIR_EXPENSE') AS repair, count(*) FILTER (WHERE kind = 'DEPOSIT_DEDUCTION') AS deposit, count(*) FILTER (WHERE kind IN ('TICKET','RENT_CHARGE')) AS other,
      avg(extract(epoch FROM "resolvedAt" - "createdAt") / 86400) FILTER (WHERE "resolvedAt" IS NOT NULL)::float AS days
    FROM disputes WHERE "createdAt" >= ${new Date(ms[0]!.getTime() - IST)} GROUP BY 1`;
  const out: Row[] = ms.map((m) => {
    const r = rows.find((x) => ym(x.m) === ym(m));
    return { month: ym(m), opened: n(r?.opened), resolved: n(r?.resolved), owner: n(r?.owner), tenant: n(r?.tenant), split: n(r?.split), repair: n(r?.repair), deposit: n(r?.deposit), other: n(r?.other), days: r?.days != null ? Math.round(r.days * 10) / 10 : null };
  });
  const open = await prisma.dispute.count({ where: { status: { in: ["OPEN", "UNDER_REVIEW"] } } });
  const opened = out.reduce((a, r) => a + Number(r.opened), 0);
  return {
    columns: [
      { key: "month", label: "Month", kind: "text" }, { key: "opened", label: "Opened", kind: "number" }, { key: "resolved", label: "Decided", kind: "number" },
      { key: "owner", label: "For owner", kind: "number" }, { key: "tenant", label: "For tenant", kind: "number" }, { key: "split", label: "Split", kind: "number" },
      { key: "repair", label: "Repair bills", kind: "number" }, { key: "deposit", label: "Deposits", kind: "number" }, { key: "other", label: "Tickets / rent", kind: "number" },
      { key: "days", label: "Avg days to decide", kind: "number" },
    ] as Col[],
    rows: out,
    highlights: [{ label: "Opened", value: String(opened) }, { label: "Open now", value: String(open) }],
  };
}

async function scoreFairness() {
  // Groups by role × city and by how much history a score rests on. No protected attributes are collected (D4.4),
  // so this checks the things that could skew scores unfairly: place and thin files.
  const rows = await prisma.$queryRaw<{ grp: string; role: string; users: bigint; avg: number | null; p25: number | null; p50: number | null; p75: number | null; low: bigint }[]>`
    WITH s AS (
      SELECT u.id, u.role::text AS role, u."trustScore" AS score, u."trustConfidence" AS conf,
        coalesce((SELECT p.city FROM leases le JOIN properties p ON p.id = le."propertyId" WHERE (le."tenantId" = u.id OR le."ownerId" = u.id) ORDER BY le."startDate" DESC LIMIT 1), 'No lease yet') AS city,
        CASE WHEN u."trustConfidence" < 0.4 THEN 'Thin history (confidence < 0.4)' WHEN u."trustConfidence" < 0.75 THEN 'Some history' ELSE 'Long history' END AS hist
      FROM users u WHERE u."trustScore" IS NOT NULL AND u."isActive")
    SELECT 'City: ' || city AS grp, role, count(*) AS users, avg(score)::float AS avg,
      percentile_cont(0.25) WITHIN GROUP (ORDER BY score) AS p25, percentile_cont(0.5) WITHIN GROUP (ORDER BY score) AS p50, percentile_cont(0.75) WITHIN GROUP (ORDER BY score) AS p75,
      count(*) FILTER (WHERE conf < 0.4) AS low
    FROM s GROUP BY city, role
    UNION ALL
    SELECT 'History: ' || hist, role, count(*), avg(score)::float, percentile_cont(0.25) WITHIN GROUP (ORDER BY score), percentile_cont(0.5) WITHIN GROUP (ORDER BY score), percentile_cont(0.75) WITHIN GROUP (ORDER BY score), count(*) FILTER (WHERE conf < 0.4)
    FROM s GROUP BY hist, role
    ORDER BY 1, 2`;
  const out: Row[] = rows.map((r) => ({ group: r.grp, role: r.role === "OWNER" ? "Owners" : "Tenants", users: n(r.users), avg: r.avg != null ? Math.round(r.avg) : null, p25: r.p25 != null ? Math.round(r.p25) : null, p50: r.p50 != null ? Math.round(r.p50) : null, p75: r.p75 != null ? Math.round(r.p75) : null, low: pct(n(r.low), n(r.users)) }));
  const cityAvgs = out.filter((r) => String(r.group).startsWith("City:") && r.avg != null && Number(r.users) >= 5).map((r) => Number(r.avg));
  const gap = cityAvgs.length > 1 ? Math.max(...cityAvgs) - Math.min(...cityAvgs) : 0;
  return {
    columns: [
      { key: "group", label: "Group", kind: "text" }, { key: "role", label: "Role", kind: "text" }, { key: "users", label: "Users", kind: "number" },
      { key: "avg", label: "Average", kind: "number" }, { key: "p25", label: "25th pct", kind: "number" }, { key: "p50", label: "Median", kind: "number" },
      { key: "p75", label: "75th pct", kind: "number" }, { key: "low", label: "Low confidence %", kind: "pct" },
    ] as Col[],
    rows: out,
    highlights: [{ label: "Largest gap between city averages (5+ users)", value: cityAvgs.length > 1 ? `${gap} points` : "Not enough data" }],
  };
}

async function growth(months: number) {
  const ms = monthsBack(months);
  const active = new Date(Date.now() - 30 * 86_400_000);
  const rows = await prisma.$queryRaw<{ m: Date; role: string; joined: bigint; active: bigint }[]>`
    SELECT date_trunc('month', u."createdAt" + interval '330 minutes') AS m, u.role::text AS role, count(*) AS joined,
      count(*) FILTER (WHERE u."isActive" AND (u."lastLoginAt" >= ${active} OR EXISTS (SELECT 1 FROM leases le WHERE (le."tenantId" = u.id OR le."ownerId" = u.id) AND le.status IN ('ACTIVE','NOTICE')))) AS active
    FROM users u WHERE u."createdAt" >= ${new Date(ms[0]!.getTime() - IST)} GROUP BY 1, 2`;
  const out: Row[] = ms.map((m) => {
    const pick = (role: string) => rows.find((x) => ym(x.m) === ym(m) && x.role === role);
    const o = pick("OWNER");
    const t = pick("TENANT");
    const joined = n(o?.joined) + n(t?.joined);
    const act = n(o?.active) + n(t?.active);
    return { month: ym(m), owners: n(o?.joined), tenants: n(t?.joined), joined, active: act, retained: pct(act, joined) };
  });
  const total = await prisma.user.count({ where: { isActive: true } });
  return {
    columns: [
      { key: "month", label: "Joined in", kind: "text" }, { key: "owners", label: "Owners", kind: "number" }, { key: "tenants", label: "Tenants", kind: "number" },
      { key: "joined", label: "Total", kind: "number" }, { key: "active", label: "Still active", kind: "number" }, { key: "retained", label: "Retained %", kind: "pct" },
    ] as Col[],
    rows: out,
    highlights: [{ label: "Active users", value: String(total) }, { label: `Joined in ${months} months`, value: String(out.reduce((a, r) => a + Number(r.joined), 0)) }],
  };
}

export async function buildReport(key: AdminReportKey, months = 6): Promise<ReportTableDTO> {
  const body =
    key === "collections" ? await collections(months)
    : key === "occupancy" ? await occupancy()
    : key === "kyc_funnel" ? await kycFunnel()
    : key === "disputes" ? await disputes(months)
    : key === "score_fairness" ? await scoreFairness()
    : await growth(months);
  return { key, ...ADMIN_REPORTS[key], ...body, generatedAt: new Date().toISOString(), params: { months } };
}

export function reportCsv(r: ReportTableDTO) {
  const cell = (v: string | number | null, kind: ReportColumnKind) => (v == null ? "" : kind === "money" ? (Number(v) / 100).toFixed(2) : v);
  return toCsv(
    r.columns.map((c) => (c.kind === "money" ? `${c.label} (INR)` : c.kind === "pct" ? `${c.label} (%)` : c.label)),
    r.rows.map((row) => r.columns.map((c) => cell(row[c.key] ?? null, c.kind))),
  );
}

/** Builds a report, stores the CSV and records the run. */
export async function runReport(key: AdminReportKey, opts: { months?: number; requestedByType: "ADMIN" | "SCHEDULE"; requestedById?: string | null; scheduleId?: string | null }) {
  const run = await prisma.reportRun.create({ data: { key, params: { months: opts.months ?? 6 }, requestedByType: opts.requestedByType, requestedById: opts.requestedById ?? null, scheduleId: opts.scheduleId ?? null } });
  try {
    const table = await buildReport(key, opts.months ?? 6);
    const fileKey = `reports/${key}/${run.id}.csv`;
    await storage.write(fileKey, Buffer.from(reportCsv(table)), "text/csv");
    await prisma.reportRun.update({ where: { id: run.id }, data: { status: "DONE", fileKey, rowCount: table.rows.length, finishedAt: new Date() } });
    return { run: await prisma.reportRun.findUniqueOrThrow({ where: { id: run.id } }), table };
  } catch (err) {
    await prisma.reportRun.update({ where: { id: run.id }, data: { status: "FAILED", error: String((err as Error).message ?? err).slice(0, 500), finishedAt: new Date() } });
    throw err;
  }
}

export function nextRunAt(frequency: "DAILY" | "WEEKLY" | "MONTHLY", from = new Date()) {
  // 07:00 India time: next day, next Monday, or the 1st of next month.
  const t = new Date(from.getTime() + IST);
  const at = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d, 7, 0) - IST);
  if (frequency === "DAILY") return at(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + 1);
  if (frequency === "WEEKLY") return at(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + (((8 - t.getUTCDay()) % 7) || 7));
  return at(t.getUTCFullYear(), t.getUTCMonth() + 1, 1);
}

/** report-schedule job: runs every schedule that is due. Email delivery waits on notifications; runs are kept. */
export async function runDueSchedules(now = new Date()) {
  const due = await prisma.reportSchedule.findMany({ where: { enabled: true, nextRunAt: { lte: now } } });
  let ran = 0;
  for (const s of due) {
    // Claim it first so two workers never run the same schedule.
    const claimed = await prisma.reportSchedule.updateMany({ where: { id: s.id, nextRunAt: s.nextRunAt }, data: { nextRunAt: nextRunAt(s.frequency, now), lastRunAt: now } });
    if (!claimed.count) continue;
    await runReport(s.key as AdminReportKey, { requestedByType: "SCHEDULE", scheduleId: s.id, months: s.frequency === "MONTHLY" ? 12 : 6 }).catch(() => undefined);
    ran++;
  }
  return { due: due.length, ran };
}
