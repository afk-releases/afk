-- AFK-4951 (part 1 of AFK-4930's plan): what a check run waits for and what
-- it needs, so a landing's read times its wait apart from its run and draws
-- its needs without reading the checks file.
--
-- `waits_for` is what it waits for now: 'room' while its cell has no room
-- for its pod, 'needs' while the checks it needs still run. NULL once it
-- runs, and for every run before this. `waiting_since` is when its last wait
-- began, kept once it runs, so a wait for room ends where `started_at`, the
-- cell's admission, begins. A run that ends still waiting keeps both.
--
-- `needs` is the JSON array of the names of the checks it needs, written as
-- its row is made: '[]' for one that needs none, NULL for a run before this.
--
-- Expand-only: the release before neither reads nor writes them, and
-- `started_at` keeps its meaning, so Metrics and the landing-speed reading
-- count as they did.
ALTER TABLE check_runs ADD COLUMN waits_for text;
ALTER TABLE check_runs ADD COLUMN waiting_since timestamptz(3);
ALTER TABLE check_runs ADD COLUMN needs jsonb;
