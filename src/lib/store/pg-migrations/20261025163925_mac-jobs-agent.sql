-- AFK-1683. A Do's own environment's Mac agent is a job of its own kind,
-- `agent`: its branch's agent in a VM on a VM host, held until the
-- environment goes. Expanding: the release before never writes the kind,
-- and reads a row of it only as a job it can't name.
ALTER TABLE mac_jobs DROP CONSTRAINT mac_jobs_kind_check;
ALTER TABLE mac_jobs ADD CONSTRAINT mac_jobs_kind_check CHECK (kind IN ('build', 'test', 'simulator', 'printer', 'till', 'agent'));
