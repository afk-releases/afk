-- AFK-14303. An Ask may name the team its act is for (`ask_team_id`), a
-- form their process requires, so the team's Inbox item lists it beside
-- the team's requests; and an Ask closed as superseded by a request keeps
-- that request's ref and its team's name (`ask_superseded`), so History's
-- line still reads once the team is gone. No foreign key on the team, as
-- products.team_id has none: a closed Ask may name a team since removed,
-- and every reader allows for one that is gone. Null on every other todo.
-- Expanding: two new nullable columns, which the release before neither
-- reads nor writes.
ALTER TABLE todos ADD COLUMN ask_team_id text;
ALTER TABLE todos ADD COLUMN ask_superseded jsonb;
