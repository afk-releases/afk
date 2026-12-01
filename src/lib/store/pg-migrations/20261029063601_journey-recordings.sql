-- A journey's recordings (AFK-1861, P6 of AFK-1826's plan): its slow run,
-- afk's kit preloaded, composed into a clip with a chapter per named step.
-- A row is `waiting` from the landing that changed the journey until the
-- recordings sweep starts it, once no todo naming the journey is on
-- Activity; `recording` while its slow run runs; then `recorded`, with its
-- clip under AFK_HOME/clips/journeys, or `failed`, naming the step that
-- failed. A journey has at most one waiting row: a landing that changes it
-- again adds its reason to that row. `reasons` is a JSON array of lines
-- saying what changed it. `steps` is a JSON array of each chapter's title
-- and offset into the clip. `file` goes null once the retention sweep has
-- deleted the clip. A journey's rows go with it.
-- Expanding: a new table the release before neither reads nor writes.
CREATE TABLE journey_recordings (
  id          text PRIMARY KEY,
  journey_id  text NOT NULL REFERENCES journeys(id) ON DELETE CASCADE,
  repo_name   text NOT NULL,
  state       text NOT NULL CHECK (state IN ('waiting', 'recording', 'recorded', 'failed')),
  reasons     text NOT NULL DEFAULT '[]',
  sha         text,
  file        text,
  duration_ms integer,
  steps       text,
  failed_step text,
  error       text,
  changed_at  timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  started_at  timestamptz(3),
  ended_at    timestamptz(3)
);
CREATE UNIQUE INDEX idx_journey_recordings_waiting ON journey_recordings (journey_id) WHERE state = 'waiting';
CREATE INDEX idx_journey_recordings_journey ON journey_recordings (journey_id, changed_at);
CREATE INDEX idx_journey_recordings_state ON journey_recordings (state) WHERE state IN ('waiting', 'recording');
