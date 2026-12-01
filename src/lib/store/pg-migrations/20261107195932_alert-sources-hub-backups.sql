-- AFK-5072. A `hub_backups` source on the hub's own product reads afk-pg's
-- nightly base backup and OpenBao's nightly snapshot, bad where the newest
-- failed or is older than a night. Expanding: the release before reads a
-- kind it doesn't know as unread, and never writes this one.
ALTER TABLE alert_sources DROP CONSTRAINT alert_sources_kind_check;
ALTER TABLE alert_sources ADD CONSTRAINT alert_sources_kind_check CHECK (kind IN ('grafana', 'healthchecks', 'uptimerobot', 'vm_disk', 'cell_disk', 'build_failures', 'gateway_behind', 'docs_export', 'hub_pg_disk', 'hub_server', 'place_down', 'throwaway_sweep', 'hub_backups'));
