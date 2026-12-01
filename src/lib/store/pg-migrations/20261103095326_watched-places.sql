-- AFK-2877. What watches each place a product serves people from.
-- `alert_sources.place` names the place a source watches, one the accepted
-- Ops policy names with `serves:`, or null for none. `place_probes` keeps
-- each probed URL's last outcome and its run of consecutive failed minutes,
-- one row per target and URL, so a restart loses neither; the `place_down`
-- source reads it. Expanding: the release before reads neither the column
-- nor the table, and reads `place_down` as a kind it doesn't know, unread.
ALTER TABLE alert_sources ADD COLUMN place text;
CREATE TABLE place_probes (
  product_id    text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  target        text NOT NULL,
  url           text NOT NULL,
  status        text NOT NULL,
  ms            integer NOT NULL,
  at            timestamptz(3) NOT NULL,
  failures      integer NOT NULL,
  failing_since timestamptz(3),
  PRIMARY KEY (product_id, target, url)
);
ALTER TABLE alert_sources DROP CONSTRAINT alert_sources_kind_check;
ALTER TABLE alert_sources ADD CONSTRAINT alert_sources_kind_check CHECK (kind IN ('grafana', 'healthchecks', 'uptimerobot', 'vm_disk', 'cell_disk', 'build_failures', 'gateway_behind', 'docs_export', 'hub_pg_disk', 'hub_server', 'place_down'));
