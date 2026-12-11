-- Runs BEFORE `prisma db push` (npm run db:prepush / db:prepush:start).
--
-- Some schema changes make `prisma db push` stop with a data-loss warning even
-- when the existing rows are known to be fine, for example adding a unique
-- constraint. Creating that index here first, under the exact name Prisma
-- expects, means db push finds nothing left to do for it and carries on.
--
-- Everything here must be idempotent and must work on an empty database
-- (tables may not exist yet: db push creates them right after).

DO $$
BEGIN
  -- Email is unique per role (one person can have a tenant and an owner account).
  -- Every existing email was globally unique, so (email, role) is too.
  IF to_regclass('public.users') IS NOT NULL THEN
    CREATE UNIQUE INDEX IF NOT EXISTS "users_email_role_key" ON "users"("email", "role");
  END IF;
END $$;
