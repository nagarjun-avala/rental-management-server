/**
 * Owner expenses and the profit report.
 *
 * Income is cash basis, from what HomeLedger already records: payments received on rent invoices in the financial
 * year (rent, maintenance, utility bills and late fees; deposits are not income) plus deposit deductions the owner
 * kept at move-out. Repair credits given to tenants already lower what was received, so they aren't counted again.
 * Expenses are what the owner recorded here. Profit = income - expenses. Deleted homes are left out, like the
 * income report.
 */
import type { OwnerExpense } from "../../generated/prisma/client";
import {
  fyLabel,
  fyRange,
  OWNER_EXPENSE_CATEGORIES,
  OWNER_EXPENSE_LABELS,
  ownerExpenseLabel,
  type OwnerExpenseCategory,
  type OwnerExpenseDTO,
  type OwnerProfitMonth,
  type OwnerProfitReportDTO,
  type OwnerProfitRow,
} from "../../contracts";
import { addDays, istToday, ym, ymd } from "../../lib/dates";
import { day, footer, header, render, rows, rs, section, table } from "../../lib/pdf";
import { prisma } from "../../lib/prisma";
import { toCsv } from "../documents/service";

const IST_OFFSET_MS = 330 * 60_000;

export const expenseDto = (e: OwnerExpense, propertyTitle: string): OwnerExpenseDTO => ({
  id: e.id,
  propertyId: e.propertyId,
  propertyTitle,
  category: e.category,
  label: ownerExpenseLabel(e),
  note: e.note,
  amountPaise: e.amountPaise,
  spentOn: ymd(e.spentOn),
  createdAt: e.createdAt.toISOString(),
});

export function sumByCategory(items: { category: OwnerExpenseCategory; amountPaise: number }[]) {
  const out: Partial<Record<OwnerExpenseCategory, number>> = {};
  for (const e of items) out[e.category] = (out[e.category] ?? 0) + e.amountPaise;
  return out;
}

/** The financial year's dates as DATE values (UTC midnight). */
export function fyDates(fy: number) {
  const { from, to } = fyRange(fy);
  return { from, to, start: new Date(from), end: new Date(to) };
}

/** Months of the financial year up to today (all 12 for a past year). */
function fyMonths(fy: number) {
  const today = istToday();
  const out: string[] = [];
  for (let i = 0; i < 12; i++) {
    const d = new Date(Date.UTC(fy, 3 + i, 1));
    if (d > today) break;
    out.push(ym(d));
  }
  return out;
}

export async function ownerProfitReport(ownerId: string, fy: number, propertyId?: string): Promise<OwnerProfitReportDTO> {
  const { from, to, start, end } = fyDates(fy);
  const props = await prisma.property.findMany({
    where: { ownerId, deletedAt: null, ...(propertyId ? { id: propertyId } : {}) },
    select: { id: true, title: true },
    orderBy: { createdAt: "asc" },
  });
  const ids = props.map((p) => p.id);
  // paidAt is a timestamp; the year is IST calendar days.
  const paidFrom = new Date(start.getTime() - IST_OFFSET_MS);
  const paidTo = new Date(addDays(end, 1).getTime() - IST_OFFSET_MS);
  const [payments, settlements, expenses] = await Promise.all([
    prisma.payment.findMany({
      where: { status: { in: ["CAPTURED", "CONFIRMED"] }, paidAt: { gte: paidFrom, lt: paidTo }, invoice: { kind: "RENT" }, lease: { propertyId: { in: ids } } },
      select: { amountPaise: true, paidAt: true, lease: { select: { propertyId: true } } },
    }),
    prisma.depositSettlement.findMany({
      where: { status: { in: ["AGREED", "REFUNDED"] }, agreedAt: { gte: start, lt: addDays(end, 1) }, lease: { propertyId: { in: ids } } },
      select: { deductionsPaise: true, agreedAt: true, lease: { select: { propertyId: true } } },
    }),
    prisma.ownerExpense.findMany({ where: { ownerId, propertyId: { in: ids }, spentOn: { gte: start, lte: end } }, select: { propertyId: true, category: true, amountPaise: true, spentOn: true } }),
  ]);

  const months = new Map<string, OwnerProfitMonth>(fyMonths(fy).map((m) => [m, { month: m, incomePaise: 0, expensesPaise: 0, profitPaise: 0 }]));
  const bump = (m: string, k: "incomePaise" | "expensesPaise", v: number) => {
    const row = months.get(m);
    if (row) row[k] += v;
  };
  for (const p of payments) if (p.paidAt) bump(ym(istToday(p.paidAt)), "incomePaise", p.amountPaise);
  for (const s of settlements) if (s.agreedAt) bump(ym(istToday(s.agreedAt)), "incomePaise", s.deductionsPaise);
  for (const e of expenses) bump(ym(e.spentOn), "expensesPaise", e.amountPaise);
  for (const m of months.values()) m.profitPaise = m.incomePaise - m.expensesPaise;

  const rowsOut: OwnerProfitRow[] = props.map((p) => {
    const receivedPaise = payments.filter((x) => x.lease.propertyId === p.id).reduce((a, x) => a + x.amountPaise, 0);
    const depositDeductionsPaise = settlements.filter((x) => x.lease.propertyId === p.id).reduce((a, x) => a + x.deductionsPaise, 0);
    const mine = expenses.filter((x) => x.propertyId === p.id);
    const expensesPaise = mine.reduce((a, x) => a + x.amountPaise, 0);
    const incomePaise = receivedPaise + depositDeductionsPaise;
    return { propertyId: p.id, title: p.title, receivedPaise, depositDeductionsPaise, incomePaise, expensesPaise, byCategory: sumByCategory(mine), profitPaise: incomePaise - expensesPaise };
  });
  const total = (k: "receivedPaise" | "depositDeductionsPaise" | "incomePaise" | "expensesPaise" | "profitPaise") => rowsOut.reduce((a, r) => a + r[k], 0);
  const totals = {
    receivedPaise: total("receivedPaise"),
    depositDeductionsPaise: total("depositDeductionsPaise"),
    incomePaise: total("incomePaise"),
    expensesPaise: total("expensesPaise"),
    byCategory: sumByCategory(expenses),
    profitPaise: total("profitPaise"),
  };

  const propertyTaxPaise = totals.byCategory.PROPERTY_TAX ?? 0;
  const loanInterestPaise = totals.byCategory.LOAN_INTEREST ?? 0;
  const netAnnualValuePaise = Math.max(0, totals.receivedPaise - propertyTaxPaise);
  const standardDeductionPaise = Math.round(netAnnualValuePaise * 0.3);
  return {
    fy,
    fyLabel: fyLabel(fy),
    from,
    to,
    rows: rowsOut,
    totals,
    months: [...months.values()],
    taxView: {
      rentReceivedPaise: totals.receivedPaise,
      propertyTaxPaise,
      netAnnualValuePaise,
      standardDeductionPaise,
      loanInterestPaise,
      incomeFromHousePropertyPaise: netAnnualValuePaise - standardDeductionPaise - loanInterestPaise,
    },
    generatedAt: new Date().toISOString(),
  };
}

const rupees = (p: number) => (p / 100).toFixed(2);

export function ownerProfitCsv(r: OwnerProfitReportDTO) {
  const head = ["Property", "Received (INR)", "Deposit deductions (INR)", "Income (INR)", ...OWNER_EXPENSE_CATEGORIES.map((c) => `${OWNER_EXPENSE_LABELS[c]} (INR)`), "Expenses (INR)", "Profit (INR)"];
  const line = (title: string, x: OwnerProfitReportDTO["totals"]) => [
    title,
    rupees(x.receivedPaise),
    rupees(x.depositDeductionsPaise),
    rupees(x.incomePaise),
    ...OWNER_EXPENSE_CATEGORIES.map((c) => rupees(x.byCategory[c] ?? 0)),
    rupees(x.expensesPaise),
    rupees(x.profitPaise),
  ];
  return toCsv(head, [...r.rows.map((x) => line(x.title, x)), line("Total", r.totals)]);
}

const signed = (p: number) => (p < 0 ? `- ${rs(-p)}` : rs(p));
const monthName = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString("en-IN", { month: "short", year: "numeric", timeZone: "UTC" });

export function ownerProfitPdf(r: OwnerProfitReportDTO, ownerName: string) {
  return render(`Profit report ${r.fyLabel}`, (doc) => {
    header(doc, "Profit report", `${ownerName} · ${r.fyLabel} (${day(r.from)} to ${day(r.to)})`);
    rows(doc, [
      ["Rent received", rs(r.totals.receivedPaise)],
      ["Deposit deductions kept", rs(r.totals.depositDeductionsPaise)],
      ["Total income", rs(r.totals.incomePaise)],
      ["Total expenses", rs(r.totals.expensesPaise)],
      [r.totals.profitPaise < 0 ? "Loss" : "Profit", signed(r.totals.profitPaise)],
    ]);
    const cats = OWNER_EXPENSE_CATEGORIES.filter((c) => r.totals.byCategory[c]);
    if (cats.length) {
      section(doc, "Expenses by type");
      rows(doc, cats.map((c) => [OWNER_EXPENSE_LABELS[c], rs(r.totals.byCategory[c] ?? 0)]));
    }
    section(doc, "By property");
    table(
      doc,
      [{ label: "Property", width: 0.34 }, { label: "Income", width: 0.22, align: "right" }, { label: "Expenses", width: 0.22, align: "right" }, { label: "Profit", width: 0.22, align: "right" }],
      r.rows.map((x) => [x.title, rs(x.incomePaise), rs(x.expensesPaise), signed(x.profitPaise)]),
    );
    if (r.months.length) {
      section(doc, "By month");
      table(
        doc,
        [{ label: "Month", width: 0.34 }, { label: "Income", width: 0.22, align: "right" }, { label: "Expenses", width: 0.22, align: "right" }, { label: "Profit", width: 0.22, align: "right" }],
        r.months.map((m) => [monthName(m.month), rs(m.incomePaise), rs(m.expensesPaise), signed(m.profitPaise)]),
      );
    }
    section(doc, "Income from house property (rough guide)");
    rows(doc, [
      ["Rent received", rs(r.taxView.rentReceivedPaise)],
      ["Less property tax paid", rs(r.taxView.propertyTaxPaise)],
      ["Net annual value", rs(r.taxView.netAnnualValuePaise)],
      ["Less 30% standard deduction", rs(r.taxView.standardDeductionPaise)],
      ["Less home loan interest", rs(r.taxView.loanInterestPaise)],
      ["Income from house property", signed(r.taxView.incomeFromHousePropertyPaise)],
    ]);
    footer(
      doc,
      `Generated ${day(r.generatedAt)}. Income is rent-invoice payments received in the year plus deposit deductions kept (deposits are not income); expenses are what you recorded in HomeLedger. Not tax advice: check with a tax professional. Amounts in Indian rupees.`,
    );
  });
}
