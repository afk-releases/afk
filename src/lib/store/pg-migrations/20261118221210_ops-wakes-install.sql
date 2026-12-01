-- AFK-5422. Where Install now fails on a hub's prepared release, before
-- anything ran or while the delivery ran, the ops manager is woken once per
-- delivery and failed line ('install'), stamped as `<delivery>:<line>`.
-- Expand-only: a release before this step never writes the kind.
ALTER TABLE ops_wakes DROP CONSTRAINT ops_wakes_kind_check;
ALTER TABLE ops_wakes ADD CONSTRAINT ops_wakes_kind_check CHECK (kind IN ('train','expiry','rehearsal','review','targets','propose','confirm','prepare','serves','promote','stalled','install'));
