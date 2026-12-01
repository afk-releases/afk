-- AFK-5335. Why the hub's front door answered as it did, for the answers
-- that failed (a 5xx, or none at all): door_readings' key with the cause
-- beside it, Envoy's response flags and its response code details as
-- door-log.ts reads them (`causeOf`), such as `UF upstream_reset_before_
-- response_started{connection_timeout}` for a connect that never reached a
-- server, `UH no_healthy_upstream` for a slice that named nobody, or
-- `- via_upstream` for the server's own 5xx. Hourly counts alone, with no
-- path, user agent, address or person; pruned with door_readings after 30
-- days. A table of its own, since a cause column on door_readings would
-- change the key the release before upserts on (Verification standard 2.3).
-- Expand-only: a new table.
CREATE TABLE door_causes (
  hour       timestamptz(3) NOT NULL,
  method     text NOT NULL,
  route      text NOT NULL,
  status     integer NOT NULL,
  automated  boolean NOT NULL,
  cause      text NOT NULL,
  requests   integer NOT NULL,
  PRIMARY KEY (hour, method, route, status, automated, cause)
);
