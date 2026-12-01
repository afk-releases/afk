-- The recorder a journey's recording was made by (AFK-3738): a hash of the
-- kit and composer files its surfaces use, from the install that started it.
-- The recordings sweep records an unaccepted journey again where its newest
-- recording's differs from the running install's, or is null, as every row
-- before this step is.
-- Expanding: a nullable column the release before neither reads nor writes.
ALTER TABLE journey_recordings ADD COLUMN recorder text;
