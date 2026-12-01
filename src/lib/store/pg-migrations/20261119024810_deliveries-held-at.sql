-- When a confirming call on an evaluation last came back held, where every
-- unmet line of its evidence was one a wait lifts (AFK-8400, after AFK-6580's
-- holdOnWaits): nothing ran and the delivery stayed evaluated. The ops
-- manager's confirm and Promote wakes fall due again once per held call,
-- past a wake already spent and past an accepted Delivery item whose Accept
-- the held call tried. Null on a delivery no call held. Nullable, with no
-- default or backfill: the release before neither reads nor writes it.
ALTER TABLE deliveries ADD COLUMN held_at timestamptz(3);
