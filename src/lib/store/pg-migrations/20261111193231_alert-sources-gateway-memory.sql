-- AFK-6687. A `gateway_memory` source on the hub's own product reads each
-- cell's gateway replicas' working sets against their limits, and their OOM
-- kills. Expanding: the release before reads a kind it doesn't know as
-- unread, and never writes this one.
ALTER TABLE alert_sources DROP CONSTRAINT alert_sources_kind_check;
ALTER TABLE alert_sources ADD CONSTRAINT alert_sources_kind_check CHECK (kind IN ('grafana', 'healthchecks', 'uptimerobot', 'vm_disk', 'cell_disk', 'build_failures', 'gateway_behind', 'docs_export', 'hub_pg_disk', 'hub_server', 'place_down', 'throwaway_sweep', 'hub_backups', 'gateway_memory'));
