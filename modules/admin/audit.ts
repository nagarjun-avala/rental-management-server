import type { Admin, AdminAuditLog, Prisma } from "../../generated/prisma/client";
import type { Request } from "express";
import type { AdminAction, AuditEntryDTO } from "../../contracts";
import { prisma } from "../../lib/prisma";

type Tx = Prisma.TransactionClient | typeof prisma;

export interface AuditInput {
  action: AdminAction;
  targetType: "user" | "listing" | "admin" | "payment" | "invoice" | "payout_account" | "billing" | "dispute" | "settings" | "kyc_document" | "review" | "report_schedule" | "report";
  targetId: string;
  targetLabel: string;
  reason?: string | null;
  note?: string | null;
}

/** Append one row to the audit log. Call inside the same transaction as the change it records. */
export function recordAudit(tx: Tx, req: Request, input: AuditInput) {
  return writeAudit(tx, req.admin!.id, req.ip ?? undefined, input);
}

/**
 * Same as recordAudit for requests without a signed-in admin: an admin confirming their own email change from the
 * emailed link (adminId = that admin), or an owner/tenant changing their own email (adminId = null).
 */
export function writeAudit(tx: Tx, adminId: string | null, ip: string | null | undefined, input: AuditInput) {
  return tx.adminAuditLog.create({
    data: {
      adminId,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId,
      targetLabel: input.targetLabel.slice(0, 200),
      reason: input.reason ?? null,
      note: input.note || null,
      ip: ip?.slice(0, 64) ?? null,
    },
  });
}

export const auditInclude = { admin: { select: { id: true, name: true } } } as const;

export function auditDTO(a: AdminAuditLog & { admin: Pick<Admin, "id" | "name"> | null }): AuditEntryDTO {
  return {
    id: a.id,
    action: a.action,
    targetType: a.targetType,
    targetId: a.targetId,
    targetLabel: a.targetLabel,
    reason: a.reason,
    note: a.note,
    ip: a.ip,
    createdAt: a.createdAt.toISOString(),
    admin: a.admin,
  };
}
