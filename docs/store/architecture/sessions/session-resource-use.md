<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Session resource use" (51504758-274d-4be3-9a2f-fa8b9ddc1ef8); change it there. -->

# Session resource use

What each session actually uses on the M5, recorded so that AFK-639 can size session pods by job and product from evidence. Built by AFK-739 (12 Oct 2026). The code is `src/lib/resource-use.ts` (the arithmetic), `src/lib/resource-sweep.ts` (the server's half), `runner/runner.mts` (the sampling) and `src/lib/store/resource-use.ts` with its Postgres twin.

## The unit is a runner life

A pod will live as long as one runner, so **one record describes one runner life, not one session**. When a session rests and is revived it gets a new runner and a new record. A runner's id (`run_id`) is a uuid it mints when it starts. To get per-session figures, group by `session_id`. Don't merge p95 values across lives: a p95 of p95s isn't a p95.

## What is measured

- **The session's tree** (`source = 'session'`). Every 10 s the runner adds up its own node process and every process its tracker (`process-tree.ts`) has seen beneath the CLI and still alive. That includes escapees it once saw, such as a `nohup`ed dev server, matched by pid and start time. For each sample it records:
  - **resident memory** (RSS), summed;
  - **CPU-seconds** used since the last sample. From the `hub` delivery that carried AFK-13337's change at 18:33 UTC on 8 Dec 2026, `UseSampler` (`resource-use.ts`) takes them in a runner booted by ticket, a cell pod's, alone in its container, from the change in `usage_usec`, which `cpu.stat` in its cgroup counts (`readCgroupCpu` in `pod-peaks.ts`), and elsewhere (a Mac, or a server's container its other sessions share) from the per-process `ps` time delta, a newly seen process counting nothing until its second sample, so a child shorter than a sample counts nothing. The runner reads a baseline at its start that it never reports, so its first sample covers a real interval rather than its own start-up and the CLI's. Where `cpu.max` reads a quota, a sample is capped at it over the interval it reports. Before that delivery, a newly seen process, the runner's own included in its first sample, counted all the time it had ever used;
  - the sample's **interval** in seconds.
- **Product services outside the tree** (`source = 'services'`), until AFK-2282 removed the Docker services sample. Every 10 s a Mac's server ran `docker ps` and looked at each container's Compose `working_dir` label. It sampled only the containers it could attribute, with `docker stats --no-stream`, and turned CPU% into cores.
  - **Attributed to a session's runner life:** the path contains the CLI session id of a runner that reported within the last 3 minutes. That is a Compose project started from the session's scratchpad.
  - **Attributed to a product:** the path is under `~/.afk/products/<slug>/`, as a client product's `test-fixtures` was while a Mac's afk ran it as a run. These rows got `run_id = product:<id>:<YYYY-MM-DD>`, one per product-day, with `session_id` null.
  - **Not sampled:** anything else. That covers k3s pods, the lander's check containers and a client product's kind node (`back-office`), which carry no Compose working directory. AFK-630 decided kind's back-office isn't a session sidecar (it is heading for AFK-637), so attributing it by name would be a guess.

- **A cell session's pod** (AFK-1291). In a cell, Compose services are native sidecars and there is no docker to sample, so the pod reports what its cgroups say. These readings go on the runner life's `source = 'session'` row, beside its samples:
  - **Its own container's peak.** At each report, once a minute, the runner reads `/sys/fs/cgroup/memory.peak`. That is the kernel's high-water mark for the whole container, page cache included. Each container has a cgroup namespace of its own, so this is the session container alone (`src/lib/pod-peaks.ts`). A kernel before Linux 5.19 keeps no `memory.peak`, though cgroup v2's `memory.current` is there, as on OVH's managed Kubernetes nodes in Nov 2026, whose sessions reported `memory.current` on every sample and never a peak. There the runner reports the highest `memory.current` it sampled in this life, every 10 s (AFK-6628). A spike shorter than a sample can be missed, so such a peak can read low, and the cell's capabilities say its peaks are sampled.
  - **Each sidecar's peak.** The cell agent gives every sidecar a small `afk-meter` emptyDir and an exec readiness probe, a small `sh -c` script every 10 s (`meterProbe` in `cell-agent/templates.mts`, AFK-6628): it copies `/sys/fs/cgroup/memory.peak` to `/afk-meter/<container>` where the kernel keeps one, and otherwise writes `memory.current` there whenever it is higher than what the file holds. The session container mounts the meter read-only. `AFK_SIDECARS` names the sidecars, so the runner reports each one, `null` where no copy came. An image with no `sh` gives no copy, and that sidecar only reads as not ready; nothing waits on a Do's pod being ready.
  - **OOM kills.** Every 15 s the cell agent reads its session pods' container statuses, sidecars included. It sends each `OOMKilled` termination with the container's memory limit, on every poll until one is answered. The hub records a kill only for a session whose client the cell serves (`recordCellOomKills`). It goes once on the life it ended, as *In a cell placed by Kubernetes* below says; before AFK-2631's change, an admission cell's went on the runner life that started last before the kill. A sidecar's kill leaves the session running while the pod starts the service again, so, from the `hub` delivery that carried afk df894193a at 12:12 UTC on 26 Nov 2026, the first kill of each `svc-` container on a life's row is told to the live session (`recordOomKill` answers `first`, `again` or null for one already held; AFK-9965): a platform message naming the container, the limit in `killedWords`' words (`memory-peak.ts`) and the service's `mem_limit` as the way to give it more, with a `sidecar_oom` event whose line the transcript shows. Later kills of that container on the same life, a crash loop's, are only recorded, and a session no runner holds is told nothing. Until the `hub` delivery that carried AFK-11053's change at 16:58 UTC on 27 Nov 2026, a kill from before any report got a row of its own, `run_id = oom:<session>:<at>`, already marked summarised; from it, a kill's own row is the life's, below, keyed by the kill's time only where the session has no `cell_sized` before it. **In a cell placed by Kubernetes** (AFK-6483; every cell from the `hub` delivery that carried AFK-2631's change at 06:58 UTC on 27 Nov 2026) the pod never restarts and the agent suspends its Sandbox within a second, so the 15 s look rarely sees the kill. There `recordPodEnds` also records each `oom_killed` pod end as a kill of the `session` container at the end's time and limit, and both it and `recordCellOomKills` put the kill on the life it ended (`recordLifeOomKill`; from the `hub` delivery that carried AFK-11053's change at 16:58 UTC on 27 Nov 2026, `recordOomKill` itself, which takes no placement and does no other lookup, and `recordPodEnds` records the end's kill whether or not the cell has reported to this process): that life starts at the session's newest `cell_sized` event before the kill, and the kill goes on the row its samples made since then, else on a row of its own, `run_id = oom:<session>:<life start>`, with the session's product and job resolved as the rollup does, `started_at` the life's start and `ended_at` the kill, already marked summarised. The two reports meet on the same row, so a kill both send is held once. On cgroup v2 since Kubernetes 1.32, the kubelet kills the whole container (`memory.oom.group`). So an OOM in the session container takes the runner with it, and that container's last peak reading is up to a minute old; its limit is the kill's. Which process the kernel chose is only in the node's kernel log, which nothing here reads. A runtime that doesn't group-kill (k3s on Docker, as Colima's) leaves the container standing and shows no `OOMKilled`; its `memory.peak` still reaches the limit.
  - **What reads it** (AFK-2624). In a cell placed by Kubernetes, a session pod never restarts, so an OOM kill ends the pod, and the session is moved. It asks the most of its size, its highest `cgroup_peak_bytes` and the kill's `limitBytes`, × 1.25, kept in `sessions.moved_bytes` ([Sessions, toolchains and warm pools](../cells/sessions-toolchains-and-warm-pools.md)). The peak alone under-reads: AFK-2623 saw 140 MiB for a session killed at its 2 GiB limit.

  memory.peak only ever rises within a container, so reading it once a minute loses nothing but a dying container's last minute. A sidecar that restarts starts again from nothing, and the row keeps the higher of each reading.
  - **Its CPU waits** (AFK-5531). With each 10 s sample the runner reads its own container's `/sys/fs/cgroup/cpu.stat` (`throttled_usec`: time held back at its CPU limit) and `cpu.pressure` (the `some` and `full` lines' `total=`: time some, or all, of its runnable tasks waited for a CPU), `readCgroupCpuWaits` in `pod-peaks.ts`. `CpuWaitSampler` (`resource-use.ts`) turns those cumulative counters into each sample's change, in seconds. The first sample counts everything since the container started, setup before the first turn included. A counter whose file or line is missing is left out of the sample, so a kernel with no `cpu.pressure` still reports its throttling, and the dev server's local runner on a Mac reports none of the three. Absent stays absent all the way: the hub stores `null`, never zero. Sidecars' waits are not read.
  - **Its memory pressure** (AFK-3602). At each report, once a minute, the runner reads `/sys/fs/cgroup/memory.pressure` in its own container and sends `avg10` and `avg60` from the `full` line, in percent, as the report's `memoryPressure` (`readMemoryPressure` in `pod-peaks.ts`). Outside a pod, or on a kernel with no `full` line, nothing is sent. The hub stores none of it: it keeps each session's run of high readings in memory and moves a session stalled for memory (`cells/pressure.ts`, [Sessions, toolchains and warm pools](../cells/sessions-toolchains-and-warm-pools.md)).

**RSS is an overstatement.** Summed per process, a shared page counts once for every process that maps it. For a memory limit that errs on the safe side. Docker's memory figure is the container's cgroup usage, which includes page cache.

## The tables

**`resource_samples`** holds the raw samples: `run_id`, `source`, `at`, `interval_s`, `cpu_s`, `rss_bytes`, and in a cell's pod `cgroup_bytes`, its container's `memory.current` at that moment, read by the runner with each sample (AFK-2625; null elsewhere and before), and `throttled_s`, `cpu_some_s` and `cpu_full_s`, the seconds of CPU wait over the sample's interval (AFK-5531; null where unread). From the `hub` delivery that carried AFK-11422's change at 08:12 UTC on 30 Nov 2026, a cell's sample also carries `working_set_bytes`, what the kubelet counts against the pod (`memory.current` less `memory.stat`'s `inactive_file`), and `unreclaimable_bytes`, what the kernel can't give back under pressure (`memory.current` less `memory.stat`'s `file`, plus `shmem`), both read with the sample by `readCgroupHeld` in `pod-peaks.ts` and null where unread. `memory.current` counts page cache (git objects, `node_modules`, build output), which `unreclaimable_bytes` leaves out whole and `working_set_bytes` only where it is inactive, so a cache read again goes on counting in the working set. A cell's learned session sizes read these window by window ([Admission and a sandboxed cell](../cells/admission-and-a-sandboxed-cell.md)), so a product's sizes read only the last 7 days of samples, and older lives at their peaks; from the same delivery the reading takes each sample's `working_set_bytes`, else its `cgroup_bytes`, else its `rss_bytes`, and a session's growth in place takes `working_set_bytes` from the newest sample, else `cgroup_bytes` (`heldNow` in `resource-sweep.ts`), and `unreclaimable_bytes` is kept beside it to read against.
- **Kept for 7 days after their run ends and is summarised.** A run that is still going keeps its whole series, however old its first sample is.
- The rollup prunes them in batches of 500.

**`resource_use`** has one row per `(run_id, source)`. It is the registry while a run is live and the record kept for good afterwards.

| Column | Meaning |
|---|---|
| `session_id`, `product_id` | the session, and its product: the product it is attached to, or its todo's product |
| `job` | the session's `mode`. A session with no mode is an exploration (`explore`) at product or client altitude, and a Do (`do`) at a todo |
| `first_at`, `last_at` | the first and last sample held |
| `summarised_at`, `summarised_through` | when the summary was written, and the last sample it covers |
| `started_at`, `ended_at`, `live_s` | the span, with `live_s` measured from the first sample's interval to the last sample |
| `cpu_s` | total CPU-seconds |
| `peak_rss_bytes` | the highest RSS sample |
| `p95_cpu`, `peak_cpu` | cores in use over **one-minute windows**: the 95th percentile (nearest rank) and the busiest window. A window's cores are its CPU-seconds over the seconds its samples cover, so a gap neither dilutes nor inflates it |
| `samples` | how many samples the summary read |
| `cgroup_peak_bytes` | in a cell, the session container's cgroup `memory.peak`: the highest the runner reported (AFK-1291); on a kernel before 5.19, the highest `memory.current` it sampled (AFK-6628) |
| `sidecar_peaks` | in a cell, each sidecar's cgroup peak by container name (`svc-<service>`), `null` where unknown. JSON (`jsonb` on Postgres) |
| `oom_kills` | in a cell, each container killed for memory: a JSON list of `{container, at, limitBytes, exitCode}` |
| `throttled_s`, `cpu_some_s`, `cpu_full_s` | in a cell, the life's seconds throttled at its CPU limit, and with some or all of its tasks waiting for a CPU: the sum over the samples that carried each, `null` where none did (AFK-5531). Over `live_s` it is the share of pod time spent waiting |

**A row is summarised** by the rollup, which runs every 5 minutes, on a hub too since AFK-1291. The rollup runs on both a hub and the dev server (`resourceRollupClock`, AFK-1102), with no docker sampling: the services sample, a Mac's clock (`servicesSampleClock`), went with AFK-2282. It picks up rows with samples newer than `summarised_through` that meet one of three conditions:
- quiet for 10 minutes, meaning ended;
- never summarised;
- summarised more than an hour ago.

So a live run's row fills within minutes and stays up to date hourly, and a finished run's row is final once it ends.

**Writes are quiet and evict nothing** (AFK-718). No page reads these tables. A runner reports once a minute, in one statement on Postgres.

## How to read it

Under the Ops policy no session connects to the real board's database, so the user or the ops manager runs this query there, and a session reads the same tables through `query_history` (below). A session can also run it against a store of its own.

**Median and p95 of peak memory and CPU, per job and product,** over the last 14 days:

```sql
SELECT u.job,
       p.name AS product,
       count(*) AS lives,
       round((percentile_cont(0.5)  WITHIN GROUP (ORDER BY u.peak_rss_bytes) / 2^20)::numeric) AS median_peak_mib,
       round((percentile_cont(0.95) WITHIN GROUP (ORDER BY u.peak_rss_bytes) / 2^20)::numeric) AS p95_peak_mib,
       round(percentile_cont(0.5)  WITHIN GROUP (ORDER BY u.p95_cpu)::numeric, 2)  AS median_p95_cores,
       round(percentile_cont(0.95) WITHIN GROUP (ORDER BY u.p95_cpu)::numeric, 2)  AS p95_p95_cores,
       round(percentile_cont(0.5)  WITHIN GROUP (ORDER BY u.peak_cpu)::numeric, 2) AS median_peak_cores,
       round(percentile_cont(0.95) WITHIN GROUP (ORDER BY u.peak_cpu)::numeric, 2) AS p95_peak_cores
  FROM resource_use u
  LEFT JOIN products p ON p.id = u.product_id
 WHERE u.source = 'session'
   AND u.summarised_through IS NOT NULL
   AND u.first_at >= now() - interval '14 days'
 GROUP BY u.job, p.name
 ORDER BY u.job, p.name;
```

**What the pod holds: the session's tree plus the Compose services it started.** Adding the peaks is an upper bound, because they may not coincide:

```sql
SELECT s.job, p.name AS product, count(*) AS lives,
       round((percentile_cont(0.95) WITHIN GROUP (ORDER BY s.peak_rss_bytes + COALESCE(v.peak_rss_bytes, 0)) / 2^20)::numeric) AS p95_pod_peak_mib,
       round(percentile_cont(0.95) WITHIN GROUP (ORDER BY s.p95_cpu + COALESCE(v.p95_cpu, 0))::numeric, 2) AS p95_pod_p95_cores
  FROM resource_use s
  LEFT JOIN resource_use v ON v.run_id = s.run_id AND v.source = 'services'
  LEFT JOIN products p ON p.id = s.product_id
 WHERE s.source = 'session' AND s.summarised_through IS NOT NULL
 GROUP BY s.job, p.name;
```

**The share of pod time each job spent waiting for CPU**, at the median and p90, over a day in the cells (AFK-5531):

```sql
SELECT u.job, count(*) AS lives,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY u.throttled_s / u.live_s)::numeric, 4) AS median_throttled,
       round(percentile_cont(0.9) WITHIN GROUP (ORDER BY u.throttled_s / u.live_s)::numeric, 4) AS p90_throttled,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY u.cpu_some_s / u.live_s)::numeric, 4) AS median_some,
       round(percentile_cont(0.9) WITHIN GROUP (ORDER BY u.cpu_some_s / u.live_s)::numeric, 4) AS p90_some
  FROM resource_use u
 WHERE u.source = 'session' AND u.throttled_s IS NOT NULL AND u.live_s > 0
   AND u.started_at >= now() - interval '1 day'
 GROUP BY u.job;
```

**Live runs** are the rows whose `last_at` is within the last 10 minutes. To recompute a summary another way, read `resource_samples` for its `run_id` while the samples are still kept.

**Through a store** (a `tsx` script, or a test), use `resourceUseOf(runId, source)`, `resourceSamplesOf(runId, source)` and `resourceRunsDue(…)`.

## First readings

On the integration tier on 12 Oct 2026, a Haiku exploration and a Haiku Do on the fixture product were each running a short turn:
- the exploration peaked at about **655 MiB**;
- the Do peaked at about **725 MiB**.

Most of that is the CLI and the runner at rest, and CPU at rest is a few hundredths of a core. A Compose container burning one core was sampled as about 1 core and attributed to its session's runner life. These figures are the floor, not the sizing.

**On the real board** the record has filled since 12 Oct, with a client product's `test-fixtures` attributed as `services` rows. AFK-639 sized session pods from its first two days, 12 to 14 Oct 2026: a Do at 4.5 GiB and a conversation at 1.5 GiB, with that client product's at 12 and 3. The figures and the reasoning are in [Cells](../cells/admission-and-a-sandboxed-cell.md) (*Admission and the capacity reading*). `query_history` reads `resource_use` directly, so no one needs to run the queries above for a session.
