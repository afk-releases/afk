-- The moved mark (AFK-3354): written once, by the switch's stop command on
-- the M5, as its store's last write. It names the hub the board moved to, by
-- that hub's AFK_URL origin, and a server that boots on a store holding it
-- serves only where it is that hub. One row at most, so a second write is
-- refused rather than a second hub named.
CREATE TABLE board_moved (
  only_one boolean PRIMARY KEY DEFAULT true CHECK (only_one),
  hub      text NOT NULL,
  at       timestamptz(3) NOT NULL,
  by_name  text NOT NULL
);
