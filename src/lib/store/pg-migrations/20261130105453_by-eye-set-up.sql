-- AFK-11897. How a device check is set up: `steps` where its own first step
-- makes the state, so the pane offers no Set it up, or `ux_manager`, the
-- press that wakes the UX manager, as every check put before this was.
-- Expanding: the release before neither reads nor writes it, and its
-- inserts take the default. No CHECK names its values: one added to a
-- table that stands is a contraction (AFK-2024), and put_by_eye's schema
-- admits only the two.
ALTER TABLE by_eye_checks
  ADD COLUMN set_up text NOT NULL DEFAULT 'ux_manager';
