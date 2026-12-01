-- A device-code run's script output (AFK-10227, part 8 of the click ops
-- plan): the last 32 KiB of the lines the script printed, each read from
-- the run's output by its prefix, passed through afk's redaction rules
-- before it is written. Never the sign-in's own lines. Null on a driver's
-- run, and on a run whose script has printed nothing yet.
--
-- Expanding: a new nullable column nothing before reads.
ALTER TABLE click_op_runs ADD COLUMN output text;
