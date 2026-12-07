-- Rules the database enforces itself, so they hold even if application code
-- is bypassed or two requests race. Prisma's schema language can't express
-- these (partial unique indexes, triggers), so they live here as SQL.
-- The app maps the resulting errors to friendly 409 responses.

-- ---------------------------------------------------------------------------
-- Partial unique indexes
-- ---------------------------------------------------------------------------

-- One live listing (ACTIVE or PAUSED) per property and kind.
-- modules/listings/routes.ts checks this first for a clear message.
CREATE UNIQUE INDEX "listings_one_live_per_property_kind"
  ON "listings" ("propertyId", "kind")
  WHERE "status" IN ('ACTIVE', 'PAUSED');

-- One open lease (pending, active or in notice) per property.
-- modules/leases/routes.ts turns the violation into a 409.
CREATE UNIQUE INDEX "leases_one_open_per_property"
  ON "leases" ("propertyId")
  WHERE "status" IN ('PENDING_TENANT', 'ACTIVE', 'NOTICE');

-- One unfinished online checkout per invoice.
-- modules/billing/routes.ts turns the violation into a 409.
CREATE UNIQUE INDEX "payments_one_open_checkout_per_invoice"
  ON "payments" ("invoiceId")
  WHERE "status" = 'CREATED';

-- ---------------------------------------------------------------------------
-- Append-only tables: admin audit log and the ledger
-- ---------------------------------------------------------------------------
-- Errors use the default RAISE code (P0001) so the message reaches the app
-- intact: Prisma's pg adapter maps some specific codes to generic errors.
-- Row-level triggers don't fire on TRUNCATE, so tests can still reset the
-- database. Corrections to the ledger are new reversing transactions.

CREATE FUNCTION "forbid_update_delete"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: rows can''t be updated or deleted', TG_TABLE_NAME;
END;
$$;

CREATE TRIGGER "admin_audit_log_append_only"
  BEFORE UPDATE OR DELETE ON "admin_audit_log"
  FOR EACH ROW EXECUTE FUNCTION "forbid_update_delete"();

CREATE TRIGGER "ledger_transactions_append_only"
  BEFORE UPDATE OR DELETE ON "ledger_transactions"
  FOR EACH ROW EXECUTE FUNCTION "forbid_update_delete"();

CREATE TRIGGER "ledger_entries_append_only"
  BEFORE UPDATE OR DELETE ON "ledger_entries"
  FOR EACH ROW EXECUTE FUNCTION "forbid_update_delete"();

-- ---------------------------------------------------------------------------
-- Every ledger transaction balances (its entries sum to zero)
-- ---------------------------------------------------------------------------
-- Deferred to commit, so a transaction and its entries can be inserted one
-- row at a time inside one database transaction. lib/ledger.ts checks the
-- balance first for a clearer error.

CREATE FUNCTION "ledger_check_balance"() RETURNS trigger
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

CREATE CONSTRAINT TRIGGER "ledger_entries_balance"
  AFTER INSERT ON "ledger_entries"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "ledger_check_balance"();

-- ---------------------------------------------------------------------------
-- There is always at least one active super admin
-- ---------------------------------------------------------------------------
-- Fires only when a change removes an active super admin (demotion,
-- disabling or deleting). The advisory lock makes two concurrent removals
-- run one after the other, so they can't both pass the check.
-- modules/admin/team.ts turns the error into a 409.

CREATE FUNCTION "admins_keep_one_super_admin"() RETURNS trigger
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

CREATE TRIGGER "admins_keep_one_super_admin"
  AFTER UPDATE OR DELETE ON "admins"
  FOR EACH ROW EXECUTE FUNCTION "admins_keep_one_super_admin"();
