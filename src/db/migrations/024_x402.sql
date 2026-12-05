-- N4: x402 payments in both directions. Lane M range 020-029. Additive: the base table (001_init) keeps its columns.
--   direction  'buy' = the agent paid for data, 'sell' = a client paid for the take's evidence feed
--   status     buy:  settled (PAYMENT-RESPONSE success) | unconfirmed (2xx without a settlement header) | indeterminate (no answer after paying)
--              sell: settled
--   usd        USD value at payment time (what the policy counted against the caps)
--   amount     atomic units of `token` (kept numeric by 001_init); token is 'USDC' or 'HBAR', asset_id the HTS id ('0.0.0' = HBAR)
--   hcs_seq    sequence of the X402_PAYMENT envelope (NULL until published)
ALTER TABLE x402_payments ADD COLUMN IF NOT EXISTS direction text NOT NULL DEFAULT 'buy' CHECK (direction IN ('buy', 'sell'));
ALTER TABLE x402_payments ADD COLUMN IF NOT EXISTS status    text NOT NULL DEFAULT 'settled';
ALTER TABLE x402_payments ADD COLUMN IF NOT EXISTS usd       numeric;
ALTER TABLE x402_payments ADD COLUMN IF NOT EXISTS asset_id  text;
ALTER TABLE x402_payments ADD COLUMN IF NOT EXISTS payer     text;
ALTER TABLE x402_payments ADD COLUMN IF NOT EXISTS pay_to    text;
ALTER TABLE x402_payments ADD COLUMN IF NOT EXISTS network   text;
ALTER TABLE x402_payments ADD COLUMN IF NOT EXISTS hcs_seq   bigint;
-- One row per settlement: replays of the same payment (retries, duplicate hooks) cannot double count.
CREATE UNIQUE INDEX IF NOT EXISTS x402_payments_tx_idx ON x402_payments (direction, tx_id) WHERE tx_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS x402_payments_take_idx ON x402_payments (take_id, created_at);
