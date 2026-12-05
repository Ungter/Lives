-- S4 (lane V): what the rule schedule keeper knows about each module's HSS self-schedule. `schedule_next` (001) is the second the module
-- booked its next poke for (read from the chain: RuleSchedule.nextPokeAt); a module whose second passed without a re-arm is "missed".
ALTER TABLE rule_modules
  ADD COLUMN IF NOT EXISTS schedule_address         text,                      -- the pending HSS schedule's EVM address (RuleSchedule.schedule)
  ADD COLUMN IF NOT EXISTS schedule_count           integer NOT NULL DEFAULT 0, -- schedules the module has booked so far (scheduleCount)
  ADD COLUMN IF NOT EXISTS schedule_published_count integer NOT NULL DEFAULT 0, -- of those, how many have a SCHEDULE_ARMED envelope
  ADD COLUMN IF NOT EXISTS schedule_status          text,                      -- pending | missed | executed | deleted | unknown | closed
  ADD COLUMN IF NOT EXISTS schedule_checked_at      timestamptz,
  ADD COLUMN IF NOT EXISTS last_poke_at             timestamptz;

CREATE INDEX IF NOT EXISTS rule_modules_schedule_next_idx ON rule_modules (schedule_next) WHERE schedule_next IS NOT NULL;
