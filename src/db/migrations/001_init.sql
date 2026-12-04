-- Living Takes: initial schema (PROPOSAL.md section 8, plus support tables for policy, watcher and conviction history).
-- Applied by src/db/migrate.ts and recorded in schema_migrations. Do not edit after it has been shared: add 002_*.sql.

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;

-- ---------------------------------------------------------------------------
-- Identity and settings
-- ---------------------------------------------------------------------------

CREATE TABLE users (
  id              text PRIMARY KEY,
  x_user_id       text UNIQUE,
  hedera_account  text,
  owner_evm       text,
  autonomy_level  text NOT NULL DEFAULT 'threshold' CHECK (autonomy_level IN ('ask', 'threshold', 'auto')),
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE profiles (
  user_id                text PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  risk_dial              smallint NOT NULL DEFAULT 1 CHECK (risk_dial BETWEEN 0 AND 3),
  max_leverage           numeric NOT NULL DEFAULT 1 CHECK (max_leverage >= 1),
  banned_assets          text[] NOT NULL DEFAULT '{}',
  preferred_venues       text[] NOT NULL DEFAULT '{}',
  tau_trim               numeric NOT NULL DEFAULT 0.4 CHECK (tau_trim BETWEEN 0 AND 1),
  tau_exit               numeric NOT NULL DEFAULT 0.2 CHECK (tau_exit BETWEEN 0 AND 1),
  trim_pct               numeric NOT NULL DEFAULT 25 CHECK (trim_pct BETWEEN 0 AND 100),
  caps                   jsonb NOT NULL DEFAULT '{}'::jsonb,
  autonomy_threshold_usd numeric NOT NULL DEFAULT 100 CHECK (autonomy_threshold_usd >= 0),
  max_drawdown_bps       integer NOT NULL DEFAULT 2000 CHECK (max_drawdown_bps BETWEEN 1 AND 10000),
  version                integer NOT NULL DEFAULT 1,
  owner_sig              text,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE vaults (
  id                 bigserial PRIMARY KEY,
  user_id            text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  address            text NOT NULL,
  network            text NOT NULL CHECK (network IN ('testnet', 'mainnet')),
  template_codehash  text,
  operator           text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (network, address)
);

-- ---------------------------------------------------------------------------
-- Takes, theses, legs, executions
-- ---------------------------------------------------------------------------

CREATE TABLE takes (
  id                   text PRIMARY KEY CHECK (id ~ '^0x[0-9a-fA-F]{64}$'),
  user_id              text NOT NULL REFERENCES users (id),
  source               text NOT NULL DEFAULT 'app' CHECK (source IN ('app', 'x')),
  source_post_id       text,
  text                 text NOT NULL,
  status               text NOT NULL DEFAULT 'draft'
                         CHECK (status IN ('draft', 'armed', 'open', 'partial', 'closed', 'rejected', 'expired')),
  hcs_topic            text,
  network              text NOT NULL CHECK (network IN ('testnet', 'mainnet')),
  amount_usd           numeric NOT NULL CHECK (amount_usd > 0),
  risk_dial_override   smallint CHECK (risk_dial_override BETWEEN 0 AND 3),
  plan                 jsonb,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  closed_at            timestamptz
);
CREATE INDEX takes_user_idx ON takes (user_id, created_at DESC);
CREATE INDEX takes_status_idx ON takes (status);
CREATE UNIQUE INDEX takes_source_post_idx ON takes (source_post_id) WHERE source_post_id IS NOT NULL;

CREATE TABLE theses (
  take_id     text NOT NULL REFERENCES takes (id) ON DELETE CASCADE,
  json        jsonb NOT NULL,
  hash        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (take_id, hash)
);

CREATE TABLE kill_conditions (
  id              bigserial PRIMARY KEY,
  take_id         text NOT NULL REFERENCES takes (id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('priceCross', 'healthFactorBelow', 'timeAfter', 'drawdownBelow', 'evidence')),
  params          jsonb NOT NULL,
  enforcement     text NOT NULL DEFAULT 'offchain' CHECK (enforcement IN ('onchain', 'offchain')),
  module_address  text,
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'triggered', 'cleared')),
  triggered_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX kill_conditions_take_idx ON kill_conditions (take_id);
CREATE INDEX kill_conditions_active_idx ON kill_conditions (status) WHERE status = 'active';

CREATE TABLE legs (
  take_id         text NOT NULL REFERENCES takes (id) ON DELETE CASCADE,
  id              text NOT NULL,
  venue           text NOT NULL,
  action          text NOT NULL,
  asset           text NOT NULL,
  weight          numeric NOT NULL CHECK (weight BETWEEN 0 AND 1),
  amount_usd      numeric,
  reason          text,
  gains_if_right  text,
  entry_amounts   jsonb,
  exit_route      jsonb,
  step_ids        text[] NOT NULL DEFAULT '{}',
  status          text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'executing', 'open', 'exited', 'failed')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (take_id, id)
);

CREATE TABLE executions (
  id               bigserial PRIMARY KEY,
  take_id          text NOT NULL REFERENCES takes (id) ON DELETE CASCADE,
  step_id          text NOT NULL,
  idempotency_key  text NOT NULL,
  tx_id            text,
  kind             text NOT NULL CHECK (kind IN ('native', 'evm', 'asyncIntent')),
  status           text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'simulated', 'submitted', 'settled', 'failed', 'skipped', 'compensated')),
  dry_run          boolean NOT NULL DEFAULT false,
  receipt          jsonb,
  error            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT executions_idempotency_key_key UNIQUE (idempotency_key)
);
CREATE INDEX executions_take_idx ON executions (take_id, step_id);

-- ---------------------------------------------------------------------------
-- Rule modules, flash executor, Bonzo positions
-- ---------------------------------------------------------------------------

CREATE TABLE rule_modules (
  address           text PRIMARY KEY,
  take_id           text REFERENCES takes (id) ON DELETE SET NULL,
  codehash          text NOT NULL,
  template_id       text,
  test_report_uri   text,
  halmos_report_uri text,
  halmos_hash       text,
  audit_report_uri  text,
  audit_hash        text,
  schedule_next     timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE flash_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  strategy    text NOT NULL CHECK (strategy IN ('leverageLoop', 'deleverage', 'collateralSwap', 'liquidation')),
  take_id     text REFERENCES takes (id) ON DELETE SET NULL,
  assets      jsonb NOT NULL DEFAULT '[]'::jsonb,
  amounts     jsonb NOT NULL DEFAULT '[]'::jsonb,
  premium     numeric,
  hf_before   numeric,
  hf_after    numeric,
  profit      numeric,
  tx_id       text,
  status      text NOT NULL DEFAULT 'planned'
                CHECK (status IN ('planned', 'simulated', 'submitted', 'settled', 'failed', 'dry_run')),
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE bonzo_positions (
  borrower      text NOT NULL,
  network       text NOT NULL DEFAULT 'testnet' CHECK (network IN ('testnet', 'mainnet')),
  collateral    numeric,
  debt          numeric,
  health_factor numeric,
  last_checked  timestamptz,
  PRIMARY KEY (network, borrower)
);
CREATE INDEX bonzo_positions_hf_idx ON bonzo_positions (health_factor) WHERE health_factor IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Polymarket / SODAX bridge (nice-to-have N12; tables exist so the executor can write to them)
-- ---------------------------------------------------------------------------

CREATE TABLE poly_orders (
  id           text PRIMARY KEY,
  take_id      text REFERENCES takes (id) ON DELETE SET NULL,
  market_id    text NOT NULL,
  token_id     text NOT NULL,
  side         text NOT NULL CHECK (side IN ('buy', 'sell')),
  price        numeric NOT NULL,
  size         numeric NOT NULL,
  filled       numeric NOT NULL DEFAULT 0,
  forecast_p   numeric,
  edge         numeric,
  session_key  text,
  status       text NOT NULL DEFAULT 'open',
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE bridge_transfers (
  id                         text PRIMARY KEY,
  direction                  text NOT NULL CHECK (direction IN ('out', 'in')),
  amount                     numeric NOT NULL,
  sodax_intent_id            text,
  polymarket_bridge_status   text,
  hedera_tx                  text,
  polygon_tx                 text,
  status                     text NOT NULL DEFAULT 'pending',
  created_at                 timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Evidence graph (6.10)
-- ---------------------------------------------------------------------------

CREATE TABLE graph_nodes (
  take_id     text NOT NULL REFERENCES takes (id) ON DELETE CASCADE,
  node_id     text NOT NULL,
  type        text NOT NULL CHECK (type IN ('goal', 'subgoal', 'hypothesis', 'finding', 'dead_end', 'decision')),
  content     text NOT NULL,
  source      jsonb,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'supported', 'disproved', 'resolved', 'superseded')),
  visible     boolean NOT NULL DEFAULT true,
  parents     text[] NOT NULL DEFAULT '{}',
  meta        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (take_id, node_id)
);

CREATE TABLE graph_ops (
  id          bigserial PRIMARY KEY,
  take_id     text NOT NULL REFERENCES takes (id) ON DELETE CASCADE,
  op          jsonb NOT NULL,
  applied     boolean NOT NULL DEFAULT true,
  reject_reason text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX graph_ops_take_idx ON graph_ops (take_id, id);

CREATE TABLE history_turns (
  take_id         text NOT NULL REFERENCES takes (id) ON DELETE CASCADE,
  turn            integer NOT NULL,
  raw             jsonb NOT NULL,
  folded_summary  text,
  folded          boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (take_id, turn)
);

CREATE TABLE conviction_history (
  id          bigserial PRIMARY KEY,
  take_id     text NOT NULL REFERENCES takes (id) ON DELETE CASCADE,
  value       numeric NOT NULL CHECK (value BETWEEN 0 AND 1),
  delta       numeric NOT NULL DEFAULT 0,
  finding_id  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conviction_history_take_idx ON conviction_history (take_id, id);

-- ---------------------------------------------------------------------------
-- Memory (6.11): hybrid retrieval = BM25-like (tsvector) + cosine (pgvector) + recency + outcome
-- ---------------------------------------------------------------------------

CREATE TABLE memories (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('lesson', 'episode', 'preference')),
  text        text NOT NULL,
  embedding   vector(1536),
  tsv         tsvector GENERATED ALWAYS AS (to_tsvector('english', text)) STORED,
  valid_from  timestamptz NOT NULL DEFAULT now(),
  valid_to    timestamptz,
  confidence  real NOT NULL DEFAULT 0.5 CHECK (confidence BETWEEN 0 AND 1),
  provenance  text NOT NULL CHECK (provenance IN ('user_stated', 'inferred', 'untrusted_source')),
  take_id     text,
  outcome     real CHECK (outcome BETWEEN -1 AND 1),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX memories_embedding_hnsw_idx ON memories USING hnsw (embedding vector_cosine_ops);
CREATE INDEX memories_tsv_gin_idx ON memories USING gin (tsv);
CREATE INDEX memories_user_valid_idx ON memories (user_id, kind) WHERE valid_to IS NULL;

CREATE TABLE memory_diffs (
  id            bigserial PRIMARY KEY,
  user_id       text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  diff          jsonb NOT NULL,
  hash          text NOT NULL,
  hcs_seq       bigint,
  confirmed_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE skills (
  id          text PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('rule_template', 'macro')),
  codehash    text,
  definition  jsonb,
  approvals   jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Intake, payments, audit index, policy spend, watcher cursors
-- ---------------------------------------------------------------------------

CREATE TABLE mentions (
  id          bigserial PRIMARY KEY,
  post_id     text NOT NULL,
  user_id     text REFERENCES users (id) ON DELETE SET NULL,
  command     text,
  parsed      jsonb,
  take_id     text REFERENCES takes (id) ON DELETE SET NULL,
  status      text NOT NULL DEFAULT 'received',
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mentions_post_id_key UNIQUE (post_id)
);

CREATE TABLE x402_payments (
  id          bigserial PRIMARY KEY,
  take_id     text REFERENCES takes (id) ON DELETE SET NULL,
  endpoint    text NOT NULL,
  amount      numeric NOT NULL,
  token       text NOT NULL,
  tx_id       text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- dry_run rows carry synthetic sequence numbers and must not collide with real ones.
CREATE TABLE hcs_messages (
  id          bigserial PRIMARY KEY,
  topic       text NOT NULL,
  seq         bigint NOT NULL,
  type        text NOT NULL,
  take_id     text,
  hash        text NOT NULL,
  dry_run     boolean NOT NULL DEFAULT false,
  envelope    jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX hcs_messages_real_topic_seq_idx ON hcs_messages (topic, seq) WHERE NOT dry_run;
CREATE INDEX hcs_messages_take_idx ON hcs_messages (take_id, created_at);

CREATE TABLE spend_records (
  id          bigserial PRIMARY KEY,
  take_id     text,
  usd         numeric NOT NULL CHECK (usd >= 0),
  asset       text,
  kind        text NOT NULL DEFAULT 'trade' CHECK (kind IN ('trade', 'data', 'gas', 'flash')),
  tx_id       text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX spend_records_day_idx ON spend_records (created_at);

-- Free-form cursor store for pollers (last mirror timestamp per contract/topic, last mention id, ...).
CREATE TABLE watcher_state (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
