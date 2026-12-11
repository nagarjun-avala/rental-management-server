/**
 * Consent log (contracts/legal.ts). Every consent is a row with the text version, time, app, IP and browser.
 * A purpose counts as consented when the user's newest record for it is the current version and not withdrawn.
 * The database keeps the log append-only (prisma/safeguards.sql: consent_records_guard).
 */
import type { Prisma } from "../../generated/prisma/client";
import { CONSENT_PURPOSES, CONSENT_VERSIONS, type AppName, type ConsentPurpose, type ConsentRecordDTO, type ConsentStatusDTO } from "../../contracts";
import { prisma } from "../../lib/prisma";

type Tx = Prisma.TransactionClient;

export interface ConsentMeta {
  app: AppName;
  ip?: string | null;
  userAgent?: string | null;
}

/** Logs consent to the current version of each purpose. */
export async function recordConsents(db: Tx | typeof prisma, userId: string, purposes: readonly ConsentPurpose[], meta: ConsentMeta) {
  const now = new Date();
  await db.consentRecord.createMany({
    data: [...new Set(purposes)].map((purpose) => ({
      userId,
      purpose,
      version: CONSENT_VERSIONS[purpose],
      givenAt: now,
      app: meta.app,
      ip: meta.ip?.slice(0, 64) ?? null,
      userAgent: meta.userAgent?.slice(0, 300) ?? null,
    })),
  });
}

const toDTO = (r: { id: string; purpose: ConsentPurpose; version: string; givenAt: Date; withdrawnAt: Date | null }): ConsentRecordDTO => ({
  id: r.id,
  purpose: r.purpose,
  version: r.version,
  givenAt: r.givenAt.toISOString(),
  withdrawnAt: r.withdrawnAt?.toISOString() ?? null,
});

export async function consentStatus(userId: string): Promise<ConsentStatusDTO> {
  const rows = await prisma.consentRecord.findMany({
    where: { userId },
    orderBy: [{ givenAt: "desc" }, { id: "desc" }],
    select: { id: true, purpose: true, version: true, givenAt: true, withdrawnAt: true },
  });
  const missing = CONSENT_PURPOSES.filter((p) => {
    const latest = rows.find((r) => r.purpose === p);
    return !latest || latest.withdrawnAt || latest.version !== CONSENT_VERSIONS[p];
  });
  return { current: { ...CONSENT_VERSIONS }, missing, records: rows.map(toDTO) };
}
