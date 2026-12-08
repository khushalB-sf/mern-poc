-- Self-registration (T-54): expand only. New columns all have defaults or are nullable, so the previous API version still runs on it.
BEGIN;

CREATE TYPE "UserStatus" AS ENUM ('PENDING_VERIFICATION', 'PENDING_APPROVAL', 'ACTIVE', 'DISABLED', 'REJECTED');

ALTER TYPE "AuditType" ADD VALUE IF NOT EXISTS 'USER_REGISTERED';
ALTER TYPE "AuditType" ADD VALUE IF NOT EXISTS 'USER_EMAIL_VERIFIED';
ALTER TYPE "AuditType" ADD VALUE IF NOT EXISTS 'USER_APPROVED';
ALTER TYPE "AuditType" ADD VALUE IF NOT EXISTS 'USER_REJECTED';
ALTER TYPE "AuditType" ADD VALUE IF NOT EXISTS 'USER_DISABLED';
ALTER TYPE "AuditType" ADD VALUE IF NOT EXISTS 'USER_ENABLED';

ALTER TABLE "app_user"
  ADD COLUMN "status" "UserStatus" NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN "email_verified_at" TIMESTAMPTZ,
  ADD COLUMN "verify_token_hash" TEXT,
  ADD COLUMN "verify_token_expires_at" TIMESTAMPTZ;

-- Everyone who exists today is let in: verified, and DISABLED when they were switched off.
UPDATE "app_user" SET "email_verified_at" = now();
UPDATE "app_user" SET "status" = 'DISABLED' WHERE NOT "active";

CREATE UNIQUE INDEX "app_user_verify_token_hash_key" ON "app_user"("verify_token_hash");

-- `active` is what login, refresh, API keys and the last-admin lock read, and the old API version writes it. `status` is the
-- lifecycle. Whichever one a statement changes, the other follows, so no writer (new code, old code, a test fixture, psql) can leave
-- them disagreeing; the CHECK below is the backstop for a statement that changes both to contradictory values.
CREATE FUNCTION app_user_sync_status() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'ACTIVE' AND NOT NEW.active THEN
      NEW.status := 'DISABLED';          -- an old writer that says "inactive" and knows no status
    ELSE
      NEW.active := (NEW.status = 'ACTIVE');
    END IF;
  ELSIF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    IF NEW.active IS DISTINCT FROM OLD.active THEN
      NEW.status := CASE WHEN NEW.active THEN 'ACTIVE'::"UserStatus" ELSE 'DISABLED'::"UserStatus" END;
    END IF;
  ELSIF NEW.active IS NOT DISTINCT FROM OLD.active THEN
    NEW.active := (NEW.status = 'ACTIVE');
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER app_user_sync_status BEFORE INSERT OR UPDATE ON "app_user"
  FOR EACH ROW EXECUTE FUNCTION app_user_sync_status();

ALTER TABLE "app_user" ADD CONSTRAINT "app_user_active_matches_status" CHECK ("active" = ("status" = 'ACTIVE'));

COMMIT;
