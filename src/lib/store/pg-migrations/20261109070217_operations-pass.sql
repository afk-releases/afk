-- The operations pass (AFK-2878, P6 of AFK-2852's plan): the ops manager's
-- fourth pass, asking of each place a product serves people from whether it
-- is up, whether it is failing, and whether an alert reaches afk. Its stamp
-- is a time and the serving places it judged, as a JSON array of the
-- accepted Ops policy's `serves:` places at the call, which the schedule
-- compares with the policy's: a place the last pass didn't judge makes it
-- due at once. Its schedule is 28 days on every product, existing and new,
-- and is read only while the policy names a serving place, so nothing runs
-- at a product's creation.
ALTER TABLE products ADD COLUMN last_operations_pass_at timestamptz(3);
ALTER TABLE products ADD COLUMN last_operations_pass_places text;
ALTER TABLE products ADD COLUMN operations_pass_interval_days integer DEFAULT 28;
