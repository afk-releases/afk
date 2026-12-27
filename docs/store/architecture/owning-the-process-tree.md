<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Owning the process tree" (b20e5b7e-4357-4164-bb2f-6da78e21039b); change it there. -->

# Owning the process tree

afk's server spawns one long-lived child of its own, the **exec relay**
(below), and no other. A terminal is a
hub's shell pod (ADR 0083), whose agent spawns the shell; the server's own
**terminal's shell** (`terminal.ts`, ADR 0031, AFK-273) went with AFK-2282's
part 4. A **session's CLI** runs under the session's **runner**, a process
outside the server's tree: the main process of its pod in a cell on a hub,
and a process the server spawns detached only on a dev server, for its
scripted sessions (see *A session's runner*, below, and
[ADR 0054](../adr/0054-a-session-runs-in-a-runner-outside-the-server-and-a-restarted-server-adopts-it.md)). What a session starts
is afk's to finish.

The shell needed no leash: the pty *is* the process group leader and killing
it takes the group. It took a `watch` and a `reap` for what left that
group anyway — `az login` opening a browser, a server somebody
starts by hand at the prompt — which on a terminal is the common case rather
than the exception. This is how, and — more usefully — what the
operating system refuses to help with, so the next pass does not spend an hour
rediscovering it.

The group kill covers the pty's own process group; the **reaper**
(`process-tree.ts`) covers what left the group.

## Why the group is not the boundary

Two things routinely sit outside it:

- **Everything a session runs.** The CLI calls `setpgid` on every Bash tool
  invocation, so a session's dev server leads a group of its own from the
  moment it starts. Killing the CLI does not touch it; it reparents to launchd
  and runs until the machine does not.
- **Anything a shell's command detaches** — a script ending in `&`, a
  `redis-server` a dev script boots, `xcrun simctl launch`.

AFK-113 measured the cost: six processes from a session that had ended three
and a half days earlier, one of them still holding :3064, and a `redis-server`
from a run whose group had long since gone.

## What macOS will not let you do

The obvious fix is to brand every child and sweep by the brand. It is not
available, and each of these was measured on darwin 25.6, same uid:

- **The environment is unreadable.** `ps -E` prints nothing for another
  process, and `KERN_PROCARGS2` returns the exec path alone. So an
  `AFK_SESSION` variable can be set but never read back.
- **An inherited marker fd does not survive.** The CLI hands its shells a
  clean fd table — a detached `sleep` holds fds 0, 1 and 2 and nothing else —
  so a descriptor opened for the CLI never reaches its grandchildren.
- **There is no cgroup, no pid namespace and no subreaper.** An orphan goes
  straight to pid 1 with nothing recording where it came from.

What is left is **lineage** and **the working directory**. The reaper uses both.

## The reaper

### Lineage, sampled

Lineage is readable only while it holds, so `process-tree.ts` reads it
repeatedly: every five seconds it walks `ps -eo pid,ppid,rss,time,lstart` down from each
watched root and records what it finds, against the start time that pid had. A
process that later escapes to launchd was a descendant when it was first seen,
and the record outlives the link. Recording `lstart` is what makes a reused pid
a pid the module has never seen.

The same walk keeps each recorded process's resident memory and CPU time
(`treeReadings`), which is what a runner samples for
[Session resource use](sessions/session-resource-use.md) (AFK-739).

The window is real and it is not small: a `nohup … &` inside a foreground Bash
call reparents inside ten milliseconds, so **no interval ever sees it**. That
is exactly how AFK-113's six got loose, which is why there is a second net.

### The claimed working directory

A session's scratchpad path carries the **CLI session id** — a uuid the
platform records on the CLI's `init` message, and one no other process on the
machine can be working inside. Unlike the environment, a working directory
*is* readable: `lsof -d cwd` across every process costs about 370ms. So a
session claims its uuid and a reap takes down whatever is sitting in that
directory, however it got loose. All six of AFK-113's orphans were in one.

### What a walk never takes: a session's runner

An afk server started under a watched root spawns session runners, and a
runner is a descendant of that root when the walk first sees it. Recorded,
it would be reaped at a restart of that server, ending the session the
restart is meant to leave alone. So the walk stops at a descendant whose
command is `…/runner/runner.mts` (AFK-905), taking neither it nor its CLI's
tree. The command is the only mark macOS lets a sweep read (see above);
it is tested and never kept. A spared runner whose server never returns
leaves on its own after half an hour, and one the next server does not know
ends at its first hello.

### When it fires

- A **shell** no longer: the server's own terminal, which reaped when its
  shell was closed or exited, went with AFK-2282's part 4.
- A **session**: in its runner, once the CLI's stream is over, however it
  ended. The runner watches the CLI's tree with this same module, claims the
  session's directory at `init`, reaps, and sends what it reaped with the end
  of its outbox. `LiveSession.pump`'s `finally` writes that as the `reaped`
  line. A runner that died without ending its stream reaped nothing, so the
  server does the second net alone there: a watch rooted at the dead
  runner's pid, claiming the CLI session id's directory. A revived session
  has a new runner with a record of its own, so the two can never reach each
  other's processes. No session's CLI is ever the server's child (AFK-667).

A runner is never watched by the server, which is what lets a session
outlive the server. `reapAllSync`, a synchronous sweep of every watch with
one shared `lsof` read, has no caller.

SIGTERM, three seconds, then SIGKILL. A process leading its own group is
signalled through the group, so a shell that forked before dying takes its tree
with it.

**A reap that found nothing says nothing.** Where it found something, a session
gets a `reaped` transcript line — so the line appearing at all is the news that something escaped.

## The seam that makes it possible

The SDK spawns the CLI and hands back a `SpawnedProcess` with no pid on it,
which leaves the platform unable to say which processes are a given session's.
The runner (`runner/runner.mts`) therefore passes `spawnClaudeCodeProcess` and
spawns the CLI itself: the SDK's own argv, environment and abort signal — which the SDK
fires only after its graceful stdin-EOF close has had its chance, so passing it
to `spawn` cannot race that.

One thing is given up. The SDK reads stderr off its own child and appends the
tail to "process exited with code N" errors; `SpawnedProcess` has no stderr for
a custom spawner to hand back. It is inherited instead, so the text lands in
the runner's log, `<AFK_HOME>/runners/<session id>.log`.

## A session's runner: the other child meant to escape

On a hub a runner is the main process of a pod in a cell, which the cell's
agent starts and ends, so nothing below about spawning one applies there. Only a dev
server spawns a runner itself, for a scripted session (`spawnRunner` in
`runner-link.ts`, AFK-2282). That runner (AFK-659) is spawned `detached`, with stdin a
pipe that carries its boot (token, options, environment) and is then closed,
and stdout and stderr appended to its log. It holds no pipe the server's death
could close, and it is never handed to this module, so a restart of the server
and the exit hook leave it and its CLI running. A restarted server adopts it at its
next hello. Its own end comes from its session: End, the session finishing,
or a 401 from a server that no longer knows its token. The one other end is
the boot sweep's (AFK-658): a runner still running that has not said hello
30 s after a restart is sent SIGTERM before its session is revived in a fresh
runner. That signal is the real board's alone (AFK-1016): any other store may
be a copy whose pids are the real board's runners, so there the new token's
refusal is what sends the old runner away. The runner reaps its CLI's tree before it exits.

A Mac's Install now once spawned a child meant to escape too:
`scripts/release.sh`, detached, whose swap restarted the server with
`launchctl kickstart -k`. AFK-2282 removed the script, and the Mac's release
with it, so only a hub installs afk ([Releasing afk](releasing-afk.md)).

## The exec relay: the server's one long-lived child

Every `execFile` the server makes is started by the exec relay
(`exec-relay.ts`, AFK-7713), a small node process the server forks at the top
of `register()`, so no command's fork copies the server's page tables on its
thread. The relay is spawned `detached`, so it leads a process group of its
own, and every command it starts stays in that group. Nothing it started
outlives the report that its call was killed:

- **The relay dies** (it exits, its IPC channel closes, or it misses a ping's
  10 s deadline): the server SIGKILLs the relay's group, then fails each call
  in flight as a killed child (`killed`, signal `SIGKILL`), replaying none,
  and forks a new relay after 1 s, doubling to 60 s while forks fail. Until
  one answers, `execFile` forks from the server as it did before. A ping
  timer that fires more than a second late starts the wait again, since the
  server's own thread was held. From the `hub` delivery that carried
  AFK-14072's change at 19:41 UTC on 15 Dec 2026, a timer that finds the deadline passed also looks
  again a turn later, after the poll that reads the relay's channel, and
  counts the relay dead only if no pong has come by then: a turn's timers
  run ahead of its poll, so a pong that came while the thread was held is
  read only after them.
- **The server goes**: the relay's channel closes, and the relay SIGKILLs each
  command still running, waits up to a second for each to exit so it reaps
  them, then SIGKILLs its group, itself in it.

Where the relay died first, its commands are orphans when the group kill
reaches them, and the kernel hands them to pid 1, as it does a git that
detaches (`git gc --auto`). From the `hub` delivery that carried AFK-6670's
change at 17:43 UTC on 26 Dec 2026 (AFK-15093 read the server there as pid 7 on both pods), pid 1 in the hub's image is tini (`ENTRYPOINT ["/usr/bin/tini",
"--"]` in `images/hub/Dockerfile`), with the server as its child, and tini
reaps each orphan as it exits. Before it, pid 1 was the server itself, and
node waits only on children it spawned, so each orphan stayed a zombie until
the container restarted. A container on the hub's image that names its own
`command:` (the charts' init steps, a Job) skips the entrypoint, so
`images/hub/init.test.ts` holds both charts' server containers to none. A
Do's pod, where pid 1 is `sh`, reaps them.

## A booted simulator: swept by idleness, not lineage (or owned by its set)

The reaper never sees a booted simulator, and no interval fixes that: `simctl
boot` asks CoreSimulatorService to start the device, so `launchd_sim` comes up
parented to launchd and was never a descendant of anything afk spawned.
AFK-113 declined a lifecycle on the grounds that a booted simulator is a
nuisance you can see and close. Then nine were left booted for days, which
helped take the load average to ~555 on 12 cores (AFK-547). So AFK-550 gave
them a mechanism of their own, which did not ask who booted them, and AFK-2282
removed it with the host's other simulator sweeps.

The **simulator sweep** (`simulator-sweep.ts`, started from
`instrumentation.ts`) ran once a minute while it stood. It shut down any booted simulator
that had had no app running for `simulator_idle_minutes`. "An app running"
meant a process whose command sat under `…/CoreSimulator/Devices/<udid>/data/Containers/Bundle/Application/`,
where both an XCUITest runner and the app under test show up. One `ps`
listing covered every device, where `simctl spawn … launchctl list` would launch
a process inside each simulator on every tick. A simulator with an app open was
never touched. The sweep remembered in memory when it first saw each simulator
idle, an app appearing reset that clock, and a restart only delayed a shutdown,
which cost about 30s to undo.

On the same clock it SIGTERMed any `idb_companion … --only simulator` whose
`--udid` was not booted. idb starts a fresh companion when it next needs that
device.

The sweep ran on the real board only (`isRealBoard`), because a Do's dev
server shared the Mac. There it ran at 120 minutes when the setting was
unset; `0` turned it off, and a small number gave a short threshold for a
live check. On every other store it was off whatever the key said (AFK-1016),
since a copy of the real board carries the real board's setting. On a machine where `simctl` could not run, the sweep
did nothing.

### A session's own simulator: owned by construction

A session's simulator is its own (AFK-611, and the section on it in
[Session lifecycle](sessions/lifecycle/session-screens-leased-devices-recorded-journeys-and-the-finish-hold.md)), a lease from
the Mac service (AFK-646, [The Mac service](the-mac-service.md)). The Mac's
agent clones or creates the device into a private device set, in the home of
a lease user of the session's own on that Mac (AFK-1005). Ownership is that directory, not
lineage or a working directory: whatever is booted in it is that session's.
The device's companion and any watcher's `sim-video` are children of the
agent, which ends them when the lease ends; afk holds only the relay socket
`/tmp/idb/afk-<id prefix>.sock`. The listing above (`simctl list devices
booted`) never saw a private set, and the companion rule above matched only
`--only simulator`, which the agent's do not pass. So neither touched them.

They end in three ways:
- **The process ends.** `pump`'s `finally` calls `stopSimulator`, which
  gives every lease the session holds back: the agent stops the companion
  and shuts the device down (`simctl --set … shutdown`) but keeps it; from the `hub` delivery that carried AFK-11888's change at 20:00 UTC on 30 Nov 2026, it deletes the device of a lease a page relay opened on instead. A rest
  is not the session ending, and the revived session's first `idb` or
  `simctl` call leases it again.
- **The Mac's agent.** It names its lease users' sessions in its hello, and
  afk answers with those that can never come back (`leaseSessionsGone`): not
  live, no lease up, and its todo closed, its row gone or unused for a week.
  The agent deletes their users and sets. `sweepSessionSims`, which also
  walked `SIMS_ROOT` on the sweep's tick for the sets on afk's own Mac, went
  with AFK-2282.


## Why there is no rule in the preamble about this

It was proposed and withdrawn on the evidence. Across 290 sessions, 110 started
a server-ish process and **84 of them (76%) also ran a kill or pkill** — sessions
already clean up. Only **two sessions in 290** detached one and never killed
anything. On [Writing for agents](writing-for-agents-how-preambles-and-skills-are-written.md)'s
terms that fails three levers at once: *every sentence beats the default*
(76% already do it), *prompt the positive* (a specific rule would have to name
`nohup … &`, dragging it into context), and it asks for a manner rather than a
tool call, so nothing on disk could measure whether it worked.

The reaper is a backstop for a tail, not a substitute for a habit sessions
already have.
