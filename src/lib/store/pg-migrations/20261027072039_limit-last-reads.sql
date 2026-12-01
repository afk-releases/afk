-- AFK-2692. When each account's window was last read, whether or not the
-- reading changed. `limit_readings` stores a reading only when it differs
-- from the newest row (AFK-852), so its newest `at` is when the figure last
-- changed, not when it was last seen: a week steady at 100% keeps its first
-- row through every later read. Every `rate_limit_event` reading stamps this
-- row, at most once a minute per account and window, and a meter's age is
-- the later of this and the newest reading.
-- Expanding: the release before neither reads nor writes this table.
CREATE TABLE limit_last_reads (
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  "window"   text NOT NULL CHECK ("window" IN ('five_hour','seven_day')),
  at         timestamptz(3) NOT NULL,
  PRIMARY KEY (account_id, "window")
);
