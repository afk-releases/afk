-- AFK-12525. A roadmap slide carries the journeys its milestone brings, as
-- JSON (each new, with title, roles and why, or an existing one by ref with
-- any change), with the product manager session that added the slide, whose
-- journeys they become. A person's yes adds them once: `journeys_added_at`
-- is written by a conditional update in the same transaction as the journey
-- writes, so a press and an answer in words racing on one slide add them
-- once. Each journey so added or rewritten records the slide and the yes:
-- the person, the cited event's seq for an answer in words (null for a
-- press) and when.
--
-- Expanding: the release before neither reads nor writes any of them.
ALTER TABLE demo_slides ADD COLUMN journeys text;
ALTER TABLE demo_slides ADD COLUMN added_by_session_id text;
ALTER TABLE demo_slides ADD COLUMN journeys_added_at timestamptz(3);
ALTER TABLE journeys ADD COLUMN slide_id text;
ALTER TABLE journeys ADD COLUMN yes_person_id text;
ALTER TABLE journeys ADD COLUMN yes_person_name text;
ALTER TABLE journeys ADD COLUMN yes_event_seq bigint;
ALTER TABLE journeys ADD COLUMN yes_at timestamptz(3);
