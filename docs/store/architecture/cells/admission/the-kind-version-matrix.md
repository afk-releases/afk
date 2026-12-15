<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The kind version matrix" (e277568a-d7a6-491a-85d0-7428aca144ce); change it there. -->

# The kind version matrix

The kind version matrix (`deploy/local/matrix.sh`, AFK-6901) proves, version by version, what a cell's cluster reports it can do ([*What its cluster can do*](kubernetes-placement-what-a-cells-cluster-can-do-and-growing-a-session-in-place.md)) and what afk does with a session that outgrows its request there. It is how the local sample's own Kubernetes version and kubelet profile are chosen.

## What it runs

`deploy/local/matrix.sh <kind node image> [plain|swap|qos]` takes the local sample down (`down.sh`), brings it up from nothing on that node image (`AFK_LOCAL_NODE_IMAGE`, and `AFK_LOCAL_KUBELET` where a profile is named; with none, `up.sh`'s own for the version), makes the board's default account the scripted CLI with the hub's bundled seed, and hands `matrix.py` the Dex user's password on stdin. `matrix.py`:
- signs in through Dex, puts client Personal on the local cell, runs the cell's routes probe (`deploy/cell/check.sh ... routes`) and resumes the cell;
- makes a product with every standing role switched off, since a role's pass would preempt the Do being measured;
- ends every live session, then files and places one scripted Do at a time, each a script whose turns `allocate` and close the todo: **grows** (6 GiB, past its 4.5 GiB request), **crowds** (past the node's soft eviction threshold, read from the node's working set), **outgrows** (the node's whole allocatable, its limit), and, wherever the cell reports throttling, **freezes** (512 MiB past the `memory.high` an earlier Do's container was given);
- samples every 15 s each Do's pods (request, applied request, the resize's condition, how a container ended) and its cgroups in the kind node (`memory.current`, the containers' `memory.high`, full `memory.pressure`), and every platform pod's working set;
- reads the session's transcript for afk's own word on what came of it, and writes `<version>-<profile>.json` and one line of `results.md` in `deploy/local/.matrix` (`AFK_MATRIX_OUT`), which `down.sh` leaves.

Each Do's outcome is one of: grown in place; held where it was (its resize deferred or infeasible where the kubelet said so); slowed (full pressure at 10% or more, no move); moved, evicted, OOM-killed or stalled under memory pressure, with what it came back asking; or never ran, where its runner never said hello within three minutes of its pod running, with the session container's last words. `AFK_MATRIX_DOS` replaces the Dos, and `AFK_MATRIX_UP=0` runs the proof again on the sample already up.

## Where and when it runs

In a kind copy (`pinned_copy({ commit, kind: true })`, [*A kind copy*](../../checkout/a-kind-copy-the-local-sample-on-a-real-machine.md)) at the guide's 16 GiB and 6 CPUs, with `AFK_LOCAL_MEMORY_GIB=16 AFK_LOCAL_CPUS=6`: Docker in the pod reports the 31 GiB of the node it runs on, so the kubelet holds back the rest. At a commit carrying AFK-13822, `up.sh` gives a Colima VM swap of its own, and LimitedSwap with it, but adds none in a kind copy unless `AFK_LOCAL_SWAP_GIB` names some, so the rows below read the sample without swap, as a sample made on any Docker but Colima's runs. It runs again whenever the code that reads the cluster (`cell-agent`'s capabilities and probe pod) or moves a session for memory (`cells/pressure.ts`, `movePressured`, the resize and the move's raise) changes, and whenever kind publishes a node image newer than the sample's; its last results replace the table below.

## Its last results

26 Nov 2026, kind 0.33.0, a 16 GiB, 6-CPU kind copy, afk as AFK-6901 landed it (its last run, at 1.37.0 in `up.sh`'s own profile, matched the qos row):

| Kubernetes | Profile | What the cell reported | grows | crowds | outgrows | freezes |
|---|---|---|---|---|---|---|
| 1.34.11 | swap | resize in place, no swap, no throttling | never ran | never ran | never ran | not run |
| 1.36.4 | swap | resize in place, no swap, no throttling | held, resize deferred | moved, evicted, back asking 15.9 GiB | moved, OOM-killed, back asking 15.9 GiB | not run |
| 1.37.0 | qos at 0.4 | resize in place, no swap, throttling | held, resize deferred | moved, stalled at 77% full for 10 min, back asking 11.8 GiB | slowed, at 76 to 78% full | moved, stalled at 75 to 77% full for 10 min, back asking 11.8 GiB |

- **1.34 lacks two mechanisms.** It serves no MutatingAdmissionPolicy in v1, so the sample's `up.sh` sets the cell's `pool.placeByPolicy: false` and the agent's placing webhook stands in, as on a cluster that serves none. And its kubelet takes no image volumes by default, so a session's pod gets no `afk-runner` volume and its runner can't start (`/opt/afk/bin/node: not found`): no session runs on 1.34, and there is no floor for afk to fall back to. From the `hub` delivery that carried AFK-10743's change at 16:58 UTC on 27 Nov 2026, the cell's probe reads that as `imageVolumes: false`, the Cells card's cluster line says "no image volumes, so no session starts here", and the hub starts no session there rather than letting each wait out its hello.
- **1.36 and 1.37 resize in place,** but a Do's resize past its request is deferred on a 16 GiB node, since the sample's own parts request 9.7 GiB of it (10.7 GiB from the sample's next upgrade past afk ad4faf7, which raises the hub's memory limit to 3 GiB, AFK-10249, and 10.9 GiB from its first upgrade past afk d71af42, whose Calico requests 288 MiB in place of kindnet's 50, AFK-10529).
- **Under throttling** (1.37, Memory QoS at `memoryThrottlingFactor` 0.4), a Do past `memory.high` (9279 MiB on the 16 GiB node: its 4.5 GiB request plus 0.4 of the rest) stalls at 75 to 79% full pressure rather than taking the node to eviction, and the way out (AFK-3602) moves it after 10 minutes. At the kubelet's own 0.9, `memory.high` sits above the point where the node evicts, so throttling never acts.
- **A Do moved for memory on a 16 GiB sample never fits again:** it comes back asking 11.8 GiB, or the node's whole 15.9 GiB, which the node can't give beside the sample's own parts, and waits for room. From the `hub` delivery that carried AFK-10860's change at 16:58 UTC on 27 Nov 2026, it comes back asking what the node gives a Do beside them instead, that raise kept as its limit.
- The routes probe ends in ✗ on every version: the sample lets its cell reach its one node (AFK-10432).

So the sample runs **1.37.0** with profile **qos** at **0.4** (`up.sh`'s defaults); `qos` on a node before 1.37 is refused, and `swap` is the default there.
