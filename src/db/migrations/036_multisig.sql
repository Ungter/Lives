-- N8: threshold-key (multisig) vault owners (PROPOSAL 6.7, 13 treasury-agent).
--
-- 1. Owner actions (setLimits, setAdapter, withdraw, ...) are vault-scoped, not take-scoped: their approvals have no take. take_id
--    becomes nullable (the foreign key stays, so deleting or truncating takes still cascades) and `scope` ('vault:<evm address>')
--    names the vault instead. The store reads `coalesce(take_id, scope)` as the record's takeId.
-- 2. multisig_owners registers the threshold accounts the agent proposes owner actions for.

ALTER TABLE approvals ALTER COLUMN take_id DROP NOT NULL;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS scope text;
ALTER TABLE approvals ADD CONSTRAINT approvals_take_or_scope CHECK (take_id IS NOT NULL OR scope IS NOT NULL);
CREATE INDEX IF NOT EXISTS approvals_scope_idx ON approvals (scope, created_at DESC) WHERE scope IS NOT NULL;

CREATE TABLE IF NOT EXISTS multisig_owners (
  id           text PRIMARY KEY,
  user_id      text NOT NULL,
  network      text NOT NULL CHECK (network IN ('testnet', 'mainnet')),
  account_id   text NOT NULL,
  evm_address  text NOT NULL,
  threshold    integer NOT NULL CHECK (threshold >= 1),
  keys         jsonb NOT NULL,
  vault        text,
  -- planned: built and frozen only; created: the account exists; owner: the vault accepted the ownership transfer
  status       text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'created', 'owner')),
  create_tx    text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (network, account_id)
);
CREATE INDEX IF NOT EXISTS multisig_owners_user_idx ON multisig_owners (user_id, network);
