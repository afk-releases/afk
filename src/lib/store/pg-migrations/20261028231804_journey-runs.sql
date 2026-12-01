-- Journeys' results at landing (AFK-1852): each journey's test as one
-- landing's checks left it, read from the report of the check its `fast:`
-- names in main's .afk/journeys.yaml. Written at every landing whose fast
-- check ran, landed or not, against the commit the checks ran on, so a
-- result is on main only where its landing landed. `result` is passed,
-- failed, flaky, skipped, absent (its report names no such test) or unread
-- (its report couldn't be read). One row per journey per landing: a landing
-- whose checks run again after main moved keeps its last. A journey's rows
-- go with it; a landing's stay with the journey, which is what they record.
-- Expanding: a new table the release before neither reads nor writes.
CREATE TABLE journey_runs (
  journey_id  text NOT NULL REFERENCES journeys(id) ON DELETE CASCADE,
  landing_id  text NOT NULL,
  sha         text NOT NULL,
  check_name  text NOT NULL,
  result      text NOT NULL,
  recorded_at timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (journey_id, landing_id)
);
CREATE INDEX idx_journey_runs_landing ON journey_runs (landing_id);
