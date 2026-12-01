-- A person's Redirect of a journey at a step (AFK-1862, P7 of AFK-1826's
-- plan): the recording they watched, the step they chose, their words, and
-- where the words went: the product's product manager, or an exploration
-- started for them (`session_id`). Written only by a person's press on the
-- board's own origin; no session or tool writes one. A journey's changed
-- item leaves Needs you once its newest recording has an acceptance or a
-- redirect, and is back on the next recording. A recording is redirected
-- once: the row is the press's claim, written before anyone is told, so two
-- presses arriving together tell one product manager or start one exploration.
-- Expanding: a new table the release before neither reads nor writes.
CREATE TABLE journey_redirects (
  id            text PRIMARY KEY,
  journey_id    text NOT NULL REFERENCES journeys(id) ON DELETE CASCADE,
  recording     text NOT NULL,
  step          integer NOT NULL,
  step_title    text NOT NULL,
  words         text NOT NULL,
  person_id     text NOT NULL,
  sent_to       text NOT NULL CHECK (sent_to IN ('product_manager', 'exploration')),
  session_id    text,
  redirected_at timestamptz(3) NOT NULL DEFAULT statement_timestamp()
);
CREATE INDEX idx_journey_redirects_journey ON journey_redirects (journey_id, redirected_at);
CREATE UNIQUE INDEX idx_journey_redirects_recording ON journey_redirects (journey_id, recording);

-- One acceptance per recording (AFK-1862): two Accept presses arriving
-- together write one row, the second meeting ON CONFLICT DO NOTHING. A new
-- unique key on an existing table narrows what may be written, but no release
-- before this one writes journey_acceptances at all (only the tier's seed
-- does, naming no recording, and nulls never collide), so nothing it does is
-- narrowed.
-- contracts: 20261029150324 no release before this step writes journey_acceptances
CREATE UNIQUE INDEX idx_journey_acceptances_recording ON journey_acceptances (journey_id, recording);
