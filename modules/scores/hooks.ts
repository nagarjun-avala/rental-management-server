/**
 * Keeps scores fresh without touching every handler: mounted in app.ts in front of the routers whose changes
 * can move a score (tickets, repair bills, leases and move-out, invoices, payments, disputes, admin listings).
 * After a successful POST/PATCH/DELETE on /<router>/:id/..., it looks up who is involved and refreshes their
 * scores in the background (the response isn't held up). The nightly job catches anything else (time-based
 * outcomes like "unpaid 30 days", and decay).
 */
import type { NextFunction, Request, Response } from "express";
import { prisma } from "../../lib/prisma";
import { refreshScores } from "./service";

type Ids = (string | null | undefined)[];
const pending = new Set<Promise<unknown>>();
const chains = new Map<string, Promise<unknown>>();

/** Refresh in the background, one refresh at a time per user. */
export function queueScoreRefresh(...userIds: Ids) {
  for (const id of new Set(userIds.filter((x): x is string => !!x))) {
    const prev = chains.get(id) ?? Promise.resolve();
    const p = prev.then(() => refreshScores(id));
    chains.set(id, p);
    pending.add(p);
    void p.finally(() => {
      pending.delete(p);
      if (chains.get(id) === p) chains.delete(id);
    });
  }
}

/** Tests: wait for background refreshes to finish. */
export async function flushScoreRefreshes() {
  while (pending.size) await Promise.allSettled([...pending]);
}

const lease = async (id: string | undefined): Promise<Ids> => {
  if (!id) return [];
  const l = await prisma.lease.findUnique({ where: { id }, select: { ownerId: true, tenantId: true } });
  return l ? [l.ownerId, l.tenantId] : [];
};

export const resolvers = {
  tickets: async (id: string) => lease((await prisma.ticket.findUnique({ where: { id }, select: { leaseId: true } }))?.leaseId),
  expenses: async (id: string) => lease((await prisma.repairExpense.findUnique({ where: { id }, select: { leaseId: true } }))?.leaseId),
  leases: (id: string) => lease(id),
  invoices: async (id: string) => lease((await prisma.rentInvoice.findUnique({ where: { id }, select: { leaseId: true } }))?.leaseId),
  payments: async (id: string) => lease((await prisma.payment.findUnique({ where: { id }, select: { leaseId: true } }))?.leaseId),
  disputes: async (id: string) => lease((await prisma.dispute.findUnique({ where: { id }, select: { leaseId: true } }))?.leaseId),
  listings: async (id: string): Promise<Ids> => [(await prisma.listing.findUnique({ where: { id }, select: { property: { select: { ownerId: true } } } }))?.property.ownerId],
} satisfies Record<string, (id: string) => Promise<Ids>>;

export function refreshPartiesAfter(resolve: (id: string) => Promise<Ids>) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
    const id = req.path.split("/")[1];
    if (id) {
      res.on("finish", () => {
        if (res.statusCode >= 400) return;
        const p = resolve(id).then((ids) => queueScoreRefresh(...ids)).catch(() => undefined);
        pending.add(p);
        void p.finally(() => pending.delete(p));
      });
    }
    next();
  };
}
