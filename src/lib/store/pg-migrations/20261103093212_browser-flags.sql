-- AFK-2873. Q5's browser reading: an install whose people's page breaks
-- (the `page` and `app` kinds of `browser_errors`, people's browsers only)
-- passed the browser target against people's page views in its window
-- (`ui_usage`). One row per install, the row's whole finding: told once to
-- Q5's owner, cleared if the share falls back under the target, and shown
-- on Overview's Worth a look while it stands. Counts only, never a sample.
-- Expand-only: a new table.
CREATE TABLE browser_flags (
  version    text PRIMARY KEY,
  breaks     integer NOT NULL,
  views      integer NOT NULL,
  target     double precision NOT NULL,
  since      timestamptz(3) NOT NULL,
  seen_at    timestamptz(3) NOT NULL,
  cleared_at timestamptz(3),
  woken_role text,
  woken_at   timestamptz(3)
);
