-- A todo's journeys and still, recorded at its Do's branch head and accepted
-- before it lands (AFK-5505, part 1 of AFK-5244's plan). A Do's
-- `record_journeys` writes a `queued` recording for each journey its
-- criteria name, naming the todo and its branch, with the head it runs at
-- already set from afk's remote; and a `queued` still, at the same head. The
-- sweeps take a queued row as they take a waiting or named one, at that head
-- rather than main's. A todo's recording is its own Inbox item, beside the
-- journey's newest recording of main, which production's `journeys-accepted`
-- still reads alone.
-- Expanding: two nullable columns each table's writers before this leave
-- unset, a value each state CHECK allows that no release before writes or
-- reads (they list rows by their own states, so a queued row is none of
-- theirs), and a value each `sent_to` CHECK allows that only this release's
-- redirect of a todo's recording or still writes.
ALTER TABLE journey_recordings ADD COLUMN todo_id text;
ALTER TABLE journey_recordings ADD COLUMN branch text;
ALTER TABLE journey_recordings DROP CONSTRAINT journey_recordings_state_check;
ALTER TABLE journey_recordings ADD CONSTRAINT journey_recordings_state_check CHECK (state IN ('waiting', 'queued', 'recording', 'recorded', 'failed'));
CREATE INDEX idx_journey_recordings_todo ON journey_recordings (todo_id, journey_id) WHERE todo_id IS NOT NULL;
DROP INDEX idx_journey_recordings_state;
CREATE INDEX idx_journey_recordings_state ON journey_recordings (state) WHERE state IN ('waiting', 'queued', 'recording');
ALTER TABLE journey_redirects DROP CONSTRAINT journey_redirects_sent_to_check;
ALTER TABLE journey_redirects ADD CONSTRAINT journey_redirects_sent_to_check CHECK (sent_to IN ('product_manager', 'exploration', 'do'));

ALTER TABLE stills ADD COLUMN branch text;
ALTER TABLE stills DROP CONSTRAINT stills_state_check;
ALTER TABLE stills ADD CONSTRAINT stills_state_check CHECK (state IN ('named', 'queued', 'taking', 'taken', 'failed'));
ALTER TABLE still_answers DROP CONSTRAINT still_answers_sent_to_check;
ALTER TABLE still_answers ADD CONSTRAINT still_answers_sent_to_check CHECK (sent_to IN ('product_manager', 'exploration', 'do'));
