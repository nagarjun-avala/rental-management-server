-- Phase 4: HomeTrust scoring (score events, snapshots, appeals, sharing).

-- CreateEnum
CREATE TYPE "ScoreCategory" AS ENUM ('PAYMENT_RELIABILITY', 'PROPERTY_CARE', 'TENANCY_STABILITY', 'CONDUCT', 'AFFORDABILITY', 'VERIFICATION', 'OWNER_RATINGS', 'MAINTENANCE_RESPONSE', 'EXPENSE_REIMBURSEMENT', 'LISTING_HONESTY', 'DEPOSIT_RETURN', 'TENANT_RATINGS', 'COMPLIANCE_KYC', 'TENANT_RETENTION', 'SERIOUS');

-- CreateEnum
CREATE TYPE "ScoreAppealStatus" AS ENUM ('OPEN', 'UPHELD', 'REJECTED');

-- AlterTable
ALTER TABLE "enquiries" ADD COLUMN     "offerKind" TEXT,
ADD COLUMN     "offerNote" TEXT,
ADD COLUMN     "scoreAtApply" INTEGER;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "trustConfidence" DOUBLE PRECISION,
ADD COLUMN     "trustScore" INTEGER,
ADD COLUMN     "trustScoreAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "score_events" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "Role" NOT NULL,
    "category" "ScoreCategory" NOT NULL,
    "outcome" DOUBLE PRECISION NOT NULL,
    "weight" DOUBLE PRECISION NOT NULL DEFAULT 1,
    "severity" DOUBLE PRECISION,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "sourceTable" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "recordedByAdminId" TEXT,
    "voidedAt" TIMESTAMP(3),
    "voidReason" TEXT,
    "voidedByAppealId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "score_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "score_snapshots" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "Role" NOT NULL,
    "score" INTEGER NOT NULL,
    "confidence" DOUBLE PRECISION NOT NULL,
    "band" TEXT NOT NULL,
    "breakdown" JSONB NOT NULL,
    "modelVersion" TEXT NOT NULL,
    "computedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "score_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "score_appeals" (
    "id" TEXT NOT NULL,
    "seq" SERIAL NOT NULL,
    "userId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "statement" TEXT NOT NULL,
    "attachments" TEXT[],
    "status" "ScoreAppealStatus" NOT NULL DEFAULT 'OPEN',
    "decidedByAdminId" TEXT,
    "decisionNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),

    CONSTRAINT "score_appeals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "score_shares" (
    "id" TEXT NOT NULL,
    "enquiryId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "score_shares_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "score_events_userId_occurredAt_idx" ON "score_events"("userId", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "score_events_userId_sourceTable_sourceId_category_key" ON "score_events"("userId", "sourceTable", "sourceId", "category");

-- CreateIndex
CREATE INDEX "score_snapshots_userId_computedAt_idx" ON "score_snapshots"("userId", "computedAt");

-- CreateIndex
CREATE INDEX "score_snapshots_computedAt_idx" ON "score_snapshots"("computedAt");

-- CreateIndex
CREATE UNIQUE INDEX "score_appeals_seq_key" ON "score_appeals"("seq");

-- CreateIndex
CREATE INDEX "score_appeals_status_createdAt_idx" ON "score_appeals"("status", "createdAt");

-- CreateIndex
CREATE INDEX "score_appeals_userId_createdAt_idx" ON "score_appeals"("userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "score_shares_enquiryId_key" ON "score_shares"("enquiryId");

-- CreateIndex
CREATE INDEX "score_shares_ownerId_idx" ON "score_shares"("ownerId");

-- CreateIndex
CREATE INDEX "users_role_trustScore_idx" ON "users"("role", "trustScore");

-- AddForeignKey
ALTER TABLE "score_events" ADD CONSTRAINT "score_events_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "score_snapshots" ADD CONSTRAINT "score_snapshots_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "score_appeals" ADD CONSTRAINT "score_appeals_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "score_appeals" ADD CONSTRAINT "score_appeals_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "score_events"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "score_shares" ADD CONSTRAINT "score_shares_enquiryId_fkey" FOREIGN KEY ("enquiryId") REFERENCES "enquiries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Rules the database enforces
-- ---------------------------------------------------------------------------

ALTER TABLE "score_events" ADD CONSTRAINT "score_events_outcome_range" CHECK ("outcome" >= 0 AND "outcome" <= 1);
ALTER TABLE "score_events" ADD CONSTRAINT "score_events_weight_range" CHECK ("weight" > 0 AND "weight" <= 1);
ALTER TABLE "score_events" ADD CONSTRAINT "score_events_severity_range"
  CHECK (("category" = 'SERIOUS' AND "severity" BETWEEN 0.05 AND 0.30) OR ("category" <> 'SERIOUS' AND "severity" IS NULL));
ALTER TABLE "users" ADD CONSTRAINT "users_trust_score_range" CHECK ("trustScore" IS NULL OR "trustScore" BETWEEN 300 AND 900);

-- One open appeal per event. modules/scores/routes.ts checks first for a clear message.
CREATE UNIQUE INDEX "score_appeals_one_open_per_event" ON "score_appeals" ("eventId") WHERE "status" = 'OPEN';

-- score_events is append-only. The one change allowed is voiding an event once
-- (voidedAt, voidReason, voidedByAppealId going from empty to set); nothing else may change.
CREATE FUNCTION "score_events_void_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'score_events is append-only: rows can''t be deleted';
  END IF;
  IF OLD."voidedAt" IS NOT NULL OR NEW."voidedAt" IS NULL
     OR (to_jsonb(NEW) - 'voidedAt' - 'voidReason' - 'voidedByAppealId') <> (to_jsonb(OLD) - 'voidedAt' - 'voidReason' - 'voidedByAppealId') THEN
    RAISE EXCEPTION 'score_events is append-only: an event can only be voided, once';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "score_events_void_only"
  BEFORE UPDATE OR DELETE ON "score_events"
  FOR EACH ROW EXECUTE FUNCTION "score_events_void_only"();
