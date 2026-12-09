-- What a staging place's store keeps of each crash a load run counted
-- (AFK-13579): each process that ended with no stop mark, with its last
-- write's time and memory, its heap and its last lease failure and error,
-- as the run reported them, so a crash's cause reads from the hub whatever
-- replaces the place's pod after it. A JSON array of `SoakEndReport`s; null
-- where the run printed no `ends` line.
-- Expanding: a column the release before neither reads nor writes, null on
-- its rows, which the readers take as unsaid.
ALTER TABLE soak_events ADD COLUMN ends jsonb;
