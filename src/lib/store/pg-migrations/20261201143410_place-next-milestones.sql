-- AFK-12526 (P5 of AFK-12504's plan). What to place next names each row's
-- milestone by a Plan milestone, or as one the item adds, and carries the
-- milestones it adds or changes, each with its title, what it delivers, its
-- done-when and its journeys, as JSON in `milestones`. Place in this order
-- applies them from the item alone, and records what it did in `applied`:
-- the milestones it filed or rewrote, the journeys it added or rewrote, and
-- what it left out, each with a line. A journey it adds or rewrites records
-- the item in `journeys.place_next_id`, beside the person's yes that
-- `yes_person_id` already records for a slide's.
--
-- Expanding: the release before neither reads nor writes any of them, and
-- an item it prepared has neither, which reads as adding and changing none.
ALTER TABLE place_nexts ADD COLUMN milestones text;
ALTER TABLE place_nexts ADD COLUMN applied text;
ALTER TABLE journeys ADD COLUMN place_next_id text;
