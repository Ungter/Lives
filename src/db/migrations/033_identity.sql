-- N5: ERC-8004 identity + reputation (PROPOSAL 6.14). Lane X range 030-039.
--   identities           one row per (identity key, network): the agent and the Skeptic's fading identity. `agent_id` is the Identity
--                        Registry tokenId, NULL until a register transaction was sent and its Registered event read; a dry run only
--                        stores the registration file, its hash and the agentURI that would be registered.
--   reputation_records   one outcome feedback per (identity, take): the record built when the take closed, its giveFeedback calldata
--                        and the send state. `record` is the full JSON (including the off-chain feedback file served at
--                        /identity/feedback/<id>.json); a row is never sent twice (status moves dry_run -> sent | failed).
CREATE TABLE identities (
  key                text        NOT NULL,
  network            text        NOT NULL CHECK (network IN ('testnet', 'mainnet')),
  agent_id           text,
  agent_registry     text,
  uaid               text        NOT NULL,
  agent_uri          text        NOT NULL,
  registered_uri     text,
  registration       jsonb       NOT NULL,
  registration_hash  text        NOT NULL,
  owner_address      text,
  register_tx        text,
  dry_run            boolean     NOT NULL DEFAULT true,
  signed_record      jsonb,
  hcs_topic          text,
  hcs_seq            bigint,
  hcs_dry_run        boolean,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (key, network)
);

CREATE TABLE reputation_records (
  id            text        PRIMARY KEY,
  take_id       text        NOT NULL REFERENCES takes (id) ON DELETE CASCADE,
  identity_key  text        NOT NULL,
  status        text        NOT NULL CHECK (status IN ('dry_run', 'sent', 'failed', 'blocked_self_feedback', 'no_signal', 'no_registry', 'unregistered')),
  dry_run       boolean     NOT NULL DEFAULT true,
  tx_id         text,
  record        jsonb       NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (take_id, identity_key)
);
CREATE INDEX reputation_records_identity_idx ON reputation_records (identity_key, created_at DESC);
