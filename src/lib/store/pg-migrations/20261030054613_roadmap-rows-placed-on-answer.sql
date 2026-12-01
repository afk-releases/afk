-- AFK-3594 (P4 of AFK-3553's plan): an exploration places what it files on
-- a person's answer to its placing question (`place_item`). The row records
-- the exploration as the hand, beside `moved_by = 'exploration'`, and the
-- answer it acted on: a stored question's id, or `event:<seq>` for the
-- `question_answered` event a live card wrote on that session.
-- Expand-only (Verification standard 2.3): the release before reads
-- `moved_by` values it doesn't know as no one's, and never reads these.
ALTER TABLE roadmap_rows ADD COLUMN moved_by_session_id text;
ALTER TABLE roadmap_rows ADD COLUMN moved_on_answer text;
