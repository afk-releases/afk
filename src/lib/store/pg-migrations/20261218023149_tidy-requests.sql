-- AFK-14298. Tidying a team's requests before a booked conversation (part E
-- of AFK-14150's plan). `teams.tidied_for` is the next conversation's date a
-- tidy was claimed for, written by one conditional update before its session
-- starts, so a date is tidied once and a moved date is tidied again;
-- `tidier_session_id` is the session tidying. An answer a tidy found
-- elsewhere, in a document or another request, is an answer of how
-- `elsewhere`, which is no conversation with the team, naming where in
-- `source`.
-- Expanding: new columns, and a CHECK restated as a superset of itself. The
-- release before has no words for an answer of how `elsewhere` and prints
-- none for it, but nothing it runs throws on one.
ALTER TABLE teams ADD COLUMN tidied_for timestamptz(3);
ALTER TABLE teams ADD COLUMN tidier_session_id text;
ALTER TABLE request_events ADD COLUMN source jsonb;
ALTER TABLE request_events DROP CONSTRAINT request_events_how_check;
ALTER TABLE request_events ADD CONSTRAINT request_events_how_check CHECK (how IN ('meeting','teams','email','call','typed','elsewhere'));
