/**
 * Admin stage 5: reports.
 *   GET   /admin/reports                    report cards with last run, city performance, schedules, recent runs
 *   GET   /admin/reports/:key?months        one report as a table (reports.read)
 *   POST  /admin/reports/:key/run           build it, save the CSV, record a run (reports.read; audited)
 *   GET   /admin/reports/runs/:id           a run with a 5-minute download link
 *   GET/POST/PATCH/DELETE /admin/reports/schedules   (reports.manage = super admin; audited as report.schedule)
 */
import { Router } from "express";
import type { ReportRun, ReportSchedule } from "../../generated/prisma/client";
import {
  ADMIN_REPORT_KEYS,
  ADMIN_REPORTS,
  adminReportRunSchema,
  reportScheduleInputSchema,
  reportScheduleUpdateSchema,
  type AdminReportKey,
  type AdminReportsOverviewDTO,
  type ReportRunDTO,
  type ReportScheduleDTO,
} from "../../contracts";
import { notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { storage } from "../../lib/storage";
import { buildReport, cityPerformance, nextRunAt, runReport } from "../reports/admin-reports";
import { recordAudit } from "./audit";
import { currentAdmin, requirePermission } from "./guard";

export const adminReportsRouter = Router();

function keyOf(raw: string): AdminReportKey {
  if (!(ADMIN_REPORT_KEYS as readonly string[]).includes(raw)) throw notFound("Report");
  return raw as AdminReportKey;
}

async function runDTOs(runs: ReportRun[]): Promise<ReportRunDTO[]> {
  const ids = [...new Set(runs.map((r) => r.requestedById).filter((x): x is string => !!x))];
  const admins = new Map((await prisma.admin.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((a) => [a.id, a.name]));
  return Promise.all(
    runs.map(async (r) => ({
      id: r.id,
      key: r.key as AdminReportKey,
      label: ADMIN_REPORTS[r.key as AdminReportKey]?.label ?? r.key,
      status: r.status,
      rowCount: r.rowCount,
      requestedBy: r.requestedByType === "SCHEDULE" ? "Schedule" : (admins.get(r.requestedById ?? "") ?? "Admin"),
      scheduleId: r.scheduleId,
      createdAt: r.createdAt.toISOString(),
      finishedAt: r.finishedAt?.toISOString() ?? null,
      error: r.error,
      downloadUrl: r.fileKey ? await storage.privateUrl(r.fileKey, 300) : null,
    })),
  );
}

async function scheduleDTOs(rows: ReportSchedule[]): Promise<ReportScheduleDTO[]> {
  const admins = new Map((await prisma.admin.findMany({ where: { id: { in: rows.map((r) => r.createdByAdminId) } }, select: { id: true, name: true } })).map((a) => [a.id, a]));
  return rows.map((s) => ({
    id: s.id, key: s.key as AdminReportKey, label: ADMIN_REPORTS[s.key as AdminReportKey]?.label ?? s.key, frequency: s.frequency, recipients: s.recipients, enabled: s.enabled,
    nextRunAt: s.nextRunAt.toISOString(), lastRunAt: s.lastRunAt?.toISOString() ?? null, createdBy: admins.get(s.createdByAdminId) ?? null,
  }));
}

adminReportsRouter.get("/", async (_req, res) => {
  const [runs, schedules, cities] = await Promise.all([
    prisma.reportRun.findMany({ orderBy: { createdAt: "desc" }, take: 20 }),
    prisma.reportSchedule.findMany({ orderBy: { createdAt: "asc" } }),
    cityPerformance(),
  ]);
  const runList = await runDTOs(runs);
  const body: AdminReportsOverviewDTO = {
    reports: ADMIN_REPORT_KEYS.map((key) => ({ key, ...ADMIN_REPORTS[key], lastRun: runList.find((r) => r.key === key && r.status === "DONE") ?? null })),
    cities,
    schedules: await scheduleDTOs(schedules),
    runs: runList,
    emailDelivery: false,
  };
  res.json(body);
});

adminReportsRouter.get("/runs/:id", async (req, res) => {
  const r = await prisma.reportRun.findUnique({ where: { id: param(req, "id") } });
  if (!r) throw notFound("Report run");
  res.json((await runDTOs([r]))[0]);
});

// ---------- Schedules (super admin) ----------
adminReportsRouter.get("/schedules", async (_req, res) => {
  res.json({ items: await scheduleDTOs(await prisma.reportSchedule.findMany({ orderBy: { createdAt: "asc" } })) });
});

adminReportsRouter.post("/schedules", requirePermission("reports.manage"), async (req, res) => {
  const admin = currentAdmin(req);
  const input = parse(reportScheduleInputSchema, req.body);
  const s = await prisma.$transaction(async (tx) => {
    const row = await tx.reportSchedule.create({ data: { key: input.key, frequency: input.frequency, recipients: input.recipients, enabled: input.enabled, nextRunAt: nextRunAt(input.frequency), createdByAdminId: admin.id } });
    await recordAudit(tx, req, { action: "report.schedule", targetType: "report_schedule", targetId: row.id, targetLabel: `${ADMIN_REPORTS[input.key].label}, ${input.frequency.toLowerCase()}`, note: `Created for ${input.recipients.join(", ")}` });
    return row;
  });
  res.status(201).json((await scheduleDTOs([s]))[0]);
});

adminReportsRouter.patch("/schedules/:id", requirePermission("reports.manage"), async (req, res) => {
  const input = parse(reportScheduleUpdateSchema, req.body);
  const old = await prisma.reportSchedule.findUnique({ where: { id: param(req, "id") } });
  if (!old) throw notFound("Schedule");
  const frequency = input.frequency ?? old.frequency;
  const s = await prisma.$transaction(async (tx) => {
    const row = await tx.reportSchedule.update({
      where: { id: old.id },
      data: { ...input, ...(input.frequency && input.frequency !== old.frequency ? { nextRunAt: nextRunAt(frequency) } : {}), ...(input.enabled && !old.enabled ? { nextRunAt: nextRunAt(frequency) } : {}) },
    });
    const what = [input.enabled === false ? "paused" : input.enabled === true && !old.enabled ? "resumed" : null, input.frequency ? `now ${input.frequency.toLowerCase()}` : null, input.recipients ? `recipients: ${input.recipients.join(", ")}` : null].filter(Boolean).join("; ");
    await recordAudit(tx, req, { action: "report.schedule", targetType: "report_schedule", targetId: row.id, targetLabel: `${ADMIN_REPORTS[row.key as AdminReportKey].label}, ${row.frequency.toLowerCase()}`, note: what || "Updated" });
    return row;
  });
  res.json((await scheduleDTOs([s]))[0]);
});

adminReportsRouter.delete("/schedules/:id", requirePermission("reports.manage"), async (req, res) => {
  const old = await prisma.reportSchedule.findUnique({ where: { id: param(req, "id") } });
  if (!old) throw notFound("Schedule");
  await prisma.$transaction(async (tx) => {
    await tx.reportRun.updateMany({ where: { scheduleId: old.id }, data: { scheduleId: null } });
    await tx.reportSchedule.delete({ where: { id: old.id } });
    await recordAudit(tx, req, { action: "report.schedule", targetType: "report_schedule", targetId: old.id, targetLabel: `${ADMIN_REPORTS[old.key as AdminReportKey].label}, ${old.frequency.toLowerCase()}`, note: "Deleted" });
  });
  res.status(204).end();
});

// ---------- Reports ----------
adminReportsRouter.get("/:key", async (req, res) => {
  const { months } = parse(adminReportRunSchema, req.query);
  res.json(await buildReport(keyOf(param(req, "key")), months));
});

adminReportsRouter.post("/:key/run", async (req, res) => {
  const admin = currentAdmin(req);
  const key = keyOf(param(req, "key"));
  const { months } = parse(adminReportRunSchema, { ...req.query, ...(req.body ?? {}) });
  const { run, table } = await runReport(key, { months, requestedByType: "ADMIN", requestedById: admin.id });
  await recordAudit(prisma, req, { action: "report.run", targetType: "report", targetId: run.id, targetLabel: ADMIN_REPORTS[key].label, note: `${table.rows.length} rows, ${months} months` });
  res.status(201).json({ run: (await runDTOs([run]))[0], table });
});
