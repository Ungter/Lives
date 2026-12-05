-- Nightly memory consolidation (S5, PROPOSAL 6.11/6.12): one diff per user per UTC day, applied idempotently, hashed to HCS.
--   day          UTC day the diff covers (unique per user: a re-run returns the stored diff instead of creating another)
--   applied_at   set when the soft changes (memories, soft profile fields) are fully applied; NULL = resume on the next run
--   result       { rejected: [...], items: { "added:0": {...} }, hcs: { topicId, seq, dryRun } }  (not part of the hash)
--   owner_sig    owner confirmation of the hard-rule profile proposals (confirmed_at is set with it)
ALTER TABLE memory_diffs
  ADD COLUMN day         date,
  ADD COLUMN applied_at  timestamptz,
  ADD COLUMN result      jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN owner_sig   text;

CREATE UNIQUE INDEX memory_diffs_user_day_idx ON memory_diffs (user_id, day) WHERE day IS NOT NULL;
CREATE INDEX memory_diffs_user_idx ON memory_diffs (user_id, id DESC);
