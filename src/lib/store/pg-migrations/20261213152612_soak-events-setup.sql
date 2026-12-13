-- A staging place's run of afk's own setup in its cell, under the cell
-- agent the version brought, as a load run reported it (AFK-14021): its
-- state (`passed`, `failed`, `running` or `unrun`), what each pod did with
-- the kept copy, an unrun run's cause, and a failed or unrun run's why and
-- the tail of setup's output, as one JSON object; null where the run
-- printed no setup. The soak's setup line reads it.
-- Expanding: a column the release before neither reads nor writes.
ALTER TABLE soak_events ADD COLUMN setup jsonb;
