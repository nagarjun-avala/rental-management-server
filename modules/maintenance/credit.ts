/**
 * Repair credit (D3.1): an approved tenant-paid repair becomes credit the owner owes the tenant.
 * - Cap (Advaith, 2026-12-08): one platform setting admins change in the console (default 30%); an owner can
 *   override it for each of their own properties. Read when each invoice is issued.
 * - Credit comes off the next rent invoices issued, oldest credit first, at most the cap % of one month's rent per invoice;
 *   the rest carries forward. Deposit invoices never take credit and an invoice never goes negative.
 * - Already-issued invoices are frozen; a voided invoice gives its credit back.
 * - Whatever is left at move-out is returned with the deposit.
 *
 * Ledger: granted  Dr OWNER_RENT / Cr REPAIR_CREDIT
 *         applied  Dr REPAIR_CREDIT / Cr TENANT_RECEIVABLE (the invoice is issued at full value, then reduced)
 *         settled  Dr REPAIR_CREDIT / Cr DEPOSIT_HELD (added to the deposit refund)
 */
import type { Lease, Prisma, RentInvoice } from "../../generated/prisma/client";
import { creditCapPaise, invoiceNo, type LeaseCreditDTO } from "../../contracts";
import { post } from "../../lib/ledger";
import { prisma } from "../../lib/prisma";
import { config } from "../../config";
import { memoLocal } from "../../lib/cache";
import { escalatedRent } from "../billing/schedule";
import { istToday } from "../../lib/dates";
import { leaseChain } from "../leases/renewal";

type Tx = Prisma.TransactionClient;

/** Serialises credit changes on one lease (billing, approvals and move-out can run at the same time). */
export async function lockLease(tx: Tx, leaseId: string) {
  await tx.$executeRaw`SELECT 1 FROM "leases" WHERE "id" = ${leaseId} FOR UPDATE`;
}

export interface GrantInput {
  leaseId: string;
  amountPaise: number;
  memo: string;
  /** Unique per business event, e.g. expense:<id>:approve. */
  idemKey: string;
  expenseId?: string;
  disputeId?: string;
}

/** Grants credit once per idemKey. Returns the credit row, or null if already granted / nothing to grant. */
export async function grantCredit(tx: Tx, g: GrantInput) {
  if (g.amountPaise <= 0) return null;
  const posted = await post(tx, {
    idemKey: g.idemKey,
    kind: "REPAIR_CREDIT_GRANTED",
    leaseId: g.leaseId,
    memo: g.memo,
    lines: [["OWNER_RENT", g.amountPaise], ["REPAIR_CREDIT", -g.amountPaise]],
  });
  if (!posted) return null;
  return tx.repairCredit.create({ data: { leaseId: g.leaseId, amountPaise: g.amountPaise, memo: g.memo, expenseId: g.expenseId, disputeId: g.disputeId } });
}

/** Pure: which credits a new invoice uses, oldest first, within the cap and the invoice amount. */
export function planCreditUse(credits: { id: string; remainingPaise: number }[], capPaise: number, invoicePaise: number) {
  let room = Math.max(0, Math.min(capPaise, invoicePaise));
  const uses: { creditId: string; amountPaise: number }[] = [];
  for (const c of credits) {
    if (room <= 0) break;
    const take = Math.min(room, c.remainingPaise);
    if (take > 0) {
      uses.push({ creditId: c.id, amountPaise: take });
      room -= take;
    }
  }
  return uses;
}

/** Unused credit on this lease and, after a renewal, on the leases before it. */
async function openCredits(tx: Tx | typeof prisma, leaseId: string) {
  const rows = await tx.repairCredit.findMany({ where: { leaseId: { in: await leaseChain(tx, leaseId) } }, orderBy: { createdAt: "asc" } });
  return rows.map((c) => ({ ...c, remainingPaise: c.amountPaise - c.appliedPaise - c.settledPaise })).filter((c) => c.remainingPaise > 0);
}

/** Monthly rent in force for a period (escalated, not prorated): the base for the per-invoice cap. */
export const monthlyRentFor = (lease: Pick<Lease, "rentPaise" | "escalationBps" | "startDate">, periodStart: Date) =>
  escalatedRent(lease.rentPaise, lease.escalationBps, lease.startDate, periodStart);

export const DEFAULT_CAP_BPS = 3000;

export const PLATFORM_SETTINGS_KEY = "settings:platform";

/**
 * The platform's default cap (admins set it). Plain reads come from a short in-memory cache (cleared when an admin
 * changes the setting); reads inside a transaction (invoices, credits) always go to the database.
 */
export async function platformCapBps(tx: Tx | typeof prisma = prisma) {
  const read = async () => (await tx.platformSettings.findUnique({ where: { id: 1 } }))?.repairCreditCapBps ?? DEFAULT_CAP_BPS;
  if (tx !== prisma) return read();
  return memoLocal(PLATFORM_SETTINGS_KEY, config.CACHE_SETTINGS_TTL_SECONDS, read);
}

/** The cap in force for a property: the owner's override, else the platform default. */
export async function effectiveCapBps(tx: Tx | typeof prisma, propertyId: string) {
  const [p, platform] = await Promise.all([tx.property.findUnique({ where: { id: propertyId }, select: { repairCreditCapBps: true } }), platformCapBps(tx)]);
  return p?.repairCreditCapBps != null
    ? { bps: p.repairCreditCapBps, source: "PROPERTY" as const, platformBps: platform }
    : { bps: platform, source: "PLATFORM" as const, platformBps: platform };
}

/** Call inside the invoice's transaction, after lockLease, before creating the invoice. */
export async function planForInvoice(tx: Tx, lease: Lease, periodStart: Date, invoicePaise: number) {
  const cap = creditCapPaise(monthlyRentFor(lease, periodStart), (await effectiveCapBps(tx, lease.propertyId)).bps);
  // The old and new lease can be billed side by side: lock the earlier ones too before spending their credit.
  for (const id of (await leaseChain(tx, lease.id)).slice(1)) await lockLease(tx, id);
  return planCreditUse(await openCredits(tx, lease.id), cap, invoicePaise);
}

/** Records the planned credit use on a freshly created invoice and posts it. */
export async function recordCreditUse(tx: Tx, inv: RentInvoice, uses: { creditId: string; amountPaise: number }[]) {
  const total = uses.reduce((s, u) => s + u.amountPaise, 0);
  if (!total) return;
  for (const u of uses) {
    await tx.repairCredit.update({ where: { id: u.creditId }, data: { appliedPaise: { increment: u.amountPaise } } });
    await tx.invoiceCredit.create({ data: { invoiceId: inv.id, creditId: u.creditId, amountPaise: u.amountPaise } });
  }
  await post(tx, {
    idemKey: `invoice:${inv.id}:credit`,
    kind: "REPAIR_CREDIT_APPLIED",
    leaseId: inv.leaseId,
    invoiceId: inv.id,
    memo: `Repair credit on ${invoiceNo(inv.seq)}`,
    occurredAt: inv.issuedAt,
    lines: [["REPAIR_CREDIT", total], ["TENANT_RECEIVABLE", -total]],
  });
}

/** A voided invoice hands its credit back so the next invoice can use it. Returns the paise restored. */
export async function restoreCredits(tx: Tx, invoiceId: string) {
  const rows = await tx.invoiceCredit.findMany({ where: { invoiceId } });
  for (const r of rows) {
    await tx.repairCredit.update({ where: { id: r.creditId }, data: { appliedPaise: { decrement: r.amountPaise } } });
  }
  await tx.invoiceCredit.deleteMany({ where: { invoiceId } });
  return rows.reduce((s, r) => s + r.amountPaise, 0);
}

/** Move-out: every unused credit is added to the deposit refund. Returns the paise settled. */
export async function settleRemainingCredits(tx: Tx, leaseId: string, settlementId: string) {
  await lockLease(tx, leaseId);
  const open = await openCredits(tx, leaseId);
  const total = open.reduce((s, c) => s + c.remainingPaise, 0);
  if (!total) return 0;
  for (const c of open) await tx.repairCredit.update({ where: { id: c.id }, data: { settledPaise: { increment: c.remainingPaise } } });
  await post(tx, {
    idemKey: `deposit:${settlementId}:credits`,
    kind: "DEPOSIT_CREDIT_SETTLED",
    leaseId,
    memo: "Unused repair credit returned with the deposit",
    lines: [["REPAIR_CREDIT", total], ["DEPOSIT_HELD", -total]],
  });
  return total;
}

export async function remainingCredit(leaseId: string) {
  return (await openCredits(prisma, leaseId)).reduce((s, c) => s + c.remainingPaise, 0);
}

export async function leaseCreditSummary(lease: Lease): Promise<LeaseCreditDTO> {
  const chain = await leaseChain(prisma, lease.id);
  const [rows, pending] = await Promise.all([
    prisma.repairCredit.findMany({
      where: { leaseId: { in: chain } },
      orderBy: { createdAt: "asc" },
      include: { invoices: { include: { invoice: { select: { seq: true, periodStart: true } } }, orderBy: { createdAt: "asc" } } },
    }),
    prisma.repairExpense.aggregate({ where: { leaseId: lease.id, status: "PENDING" }, _sum: { amountPaise: true } }),
  ]);
  const capSetting = await effectiveCapBps(prisma, lease.propertyId);
  const cap = creditCapPaise(monthlyRentFor(lease, istToday()), capSetting.bps);
  const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((s, r) => s + f(r), 0);
  const remaining = sum((r) => r.amountPaise - r.appliedPaise - r.settledPaise);
  return {
    leaseId: lease.id,
    capBps: capSetting.bps,
    capSource: capSetting.source,
    capPaise: cap,
    grantedPaise: sum((r) => r.amountPaise),
    appliedPaise: sum((r) => r.appliedPaise),
    settledPaise: sum((r) => r.settledPaise),
    remainingPaise: remaining,
    nextInvoiceCreditPaise: Math.min(cap, remaining),
    pendingClaimsPaise: pending._sum.amountPaise ?? 0,
    credits: rows
      .map((r) => ({
        id: r.id,
        memo: r.memo,
        amountPaise: r.amountPaise,
        appliedPaise: r.appliedPaise,
        settledPaise: r.settledPaise,
        remainingPaise: r.amountPaise - r.appliedPaise - r.settledPaise,
        expenseId: r.expenseId,
        createdAt: r.createdAt.toISOString(),
        invoices: r.invoices.map((i) => ({ invoiceId: i.invoiceId, number: invoiceNo(i.invoice.seq), amountPaise: i.amountPaise, periodStart: i.invoice.periodStart.toISOString().slice(0, 10) })),
      }))
      .reverse(),
  };
}
