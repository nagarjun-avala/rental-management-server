-- Phase 5: reviews (double-blind ratings), KYC documents and profiles, references, admin reports.
-- CreateEnum
CREATE TYPE "ReviewKind" AS ENUM ('TENANCY', 'TICKET');

-- CreateEnum
CREATE TYPE "ReviewReportStatus" AS ENUM ('OPEN', 'ACTIONED', 'DISMISSED');

-- CreateEnum
CREATE TYPE "KycDocType" AS ENUM ('ID_AADHAAR', 'ID_PAN', 'ID_PASSPORT', 'INCOME_PROOF', 'EMPLOYER_LETTER', 'OWNERSHIP_PROOF', 'POWER_OF_ATTORNEY');

-- CreateEnum
CREATE TYPE "KycDocStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'REPLACED');

-- CreateEnum
CREATE TYPE "ReportRunStatus" AS ENUM ('QUEUED', 'DONE', 'FAILED');

-- CreateEnum
CREATE TYPE "ReportFrequency" AS ENUM ('DAILY', 'WEEKLY', 'MONTHLY');

-- CreateTable
CREATE TABLE "reviews" (
    "id" TEXT NOT NULL,
    "kind" "ReviewKind" NOT NULL,
    "leaseId" TEXT NOT NULL,
    "ticketId" TEXT,
    "raterId" TEXT NOT NULL,
    "rateeId" TEXT NOT NULL,
    "raterRole" "Role" NOT NULL,
    "rating" INTEGER NOT NULL,
    "answers" JSONB NOT NULL DEFAULT '{}',
    "comment" TEXT,
    "raterScore" INTEGER,
    "windowClosesAt" TIMESTAMP(3) NOT NULL,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "visibleAt" TIMESTAMP(3),
    "hiddenAt" TIMESTAMP(3),
    "hiddenReason" TEXT,
    "hiddenByAdminId" TEXT,

    CONSTRAINT "reviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "review_reports" (
    "id" TEXT NOT NULL,
    "reviewId" TEXT NOT NULL,
    "reporterId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "ReviewReportStatus" NOT NULL DEFAULT 'OPEN',
    "resolvedById" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "review_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kyc_documents" (
    "id" TEXT NOT NULL,
    "seq" SERIAL NOT NULL,
    "userId" TEXT NOT NULL,
    "type" "KycDocType" NOT NULL,
    "key" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "status" "KycDocStatus" NOT NULL DEFAULT 'PENDING',
    "last4" TEXT,
    "extracted" JSONB NOT NULL DEFAULT '{}',
    "verifiedBy" TEXT,
    "reviewedByAdminId" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "rejectReason" TEXT,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kyc_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kyc_profiles" (
    "userId" TEXT NOT NULL,
    "idVerifiedAt" TIMESTAMP(3),
    "idType" "KycDocType",
    "incomeVerifiedAt" TIMESTAMP(3),
    "monthlyIncomePaise" INTEGER,
    "ownershipVerifiedAt" TIMESTAMP(3),
    "pan" TEXT,
    "panVerifiedAt" TIMESTAMP(3),
    "legalName" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "kyc_profiles_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "references" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "relation" TEXT NOT NULL,
    "phone" TEXT,
    "email" TEXT,
    "tokenHash" TEXT NOT NULL,
    "confirmedAt" TIMESTAMP(3),
    "declinedAt" TIMESTAMP(3),
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "references_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "report_runs" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "params" JSONB NOT NULL DEFAULT '{}',
    "requestedByType" TEXT NOT NULL,
    "requestedById" TEXT,
    "scheduleId" TEXT,
    "status" "ReportRunStatus" NOT NULL DEFAULT 'QUEUED',
    "fileKey" TEXT,
    "rowCount" INTEGER,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "report_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "report_schedules" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "frequency" "ReportFrequency" NOT NULL,
    "recipients" TEXT[],
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "nextRunAt" TIMESTAMP(3) NOT NULL,
    "lastRunAt" TIMESTAMP(3),
    "createdByAdminId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "report_schedules_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "reviews_rateeId_visibleAt_idx" ON "reviews"("rateeId", "visibleAt");

-- CreateIndex
CREATE INDEX "reviews_leaseId_idx" ON "reviews"("leaseId");

-- CreateIndex
CREATE INDEX "reviews_visibleAt_windowClosesAt_idx" ON "reviews"("visibleAt", "windowClosesAt");

-- CreateIndex
CREATE INDEX "review_reports_status_createdAt_idx" ON "review_reports"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "review_reports_reviewId_reporterId_key" ON "review_reports"("reviewId", "reporterId");

-- CreateIndex
CREATE UNIQUE INDEX "kyc_documents_seq_key" ON "kyc_documents"("seq");

-- CreateIndex
CREATE INDEX "kyc_documents_status_createdAt_idx" ON "kyc_documents"("status", "createdAt");

-- CreateIndex
CREATE INDEX "kyc_documents_userId_type_idx" ON "kyc_documents"("userId", "type");

-- CreateIndex
CREATE UNIQUE INDEX "references_tokenHash_key" ON "references"("tokenHash");

-- CreateIndex
CREATE INDEX "references_tenantId_idx" ON "references"("tenantId");

-- CreateIndex
CREATE INDEX "report_runs_key_createdAt_idx" ON "report_runs"("key", "createdAt");

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_leaseId_fkey" FOREIGN KEY ("leaseId") REFERENCES "leases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "tickets"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_raterId_fkey" FOREIGN KEY ("raterId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_rateeId_fkey" FOREIGN KEY ("rateeId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "review_reports" ADD CONSTRAINT "review_reports_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "reviews"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kyc_documents" ADD CONSTRAINT "kyc_documents_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kyc_profiles" ADD CONSTRAINT "kyc_profiles_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "references" ADD CONSTRAINT "references_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "report_runs" ADD CONSTRAINT "report_runs_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "report_schedules"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- One tenancy rating per rater per lease, one ticket rating per rater per ticket.
CREATE UNIQUE INDEX "reviews_tenancy_once" ON "reviews" ("leaseId", "raterId") WHERE "kind" = 'TENANCY';
CREATE UNIQUE INDEX "reviews_ticket_once" ON "reviews" ("ticketId", "raterId") WHERE "kind" = 'TICKET';
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_rating_range" CHECK ("rating" BETWEEN 1 AND 5);
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_ticket_kind" CHECK (("kind" = 'TICKET') = ("ticketId" IS NOT NULL));
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_not_self" CHECK ("raterId" <> "rateeId");

-- At most one live (pending or approved) document of each type per user; the same file can't be used twice.
CREATE UNIQUE INDEX "kyc_documents_live_type" ON "kyc_documents" ("userId", "type") WHERE "status" IN ('PENDING', 'APPROVED');
CREATE UNIQUE INDEX "kyc_documents_sha_live" ON "kyc_documents" ("sha256") WHERE "status" IN ('PENDING', 'APPROVED');
ALTER TABLE "kyc_documents" ADD CONSTRAINT "kyc_documents_last4" CHECK ("last4" IS NULL OR length("last4") = 4);
ALTER TABLE "kyc_profiles" ADD CONSTRAINT "kyc_profiles_pan_format" CHECK ("pan" IS NULL OR "pan" ~ '^[A-Z]{5}[0-9]{4}[A-Z]$');
