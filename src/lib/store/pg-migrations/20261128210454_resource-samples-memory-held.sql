-- AFK-11422. Beside cgroup_bytes, each sample in a cell's pod also carries
-- its container's working set (memory.current less memory.stat's
-- inactive_file) and what its kernel can't reclaim (less file, with shmem
-- put back), so a learned size leaves out the page cache memory.current
-- counts. Null outside a pod, and on every sample from before.
ALTER TABLE resource_samples ADD COLUMN working_set_bytes bigint, ADD COLUMN unreclaimable_bytes bigint;
