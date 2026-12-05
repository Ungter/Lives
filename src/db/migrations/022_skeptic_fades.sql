-- N6: the Skeptic's optional independent identity (SKEPTIC_FADE=1). A fade is a PAPER position on the opposite exposure of a take the
-- Skeptic rated high severity: no transaction is ever sent for it. The N11 leaderboard scores these rows (entry_prices vs prices at
-- closes_at) to build the Skeptic's track record. Lane M range 020-029.
--   id            fade_<hash of the take id>: one fade per take (take_id is unique, so a retried review cannot open a second)
--   identity      ERC-8004 agent id the fade is attributed to (SKEPTIC_IDENTITY / lane X identity), NULL until configured
--   entry_prices  USD price per asset when the fade opened
--   outcome       filled by the leaderboard when the fade closes: { pnlPct, resolvedAt, ... }
CREATE TABLE IF NOT EXISTS skeptic_fades (
  id            text        PRIMARY KEY,
  take_id       text        NOT NULL UNIQUE REFERENCES takes (id) ON DELETE CASCADE,
  user_id       text        NOT NULL,
  identity      text,
  direction     text        NOT NULL CHECK (direction IN ('long', 'short', 'relative')),
  exposures     jsonb       NOT NULL,
  horizon_days  numeric     NOT NULL,
  amount_usd    numeric     NOT NULL,
  entry_prices  jsonb       NOT NULL DEFAULT '{}'::jsonb,
  objections    jsonb       NOT NULL DEFAULT '[]'::jsonb,
  review_hash   text        NOT NULL,
  status        text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  opened_at     timestamptz NOT NULL,
  closes_at     timestamptz NOT NULL,
  closed_at     timestamptz,
  outcome       jsonb,
  hcs_topic     text,
  hcs_seq       bigint,
  hcs_dry_run   boolean,
  hash          text        NOT NULL
);
CREATE INDEX IF NOT EXISTS skeptic_fades_status_idx ON skeptic_fades (status, closes_at);
