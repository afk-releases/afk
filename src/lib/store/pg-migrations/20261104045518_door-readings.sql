-- AFK-4641. The hub's front door's access log, kept as hourly counts alone:
-- one row per hour, route (as the app names it, never the raw path), method,
-- status and whether software sent the requests, with how many and their
-- durations' histogram, bucketed as route_readings' are. A hub's two
-- replicas add into the same row. No path, user agent, address or person is
-- kept. The route check prunes rows with route_readings' after 30 days.
-- Expand-only: a new table.
CREATE TABLE door_readings (
  hour       timestamptz(3) NOT NULL,
  method     text NOT NULL,
  route      text NOT NULL,
  status     integer NOT NULL,
  automated  boolean NOT NULL,
  requests   integer NOT NULL,
  histogram  integer[] NOT NULL,
  PRIMARY KEY (hour, method, route, status, automated)
);
