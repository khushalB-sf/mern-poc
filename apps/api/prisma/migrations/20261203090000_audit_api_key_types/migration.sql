-- Two new audit event types for API keys (T-34). Additive: nothing reads them yet, and dropping them later is never needed.
-- Wrapped so that a failure on the second statement leaves neither (docs/runbook-migrations.md).
BEGIN;
ALTER TYPE "AuditType" ADD VALUE 'API_KEY_CREATED';
ALTER TYPE "AuditType" ADD VALUE 'API_KEY_REVOKED';
COMMIT;
