-- Database safeguards: rules the database enforces itself, so they hold even
-- if application code is bypassed or two requests race.
--
-- Prisma's schema language can't express these (partial unique indexes,
-- CHECK constraints, triggers), and `prisma db push` doesn't create them, so
-- they live here. Apply after every `prisma db push`:
--
--   npm run db:safeguards            (development, uses .env)
--   npm run db:safeguards:start      (production / Render, compiled)
--
-- The whole file runs in one transaction and is safe to run again: functions
-- use CREATE OR REPLACE, triggers and CHECK constraints are dropped and
-- re-created, and indexes use IF NOT EXISTS. If any rule can't be applied
-- (for example existing rows break a CHECK), nothing is changed.
--
-- The app maps the resulting errors to friendly 409 responses. Errors raised
-- by the triggers use the default RAISE code (P0001) so the message reaches
-- the app intact: Prisma's pg adapter maps some specific codes to generic
-- errors. Row-level triggers don't fire on TRUNCATE, so tests can still reset
-- the database.
--
-- Restored from the migrations removed in commit 35822dd (init rules,
-- phase 3, phase 4 and phase 5).

-- ===========================================================================
-- Phase 1-2: listings, leases, payments, ledger, admins
-- ===========================================================================

-- One live listing (ACTIVE or PAUSED) per property and kind.
-- modules/listings/routes.ts checks this first for a clear message.
CREATE UNIQUE INDEX IF NOT EXISTS "listings_one_live_per_property_kind"
  ON "listings" ("propertyId", "kind")
  WHERE "status" IN ('ACTIVE', 'PAUSED');

-- One open lease (pending, active or in notice) per property. A renewal is the exception while it waits for the
-- tenant, and the lease it replaces is once the renewal is accepted (renewedAt): the two then exist side by side
-- until the older one's end date. modules/leases/routes.ts turns the violation into a 409.
DROP INDEX IF EXISTS "leases_one_open_per_property";
CREATE UNIQUE INDEX IF NOT EXISTS "leases_one_current_per_property"
  ON "leases" ("propertyId")
  WHERE "status" IN ('PENDING_TENANT', 'ACTIVE', 'NOTICE') AND "renewedAt" IS NULL
    AND NOT ("status" = 'PENDING_TENANT' AND "renewedFromId" IS NOT NULL);
-- One renewal per lease (draft, pending or accepted). Cancelled and declined ones don't count.
CREATE UNIQUE INDEX IF NOT EXISTS "leases_one_renewal"
  ON "leases" ("renewedFromId")
  WHERE "status" <> 'CANCELLED';
-- One waiting invite per listing.
CREATE UNIQUE INDEX IF NOT EXISTS "tenant_invites_one_pending_per_listing"
  ON "tenant_invites" ("listingId")
  WHERE "status" = 'PENDING';

-- One unfinished online checkout per invoice.
-- modules/billing/routes.ts turns the violation into a 409.
CREATE UNIQUE INDEX IF NOT EXISTS "payments_one_open_checkout_per_invoice"
  ON "payments" ("invoiceId")
  WHERE "status" = 'CREATED';

-- Append-only tables: admin audit log and the ledger.
-- Corrections to the ledger are new reversing transactions.
CREATE OR REPLACE FUNCTION "forbid_update_delete"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: rows can''t be updated or deleted', TG_TABLE_NAME;
END;
$$;

DROP TRIGGER IF EXISTS "admin_audit_log_append_only" ON "admin_audit_log";
CREATE TRIGGER "admin_audit_log_append_only"
  BEFORE UPDATE OR DELETE ON "admin_audit_log"
  FOR EACH ROW EXECUTE FUNCTION "forbid_update_delete"();

DROP TRIGGER IF EXISTS "ledger_transactions_append_only" ON "ledger_transactions";
CREATE TRIGGER "ledger_transactions_append_only"
  BEFORE UPDATE OR DELETE ON "ledger_transactions"
  FOR EACH ROW EXECUTE FUNCTION "forbid_update_delete"();

DROP TRIGGER IF EXISTS "ledger_entries_append_only" ON "ledger_entries";
CREATE TRIGGER "ledger_entries_append_only"
  BEFORE UPDATE OR DELETE ON "ledger_entries"
  FOR EACH ROW EXECUTE FUNCTION "forbid_update_delete"();

-- Every ledger transaction balances (its entries sum to zero).
-- Deferred to commit, so a transaction and its entries can be inserted one
-- row at a time inside one database transaction. lib/ledger.ts checks the
-- balance first for a clearer error.
CREATE OR REPLACE FUNCTION "ledger_check_balance"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  total BIGINT;
BEGIN
  SELECT COALESCE(SUM("amountPaise"), 0) INTO total
    FROM "ledger_entries" WHERE "transactionId" = NEW."transactionId";
  IF total <> 0 THEN
    RAISE EXCEPTION 'Ledger transaction % does not balance: entries sum to % paise', NEW."transactionId", total;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS "ledger_entries_balance" ON "ledger_entries";
CREATE CONSTRAINT TRIGGER "ledger_entries_balance"
  AFTER INSERT ON "ledger_entries"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "ledger_check_balance"();

-- There is always at least one active super admin.
-- Fires only when a change removes an active super admin (demotion,
-- disabling or deleting). The advisory lock makes two concurrent removals
-- run one after the other, so they can't both pass the check.
-- modules/admin/team.ts turns the error into a 409.
CREATE OR REPLACE FUNCTION "admins_keep_one_super_admin"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."role" = 'SUPER_ADMIN' AND OLD."isActive"
     AND (TG_OP = 'DELETE' OR NEW."role" <> 'SUPER_ADMIN' OR NOT NEW."isActive") THEN
    PERFORM pg_advisory_xact_lock(hashtext('admins_keep_one_super_admin'));
    IF NOT EXISTS (
      SELECT 1 FROM "admins"
       WHERE "role" = 'SUPER_ADMIN' AND "isActive" AND "id" <> OLD."id"
    ) THEN
      RAISE EXCEPTION 'There must be at least one active super admin';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS "admins_keep_one_super_admin" ON "admins";
CREATE TRIGGER "admins_keep_one_super_admin"
  AFTER UPDATE OR DELETE ON "admins"
  FOR EACH ROW EXECUTE FUNCTION "admins_keep_one_super_admin"();

-- Late fee cap stays sane (added 2026-12-09 with the per-lease cap):
-- 0-100% of rent, and a fixed cap is never negative.
ALTER TABLE "leases" DROP CONSTRAINT IF EXISTS "leases_late_fee_cap_range";
ALTER TABLE "leases" ADD CONSTRAINT "leases_late_fee_cap_range"
  CHECK ("lateFeeCapBps" BETWEEN 0 AND 10000 AND "lateFeeCapPaise" >= 0);

-- ===========================================================================
-- Phase 3: tickets, repair bills, rent credit, disputes
-- ===========================================================================

-- The same bill can't be claimed twice. A withdrawn claim frees the bill so it can be sent again.
-- modules/maintenance/expenses.ts turns the violation into a 409.
CREATE UNIQUE INDEX IF NOT EXISTS "repair_expenses_one_claim_per_bill"
  ON "repair_expenses" ("billSha256")
  WHERE "status" <> 'WITHDRAWN';

-- One open dispute per subject (expense, settlement, ticket or invoice).
-- modules/maintenance/disputes.ts turns the violation into a 409.
CREATE UNIQUE INDEX IF NOT EXISTS "disputes_one_open_per_subject"
  ON "disputes" ("kind", "subjectId")
  WHERE "status" IN ('OPEN', 'UNDER_REVIEW');

-- Credits can never be used beyond their amount.
ALTER TABLE "repair_credits" DROP CONSTRAINT IF EXISTS "repair_credits_within_amount";
ALTER TABLE "repair_credits" ADD CONSTRAINT "repair_credits_within_amount"
  CHECK ("amountPaise" > 0 AND "appliedPaise" >= 0 AND "settledPaise" >= 0 AND "appliedPaise" + "settledPaise" <= "amountPaise");

ALTER TABLE "repair_expenses" DROP CONSTRAINT IF EXISTS "repair_expenses_approved_within_amount";
ALTER TABLE "repair_expenses" ADD CONSTRAINT "repair_expenses_approved_within_amount"
  CHECK ("amountPaise" > 0 AND "approvedPaise" >= 0 AND "approvedPaise" <= "amountPaise");

-- Timelines are append-only, like the ledger and the audit log.
DROP TRIGGER IF EXISTS "ticket_events_append_only" ON "ticket_events";
CREATE TRIGGER "ticket_events_append_only"
  BEFORE UPDATE OR DELETE ON "ticket_events"
  FOR EACH ROW EXECUTE FUNCTION "forbid_update_delete"();

DROP TRIGGER IF EXISTS "dispute_events_append_only" ON "dispute_events";
CREATE TRIGGER "dispute_events_append_only"
  BEFORE UPDATE OR DELETE ON "dispute_events"
  FOR EACH ROW EXECUTE FUNCTION "forbid_update_delete"();

-- Repair credit cap: one platform settings row, caps between 0% and 100%.
ALTER TABLE "platform_settings" DROP CONSTRAINT IF EXISTS "platform_settings_single_row";
ALTER TABLE "platform_settings" ADD CONSTRAINT "platform_settings_single_row" CHECK ("id" = 1);
ALTER TABLE "platform_settings" DROP CONSTRAINT IF EXISTS "platform_settings_cap_range";
ALTER TABLE "platform_settings" ADD CONSTRAINT "platform_settings_cap_range" CHECK ("repairCreditCapBps" BETWEEN 0 AND 10000);
ALTER TABLE "properties" DROP CONSTRAINT IF EXISTS "properties_repair_cap_range";
ALTER TABLE "properties" ADD CONSTRAINT "properties_repair_cap_range"
  CHECK ("repairCreditCapBps" IS NULL OR "repairCreditCapBps" BETWEEN 0 AND 10000);
INSERT INTO "platform_settings" ("id", "repairCreditCapBps", "updatedAt")
  VALUES (1, 3000, CURRENT_TIMESTAMP)
  ON CONFLICT ("id") DO NOTHING;

-- ===========================================================================
-- Phase 4: HomeTrust scoring
-- ===========================================================================

ALTER TABLE "score_events" DROP CONSTRAINT IF EXISTS "score_events_outcome_range";
ALTER TABLE "score_events" ADD CONSTRAINT "score_events_outcome_range" CHECK ("outcome" >= 0 AND "outcome" <= 1);
ALTER TABLE "score_events" DROP CONSTRAINT IF EXISTS "score_events_weight_range";
ALTER TABLE "score_events" ADD CONSTRAINT "score_events_weight_range" CHECK ("weight" > 0 AND "weight" <= 1);
ALTER TABLE "score_events" DROP CONSTRAINT IF EXISTS "score_events_severity_range";
ALTER TABLE "score_events" ADD CONSTRAINT "score_events_severity_range"
  CHECK (("category" = 'SERIOUS' AND "severity" BETWEEN 0.05 AND 0.30) OR ("category" <> 'SERIOUS' AND "severity" IS NULL));
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "users_trust_score_range";
ALTER TABLE "users" ADD CONSTRAINT "users_trust_score_range" CHECK ("trustScore" IS NULL OR "trustScore" BETWEEN 300 AND 900);

-- One open appeal per event. modules/scores/routes.ts checks first for a clear message.
CREATE UNIQUE INDEX IF NOT EXISTS "score_appeals_one_open_per_event"
  ON "score_appeals" ("eventId") WHERE "status" = 'OPEN';

-- score_events is append-only. The one change allowed is voiding an event once
-- (voidedAt, voidReason, voidedByAppealId going from empty to set); nothing else may change.
CREATE OR REPLACE FUNCTION "score_events_void_only"() RETURNS trigger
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

DROP TRIGGER IF EXISTS "score_events_void_only" ON "score_events";
CREATE TRIGGER "score_events_void_only"
  BEFORE UPDATE OR DELETE ON "score_events"
  FOR EACH ROW EXECUTE FUNCTION "score_events_void_only"();

-- ===========================================================================
-- Phase 5: reviews and KYC
-- ===========================================================================

-- One tenancy rating per rater per lease, one ticket rating per rater per ticket.
CREATE UNIQUE INDEX IF NOT EXISTS "reviews_tenancy_once" ON "reviews" ("leaseId", "raterId") WHERE "kind" = 'TENANCY';
CREATE UNIQUE INDEX IF NOT EXISTS "reviews_ticket_once" ON "reviews" ("ticketId", "raterId") WHERE "kind" = 'TICKET';
ALTER TABLE "reviews" DROP CONSTRAINT IF EXISTS "reviews_rating_range";
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_rating_range" CHECK ("rating" BETWEEN 1 AND 5);
ALTER TABLE "reviews" DROP CONSTRAINT IF EXISTS "reviews_ticket_kind";
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_ticket_kind" CHECK (("kind" = 'TICKET') = ("ticketId" IS NOT NULL));
ALTER TABLE "reviews" DROP CONSTRAINT IF EXISTS "reviews_not_self";
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_not_self" CHECK ("raterId" <> "rateeId");
-- Home ratings (D5.2): 1-5, and only on a tenant's tenancy rating.
ALTER TABLE "reviews" DROP CONSTRAINT IF EXISTS "reviews_home_rating";
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_home_rating" CHECK ("homeRating" IS NULL OR ("homeRating" BETWEEN 1 AND 5 AND "kind" = 'TENANCY' AND "raterRole" = 'TENANT'));

-- At most one live (pending or approved) document of each type per user; the same file can't be used twice.
CREATE UNIQUE INDEX IF NOT EXISTS "kyc_documents_live_type" ON "kyc_documents" ("userId", "type") WHERE "status" IN ('PENDING', 'APPROVED');
CREATE UNIQUE INDEX IF NOT EXISTS "kyc_documents_sha_live" ON "kyc_documents" ("sha256") WHERE "status" IN ('PENDING', 'APPROVED');
ALTER TABLE "kyc_documents" DROP CONSTRAINT IF EXISTS "kyc_documents_last4";
ALTER TABLE "kyc_documents" ADD CONSTRAINT "kyc_documents_last4" CHECK ("last4" IS NULL OR length("last4") = 4);
ALTER TABLE "kyc_profiles" DROP CONSTRAINT IF EXISTS "kyc_profiles_pan_format";
ALTER TABLE "kyc_profiles" ADD CONSTRAINT "kyc_profiles_pan_format" CHECK ("pan" IS NULL OR "pan" ~ '^[A-Z]{5}[0-9]{4}[A-Z]$');

-- ===========================================================================
-- Account: password reset emails
-- ===========================================================================

-- An email has exactly one source: an in-app notification, a password reset link, an email change,
-- or an admin security notice (an audit log entry: 2FA changes, temporary passwords).
ALTER TABLE "email_deliveries" DROP CONSTRAINT IF EXISTS "email_deliveries_one_source";
ALTER TABLE "email_deliveries" ADD CONSTRAINT "email_deliveries_one_source"
  CHECK (num_nonnulls("notificationId", "passwordResetId", "emailChangeId", "auditLogId", "inviteId") = 1);
-- ... and exactly one recipient account: an owner/tenant or an admin. Invites go to someone with no account.
ALTER TABLE "email_deliveries" DROP CONSTRAINT IF EXISTS "email_deliveries_one_recipient";
ALTER TABLE "email_deliveries" ADD CONSTRAINT "email_deliveries_one_recipient"
  CHECK (num_nonnulls("userId", "adminId") = CASE WHEN "inviteId" IS NULL THEN 1 ELSE 0 END);

-- ===========================================================================
-- Account: email changes (Settings → Profile)
-- ===========================================================================

-- A request belongs to exactly one account: an owner/tenant or an admin.
ALTER TABLE "email_change_requests" DROP CONSTRAINT IF EXISTS "email_change_requests_one_account";
ALTER TABLE "email_change_requests" ADD CONSTRAINT "email_change_requests_one_account"
  CHECK (num_nonnulls("userId", "adminId") = 1);
-- Only admin-side audit rows can have no admin: self-service changes by owners and tenants.
ALTER TABLE "admin_audit_log" DROP CONSTRAINT IF EXISTS "admin_audit_log_actor";
ALTER TABLE "admin_audit_log" ADD CONSTRAINT "admin_audit_log_actor"
  CHECK ("adminId" IS NOT NULL OR "action" IN ('user.email.change', 'user.account.close'));

-- ===========================================================================
-- Consent log (contracts/legal.ts)
-- ===========================================================================

-- consent_records is proof of consent, so it is append-only. Allowed changes:
-- withdrawing a consent once (withdrawnAt empty → set), and blanking the IP and
-- browser (set to NULL) when an account is erased. Rows can't be deleted.
CREATE OR REPLACE FUNCTION "consent_records_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'consent_records is append-only: rows can''t be deleted';
  END IF;
  IF (to_jsonb(NEW) - 'withdrawnAt' - 'ip' - 'userAgent') <> (to_jsonb(OLD) - 'withdrawnAt' - 'ip' - 'userAgent')
     OR (OLD."withdrawnAt" IS NOT NULL AND NEW."withdrawnAt" IS DISTINCT FROM OLD."withdrawnAt")
     OR (NEW."ip" IS NOT NULL AND NEW."ip" IS DISTINCT FROM OLD."ip")
     OR (NEW."userAgent" IS NOT NULL AND NEW."userAgent" IS DISTINCT FROM OLD."userAgent") THEN
    RAISE EXCEPTION 'consent_records is append-only: a consent can only be withdrawn, once';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "consent_records_guard" ON "consent_records";
CREATE TRIGGER "consent_records_guard"
  BEFORE UPDATE OR DELETE ON "consent_records"
  FOR EACH ROW EXECUTE FUNCTION "consent_records_guard"();

-- ===========================================================================
-- Listing search (OWASP API4: keep public search cheap)
-- ===========================================================================

-- GET /listings?q= matches title and description with ILIKE '%q%'. Trigram indexes let Postgres
-- use an index for that instead of reading every listing. Skipped (with a notice) where the
-- pg_trgm extension isn't allowed, so a deploy never fails on it.
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
  CREATE INDEX IF NOT EXISTS "listings_title_trgm" ON "listings" USING gin ("title" gin_trgm_ops);
  CREATE INDEX IF NOT EXISTS "listings_description_trgm" ON "listings" USING gin ("description" gin_trgm_ops);
EXCEPTION WHEN insufficient_privilege OR feature_not_supported OR undefined_file THEN
  RAISE NOTICE 'pg_trgm not available; listing search runs without trigram indexes';
END;
$$;

-- ===========================================================================
-- Utility bills on rent invoices (2026-12-29)
-- ===========================================================================

-- A utility bill is always a positive amount, and an invoice's utility total never goes below zero.
-- utilityChargeInputSchema checks the amount first for a clear message.
ALTER TABLE "utility_charges" DROP CONSTRAINT IF EXISTS "utility_charges_amount_positive";
ALTER TABLE "utility_charges" ADD CONSTRAINT "utility_charges_amount_positive"
  CHECK ("amountPaise" > 0);
ALTER TABLE "rent_invoices" DROP CONSTRAINT IF EXISTS "rent_invoices_utilities_nonnegative";
ALTER TABLE "rent_invoices" ADD CONSTRAINT "rent_invoices_utilities_nonnegative"
  CHECK ("utilitiesPaise" >= 0);

-- ===========================================================================
-- Owner-tenant messages (2026-12-29)
-- ===========================================================================

-- A message has text, within the limit messageSendSchema checks first (MESSAGE_MAX_LENGTH) and room for the
-- "[removed: account closed]" placeholder. A conversation is between two different accounts.
ALTER TABLE "messages" DROP CONSTRAINT IF EXISTS "messages_body_length";
ALTER TABLE "messages" ADD CONSTRAINT "messages_body_length"
  CHECK (char_length("body") BETWEEN 1 AND 2000);
ALTER TABLE "conversations" DROP CONSTRAINT IF EXISTS "conversations_two_people";
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_two_people"
  CHECK ("ownerId" <> "tenantId");

-- ===========================================================================
-- Owner expenses (2026-12-31)
-- ===========================================================================

-- An expense is a positive amount; ownerExpenseInputSchema checks it first for a clear message.
ALTER TABLE "owner_expenses" DROP CONSTRAINT IF EXISTS "owner_expenses_amount_positive";
ALTER TABLE "owner_expenses" ADD CONSTRAINT "owner_expenses_amount_positive"
  CHECK ("amountPaise" > 0);
