/**
 * Owner expense tracking: what an owner spends on a home (property tax, society fees, repairs, insurance, loan
 * interest...) and the profit report that sets those costs against the rent received.
 */
import { z } from "zod";

/** Keep in sync with prisma OwnerExpenseCategory. */
export const OWNER_EXPENSE_CATEGORIES = [
  "PROPERTY_TAX",
  "SOCIETY_FEES",
  "REPAIRS",
  "INSURANCE",
  "LOAN_INTEREST",
  "UTILITIES",
  "BROKERAGE",
  "LEGAL",
  "OTHER",
] as const;
export type OwnerExpenseCategory = (typeof OWNER_EXPENSE_CATEGORIES)[number];
export const OWNER_EXPENSE_LABELS: Record<OwnerExpenseCategory, string> = {
  PROPERTY_TAX: "Property tax",
  SOCIETY_FEES: "Society fees",
  REPAIRS: "Repairs and upkeep",
  INSURANCE: "Insurance",
  LOAN_INTEREST: "Home loan interest",
  UTILITIES: "Utility bills",
  BROKERAGE: "Brokerage",
  LEGAL: "Agreement and legal",
  OTHER: "Other",
};
/** Shown under the category picker. */
export const OWNER_EXPENSE_HINTS: Record<OwnerExpenseCategory, string> = {
  PROPERTY_TAX: "Municipal tax paid to the city corporation",
  SOCIETY_FEES: "Maintenance charges, sinking fund, parking paid to the society",
  REPAIRS: "Painting, plumbing, appliances and other work you paid for",
  INSURANCE: "Home or contents insurance premium",
  LOAN_INTEREST: "Interest part of your home loan EMI (not the principal)",
  UTILITIES: "Electricity, water or gas bills you paid for the home",
  BROKERAGE: "Broker or listing fees for finding a tenant",
  LEGAL: "Stamp duty, registration, notary or lawyer fees",
  OTHER: "Anything else; say what it was",
};
export const ownerExpenseLabel = (e: { category: OwnerExpenseCategory; note: string | null }) =>
  e.note ? `${OWNER_EXPENSE_LABELS[e.category]} · ${e.note}` : OWNER_EXPENSE_LABELS[e.category];

const ymdDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-04-15").refine((s) => !Number.isNaN(Date.parse(s)), "That date doesn't exist");

export const ownerExpenseInputSchema = z
  .object({
    propertyId: z.string().min(1).max(40),
    category: z.enum(OWNER_EXPENSE_CATEGORIES),
    amountPaise: z.number().int().positive("Enter an amount").max(10_000_000_00, "That's more than ₹1 crore"),
    /** Day the money was paid, IST calendar date. Not in the future. */
    spentOn: ymdDate,
    note: z.string().trim().max(200).optional().nullable().transform((v) => v || null),
  })
  .refine((v) => v.category !== "OTHER" || v.note, { message: "Say what the expense was for", path: ["note"] });
export type OwnerExpenseInput = z.input<typeof ownerExpenseInputSchema>;

/** Edit: same fields, all optional (the home can't change; delete and add again instead). */
export const ownerExpenseUpdateSchema = z
  .object({
    category: z.enum(OWNER_EXPENSE_CATEGORIES).optional(),
    amountPaise: z.number().int().positive("Enter an amount").max(10_000_000_00, "That's more than ₹1 crore").optional(),
    spentOn: ymdDate.optional(),
    note: z.string().trim().max(200).optional().nullable().transform((v) => (v === undefined ? undefined : v || null)),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: "Nothing to change" });
export type OwnerExpenseUpdate = z.input<typeof ownerExpenseUpdateSchema>;

export const ownerExpenseListQuerySchema = z.object({
  fy: z.coerce.number().int().min(2000).max(2100).optional(),
  propertyId: z.string().max(64).optional(),
  category: z.enum(OWNER_EXPENSE_CATEGORIES).optional(),
});

export interface OwnerExpenseDTO {
  id: string;
  propertyId: string;
  propertyTitle: string;
  category: OwnerExpenseCategory;
  /** ownerExpenseLabel(): "Property tax · Half-year 1". */
  label: string;
  note: string | null;
  amountPaise: number;
  /** YYYY-MM-DD */
  spentOn: string;
  createdAt: string;
}
export interface OwnerExpenseListDTO {
  fy: number;
  fyLabel: string;
  items: OwnerExpenseDTO[];
  totalPaise: number;
  byCategory: Partial<Record<OwnerExpenseCategory, number>>;
}

// --------------------------------------------------------------------------------------------
// Profit report
// --------------------------------------------------------------------------------------------
export const ownerProfitQuerySchema = z.object({
  fy: z.coerce.number().int().min(2000).max(2100).optional(),
  propertyId: z.string().max(64).optional(),
  format: z.enum(["json", "csv", "pdf"]).default("json"),
});

export interface OwnerProfitRow {
  propertyId: string;
  title: string;
  /** Rent-invoice payments received in the year (rent, maintenance, utility bills, late fees). Deposits excluded. */
  receivedPaise: number;
  /** Deposit deductions the owner kept at move-out (agreed or refunded settlements). */
  depositDeductionsPaise: number;
  /** receivedPaise + depositDeductionsPaise */
  incomePaise: number;
  expensesPaise: number;
  byCategory: Partial<Record<OwnerExpenseCategory, number>>;
  /** incomePaise - expensesPaise; negative = loss. */
  profitPaise: number;
}
export interface OwnerProfitMonth {
  /** YYYY-MM */
  month: string;
  incomePaise: number;
  expensesPaise: number;
  profitPaise: number;
}
/**
 * Rough "income from house property" view for Indian income tax (let-out home), from the numbers above:
 * annual value = rent received - property tax paid; 30% standard deduction on that; then home loan interest.
 * A guide only, not tax advice (e.g. it doesn't apply the ₹2 lakh loss set-off limit or co-ownership shares).
 */
export interface HousePropertyTaxView {
  rentReceivedPaise: number;
  propertyTaxPaise: number;
  netAnnualValuePaise: number;
  standardDeductionPaise: number;
  loanInterestPaise: number;
  /** Can be negative (a loss). */
  incomeFromHousePropertyPaise: number;
}
export interface OwnerProfitReportDTO {
  fy: number;
  fyLabel: string;
  from: string;
  to: string;
  rows: OwnerProfitRow[];
  totals: Omit<OwnerProfitRow, "propertyId" | "title">;
  /** April to March; months after today are left out. */
  months: OwnerProfitMonth[];
  taxView: HousePropertyTaxView;
  generatedAt: string;
}
