-- AFK-4131 (part F of AFK-4105's plan): when a check's pod and each of its
-- containers ran, as the cell's agent read them from the pod, and the run's
-- time before its command, the `check` container's start less the pod's
-- creation: its scheduling, pulls, tree and setup. The landing-speed reading
-- takes each check's median by place. NULL where it is unknown: a run the
-- release before recorded, a run from an agent that sends no times, a run
-- whose check never started, and every run outside a cell. Never 0 for
-- unknown, so a median reads only runs that recorded one.
ALTER TABLE check_runs ADD COLUMN steps jsonb;
ALTER TABLE check_runs ADD COLUMN before_ms integer;
