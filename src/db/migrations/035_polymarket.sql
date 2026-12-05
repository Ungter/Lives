-- N12: Polymarket legs. Extends poly_orders / bridge_transfers (001_init.sql) and adds fills, positions and the float ledger.

ALTER TABLE poly_orders
  ADD COLUMN IF NOT EXISTS clob_order_id text,
  ADD COLUMN IF NOT EXISTS condition_id  text,
  ADD COLUMN IF NOT EXISTS outcome       text CHECK (outcome IS NULL OR outcome IN ('yes', 'no')),
  ADD COLUMN IF NOT EXISTS question      text,
  ADD COLUMN IF NOT EXISTS usd           numeric,
  ADD COLUMN IF NOT EXISTS dry_run       boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS replaces      text,
  ADD COLUMN IF NOT EXISTS reason        text,
  ADD COLUMN IF NOT EXISTS neg_risk      boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS updated_at    timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS poly_orders_take_idx ON poly_orders (take_id);
CREATE INDEX IF NOT EXISTS poly_orders_clob_idx ON poly_orders (clob_order_id) WHERE clob_order_id IS NOT NULL;

-- One row per (trade, order): a trade seen twice on the stream counts once.
CREATE TABLE IF NOT EXISTS poly_fills (
  id          text PRIMARY KEY,
  order_id    text NOT NULL,
  take_id     text,
  trade_id    text NOT NULL,
  token_id    text NOT NULL,
  side        text NOT NULL CHECK (side IN ('buy', 'sell')),
  size        numeric NOT NULL,
  price       numeric NOT NULL,
  status      text NOT NULL DEFAULT 'matched',
  tx_hash     text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS poly_fills_order_idx ON poly_fills (order_id);

CREATE TABLE IF NOT EXISTS poly_positions (
  take_id       text NOT NULL,
  token_id      text NOT NULL,
  market_id     text NOT NULL,
  condition_id  text NOT NULL,
  outcome       text NOT NULL CHECK (outcome IN ('yes', 'no')),
  question      text,
  shares        numeric NOT NULL DEFAULT 0,
  cost_usd      numeric NOT NULL DEFAULT 0,
  neg_risk      boolean NOT NULL DEFAULT false,
  dry_run       boolean NOT NULL DEFAULT true,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'redeemed')),
  payout_usd    numeric,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (take_id, token_id)
);

-- Settled pUSD float on Polymarket as a ledger of signed deltas (USD). Pending transfers are not in it until they settle.
CREATE TABLE IF NOT EXISTS poly_float_ledger (
  id          bigserial PRIMARY KEY,
  key         text NOT NULL UNIQUE,
  kind        text NOT NULL,
  usd         numeric NOT NULL,
  dry_run     boolean NOT NULL DEFAULT true,
  ref         text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE bridge_transfers
  ADD COLUMN IF NOT EXISTS take_id         text,
  ADD COLUMN IF NOT EXISTS route           text,
  ADD COLUMN IF NOT EXISTS dry_run         boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS deposit_address text,
  ADD COLUMN IF NOT EXISTS detail          jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS error           text,
  ADD COLUMN IF NOT EXISTS updated_at      timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS bridge_transfers_status_idx ON bridge_transfers (status);
