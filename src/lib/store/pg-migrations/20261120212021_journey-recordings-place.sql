-- Where a journey's recording ran (AFK-5607): afk's install from its start,
-- with the cell or the Macs its slow run went to once afk has read its fast
-- check (`journey-place.ts`). The recordings sweep records a journey again
-- where its newest recording failed in afk's own steps or place
-- (`afkFaultOf`) and the place it names differs from the place now, or is
-- null, as every row before this step is.
-- Expanding: a nullable column the release before neither reads nor writes.
ALTER TABLE journey_recordings ADD COLUMN place text;
