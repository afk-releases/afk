-- AFK-6742. A Kiro seat's credits are a window of their own: a month's
-- allowance, read from Kiro's GetUsageLimits on afk's server, stored as a
-- `monthly_credits` reading beside a subscription's two. The credits used
-- and the allowance are kept on the row as Kiro said them, since the
-- reconciliation sets credits, not a fraction, against the ledger. Null on
-- every other window.
-- Expanding: the release before never writes the new value or the columns.
ALTER TABLE limit_readings DROP CONSTRAINT limit_readings_window_check;
ALTER TABLE limit_readings ADD CONSTRAINT limit_readings_window_check
  CHECK ("window" IN ('five_hour', 'seven_day', 'monthly_credits'));
ALTER TABLE limit_readings ADD COLUMN credits_used double precision;
ALTER TABLE limit_readings ADD COLUMN credits_limit double precision;
ALTER TABLE limit_last_reads DROP CONSTRAINT limit_last_reads_window_check;
ALTER TABLE limit_last_reads ADD CONSTRAINT limit_last_reads_window_check
  CHECK ("window" IN ('five_hour', 'seven_day', 'monthly_credits'));
-- A Kiro seat's credits that no session of afk's reported (the
-- reconciliation's remainder, nothing the gateway saw a session send) are a
-- ledger row of the seat's own, under no session or product.
ALTER TABLE spend DROP CONSTRAINT spend_source_check;
ALTER TABLE spend ADD CONSTRAINT spend_source_check CHECK (source IN ('session', 'classifier', 'eval', 'seat'));
