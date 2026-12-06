-- Morphs (src/morphs): the live panel the agent builds for each take's basket. One row per take: the validated, versioned spec
-- (blocks, actions, pulses, state) as jsonb. Live values are never stored: GET /takes/:id/morph resolves them on every read.
-- `revision` counts rebuilds (POST /takes/:id/morph/regenerate) and state changes from the panel's actions.

CREATE TABLE IF NOT EXISTS morphs (
  take_id     text PRIMARY KEY REFERENCES takes (id) ON DELETE CASCADE,
  user_id     text NOT NULL,
  version     integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  generator   text NOT NULL CHECK (generator IN ('llm', 'template')),
  spec        jsonb NOT NULL,
  revision    integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS morphs_user_idx ON morphs (user_id, updated_at DESC);
