-- AFK-2550. Why each of a Mac's roles can't run now, as its agent said at its
-- last hello: a helper of its silent or older than the agent, or a VM host's
-- runner down. JSON, by role; NULL where the agent never said, as one from
-- before, which placement reads as unknown rather than ready or not.
ALTER TABLE macs ADD COLUMN unready text;
