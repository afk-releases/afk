-- AFK-3596. `delivery_lead_state.asked_for_told_at` stamps the one tell
-- that asks each product's Delivery lead to amend its Balance standard so
-- work a person asked for goes above debt. Expanding: the release before
-- neither reads nor writes it.
ALTER TABLE delivery_lead_state ADD COLUMN asked_for_told_at timestamptz;
