-- AFK-5516. Where a chain has a staging step, the ops manager is woken once
-- per candidate and step to promote a step whose gates are all met
-- ('promote'), and told once of a candidate whose next step has held a day
-- ('stalled'), each stamped as `<target>@<version>`. Expand-only: a release
-- before this step never writes either kind.
ALTER TABLE ops_wakes DROP CONSTRAINT ops_wakes_kind_check;
ALTER TABLE ops_wakes ADD CONSTRAINT ops_wakes_kind_check CHECK (kind IN ('train','expiry','rehearsal','review','targets','propose','confirm','prepare','serves','promote','stalled'));
