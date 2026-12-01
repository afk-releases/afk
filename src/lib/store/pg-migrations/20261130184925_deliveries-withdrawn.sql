-- A delivery its asker took back before any confirming call (AFK-12493):
-- the session that evaluated it, or another session of its role, withdrew
-- it with a why, which its judgement keeps. Only widened: the release before
-- never writes the state, and reads a row in it as ended, since no reader
-- there takes an unknown state as evaluated or running.
ALTER TABLE deliveries DROP CONSTRAINT deliveries_state_check;
ALTER TABLE deliveries ADD CONSTRAINT deliveries_state_check
  CHECK (state IN ('evaluated', 'superseded', 'refused', 'declined', 'withdrawn', 'running', 'delivered', 'failed', 'interrupted'));
