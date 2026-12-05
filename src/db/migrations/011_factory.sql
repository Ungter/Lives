-- S3 (lane V): the contract factory's job log and the extra hashes a factory-built rule module carries.
--   factory_jobs   one row per pipeline run (composition or free-form): outcome, the step list with report hashes, the report references
--   rule_modules   test_hash (the generated unit/fuzz report), code_hash (sha256 of the runtime code, what RULE_DEPLOYED carries), factory_job_id
-- halmos_hash / halmos_report_uri / audit_hash / audit_report_uri / test_report_uri exist since 001.
CREATE TABLE IF NOT EXISTS factory_jobs (
  id          text PRIMARY KEY,
  take_id     text,
  path        text NOT NULL CHECK (path IN ('composition', 'free_form')),
  variant     text NOT NULL DEFAULT 'exit',
  outcome     text NOT NULL,
  reason      text,
  dry_run     boolean NOT NULL DEFAULT true,
  iterations  integer NOT NULL DEFAULT 0,
  steps       jsonb NOT NULL DEFAULT '[]'::jsonb,
  reports     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS factory_jobs_take_idx ON factory_jobs (take_id, created_at DESC);

ALTER TABLE rule_modules
  ADD COLUMN IF NOT EXISTS test_hash      text,
  ADD COLUMN IF NOT EXISTS code_hash      text,
  ADD COLUMN IF NOT EXISTS factory_job_id text;
