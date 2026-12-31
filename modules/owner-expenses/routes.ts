/**
 * Owner expenses (owners only; tenants never see them).
 *   GET    /owner-expenses?fy&propertyId&category   the year's expenses, newest first, with totals
 *   POST   /owner-expenses                          record one
 *   PATCH  /owner-expenses/:id                      change one
 *   DELETE /owner-expenses/:id                      remove one
 *   GET    /reports/profit?fy&propertyId&format=json|csv|pdf   income against expenses
 */
import { Router, type Response } from "express";
import {
  fyLabel,
  fyOf,
  ownerExpenseInputSchema,
  ownerExpenseListQuerySchema,
  ownerExpenseUpdateSchema,
  ownerProfitQuerySchema,
  type OwnerExpenseListDTO,
} from "../../contracts";
import { istToday } from "../../lib/dates";
import { badRequest, notFound } from "../../lib/errors";
import { param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { authUser, requireAuth, requireRole } from "../../middleware/auth";
import { expenseDto, fyDates, ownerProfitCsv, ownerProfitPdf, ownerProfitReport, sumByCategory } from "./service";

export const ownerExpensesRouter = Router();
export const ownerProfitRouter = Router();
ownerExpensesRouter.use(requireAuth, requireRole("OWNER"));

/** A YYYY-MM-DD the schema accepted, as a DATE value; not after today in India. */
function spentOnDate(s: string) {
  const d = new Date(`${s}T00:00:00Z`);
  if (d > istToday()) throw badRequest("Validation failed", { fieldErrors: { spentOn: ["The date can't be in the future"] } });
  return d;
}

async function ownProperty(ownerId: string, id: string) {
  const p = await prisma.property.findFirst({ where: { id, ownerId, deletedAt: null }, select: { id: true, title: true } });
  if (!p) throw notFound("Property");
  return p;
}

async function ownExpense(ownerId: string, id: string) {
  const e = await prisma.ownerExpense.findUnique({ where: { id }, include: { property: { select: { title: true, deletedAt: true } } } });
  if (!e || e.ownerId !== ownerId || e.property.deletedAt) throw notFound("Expense");
  return e;
}

ownerExpensesRouter.get("/", async (req, res) => {
  const me = authUser(req);
  const q = parse(ownerExpenseListQuerySchema, req.query);
  const fy = q.fy ?? fyOf(istToday());
  const { start, end } = fyDates(fy);
  const rows = await prisma.ownerExpense.findMany({
    where: {
      ownerId: me.sub,
      property: { deletedAt: null },
      spentOn: { gte: start, lte: end },
      ...(q.propertyId ? { propertyId: q.propertyId } : {}),
      ...(q.category ? { category: q.category } : {}),
    },
    include: { property: { select: { title: true } } },
    orderBy: [{ spentOn: "desc" }, { createdAt: "desc" }],
    take: 1000,
  });
  const body: OwnerExpenseListDTO = {
    fy,
    fyLabel: fyLabel(fy),
    items: rows.map((e) => expenseDto(e, e.property.title)),
    totalPaise: rows.reduce((a, e) => a + e.amountPaise, 0),
    byCategory: sumByCategory(rows),
  };
  res.json(body);
});

ownerExpensesRouter.post("/", async (req, res) => {
  const me = authUser(req);
  const input = parse(ownerExpenseInputSchema, req.body);
  const p = await ownProperty(me.sub, input.propertyId);
  const e = await prisma.ownerExpense.create({
    data: { ownerId: me.sub, propertyId: p.id, category: input.category, amountPaise: input.amountPaise, note: input.note, spentOn: spentOnDate(input.spentOn) },
  });
  req.log.info({ expenseId: e.id }, "owner expense added");
  res.status(201).json(expenseDto(e, p.title));
});

ownerExpensesRouter.patch("/:id", async (req, res) => {
  const me = authUser(req);
  const input = parse(ownerExpenseUpdateSchema, req.body);
  const cur = await ownExpense(me.sub, param(req, "id"));
  const category = input.category ?? cur.category;
  const note = input.note === undefined ? cur.note : input.note;
  if (category === "OTHER" && !note) throw badRequest("Validation failed", { fieldErrors: { note: ["Say what the expense was for"] } });
  const e = await prisma.ownerExpense.update({
    where: { id: cur.id },
    data: { category, note, ...(input.amountPaise ? { amountPaise: input.amountPaise } : {}), ...(input.spentOn ? { spentOn: spentOnDate(input.spentOn) } : {}) },
  });
  res.json(expenseDto(e, cur.property.title));
});

ownerExpensesRouter.delete("/:id", async (req, res) => {
  const me = authUser(req);
  const cur = await ownExpense(me.sub, param(req, "id"));
  await prisma.ownerExpense.delete({ where: { id: cur.id } });
  req.log.info({ expenseId: cur.id }, "owner expense removed");
  res.status(204).end();
});

function sendFile(res: Response, buf: Buffer, type: string, name: string) {
  res.setHeader("Content-Type", type);
  res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.send(buf);
}

ownerProfitRouter.get("/profit", requireAuth, requireRole("OWNER"), async (req, res) => {
  const me = authUser(req);
  const q = parse(ownerProfitQuerySchema, req.query);
  if (q.propertyId) await ownProperty(me.sub, q.propertyId);
  const fy = q.fy ?? fyOf(istToday());
  const report = await ownerProfitReport(me.sub, fy, q.propertyId);
  if (q.format === "csv") return sendFile(res, Buffer.from(ownerProfitCsv(report)), "text/csv; charset=utf-8", `profit-FY${fy}.csv`);
  if (q.format === "pdf") {
    const u = await prisma.user.findUniqueOrThrow({ where: { id: me.sub }, select: { name: true, kycProfile: { select: { legalName: true } } } });
    return sendFile(res, await ownerProfitPdf(report, u.kycProfile?.legalName ?? u.name), "application/pdf", `profit-report-FY${fy}.pdf`);
  }
  res.json(report);
});
