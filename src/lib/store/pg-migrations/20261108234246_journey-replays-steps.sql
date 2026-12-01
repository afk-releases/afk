-- A replay's steps timed (AFK-4637, T1b of AFK-4596's plan): each named
-- step's title, its time in ms from its start to the next step's start (the
-- last to the run's end), and whether the journey's `waiting:` names it, as
-- the replay that passed read them; and the product's Q2 target in ms as its
-- accepted register read when the replay ended, null where it signs none.
-- `journeys-replayed` holds a version where a step `waiting:` doesn't name
-- took longer than that target.
-- Expanding: two nullable columns no release before writes or reads.
ALTER TABLE journey_replays ADD COLUMN steps jsonb;
ALTER TABLE journey_replays ADD COLUMN target_ms integer;
