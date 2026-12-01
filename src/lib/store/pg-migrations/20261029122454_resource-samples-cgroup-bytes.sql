-- AFK-2625. In a cell's pod, each sample also carries what the session's
-- container held at that moment (its cgroup's memory.current), so a learned
-- size reads a product's sessions window by window rather than at their
-- life's peak. Null outside a pod, and on every sample from before.
ALTER TABLE resource_samples ADD COLUMN cgroup_bytes bigint;
