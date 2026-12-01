-- AFK-6307. A person's tab fetching again an answer it already draws, at a
-- nudge, a poll or a kept answer's remount, marks the fetch, and route
-- timings tally it apart from the looks people wait on, in a table of
-- route_readings' shape and key, as route_prefetches and route_automated
-- are. Expanding: the release before neither reads nor writes it.
CREATE TABLE route_refetches (LIKE route_readings INCLUDING DEFAULTS);
ALTER TABLE route_refetches ADD PRIMARY KEY (version, method, route, hour, warm);
CREATE INDEX idx_route_refetches_hour ON route_refetches (hour);
