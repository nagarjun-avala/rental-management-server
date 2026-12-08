-- CreateEnum
CREATE TYPE "TicketCategory" AS ENUM ('PLUMBING', 'ELECTRICAL', 'APPLIANCE', 'CARPENTRY', 'PAINTING', 'PEST', 'SECURITY', 'OTHER');

-- CreateEnum
CREATE TYPE "TicketUrgency" AS ENUM ('URGENT', 'HIGH', 'NORMAL', 'LOW');

-- CreateEnum
CREATE TYPE "TicketStatus" AS ENUM ('OPEN', 'ACKNOWLEDGED', 'SCHEDULED', 'FIXED', 'CONFIRMED', 'REOPENED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ExpenseStatus" AS ENUM ('PENDING', 'APPROVED', 'PARTLY_APPROVED', 'DISPUTED', 'REJECTED', 'WITHDRAWN');

-- CreateEnum
CREATE TYPE "InspectionKind" AS ENUM ('MOVE_IN', 'MOVE_OUT');

-- CreateEnum
CREATE TYPE "DepositStatus" AS ENUM ('PROPOSED', 'DISPUTED', 'AGREED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "DisputeKind" AS ENUM ('REPAIR_EXPENSE', 'DEPOSIT_DEDUCTION', 'TICKET', 'RENT_CHARGE');

-- CreateEnum
CREATE TYPE "DisputeStatus" AS ENUM ('OPEN', 'UNDER_REVIEW', 'RESOLVED', 'WITHDRAWN');

-- CreateEnum
CREATE TYPE "DisputeOutcome" AS ENUM ('OWNER', 'TENANT', 'SPLIT');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "LedgerAccount" ADD VALUE 'REPAIR_CREDIT';
ALTER TYPE "LedgerAccount" ADD VALUE 'OWNER_DEDUCTIONS';

-- AlterTable
ALTER TABLE "leases" ADD COLUMN     "ackHoursNormal" INTEGER NOT NULL DEFAULT 48,
ADD COLUMN     "ackHoursUrgent" INTEGER NOT NULL DEFAULT 4,
ADD COLUMN     "depositRefundDays" INTEGER NOT NULL DEFAULT 30;

-- CreateTable
CREATE TABLE "tickets" (
    "id" TEXT NOT NULL,
    "seq" SERIAL NOT NULL,
    "leaseId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "raisedById" TEXT NOT NULL,
    "category" "TicketCategory" NOT NULL,
    "urgency" "TicketUrgency" NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "status" "TicketStatus" NOT NULL DEFAULT 'OPEN',
    "vendorId" TEXT,
    "scheduledAt" TIMESTAMP(3),
    "ackDueAt" TIMESTAMP(3) NOT NULL,
    "resolveDueAt" TIMESTAMP(3) NOT NULL,
    "acknowledgedAt" TIMESTAMP(3),
    "fixedAt" TIMESTAMP(3),
    "confirmedAt" TIMESTAMP(3),
    "autoConfirmed" BOOLEAN NOT NULL DEFAULT false,
    "reopenedCount" INTEGER NOT NULL DEFAULT 0,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "ackBreachedAt" TIMESTAMP(3),
    "resolveBreachedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tickets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ticket_photos" (
    "id" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "uploadedById" TEXT NOT NULL,
    "status" "PhotoStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ticket_photos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ticket_events" (
    "id" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "actorId" TEXT,
    "body" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ticket_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendors" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "trade" TEXT NOT NULL,
    "phone" TEXT,
    "notes" TEXT NOT NULL DEFAULT '',
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repair_expenses" (
    "id" TEXT NOT NULL,
    "seq" SERIAL NOT NULL,
    "leaseId" TEXT NOT NULL,
    "ticketId" TEXT,
    "tenantId" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "vendorName" TEXT NOT NULL DEFAULT '',
    "paidOn" DATE NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "approvedPaise" INTEGER NOT NULL DEFAULT 0,
    "billKey" TEXT NOT NULL,
    "billContentType" TEXT NOT NULL,
    "billSha256" TEXT NOT NULL,
    "status" "ExpenseStatus" NOT NULL DEFAULT 'PENDING',
    "reviewDueAt" TIMESTAMP(3) NOT NULL,
    "reviewedAt" TIMESTAMP(3),
    "reviewNote" TEXT,
    "autoApproved" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "repair_expenses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repair_credits" (
    "id" TEXT NOT NULL,
    "leaseId" TEXT NOT NULL,
    "expenseId" TEXT,
    "disputeId" TEXT,
    "amountPaise" INTEGER NOT NULL,
    "appliedPaise" INTEGER NOT NULL DEFAULT 0,
    "settledPaise" INTEGER NOT NULL DEFAULT 0,
    "memo" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "repair_credits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invoice_credits" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "creditId" TEXT NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "invoice_credits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inspections" (
    "id" TEXT NOT NULL,
    "leaseId" TEXT NOT NULL,
    "kind" "InspectionKind" NOT NULL,
    "items" JSONB NOT NULL,
    "ownerSignedAt" TIMESTAMP(3),
    "tenantSignedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "inspections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "deposit_settlements" (
    "id" TEXT NOT NULL,
    "leaseId" TEXT NOT NULL,
    "status" "DepositStatus" NOT NULL DEFAULT 'PROPOSED',
    "depositPaise" INTEGER NOT NULL,
    "deductions" JSONB NOT NULL,
    "deductionsPaise" INTEGER NOT NULL,
    "creditsPaise" INTEGER NOT NULL,
    "refundPaise" INTEGER NOT NULL,
    "proposedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "agreedAt" TIMESTAMP(3),
    "agreedBy" TEXT,
    "refundedAt" TIMESTAMP(3),
    "refundMethod" TEXT,
    "refundReference" TEXT,
    "dueBy" DATE NOT NULL,
    "overdueAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "deposit_settlements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "disputes" (
    "id" TEXT NOT NULL,
    "seq" SERIAL NOT NULL,
    "kind" "DisputeKind" NOT NULL,
    "status" "DisputeStatus" NOT NULL DEFAULT 'OPEN',
    "leaseId" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "subjectLabel" TEXT NOT NULL,
    "raisedById" TEXT NOT NULL,
    "againstId" TEXT NOT NULL,
    "amountPaise" INTEGER,
    "statement" TEXT NOT NULL,
    "assignedAdminId" TEXT,
    "outcome" "DisputeOutcome",
    "outcomeAmountPaise" INTEGER,
    "outcomeNote" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "resolvedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "disputes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dispute_events" (
    "id" TEXT NOT NULL,
    "disputeId" TEXT NOT NULL,
    "actorType" TEXT NOT NULL,
    "actorId" TEXT,
    "actorName" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "attachments" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dispute_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL DEFAULT '',
    "link" TEXT,
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tickets_seq_key" ON "tickets"("seq");

-- CreateIndex
CREATE INDEX "tickets_leaseId_status_idx" ON "tickets"("leaseId", "status");

-- CreateIndex
CREATE INDEX "tickets_status_ackDueAt_idx" ON "tickets"("status", "ackDueAt");

-- CreateIndex
CREATE INDEX "tickets_propertyId_idx" ON "tickets"("propertyId");

-- CreateIndex
CREATE UNIQUE INDEX "ticket_photos_storageKey_key" ON "ticket_photos"("storageKey");

-- CreateIndex
CREATE INDEX "ticket_photos_ticketId_idx" ON "ticket_photos"("ticketId");

-- CreateIndex
CREATE INDEX "ticket_events_ticketId_createdAt_idx" ON "ticket_events"("ticketId", "createdAt");

-- CreateIndex
CREATE INDEX "vendors_ownerId_idx" ON "vendors"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "repair_expenses_seq_key" ON "repair_expenses"("seq");

-- CreateIndex
CREATE UNIQUE INDEX "repair_expenses_billKey_key" ON "repair_expenses"("billKey");

-- CreateIndex
CREATE INDEX "repair_expenses_leaseId_status_idx" ON "repair_expenses"("leaseId", "status");

-- CreateIndex
CREATE INDEX "repair_expenses_status_reviewDueAt_idx" ON "repair_expenses"("status", "reviewDueAt");

-- CreateIndex
CREATE INDEX "repair_credits_leaseId_createdAt_idx" ON "repair_credits"("leaseId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "invoice_credits_invoiceId_creditId_key" ON "invoice_credits"("invoiceId", "creditId");

-- CreateIndex
CREATE UNIQUE INDEX "inspections_leaseId_kind_key" ON "inspections"("leaseId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "deposit_settlements_leaseId_key" ON "deposit_settlements"("leaseId");

-- CreateIndex
CREATE UNIQUE INDEX "disputes_seq_key" ON "disputes"("seq");

-- CreateIndex
CREATE INDEX "disputes_status_createdAt_idx" ON "disputes"("status", "createdAt");

-- CreateIndex
CREATE INDEX "disputes_leaseId_idx" ON "disputes"("leaseId");

-- CreateIndex
CREATE INDEX "dispute_events_disputeId_createdAt_idx" ON "dispute_events"("disputeId", "createdAt");

-- CreateIndex
CREATE INDEX "notifications_userId_readAt_createdAt_idx" ON "notifications"("userId", "readAt", "createdAt");

-- AddForeignKey
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_leaseId_fkey" FOREIGN KEY ("leaseId") REFERENCES "leases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_raisedById_fkey" FOREIGN KEY ("raisedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_photos" ADD CONSTRAINT "ticket_photos_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_events" ADD CONSTRAINT "ticket_events_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "tickets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vendors" ADD CONSTRAINT "vendors_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repair_expenses" ADD CONSTRAINT "repair_expenses_leaseId_fkey" FOREIGN KEY ("leaseId") REFERENCES "leases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repair_expenses" ADD CONSTRAINT "repair_expenses_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "tickets"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repair_expenses" ADD CONSTRAINT "repair_expenses_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repair_credits" ADD CONSTRAINT "repair_credits_leaseId_fkey" FOREIGN KEY ("leaseId") REFERENCES "leases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repair_credits" ADD CONSTRAINT "repair_credits_expenseId_fkey" FOREIGN KEY ("expenseId") REFERENCES "repair_expenses"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice_credits" ADD CONSTRAINT "invoice_credits_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "rent_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice_credits" ADD CONSTRAINT "invoice_credits_creditId_fkey" FOREIGN KEY ("creditId") REFERENCES "repair_credits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inspections" ADD CONSTRAINT "inspections_leaseId_fkey" FOREIGN KEY ("leaseId") REFERENCES "leases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deposit_settlements" ADD CONSTRAINT "deposit_settlements_leaseId_fkey" FOREIGN KEY ("leaseId") REFERENCES "leases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_leaseId_fkey" FOREIGN KEY ("leaseId") REFERENCES "leases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dispute_events" ADD CONSTRAINT "dispute_events_disputeId_fkey" FOREIGN KEY ("disputeId") REFERENCES "disputes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Phase 3 database rules (Prisma's schema language can't express these)
-- ---------------------------------------------------------------------------

-- The same bill can't be claimed twice. A withdrawn claim frees the bill so it can be sent again.
-- modules/maintenance/expenses.ts turns the violation into a 409.
CREATE UNIQUE INDEX "repair_expenses_one_claim_per_bill"
  ON "repair_expenses" ("billSha256")
  WHERE "status" <> 'WITHDRAWN';

-- One open dispute per subject (expense, settlement, ticket or invoice).
CREATE UNIQUE INDEX "disputes_one_open_per_subject"
  ON "disputes" ("kind", "subjectId")
  WHERE "status" IN ('OPEN', 'UNDER_REVIEW');

-- Credits can never be used beyond their amount.
ALTER TABLE "repair_credits"
  ADD CONSTRAINT "repair_credits_within_amount"
  CHECK ("amountPaise" > 0 AND "appliedPaise" >= 0 AND "settledPaise" >= 0 AND "appliedPaise" + "settledPaise" <= "amountPaise");

ALTER TABLE "repair_expenses"
  ADD CONSTRAINT "repair_expenses_approved_within_amount"
  CHECK ("amountPaise" > 0 AND "approvedPaise" >= 0 AND "approvedPaise" <= "amountPaise");

-- Timelines are append-only, like the ledger and the audit log.
CREATE TRIGGER "ticket_events_append_only"
  BEFORE UPDATE OR DELETE ON "ticket_events"
  FOR EACH ROW EXECUTE FUNCTION "forbid_update_delete"();

CREATE TRIGGER "dispute_events_append_only"
  BEFORE UPDATE OR DELETE ON "dispute_events"
  FOR EACH ROW EXECUTE FUNCTION "forbid_update_delete"();

-- ---------------------------------------------------------------------------
-- Repair credit cap: platform default (admins) with a per-property override (owners)
-- ---------------------------------------------------------------------------
-- AlterTable
ALTER TABLE "properties" ADD COLUMN     "repairCreditCapBps" INTEGER;

-- CreateTable
CREATE TABLE "platform_settings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "repairCreditCapBps" INTEGER NOT NULL DEFAULT 3000,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "platform_settings_pkey" PRIMARY KEY ("id")
);


-- One row only, and caps stay between 0% and 100%.
ALTER TABLE "platform_settings" ADD CONSTRAINT "platform_settings_single_row" CHECK ("id" = 1);
ALTER TABLE "platform_settings" ADD CONSTRAINT "platform_settings_cap_range" CHECK ("repairCreditCapBps" BETWEEN 0 AND 10000);
ALTER TABLE "properties" ADD CONSTRAINT "properties_repair_cap_range" CHECK ("repairCreditCapBps" IS NULL OR "repairCreditCapBps" BETWEEN 0 AND 10000);
INSERT INTO "platform_settings" ("id", "repairCreditCapBps", "updatedAt") VALUES (1, 3000, CURRENT_TIMESTAMP);
