-- AFK-4128 (part C of AFK-4105's plan): the commit whose landed run a check
-- reused rather than ran, where a keyed check's published output matched
-- its key. Such a run is `passed` and ends where it started; the landing
-- pane reads it as reused, untimed, and Metrics and the landing-speed
-- reading count it as no run. NULL for every run that ran, and for every
-- run before this.
ALTER TABLE check_runs ADD COLUMN reused_from text;
