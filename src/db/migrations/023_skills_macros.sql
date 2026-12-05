-- N9: saved macro skills. Macros are owned by a user (rule templates stay global: user_id NULL). Lane M range 020-029.
--   id              macro_<12 hex of hash(user, codehash)>: saving the same definition twice is one row
--   codehash        hashJson(definition); verified on every read, a mismatch refuses the macro
--   source_take_id  the take a macro was derived from (NULL for an explicit step list)
--   hcs_seq         sequence of the SKILL_SAVED envelope on the agent topic (NULL until published; a re-save retries)
ALTER TABLE skills ADD COLUMN IF NOT EXISTS user_id        text REFERENCES users (id) ON DELETE CASCADE;
ALTER TABLE skills ADD COLUMN IF NOT EXISTS name           text;
ALTER TABLE skills ADD COLUMN IF NOT EXISTS source_take_id text;
ALTER TABLE skills ADD COLUMN IF NOT EXISTS hcs_seq        bigint;
CREATE INDEX IF NOT EXISTS skills_user_kind_idx ON skills (user_id, kind, created_at DESC);
