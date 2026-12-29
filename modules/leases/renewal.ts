/**
 * Lease renewals. A renewal is a new lease with renewedFromId set to the one it follows. While the older lease is
 * still running, both are ACTIVE once the tenant accepts (the older one gets renewedAt and runs to its end date).
 *
 * The deposit moves with the tenancy: unless the old deposit was already settled, the renewal is marked
 * depositCarried, only an increase is billed, and the settlement at the final move-out covers the whole chain.
 */
import type { Lease, LeaseStatus, Prisma } from "../../generated/prisma/client";
import { RENEWAL_WINDOW_DAYS } from "../../contracts";
import { addDays, istToday } from "../../lib/dates";
import { conflict, badRequest } from "../../lib/errors";
import { prisma } from "../../lib/prisma";

type Db = Prisma.TransactionClient | typeof prisma;

const OPEN: LeaseStatus[] = ["PENDING_TENANT", "ACTIVE", "NOTICE"];

/** The last day the earlier lease covers. */
export const lastDayOf = (l: Pick<Lease, "endDate" | "moveOutDate" | "endedAt">) => l.moveOutDate ?? (l.endedAt && istToday(l.endedAt) < l.endDate ? istToday(l.endedAt) : l.endDate);

/** This lease and the ones it renews, newest first. With `deposit`, only as far back as the deposit was carried. */
export async function leaseChain(db: Db, leaseId: string, deposit = false): Promise<string[]> {
  const ids = [leaseId];
  let next = await db.lease.findUnique({ where: { id: leaseId }, select: { renewedFromId: true, depositCarried: true } });
  while (next?.renewedFromId && (!deposit || next.depositCarried) && !ids.includes(next.renewedFromId)) {
    ids.push(next.renewedFromId);
    next = await db.lease.findUnique({ where: { id: next.renewedFromId }, select: { renewedFromId: true, depositCarried: true } });
  }
  return ids;
}

/** True when this lease's deposit now sits against its renewal, so it isn't settled here. */
export async function depositMovedOn(db: Db, leaseId: string) {
  return (await db.lease.count({ where: { renewedFromId: leaseId, depositCarried: true, status: { not: "CANCELLED" } } })) > 0;
}

async function settlementOf(db: Db, leaseId: string) {
  return db.depositSettlement.findUnique({ where: { leaseId }, select: { status: true } });
}

/** Can this lease be renewed at all right now? */
export async function assertRenewable(db: Db, from: Lease) {
  if (from.status === "NOTICE") throw conflict("Notice has been given on this lease, so it can't be renewed");
  if (from.status !== "ACTIVE" && from.status !== "ENDED") throw conflict("Only a running or ended lease can be renewed");
  if (from.status === "ACTIVE" && from.endDate > addDays(istToday(), RENEWAL_WINDOW_DAYS)) {
    throw conflict(`You can renew in the last ${RENEWAL_WINDOW_DAYS} days of the lease`);
  }
}

/**
 * The rules a renewal's terms must meet, checked when it is drafted, sent and accepted.
 * Returns whether the old deposit carries over to it.
 */
export async function checkRenewal(db: Db, renewal: Pick<Lease, "startDate" | "depositPaise" | "propertyId"> & { id?: string }, from: Lease): Promise<{ depositCarried: boolean }> {
  if (from.status === "NOTICE") throw conflict("Notice has been given on the current lease, so it can't be renewed");
  if (from.status !== "ACTIVE" && from.status !== "ENDED") throw conflict("The lease being renewed is no longer running or ended");
  const last = lastDayOf(from);
  if (renewal.startDate <= last) throw badRequest(`The renewal must start after ${last.toISOString().slice(0, 10)}, when the current lease ends`);
  const other = await db.lease.count({
    where: { propertyId: renewal.propertyId, id: { notIn: [from.id, ...(renewal.id ? [renewal.id] : [])] }, status: { in: OPEN }, renewedAt: null },
  });
  if (other) throw conflict("This property already has a lease that is pending, active or in notice");
  const s = await settlementOf(db, from.id);
  if (s?.status === "PROPOSED" || s?.status === "DISPUTED") throw conflict("The deposit on the current lease is being settled. Finish that first.");
  const depositCarried = !s;
  if (depositCarried && renewal.depositPaise < from.depositPaise) {
    throw badRequest("The deposit is carried over from the current lease, so it can stay the same or go up, not down");
  }
  return { depositCarried };
}
