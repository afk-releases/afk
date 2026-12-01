-- query_history's roles (AFK-652, under AFK-856): what binds them whatever
-- they run. A hub's afk-pg makes the same settings at initdb, in the hub
-- chart's postgres.yaml (AFK-3925); src/lib/history/grants.test.ts applies
-- this file to its own database. The roles' sign-ins are afk-pg's managed
-- roles; what each may read is history-grants.sql's.
--
-- Role settings are the cluster's, so applying them twice is harmless. Only
-- a superuser sets temp_file_limit and track_activities, so neither role can
-- lift them, and neither can SET anything at all: the server sends one
-- statement per call, through the extended protocol.
ALTER ROLE afk_history SET default_transaction_read_only = on;
ALTER ROLE afk_history SET statement_timeout = '10s';
ALTER ROLE afk_history SET idle_in_transaction_session_timeout = '15s';
ALTER ROLE afk_history SET temp_file_limit = '1GB';
ALTER ROLE afk_history_client SET default_transaction_read_only = on;
ALTER ROLE afk_history_client SET statement_timeout = '10s';
ALTER ROLE afk_history_client SET idle_in_transaction_session_timeout = '15s';
ALTER ROLE afk_history_client SET temp_file_limit = '1GB';
-- Scoped callers share a role, so one could read another's running query in
-- pg_stat_activity: it reports nothing for this role.
ALTER ROLE afk_history_client SET track_activities = off;
ALTER ROLE afk_tier_history SET default_transaction_read_only = on;
ALTER ROLE afk_tier_history SET statement_timeout = '10s';
ALTER ROLE afk_tier_history SET idle_in_transaction_session_timeout = '15s';
ALTER ROLE afk_tier_history SET temp_file_limit = '1GB';
ALTER ROLE afk_tier_history_client SET default_transaction_read_only = on;
ALTER ROLE afk_tier_history_client SET statement_timeout = '10s';
ALTER ROLE afk_tier_history_client SET idle_in_transaction_session_timeout = '15s';
ALTER ROLE afk_tier_history_client SET temp_file_limit = '1GB';
ALTER ROLE afk_tier_history_client SET track_activities = off;

-- This database's set_config, which a SELECT could otherwise call to name
-- another client in afk.client_id. Functions are per database, so this runs
-- in each. afk's server and the tier's own role sign in as owners and keep
-- it; neither history role is given it back.
REVOKE EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) TO afk, afk_tier;
