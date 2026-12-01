-- A soak event the line lost, or afk's own restart cut (AFK-12657): a load
-- run whose pod its cell's agent lost at a restart, or that found no room in
-- its cell, after the tries its round allows, and any event a previous
-- lifetime left running. None of it is a reading of the candidate's, so the
-- soak's lines count it as nothing and say it apart from a failure.
-- Expanding: the CHECK only widens. The release before never writes 'lost',
-- and its row mapper reads a state it doesn't know as failed, which counts
-- nothing either.
ALTER TABLE soak_events DROP CONSTRAINT soak_events_state_check;
ALTER TABLE soak_events ADD CONSTRAINT soak_events_state_check CHECK (state IN ('running', 'passed', 'failed', 'lost'));
