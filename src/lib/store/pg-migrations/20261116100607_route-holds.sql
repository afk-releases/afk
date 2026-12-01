-- AFK-7384. The open todo on afk's list that holds the fix for a standing
-- route row, recorded by decide_route_flag with the row's reading and the
-- route's figures over the check's window at that moment. Keyed by the
-- row's method, route, kind and quality without its install, so a decision
-- outlives every install and restart. `lifted_at` is when the route check
-- saw the todo closed and took the stamp off the rows still standing.
-- Expanding: the release before neither reads nor writes it.
CREATE TABLE route_holds (
  method      text NOT NULL,
  route       text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('target','slower')),
  quality     text NOT NULL,
  todo_id     text NOT NULL,
  reading     jsonb NOT NULL,
  figures     jsonb NOT NULL,
  decided_by  text,
  decided_at  timestamptz(3) NOT NULL,
  lifted_at   timestamptz(3),
  PRIMARY KEY (method, route, kind, quality)
);
