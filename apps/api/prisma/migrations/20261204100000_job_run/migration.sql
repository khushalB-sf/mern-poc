-- Job runs (T-45): a new table next to the old ones (expand). Nothing existing changes, so the previous API version still runs on it.
BEGIN;
CREATE TABLE "job_run" (
    "name" TEXT NOT NULL,
    "last_started_at" TIMESTAMPTZ,
    "last_success_at" TIMESTAMPTZ,
    "last_failure_at" TIMESTAMPTZ,
    "last_error" TEXT,
    "last_duration_ms" INTEGER,
    "last_changed" INTEGER,

    CONSTRAINT "job_run_pkey" PRIMARY KEY ("name")
);
COMMIT;
