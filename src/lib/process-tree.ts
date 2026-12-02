import { execFile, execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { parseCpuTime, type ProcessReading } from "./resource-use.ts";

const execFileAsync = promisify(execFile);

/**
 * What afk started, afk finishes — including what escaped.
 *
 * The platform spawns long-lived children, such as the dev server's
 * scripted runner (`runner-link.ts`). Each is reachable while it lives, and
 * none says what it left behind.
 *
 * A process group is not the boundary it looks like. A shell leads one and
 * is signalled whole, but a command that puts something in a group of its own — `xcrun simctl launch`, a script ending in `&`, anything
 * that daemonises — is already outside it. So is everything a session runs:
 * the CLI calls `setpgid` on every Bash tool invocation, so a session's dev
 * server is in nobody's group but its own from the moment it starts. Kill the
 * group and it is untouched; kill the CLI and it reparents to launchd and
 * runs until the machine does not.
 *
 * That is not theory. AFK-113 found six processes — an `npm run start`, a
 * `next-server` holding :3064, three stub servers — still up three and a half
 * days after the session that started them ended, and a `redis-server` from a
 * run whose group had long since gone.
 *
 * ## Why a tracker and not an identifier
 *
 * The obvious fix is to brand every child (an `AFK_SESSION` in the
 * environment) and sweep by the brand. **macOS will not let you read another
 * process's environment.** `ps -E` prints nothing and `KERN_PROCARGS2`
 * returns the exec path alone — measured on darwin 25.6, same uid, both.
 * There is no cgroup, no pid namespace and no subreaper to fall back on
 * either.
 *
 * What is left is lineage, and lineage is only readable *while it holds*. So
 * this module reads it repeatedly: every {@link SNAPSHOT_MS} it walks `ps`
 * down from each watched root and records what it finds. A process that later
 * escapes to launchd was a descendant when it was first seen, and the record
 * outlives the link. {@link reap} kills what the record holds.
 *
 * The window is the one real limit, and it is not a small one: a `nohup … &`
 * inside a foreground Bash call reparents to launchd inside ten milliseconds,
 * so no interval ever sees it as a descendant. That is how AFK-113's six
 * escaped, and it is why there is a second net.
 *
 * ## The second net: a working directory nothing else can hold
 *
 * A session's own directories carry its ids — uuids the platform records and
 * no other process on the machine can be inside: the CLI's scratchpad its
 * session id, and the scratch directory afk hands it as `AFK_SCRATCH`
 * (AFK-2132) afk's own session id, a different uuid. Unlike the
 * environment, a working directory *is* readable: `lsof -d cwd` over every
 * process costs about 370ms. So {@link claimSession} hands a watch both
 * uuids, and a reap takes down anything sitting in either however it got
 * loose. All six of AFK-113's orphans were in one, three and a half days
 * later; AFK-2769 found a Do's server and its stills browser in the other,
 * missed while a reap claimed the CLI's id alone.
 *
 * A run gets no such claim: its command runs in a shared checkout, and
 * claiming that would reach work that is nothing to do with it.
 *
 * ## What a walk never takes: a session's runner
 *
 * A runner (`runner/runner.mts`, AFK-659) is spawned detached precisely so
 * that it outlives the server that spawned it, which adopts it again at its
 * next hello. Where that server is itself a run's command — afk's
 * integration tier, restarted by every afk landing — the run's watch would
 * otherwise record the runner as a descendant, and the restart's reap would
 * end the very session the tier keeps its board for (AFK-905). So the walk
 * stops at a descendant whose command is a runner, taking neither it nor
 * what it runs. A runner whose server is gone leaves on its own within half
 * an hour, and one the next server does not know ends at its first hello.
 * The command is read for that one test and never kept, since a CLI's
 * argv has carried a session's token.
 *
 * A booted simulator is out of reach for a different reason and no interval
 * fixes it: `simctl boot` asks CoreSimulatorService to start the device, so
 * `launchd_sim` comes up parented to launchd and was never a descendant of
 * anything afk spawned. Reaping those needs a different mechanism.
 *
 * ## Identity
 *
 * A pid alone is not a name — the number is reused. Every recorded process
 * carries the `lstart` `ps` reported for it, and {@link reap} re-reads it and
 * kills only on a match. A pid that has been reused is a pid this module has
 * never seen.
 */

/** How often the tree is walked. See the window discussion above. */
const SNAPSHOT_MS = 5_000;

/** How long a SIGTERMed process has before SIGKILL. */
const REAP_GRACE_MS = 3_000;

/** How often the grace is checked, so a quick death costs no wait. */
const REAP_POLL_MS = 100;

/**
 * A handle on one watched tree. Opaque on purpose: the caller holds it and
 * hands it back, which is what stops a session's reap reaching the process
 * its own revival has already started under the same session id.
 */
export interface Tracked {
  readonly id: number;
  readonly label: string;
}

interface Watch {
  label: string;
  /** Roots to walk down from — more than one where a run has been restarted. */
  roots: Set<number>;
  /** Every pid ever seen at or beneath a root, against the `lstart` it had. */
  seen: Map<number, string>;
  /**
   * Path segments only this watch's processes can be working inside — a
   * session's ids. See the second net above. Empty where there is no such
   * directory, which is every run.
   */
  cwdMarkers: Set<string>;
  /**
   * What each recorded process held at the last walk (AFK-739): resident
   * memory and cumulative CPU time, for a runner's sample of what its
   * session uses.
   */
  readings?: ProcessReading[];
}

// Survives dev HMR for the same reason the live-session and shell maps
// do: the processes belong to the platform, not to a module version.
const g = globalThis as unknown as {
  __harnessProcessTree?: { watches: Map<number, Watch>; next: number; timer: NodeJS.Timeout | null };
};
const state = (g.__harnessProcessTree ??= { watches: new Map(), next: 1, timer: null });

/** One `ps` row, from the columns the walk needs. */
interface Row {
  pid: number;
  ppid: number;
  started: string;
  /** Resident memory in KiB and cumulative CPU-seconds, where the table read them (AFK-739). */
  rssKb?: number;
  cpuS?: number;
  /** A session's runner, which a walk never takes (AFK-905). */
  runner?: boolean;
}

/** A runner's command names its script, `…/runner/runner.mts`. */
const RUNNER_COMMAND = /[/\\]runner[/\\]runner\.mts(\s|$)/;

/**
 * `pid ppid rss time lstart command`, in that order. `lstart` carries spaces
 * but is always five fields (`Tue 13 Oct 22:44:11 2026`), ending in the
 * year, so whatever follows it is the command.
 */
export function parseTable(stdout: string): Row[] {
  const rows: Row[] = [];
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\d{4})(?:\s+(.*?))?\s*$/.exec(line);
    if (!m) continue;
    const row: Row = { pid: Number(m[1]), ppid: Number(m[2]), rssKb: Number(m[3]), cpuS: parseCpuTime(m[4]), started: m[5] };
    if (m[6] && RUNNER_COMMAND.test(m[6])) row.runner = true;
    rows.push(row);
  }
  return rows;
}

async function psTable(): Promise<Row[]> {
  try {
    const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid=,rss=,time=,lstart=,command="], { cwd: tmpdir() });
    return parseTable(stdout);
  } catch {
    // A `ps` that will not run is not worth taking a platform down for; the
    // next tick tries again.
    return [];
  }
}

/** Walk down from each root, recording what is there and forgetting what is not. */
export function absorb(watch: Watch, rows: Row[]): void {
  const alive = new Map(rows.map((r) => [r.pid, r]));
  const children = new Map<number, Row[]>();
  for (const row of rows) {
    const siblings = children.get(row.ppid);
    if (siblings) siblings.push(row);
    else children.set(row.ppid, [row]);
  }
  // A pid that is gone is nothing to reap, and dropping it here is what keeps
  // a run restarted fifty times from carrying fifty dead sets.
  for (const pid of watch.seen.keys()) {
    if (!alive.has(pid)) watch.seen.delete(pid);
  }
  const stack = [...watch.roots];
  const walked = new Set<number>();
  while (stack.length > 0) {
    const pid = stack.pop()!;
    if (walked.has(pid)) continue;
    walked.add(pid);
    const self = alive.get(pid);
    // The root itself is recorded too: the caller kills it, and this is the
    // backstop for a kill that did not take.
    if (self) watch.seen.set(pid, self.started);
    for (const child of children.get(pid) ?? []) if (!child.runner) stack.push(child.pid);
  }
  // Everything recorded and still there under the start it was recorded
  // with, escapees included: what the session is holding right now.
  watch.readings = [];
  for (const [pid, started] of watch.seen) {
    const row = alive.get(pid);
    if (!row || row.started !== started || row.rssKb === undefined || row.cpuS === undefined) continue;
    watch.readings.push({ key: `${pid}@${started}`, cpuS: row.cpuS, rssBytes: row.rssKb * 1024 });
  }
}

async function tick(): Promise<void> {
  if (state.watches.size === 0) return;
  const rows = await psTable();
  if (rows.length === 0) return;
  for (const watch of state.watches.values()) absorb(watch, rows);
}

function ensureTicking(): void {
  if (state.timer) return;
  state.timer = setInterval(() => void tick(), SNAPSHOT_MS);
  // Never a reason for the platform to stay up.
  state.timer.unref?.();
}

function stopTickingIfIdle(): void {
  if (state.watches.size > 0 || !state.timer) return;
  clearInterval(state.timer);
  state.timer = null;
}

/**
 * Start recording what appears beneath `rootPid`.
 *
 * Pass the same handle back to {@link watchAgain} to add a second root to one
 * record — how a run that has been restarted keeps the escapees of the
 * instance before it.
 */
export function watch(rootPid: number, label: string): Tracked {
  const id = state.next++;
  state.watches.set(id, {
    label,
    roots: new Set([rootPid]),
    seen: new Map(),
    cwdMarkers: new Set(),
  });
  ensureTicking();
  // One walk now rather than in five seconds: a session that dies during its
  // first turn should still have had its tree read once.
  void tick();
  return { id, label };
}

/** Add a root to an existing record, keeping what it already holds. */
export function watchAgain(tracked: Tracked, rootPid: number): Tracked {
  const existing = state.watches.get(tracked.id);
  if (!existing) return watch(rootPid, tracked.label);
  existing.roots.add(rootPid);
  ensureTicking();
  void tick();
  return tracked;
}

/**
 * Claim every process working inside a directory whose path carries `marker`.
 *
 * The marker is matched as a whole path segment, so it is the uuid or
 * nothing — no guessing at how the CLI encodes the rest of the path, and no
 * prefix that could widen onto somebody else's directory.
 */
function claimCwd(tracked: Tracked, marker: string): void {
  state.watches.get(tracked.id)?.cwdMarkers.add(marker);
}

/**
 * Claim every directory a session's processes work in: the one place that
 * says which markers are a session's, read by the runner's reap and by the
 * fallback for a runner that died (`session-manager.ts`). afk's session id
 * names `AFK_SCRATCH`, where a session's clones and servers go; the CLI's
 * names its scratchpad, and is known only once the CLI has said it, so
 * either may be claimed first and the other added later.
 */
export function claimSession(tracked: Tracked, ids: { sessionId?: string | null; cliSessionId?: string | null }): void {
  for (const marker of [ids.sessionId, ids.cliSessionId]) if (marker) claimCwd(tracked, marker);
}

const CWD_ARGS = ["-w", "-d", "cwd", "-F", "pn"] as const;

/** Every process's working directory. ~370ms, so it is read once per sweep. */
async function cwdTable(): Promise<string> {
  try {
    const { stdout } = await execFileAsync("lsof", [...CWD_ARGS], { cwd: tmpdir() });
    return stdout;
  } catch (e) {
    return (e as { stdout?: string }).stdout ?? "";
  }
}

/**
 * Pids working inside a claimed directory, whether or not they were ever
 * seen beneath a root. `lsof` writes one `p<pid>` line followed by one
 * `n<path>` line per process.
 */
export function claimed(markers: Iterable<string>, table: string): number[] {
  const segments = [...markers].map((m) => `/${m}/`);
  if (segments.length === 0) return [];
  const pids: number[] = [];
  let pid = 0;
  for (const line of table.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid > 1 && pid !== process.pid) {
      // The trailing slash is what makes the working directory itself a
      // match as well as everything under it.
      const cwd = `${line.slice(1)}/`;
      if (segments.some((segment) => cwd.includes(segment))) pids.push(pid);
    }
  }
  return pids;
}

/**
 * What the recorded tree held at the last walk, one reading per process
 * (AFK-739). Empty for a watch that is gone or has not been walked yet.
 */
export function treeReadings(tracked: Tracked | null | undefined): ProcessReading[] {
  return (tracked && state.watches.get(tracked.id)?.readings) ?? [];
}

/** Whether a pid is still there — cheaper than a `ps` for the grace poll. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A process is signalled through its group where it leads one, so a shell
 * that forked before dying takes its whole tree with it. Where it does not,
 * it is signalled alone. The platform's own group is never a target: it is
 * led by an ancestor, and an ancestor is not something a walk downwards can
 * reach.
 */
function signal(target: { pid: number; pgid: number }, sig: NodeJS.Signals): void {
  try {
    if (target.pgid === target.pid) process.kill(-target.pid, sig);
    else process.kill(target.pid, sig);
  } catch {
    // Gone between the read and the signal.
  }
}

/** What a reap found still standing: enough to name it in a log line. */
interface Target {
  pid: number;
  pgid: number;
  command: string;
}

function parseTargets(stdout: string): Target[] {
  const out: Target[] = [];
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) out.push({ pid: Number(m[1]), pgid: Number(m[2]), command: m[3] });
  }
  return out;
}

function parseStarts(stdout: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) out.set(Number(m[1]), m[2]);
  }
  return out;
}

/**
 * `ps -p` exits non-zero when it matches nothing at all, which is the
 * ordinary case for a session that left nothing behind — so the status is
 * ignored and the output taken either way.
 */
function psFor(args: string[]): string {
  return psOut(["ps", ...args]);
}

/** As above, for any of the small process-listing commands used here. */
function psOut([command, ...args]: string[]): string {
  try {
    return execFileSync(command, args, { cwd: tmpdir(), encoding: "utf8" });
  } catch (e) {
    return (e as { stdout?: string }).stdout ?? "";
  }
}

/**
 * Which of the recorded pids are still there under the identity they were
 * recorded with. A pid whose start time has changed has been reused by
 * something this module never saw, and is left alone.
 */
function survivors(watch: Watch, cwds: string): Target[] {
  const lineage = [...watch.seen.keys()].filter((pid) => pid > 1 && pid !== process.pid);
  // A claimed pid needs no identity check: it was read from the process table
  // just now, and it is in a directory nothing else can be in.
  const byCwd = claimed(watch.cwdMarkers, cwds);
  const pids = [...new Set([...lineage, ...byCwd])];
  if (pids.length === 0) return [];
  const list = pids.join(",");
  const claims = new Set(byCwd);
  const starts = parseStarts(psFor(["-o", "pid=,lstart=", "-p", list]));
  return parseTargets(psFor(["-o", "pid=,pgid=,command=", "-p", list])).filter(
    (t) => claims.has(t.pid) || starts.get(t.pid) === watch.seen.get(t.pid),
  );
}

/** How a reaped process is named in the line the caller shows. */
function describe(target: Target): string {
  const command = target.command.length > 80 ? `${target.command.slice(0, 77)}…` : target.command;
  return `${command} (pid ${target.pid})`;
}

/**
 * Stop watching, and take down whatever the record still holds.
 *
 * Returns one description per process signalled — empty when the tree came
 * down on its own, which is the normal case and worth saying nothing about.
 * The caller decides where that goes: a session's transcript, a run's output
 * tail.
 *
 * SIGTERM first, then SIGKILL to whatever is still there after the grace,
 * which is the same escalation `stopRun` gives a run's own group.
 */
export async function reap(tracked: Tracked | null | undefined): Promise<string[]> {
  if (!tracked) return [];
  const watch = state.watches.get(tracked.id);
  state.watches.delete(tracked.id);
  stopTickingIfIdle();
  if (!watch) return [];
  const targets = survivors(watch, watch.cwdMarkers.size ? await cwdTable() : "");
  if (targets.length === 0) return [];
  for (const target of targets) signal(target, "SIGTERM");
  const deadline = Date.now() + REAP_GRACE_MS;
  while (Date.now() < deadline && targets.some((t) => alive(t.pid))) {
    await new Promise((resolve) => setTimeout(resolve, REAP_POLL_MS));
  }
  for (const target of targets) {
    if (alive(target.pid)) signal(target, "SIGKILL");
  }
  return targets.map(describe);
}

/**
 * The platform taking everything with it on the way out.
 *
 * Synchronous by necessity — an exit hook cannot wait — so it is SIGTERM and
 * no escalation.
 */
export function reapAllSync(): void {
  // One read for the whole sweep: the platform is on its way out, and paying
  // 370ms per watch for the same answer would be the slowest part of it.
  const claiming = [...state.watches.values()].some((w) => w.cwdMarkers.size > 0);
  const cwds = claiming ? psOut(["lsof", ...CWD_ARGS]) : "";
  for (const watch of state.watches.values()) {
    for (const target of survivors(watch, cwds)) signal(target, "SIGTERM");
  }
  state.watches.clear();
  stopTickingIfIdle();
}

/** Test seam: what is being watched right now, and what it has recorded. */
export function watchedForTest(tracked: Tracked): { roots: number[]; seen: number[] } | null {
  const watch = state.watches.get(tracked.id);
  return watch ? { roots: [...watch.roots], seen: [...watch.seen.keys()] } : null;
}

/** Test seam: take one walk now rather than waiting for the interval. */
export async function tickForTest(): Promise<void> {
  await tick();
}
