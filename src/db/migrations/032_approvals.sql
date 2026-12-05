-- N7: scheduled-transaction approvals (PROPOSAL 6.5). A policy needs_approval on an executor step becomes a ScheduleCreate wrapping
-- the inner transaction; the owner signs it with ScheduleSign (HashPack). The schedule IS the execution: the step never runs twice.
-- Lifecycle: pending -> executed (mirror schedules/{id}.executed_timestamp) | expired | deleted (ScheduleDelete seen on the mirror) | rejected.
-- `dry_run` rows were only built, frozen and hashed (LIVE_TX off): they have no schedule_id.
-- `resumed_at` is set once the saga was resumed for a resolved approval, so a crash between resolve and resume is retried.

CREATE TABLE approvals (
  id               text PRIMARY KEY,
  take_id          text NOT NULL REFERENCES takes (id) ON DELETE CASCADE,
  step_id          text NOT NULL,
  idempotency_key  text NOT NULL,
  schedule_id      text,
  inner_tx_hash    text NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'executed', 'expired', 'deleted', 'rejected')),
  dry_run          boolean NOT NULL DEFAULT true,
  payload          jsonb NOT NULL,
  executed_timestamp text,
  resolved_reason  text,
  resumed_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  resolved_at      timestamptz
);
-- At most one live approval (pending or already executed) per step: a retry returns it instead of scheduling the step again.
CREATE UNIQUE INDEX approvals_active_key_idx ON approvals (idempotency_key) WHERE status IN ('pending', 'executed');
CREATE INDEX approvals_take_idx ON approvals (take_id, created_at DESC);
CREATE INDEX approvals_status_idx ON approvals (status, expires_at);
CREATE INDEX approvals_unresumed_idx ON approvals (resolved_at) WHERE status <> 'pending' AND resumed_at IS NULL AND NOT dry_run;
