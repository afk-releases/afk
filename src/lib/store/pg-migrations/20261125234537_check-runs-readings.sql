-- AFK-10240. A check's readings: the figures a product's own check writes to
-- the file its `readings:` names, kept against the run once it ends, or why
-- the file went unread. `readings` is the JSON list of what was read, and
-- `readings_unread` the words of why not; a run of a check that declares no
-- readings keeps both NULL. `readings_seq` orders runs that ended in one
-- millisecond, taken from a sequence of its own as each run's readings are
-- kept, so nothing fills it for the rows already there; the next step indexes
-- the few rows that have one. Expanding: the release before neither reads
-- nor writes them.
ALTER TABLE check_runs ADD COLUMN readings jsonb;
ALTER TABLE check_runs ADD COLUMN readings_unread text;
ALTER TABLE check_runs ADD COLUMN readings_seq bigint;
CREATE SEQUENCE check_readings_seq;
