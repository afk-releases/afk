-- AFK-2930. Upkeep is weighed by likelihood as well as tier, with a floor
-- and expiry. `upkeep_scores` keeps each upkeep todo's latest score from the
-- Delivery lead's order_upkeep: its tier, its likelihood, when, and since
-- when it has stood below the floor (null while the accepted standard names
-- no floor, or while an open todo needs it). The expiry sweep closes one
-- below the floor 21 days, unless it was edited after its score.
-- `delivery_lead_state.likelihood_told_at` stamps the one tell that asks
-- each product's Delivery lead to file the amendment. Expanding: the
-- release before neither reads nor writes either.
CREATE TABLE upkeep_scores (
  todo_id text PRIMARY KEY REFERENCES todos(id) ON DELETE CASCADE,
  product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  tier smallint NOT NULL CHECK (tier BETWEEN 1 AND 7),
  likelihood text NOT NULL CHECK (likelihood IN ('certain', 'often', 'rare', 'unseen')),
  scored_at timestamptz NOT NULL,
  scored_by_session_id text,
  below_floor_since timestamptz
);
CREATE INDEX idx_upkeep_scores_below ON upkeep_scores (below_floor_since) WHERE below_floor_since IS NOT NULL;
ALTER TABLE delivery_lead_state ADD COLUMN likelihood_told_at timestamptz;
