-- S6: conviction-driven trims and exits. Parked decisions (owner approval) and the executed-action log used for hysteresis,
-- cooldown and the position floor. Lane M range 020-029.

CREATE TABLE IF NOT EXISTS pending_decisions (
  take_id       text        NOT NULL REFERENCES takes (id) ON DELETE CASCADE,
  decision_id   text        NOT NULL,
  action        text        NOT NULL CHECK (action IN ('trim', 'exit')),
  trim_pct      numeric,
  rationale     text        NOT NULL DEFAULT '',
  conviction    numeric,
  tau_trim      numeric,
  tau_exit      numeric,
  finding_ids   jsonb       NOT NULL DEFAULT '[]'::jsonb,
  graph_hash    text,
  reason        text        NOT NULL DEFAULT 'autonomy' CHECK (reason IN ('autonomy', 'policy')),
  status        text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'superseded')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  resolved_at   timestamptz,
  PRIMARY KEY (take_id, decision_id)
);
CREATE INDEX IF NOT EXISTS pending_decisions_open_idx ON pending_decisions (take_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS conviction_actions (
  id            bigserial   PRIMARY KEY,
  take_id       text        NOT NULL REFERENCES takes (id) ON DELETE CASCADE,
  decision_id   text        NOT NULL,
  action        text        NOT NULL CHECK (action IN ('trim', 'exit')),
  pct           numeric     NOT NULL,
  conviction    numeric,
  -- trims only: true once conviction has recovered above tauTrim + band, which re-arms the next trim
  rearmed       boolean     NOT NULL DEFAULT false,
  via           text        NOT NULL DEFAULT 'auto' CHECK (via IN ('auto', 'approved')),
  acted_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conviction_actions_take_idx ON conviction_actions (take_id, acted_at);
