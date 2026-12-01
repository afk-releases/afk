-- AFK-2876. The ops manager's one wake asking where its product serves
-- people from is stamped as an ops_wakes row of kind 'serves', so it never
-- repeats. Expand-only: a release before this step never writes the kind.
ALTER TABLE ops_wakes DROP CONSTRAINT ops_wakes_kind_check;
ALTER TABLE ops_wakes ADD CONSTRAINT ops_wakes_kind_check CHECK (kind IN ('train','expiry','rehearsal','review','targets','propose','confirm','prepare','serves'));
