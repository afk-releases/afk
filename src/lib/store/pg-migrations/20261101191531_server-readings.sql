-- AFK-3957. Each of a hub's server processes, leader and standby, records
-- its own memory and failed lease reads here, so the leader's alert poll
-- reads the standby's too: a row per hour, holder (pod/pid/nonce) and role,
-- keyed on the process as stall_readings is (rule 2.3). Peaks are the hour's;
-- the rest is the last write's. `stopped_at` is the stop mark a process
-- writes before SIGTERM's exit, and `unclean_*` is what a process found at
-- boot of the last holder of its pod name that left none. A `hub_server`
-- source reads them. Expanding: the release before reads neither, and
-- reads a kind it doesn't know as unread.
CREATE TABLE server_readings (
  hour              timestamptz(3) NOT NULL,
  holder            text NOT NULL,
  role              text NOT NULL,
  pod               text NOT NULL,
  version           text NOT NULL,
  started           timestamptz(3) NOT NULL,
  read_at           timestamptz(3) NOT NULL,
  rss_bytes         bigint NOT NULL,
  rss_peak          bigint NOT NULL,
  heap_bytes        bigint NOT NULL,
  heap_peak         bigint NOT NULL,
  heap_limit        bigint NOT NULL,
  cg_bytes          bigint,
  cg_peak           bigint,
  cg_max            bigint,
  git_children      integer NOT NULL,
  git_children_peak integer NOT NULL,
  lease_failures    integer NOT NULL,
  lease_failed_at   timestamptz(3),
  lease_error       text,
  stopped_at        timestamptz(3),
  stop_code         integer,
  unclean_holder    text,
  unclean_role      text,
  unclean_last_at   timestamptz(3),
  unclean_cg_bytes  bigint,
  unclean_cg_max    bigint,
  unclean_rss_bytes bigint,
  unclean_lease_failed_at timestamptz(3),
  unclean_lease_error text,
  PRIMARY KEY (hour, holder, role)
);
CREATE INDEX idx_server_readings_read_at ON server_readings (read_at);
CREATE INDEX idx_server_readings_pod ON server_readings (pod, read_at);
ALTER TABLE alert_sources DROP CONSTRAINT alert_sources_kind_check;
ALTER TABLE alert_sources ADD CONSTRAINT alert_sources_kind_check CHECK (kind IN ('grafana', 'healthchecks', 'uptimerobot', 'vm_disk', 'cell_disk', 'build_failures', 'gateway_behind', 'docs_export', 'hub_pg_disk', 'hub_server'));
