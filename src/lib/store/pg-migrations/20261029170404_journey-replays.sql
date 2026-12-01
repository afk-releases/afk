-- A journey's replays (AFK-1867, P9 of AFK-1826's plan): its test run from
-- outside against a build being delivered, in that build's place, as the
-- `journeys-replayed` gate on a chain step reads it. `sha` is the full
-- commit of the repo that declares the journey, the version the build runs;
-- `place` says where it ran (stg, or a copy pinned to the release's commit).
-- A row is `running` until it ends `passed` or `failed`, naming the step it
-- failed in. The runner that writes rows is AFK-3636's; until it lands, the
-- gate reads none and holds. A journey's rows go with it.
-- Expanding: a new table the release before neither reads nor writes.
CREATE TABLE journey_replays (
  id          text PRIMARY KEY,
  journey_id  text NOT NULL REFERENCES journeys(id) ON DELETE CASCADE,
  repo_name   text NOT NULL,
  sha         text NOT NULL CHECK (sha ~ '^[0-9a-f]{40}$'),
  place       text NOT NULL,
  state       text NOT NULL CHECK (state IN ('running', 'passed', 'failed')),
  failed_step text,
  error       text,
  started_at  timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  ended_at    timestamptz(3)
);
CREATE INDEX idx_journey_replays_journey ON journey_replays (journey_id, started_at);
