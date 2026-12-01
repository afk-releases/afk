-- AFK-4830. A `throwaway_sweep` source reads terraform-throwaway's sandbox
-- sweep from the tool's own calls, bad while it keeps failing or hasn't
-- ended ok for an hour. Expanding: the release before reads a kind it
-- doesn't know as unread.
ALTER TABLE alert_sources DROP CONSTRAINT alert_sources_kind_check;
ALTER TABLE alert_sources ADD CONSTRAINT alert_sources_kind_check CHECK (kind IN ('grafana', 'healthchecks', 'uptimerobot', 'vm_disk', 'cell_disk', 'build_failures', 'gateway_behind', 'docs_export', 'hub_pg_disk', 'hub_server', 'place_down', 'throwaway_sweep'));
