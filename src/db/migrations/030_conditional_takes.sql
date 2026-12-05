-- Conditional takes (PROPOSAL 6.1): the entry trigger of an armed take gets its own table instead of the `api:intake:<id>` document
-- in watcher_state. Lifecycle: pending (draft) -> armed -> fired (take opened) | expired | rejected | cancelled.
-- `mechanism` is chosen once at arm time (src/conditional/select.ts): the price watcher, or a native SODAX limit order
-- (swap intent with deadline = 0) whose intent id and last status are tracked here.

CREATE TABLE conditional_triggers (
  take_id        text PRIMARY KEY REFERENCES takes (id) ON DELETE CASCADE,
  pair           text NOT NULL,
  op             text NOT NULL CHECK (op IN ('<', '>')),
  level          numeric NOT NULL CHECK (level > 0),
  expires_at     timestamptz,
  mechanism      text NOT NULL DEFAULT 'watcher' CHECK (mechanism IN ('watcher', 'sodax_limit')),
  state          text NOT NULL DEFAULT 'pending'
                   CHECK (state IN ('pending', 'armed', 'fired', 'expired', 'rejected', 'cancelled')),
  intent_id      text,
  intent_status  text,
  intent         jsonb,
  detail         text,
  fired_at       timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conditional_triggers_state_idx ON conditional_triggers (state, mechanism);

-- Backward compatibility: move the stopgap entries written by the API before this migration.
INSERT INTO conditional_triggers (take_id, pair, op, level, expires_at, state)
SELECT t.id,
       w.value #>> '{condition,pair}',
       w.value #>> '{condition,op}',
       (w.value #>> '{condition,level}')::numeric,
       NULLIF(w.value #>> '{condition,expiresAt}', '')::timestamptz,
       CASE t.status
         WHEN 'draft' THEN 'pending'
         WHEN 'armed' THEN 'armed'
         WHEN 'expired' THEN 'expired'
         WHEN 'rejected' THEN 'rejected'
         WHEN 'closed' THEN 'cancelled'
         ELSE 'fired'
       END
FROM watcher_state w
JOIN takes t ON w.key = 'api:intake:' || t.id
WHERE jsonb_typeof(w.value -> 'condition') = 'object'
  AND w.value #>> '{condition,op}' IN ('<', '>')
  AND (w.value #>> '{condition,pair}') IS NOT NULL
  -- SQL does not promise left-to-right AND evaluation, so the cast sits inside a CASE guarded by the regex.
  AND CASE WHEN (w.value #>> '{condition,level}') ~ '^[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$'
           THEN (w.value #>> '{condition,level}')::numeric > 0 ELSE false END
ON CONFLICT (take_id) DO NOTHING;
