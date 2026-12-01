-- The gateway's model meter (AFK-5730): one row per model request a cell's
-- gateway metered, from the usage it read off the response outside the
-- session's pod, priced at list by afk (`model-prices.ts`). `ref` is the
-- gateway log line's own, so a line shipped twice is metered once.
-- `session_id` is the session the request's gateway token names, on the
-- model listener's own leg (never the inner listener's, AFK-5358); a
-- research pod's is its pod's id, which `research_runs.pod_id` maps to its
-- parent. `estimated` marks a stream that ended with no stop reason, charged
-- at its request's `max_tokens`. The ledger and the spend ceiling are read
-- against these rows, so a session's pod can't lower what it spent.
CREATE TABLE model_meter (
  ref                   text PRIMARY KEY,
  at                    timestamptz(3) NOT NULL,
  session_id            text NOT NULL,
  client_id             text,
  product_id            text,
  job                   text,
  account_id            text,
  model                 text,
  input_tokens          bigint NOT NULL DEFAULT 0,
  output_tokens         bigint NOT NULL DEFAULT 0,
  cache_read_tokens     bigint NOT NULL DEFAULT 0,
  cache_write_5m_tokens bigint NOT NULL DEFAULT 0,
  cache_write_1h_tokens bigint NOT NULL DEFAULT 0,
  web_searches          integer NOT NULL DEFAULT 0,
  estimated             boolean NOT NULL DEFAULT false,
  cost_usd              double precision NOT NULL
);
CREATE INDEX idx_model_meter_session ON model_meter (session_id, at);
CREATE INDEX idx_model_meter_at ON model_meter (at);
-- Each session's hour of metering on each account (its empty string for a
-- request whose token named none), written in the same statement as the
-- rows: what the ledger and the spend ceiling are read against, so a read
-- of a product's or an account's week sums hours rather than requests.
-- `first_at` and `last_at` are its first and last request's own times.
CREATE TABLE model_meter_hours (
  session_id  text NOT NULL,
  account_id  text NOT NULL DEFAULT '',
  hour        timestamptz NOT NULL,
  client_id   text,
  product_id  text,
  job         text,
  cost_usd    double precision NOT NULL DEFAULT 0,
  requests    integer NOT NULL DEFAULT 0,
  first_at    timestamptz(3) NOT NULL,
  last_at     timestamptz(3) NOT NULL,
  PRIMARY KEY (session_id, account_id, hour)
);
CREATE INDEX idx_model_meter_hours_product ON model_meter_hours (product_id, hour);
CREATE INDEX idx_model_meter_hours_account ON model_meter_hours (account_id, hour);
CREATE INDEX idx_model_meter_hours_hour ON model_meter_hours (hour);
-- A research pod's metered requests are its parent's: found by pod.
CREATE INDEX idx_research_runs_pod ON research_runs (pod_id);
