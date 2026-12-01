-- A journey's terminal and HTTP recordings (AFK-1865, P19 of AFK-1826's plan):
-- beside its clip, a recording keeps the file of a terminal's re-timed
-- asciicast (`cast_file`) and of its HTTP exchanges as HAR (`har_file`), each
-- under AFK_HOME/clips/journeys with the clip. A recording keeps whichever
-- its surfaces made: a terminal journey has no clip. All three go null once
-- the retention sweep has deleted them.
-- Expanding: two nullable columns the release before neither reads nor writes.
ALTER TABLE journey_recordings ADD COLUMN cast_file text;
ALTER TABLE journey_recordings ADD COLUMN har_file text;
