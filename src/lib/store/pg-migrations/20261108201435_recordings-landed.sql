-- A todo's Accept counts through the landing that carried it (AFK-5509,
-- part 2 of AFK-5244's plan). The lander stamps each of the todo's
-- recordings whose Accept its Accepts gate counted with the commit that
-- landed and when: production's `journeys-accepted` and the Journeys pages
-- then read that Accept as one made at the landed commit, since the branch
-- head it was recorded at is gone once the branch is deleted.
-- Expanding: two nullable columns no release before writes or reads.
ALTER TABLE journey_recordings ADD COLUMN landed_sha text;
ALTER TABLE journey_recordings ADD COLUMN landed_at timestamptz;
CREATE INDEX idx_journey_recordings_landed ON journey_recordings (journey_id) WHERE landed_sha IS NOT NULL;
