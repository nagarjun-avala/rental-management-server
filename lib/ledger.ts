import type { LedgerAccount, Prisma } from "../generated/prisma/client";

type Tx = Prisma.TransactionClient;

export interface Posting {
  /** Unique per business event, so retries and duplicate webhooks post once. */
  idemKey: string;
  kind: string;
  leaseId: string;
  invoiceId?: string;
  paymentId?: string;
  memo: string;
  occurredAt?: Date;
  /** [account, paise]: debits positive, credits negative. Must sum to zero. Zero lines are dropped. */
  lines: [LedgerAccount, number][];
}

/**
 * Posts a balanced double-entry transaction. Returns false if this idemKey was already posted.
 * The database enforces balance (deferred trigger) and append-only; this checks balance early for a clearer error.
 */
export async function post(tx: Tx, p: Posting): Promise<boolean> {
  const lines = p.lines.filter(([, a]) => a !== 0);
  const sum = lines.reduce((s, [, a]) => s + a, 0);
  if (sum !== 0) throw new Error(`Unbalanced ledger posting ${p.idemKey}: off by ${sum}`);
  if (lines.length < 2) return false;
  const exists = await tx.ledgerTransaction.findUnique({ where: { idemKey: p.idemKey }, select: { id: true } });
  if (exists) return false;
  await tx.ledgerTransaction.create({
    data: {
      idemKey: p.idemKey,
      kind: p.kind,
      leaseId: p.leaseId,
      invoiceId: p.invoiceId,
      paymentId: p.paymentId,
      memo: p.memo,
      occurredAt: p.occurredAt ?? new Date(),
      entries: { create: lines.map(([account, amountPaise]) => ({ account, amountPaise, leaseId: p.leaseId })) },
    },
  });
  return true;
}
