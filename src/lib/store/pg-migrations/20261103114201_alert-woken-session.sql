-- AFK-4468. The ops manager session an alert wake started, kept beside the
-- mark until it calls read_alerts, so a wake whose session ends unread is
-- sent again. Expand-only: a release before this step never reads or writes it.
ALTER TABLE alert_group_states ADD COLUMN woken_session_id text;
