-- Each time afk soaked a staging candidate again after its readings crossed
-- the register's targets (AFK-12235, part 1 of the plan "a failed soak
-- recovers with no person"). A candidate is a `version` on a staging
-- `target`; `n` counts its re-soaks from 1, and the key holds one of each, so
-- the staging tick's claim made twice writes once. `started_at` is the end of
-- the hour of the spell's newest reading past a target, from which the
-- soak's floor, targets and probes read the place again; `why` is the
-- crossing's words when it was recorded. A table of its own rather than a
-- kind of `soak_events`, whose release before reads any kind it doesn't know
-- as a load run.
-- Expanding: a new table the release before neither reads nor writes.
CREATE TABLE resoaks (
  product_id   text NOT NULL,
  target       text NOT NULL,
  version      text NOT NULL,
  n            integer NOT NULL CHECK (n >= 1),
  started_at   timestamptz(3) NOT NULL,
  why          text NOT NULL,
  recorded_at  timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (product_id, target, version, n)
);
