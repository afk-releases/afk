-- AFK-5531. In a cell's pod, each usage sample also carries the seconds its
-- container spent throttled at its CPU limit (cpu.stat's throttled_usec) and
-- waiting for a CPU (cpu.pressure's some and full totals) since the sample
-- before, and a runner life's summary carries their sums. Null where they
-- weren't read: outside a pod, from a runner from before, on every row from
-- before, and the pressure pair on a kernel with no cpu.pressure.
ALTER TABLE resource_samples ADD COLUMN throttled_s float8;
ALTER TABLE resource_samples ADD COLUMN cpu_some_s float8;
ALTER TABLE resource_samples ADD COLUMN cpu_full_s float8;
ALTER TABLE resource_use ADD COLUMN throttled_s float8;
ALTER TABLE resource_use ADD COLUMN cpu_some_s float8;
ALTER TABLE resource_use ADD COLUMN cpu_full_s float8;
