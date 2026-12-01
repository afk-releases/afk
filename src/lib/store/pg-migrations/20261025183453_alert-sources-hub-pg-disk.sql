-- AFK-2740. From the cutover the board's database is the hub's afk-pg, on
-- volumes that hold only their size, and nothing watched them. A
-- `hub_pg_disk` source on the hub's own product reads its data and WAL
-- volumes as the kubelet counts them, as `cell_disk` does Zot's (migration
-- 102). Expanding: the release before reads a kind it doesn't know as
-- unread, and never writes this one.
ALTER TABLE alert_sources DROP CONSTRAINT alert_sources_kind_check;
ALTER TABLE alert_sources ADD CONSTRAINT alert_sources_kind_check CHECK (kind IN ('grafana', 'healthchecks', 'uptimerobot', 'vm_disk', 'cell_disk', 'build_failures', 'gateway_behind', 'docs_export', 'hub_pg_disk'));
