-- Every long stall, one row each (AFK-13296), beside its holder's spell in
-- stall_spells. A spell starts again at one stall after two quiet hours, so
-- a sum over spells can stand still or fall across a new stall; a soak's
-- stalls figure counts these rows instead. Keyed by holder and time, so the
-- stall flush's put-back after a failed write adds no row twice. Expanding:
-- a new table the release before neither reads nor writes.
CREATE TABLE long_stalls (
  holder  text NOT NULL,
  at      timestamptz(3) NOT NULL,
  ms      integer NOT NULL,
  version text NOT NULL,
  role    text NOT NULL,
  PRIMARY KEY (holder, at)
);
CREATE INDEX idx_long_stalls_version_at ON long_stalls (version, at);
CREATE INDEX idx_long_stalls_at ON long_stalls (at);
