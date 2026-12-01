-- AFK-3480. Three columns of a journey's rehearsal go: demo_slides.script
-- (AFK-545) and script_base (AFK-1260), its saved drives, and
-- rehearsal_started_at (AFK-748), its clock. No release has read or written
-- any of them since 625472de (AFK-1853), which took journeys off decks; the
-- deck module's SELECT * reads whatever columns the table has.
-- contracts: 20261028215154 every release carrying that step was built after 625472de, so none reads or writes these columns
ALTER TABLE demo_slides DROP COLUMN IF EXISTS script;
ALTER TABLE demo_slides DROP COLUMN IF EXISTS script_base;
ALTER TABLE demo_slides DROP COLUMN IF EXISTS rehearsal_started_at;
