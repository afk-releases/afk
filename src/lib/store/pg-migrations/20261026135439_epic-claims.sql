-- AFK-2929. Found work goes to upkeep, not to an epic, and the found work
-- already in epics is offered once to each epic's creator. The offer is
-- columns on the epic, so it needs no table of its own:
--   claim_offered      the todos offered, a JSON array of ids; null where
--                      the epic was never offered any;
--   claim_creator      who was offered them, its creator when offered;
--   claim_told_at      when that creator was told: the 24-hour clock's start;
--   claim_settled_at   when the offer settled, and claim_settled_how how —
--                      `claimed` by the creator's call, `silent` after 24
--                      hours told, `unreachable` where nothing could wake it;
--   claim_settled_by   the session that claimed;
--   claim_kept         the offered todos it kept, a JSON array of ids; the
--                      rest were released to upkeep.
-- The offers are written by this step's seed (STEP_CODE), on the first boot
-- that carries it.
ALTER TABLE epics ADD COLUMN claim_offered     jsonb;
ALTER TABLE epics ADD COLUMN claim_creator     text;
ALTER TABLE epics ADD COLUMN claim_told_at     timestamptz(3);
ALTER TABLE epics ADD COLUMN claim_settled_at  timestamptz(3);
ALTER TABLE epics ADD COLUMN claim_settled_how text;
ALTER TABLE epics ADD COLUMN claim_settled_by  text;
ALTER TABLE epics ADD COLUMN claim_kept        jsonb;
