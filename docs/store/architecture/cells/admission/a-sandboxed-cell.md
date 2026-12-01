<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "A sandboxed cell" (bf18cf55-49f1-4fd8-bea7-35386a5d8134); change it there. -->

# A sandboxed cell

### A sandboxed cell (AFK-1135, from afk-cell 0.1.32)

By default a cell's session and check pods share their node's kernel, so a container escape reaches every pod on that node. That includes pods running a Do's unreviewed branch, and other clients' sessions. A cell can instead run those pods **sandboxed**: under a RuntimeClass that puts each pod in a VM of its own. On AKS that is pod sandboxing, AKS's Kata class `kata-vm-isolation`. Why Kata, and its limits, are in Verdict: a sandboxed runtime for session pods. It is a per-cell setting and **off by default**, Dev Squad's cell included. An installation turns it on where its security review asks for it.

**What it changes.**
- **The cell's pool** becomes x86 Kata: Dsv6, Azure Linux, workload runtime `KataVmIsolation`. Kata needs nested virtualization, which Arm sizes don't have. It is still the cell's only pool. So the open BuildKit, environments and the toolchain builder pod keep running there on runc, and toolchains build natively for x86. Each fenced BuildKit (`buildkit-fenced-<client>`) takes the sandbox's runtimeClass, through `fencedBuildkitPatch`. Under Kata, rootless BuildKit doesn't start: `newuidmap` fails with "Could not set caps" (AFK-2702). The likely cause, untested, is that the guest's shared root filesystem drops its file capabilities. So in a sandboxed cell the agent copies the chart's other template, `buildkit-fenced-sandboxed` (`fencedBuildkitTemplate`, AFK-3011). It runs upstream BuildKit **rootful** inside the pod's VM, adding SYS_ADMIN alone, or running privileged where `buildkit.fenced.sandboxed.privileged` says so. Its RUN steps get their own namespaces from BuildKit's runc, through the same CA wrapper. It remounts its cgroups writable in the guest. Admission (`afk-cell-<cell>-buildkit-grant`, [*The fence*](../joining-clients-secrets-and-the-fence.md)) refuses that grant to any pod not under the sandbox's class, so its root is the VM's, never the node's. A fence without the template builds nothing unreviewed, rather than falling back to the rootless pod.
  - **Its state is in its pod's memory, not on a disk.** `/var/lib/buildkit` is an emptyDir of `medium: Memory`, of half the pod's memory limit, or of `buildkit.fenced.sandboxed.stateSize` where that is set and no larger (AFK-8053), and the template says so with `afk.dev-squad.com/state: memory`. So the agent makes it no PVC, and removes it by its Deployment once the cell no longer serves its client. Under AKS's Kata, a disk reaches the guest over virtiofs, which carries no extended attributes, and BuildKit's content hash needs them. tmpfs inside the guest has them, and overlayfs works on it.
  - **Its memory.** tmpfs pages count against the pod's memory, and inside the VM the guest's kernel sizes that tmpfs at half the guest's memory, whatever the emptyDir's sizeLimit asks (the second window's reading, below). So the state is half its limit (`sandboxed.resources`, else `fenced.resources`, else buildkit's), which must be in whole Gi. A `stateSize` (in Gi or Mi) may set it smaller; one over half the limit refuses to render in a sandboxed cell.
  - **Its GC and cache.** Its GC reads `buildkitd-sandboxed.toml`, which keeps the cache to half the state and an eighth of it free (1536MB and 384MB at the chart's 6Gi limit, 3072MB and 768MB at Dev Squad's 12Gi). Its cache is lost each time it scales to zero.
  - **The first window (30 Oct 2026, on a temporary D4s_v6 Kata pool, AFK-3011)**, while its state was still the client's disk:
    - rootful BuildKit started, with no restarts;
    - no user namespace (uid_map `0 0 4294967295`), and the default capabilities plus SYS_ADMIN;
    - guest kernel 6.18.52.mshv1-1.azl3;
    - `auto` chose the **native** snapshotter on the virtiofs disk;
    - buildkitd used 82 MB idle and peaked at 159 MB.
    
    The toolchain image built and pushed. The agent's probe build then failed: `COPY --from` gave "failed to create hash … operation not supported". That failure is what moved the state into memory.
  - **The second window (18 Nov 2026, AFK-3011)**, with the state in memory, passed both builds. It ran on a throwaway AKS cluster in afk-sandbox (afk-deploy's `throwaway/kata`: a D4s_v6 Azure Linux Kata node), in its `proof-vm` namespace, with no hub or cell. One Pod copied the template as afk-cell main renders it, beside a credential-free registry on loopback, and buildctl ran the builds by exec. BuildKit came from MCR's build of v0.34.0 (`mcr.microsoft.com/oss/v2/moby/buildkit:v0.34.0`), since the sandbox's allow-list didn't yet take Docker Hub's layers. That build has no `mount` or `cmp`, and names its runc `runc`, so two python3 shims and `AFK_RUNC=runc` stood in. The readings:
    - BuildKit started with no restarts. No user namespace (uid_map `0 0 4294967295`, in the RUN steps too), the default capabilities plus SYS_ADMIN (`a82425fb`), guest kernel 6.18.52.mshv1-2.azl3, and cgroup2 remounted rw;
    - `auto` chose the **overlayfs** snapshotter on the memory state;
    - a fixture toolchain's RUN steps ran through the CA wrapper (`/dev/afk-gateway` bound, the CA variables set), and the image exported and pushed;
    - the agent's probe build (`probeDockerfile`, word for word) on that image's digest passed, `COPY --from` included, and read uid 1000, its PATH, a CA bundle and bash;
    - memory: Kata's overhead 600Mi; the guest's MemTotal 6.06 GiB under the 6Gi limit; buildkitd's RSS peaked at 67 MB; the container's cgroup peaked at 576 MB, 406 MB of it the state's tmpfs.
    - **The guest caps the state below `stateSize`.** Inside the VM, the memory emptyDir is the guest's tmpfs, sized at half the guest's memory: 3.1G under a 6Gi limit, against the 4Gi `stateSize` the chart then asked for. The GC's 2048MB kept the cache under it. Since AFK-8053 the chart sizes the state at half the limit, and its GC from that.
    - **The control:** the same Pod with its state on a disk emptyDir chose the native snapshotter and failed the probe build exactly as the first window did ("failed to create hash for /tmp/afk-probe: operation not supported").

    A sandboxed cell's fenced builds still await their first run on a real cell, on the chart's Docker Hub pin. ADR 0072's AFK-1457 amendment has the detail. An installation's Terraform marks the cell `sandboxed = true` in its `cells` map, which refuses an Arm size.
- **Sessions and checks run under it.** The fence's values name `sandbox.runtimeClassName`. The fence release then renders two things:
  - ConfigMap `afk-cell-sandbox`, which the agent's Deployment reads as its environment (`CELL_SANDBOX_RUNTIME_CLASS`);
  - the sandbox admission policy ([*The fence*](../joining-clients-secrets-and-the-fence.md)).
  The agent names the class on every session pod, cold or warm, and on every check pod (`sandboxSpec` in `cell-agent/templates.mts`). Nothing else about those pods changes: user, capabilities, seccomp, no token, NetworkPolicies and the gateway stay as they are. A test renders each pod both ways to hold that. An agent that lost the setting starts nothing, because the policy refuses its pods.
- **Limits.** Kata sizes each pod's VM from its containers' limits, and with no limit gives it 512Mi. Every session and check container already sets a memory limit. A check that names no CPU gets Kata's default vCPU.
- **Budget.** Each sandboxed pod costs its node the RuntimeClass's overhead beyond its limits: 600Mi for Kata. The scheduler and the namespace quota both count it. The agent reads it from the RuntimeClass, falling back to 600Mi until it reads, and reports it as `budget.overheadBytes`. The hub adds it to every session it sizes against a node's room and every warm pod it orders. So a node holds fewer sessions.
- **Room for a landing's checks.** A check pod runs under the sandbox too, at its own size plus the same 600Mi. From the `hub` delivery that carried AFK-2631's change at 06:58 UTC on 27 Nov 2026, the scheduler places it in the landing class, which preempts a Do but frees no room that running conversations fill. So size a sandboxed cell's pool node to leave, beyond `sessions.memory`, the largest single check its repos run plus 600Mi. For afk's own repo that is the 4g suite check, so 4.6Gi. On a D4s_v6 (about 11.3Gi allocatable) that means `sessions.memory` of at most about 6.5Gi: one Do (5.1Gi with overhead) and its landing's checks, one after the other.
  - AFK-1135's proof met this. On the fixture cell, at 9Gi, a Do (5.2Gi) and a warm pod (2.1Gi) left about 3.4Gi. A 3Gi check plus 600Mi stayed Pending, and the pool was at its one-node maximum.
- **Architecture.** A cell builds for its own pool's nodes (`poolArchitectures`), never every node in the cluster. When the pool is at zero, a cell whose sessions and checks share one pool builds for its checks pool's `arch`, and a sandboxed cell builds amd64. Where its values name `pool.next: { arch }`, the pool its sessions move to (AFK-5532), it reports that architecture beside its own and builds each toolchain as one image for both ([*Sessions*](sessions-toolchains-and-warm-pools.md)). The hub keeps a sandboxed cell's toolchain builds as a row of their own (`cell-<id>-sandboxed`), and builds nothing for a cell until it has reported. Turning the sandbox off finds the old builds again.
- **Routes.** Every route between the agent and a session pod starts in the pod, with no port-forward or exec into it, so Kata's lack of direct port-forwarding doesn't matter. That covers the runner's forwarder, its inbox, screens over CDP, simulator pipes and uploads.

**What it costs.** AFK-1135 timed afk's checks on the fixture cell's Kata node (D4s_v6), at 4c81982. Each pod was capped at 3 CPU and 7Gi, and vitest ran with 2 workers:

| Work tree on | `pnpm install` | `tsc --noEmit` | vitest |
|---|---|---|---|
| runc, the session's PVC | 19.5 s | 27.8 s | 650 s |
| Kata, the session's PVC | 105.6 s | 38.8 s | 1264 s (1.95×) |
| Kata, a disk emptyDir | 79.0 s | 38.1 s | 1286 s (1.98×) |
| Kata, a memory emptyDir | 14.1 s | 33.6 s | 1124 s (1.73×) |

So under Kata a session's own disk is no slower than a disk-backed emptyDir, and only memory wins anything back, mostly in `pnpm install`. A Do keeps its work tree on its disk, where a resume finds it. A sandboxed Do's suite takes about 2× as long as on runc. A landing's small check takes 15.5 s on Kata against 6.5–9.5 s on runc, mostly the pod's VM starting. AFK-997's spike (an older, smaller suite) had measured about 1.5× with the work tree on an emptyDir and about 1.9× on Kata's root filesystem. A process spawn costs about 10×. Per session, node spend is about 1.5–2×: a D4s_v6 costs about 1.5× a D4ps_v6, and each pod carries 600Mi more. A sandboxed cell also pays x86 prices for BuildKit and environments.

**Turning it on**, for one cell. Do it while no session runs there, because a suspended Do's disk holds Arm binaries.
1. The cell runs afk-cell 0.1.32 or later, so its agent reads the setting.
2. Size the pool and budget in the installation: an x86 `vm_size` and `sandboxed = true` in its Terraform `cells`, and `sessions.memory` with the overhead in mind. Deliver the hub's Terraform. The plan replaces the cell's pool, so it waits on the user's card.
3. Put `sandbox: { runtimeClassName: kata-vm-isolation }` in the cell's values, and deliver its fence target. The apply restarts the agent, which reads the setting.

Turning it off is the same three steps in reverse order: the fence first, then the pool. While a cell is `sandboxed = false`, its Terraform plan and its fence are exactly what they were before the setting existed.

**On OVH there is no sandbox.** Kata is unsafe under OVH's live migrations, and gVisor hasn't been measured. A cell there that serves more than one client gives each client a session pool of its own instead.
