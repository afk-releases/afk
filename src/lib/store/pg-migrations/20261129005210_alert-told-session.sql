-- AFK-8902. The ops manager session the poll's last word on a group went
-- to, kept after it reads the alerts (woken_session_id is cleared then), so
-- a recovery can be told to the session still working the bad it heard of
-- rather than wake a fresh one beside it.
--
-- Expanding: the release before neither reads nor writes it.
ALTER TABLE alert_group_states ADD COLUMN told_session_id text;
