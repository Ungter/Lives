-- Agent activity (src/agent/activity.ts): every step of an agent run (compose, clarify, confirm, monitoring) as the web shows it.
-- A step is written when it starts and rewritten when it changes; a finished step (done/error) is final. No foreign key to takes:
-- the compose run binds its id before the take row exists.
CREATE TABLE IF NOT EXISTS agent_steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  take_id TEXT,
  seq INTEGER NOT NULL,
  parent_id TEXT,
  ts TIMESTAMPTZ NOT NULL,
  phase TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT,
  tool JSONB,
  status TEXT NOT NULL CHECK (status IN ('running', 'done', 'error')),
  duration_ms INTEGER,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS agent_steps_take_ts_idx ON agent_steps (take_id, ts);
CREATE INDEX IF NOT EXISTS agent_steps_run_idx ON agent_steps (run_id, seq);
