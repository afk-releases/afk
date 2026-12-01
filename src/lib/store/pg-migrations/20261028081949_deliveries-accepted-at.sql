-- When a person accepted a delivery's card (AFK-3125): a stored card's
-- answer time, or a live card's yes. Null on a delivery that went without
-- one. A retry of exactly that change set reuses the Accept only while it is
-- under 7 days old, measured from here rather than from when the run began.
ALTER TABLE deliveries ADD COLUMN accepted_at timestamptz(3);
