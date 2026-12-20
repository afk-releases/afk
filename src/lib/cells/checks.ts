import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { close, closeSync, mkdirSync, openSync, read, readdirSync, rmSync, write } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import type { Check, ChecksFile } from "../checks";
import { gitChildEnded, gitChildStarted } from "../git-children";
import { log } from "../log";
import { quietStream, type Sink } from "../quiet-stream";
import { removeTree } from "../remove-tree";
import { outsideRequest } from "../request-note";
import { objectOf, readFields, type Fields, type Read } from "../wire-read";
import { REPORT_MAX_BYTES } from "../test-report";
import { plainTar } from "./plain-tar";
import { killedWords, sized } from "../memory-peak";
import { BOUND_CLOCK_SH, CARRY_KILL_GRACE_S, pastBoundSh } from "../check-readings";
import { shWord } from "./pod-checks";
import type { CheckAdopted, CheckArchive, CheckArgs, CheckBeside, CheckClamp, CheckFetch, CheckPressure, PressureDelta, PressureSet, CheckHandBack, CheckKeep, CheckKeepBack, CheckOutputs, CheckOutputsBack, CheckPodEnd, CheckRecordingBack, CheckReportBack, CheckReportMissing, CheckResult, CheckStep, CheckTimes, CheckWarm, PodEndReason, RunGateway, ScaleWordReason } from "./types";
export { runGateway, runGatewayLifeMs } from "../gateway/token";

/**
 * The lander's checks in cells (AFK-812, H9 of AFK-805's plan).
 *
 * On a hub, the lander's queue, its rebase, its fast-forward and its push
 * stay in the hub, and each gating check runs as a pod in the cell that
 * serves the repo's client, sent as a task over the cell agent's connection
 * (`checkInCell`). The hub never reaches into the cell, so the pod fetches
 * what it checks: the candidate's tree, and any other repo's it mounts, from
 * the cell's agent, which fetches each from the hub with its certificate and
 * cell token, naming a tree the hub offered that cell for that check alone.
 *
 * This module holds those offers, and turns a pod's answer into a check's
 * outcome. The pod itself is the agent's (`cell-agent/agent.mts`).
 */

/** How long a tree stays offered: past any check's deadline, so a slow pool still finds it. */
export const TREE_TTL_MS = 3 * 3_600_000;

type OfferedTree = { cellId: string; expires: number } & ({ gitDir: string; sha: string } | { kitDir: string } | { paths: string[] });

const g = globalThis as unknown as { __afkCellTrees?: Map<string, OfferedTree> };
const trees: Map<string, OfferedTree> = (g.__afkCellTrees ??= new Map());

/** Offer one commit's tree to one cell, and the token its agent fetches it with. */
export function offerTree(cellId: string, gitDir: string, sha: string, ttlMs = TREE_TTL_MS): string {
  const now = Date.now();
  sweepOffers(now);
  const token = randomBytes(24).toString("base64url");
  trees.set(token, { cellId, gitDir, sha, expires: now + ttlMs });
  return token;
}

/**
 * Offer one commit's tree to one cell for a check's pod, as {@link offerTree}
 * does, and start its gzip, which the pod's `tree` step asks for (AFK-13362),
 * from the offer on (AFK-14359), so git archives it while the cell makes the
 * pod rather than once the pod asks.
 */
export function offerCheckTree(cellId: string, gitDir: string, sha: string, ttlMs = TREE_TTL_MS): string {
  const token = offerTree(cellId, gitDir, sha, ttlMs);
  startTreeArchive(gitDir, sha, "gzip");
  return token;
}

/**
 * Offer afk's kit, a directory of the hub's own, to one cell for one record
 * run (AFK-3519), as a tree is offered: its pod unpacks it read-only.
 */
export function offerKit(cellId: string, kitDir: string, ttlMs = TREE_TTL_MS): string {
  const now = Date.now();
  sweepOffers(now);
  const token = randomBytes(24).toString("base64url");
  trees.set(token, { cellId, kitDir, expires: now + ttlMs });
  return token;
}

/**
 * Offer a landing's changed paths to one cell for one check's pod
 * (AFK-3257), as a tree is offered: its pod unpacks {@link changedPathsTar}
 * read-only at /afk-changed. Empty where no landing is behind the run.
 */
export function offerChangedPaths(cellId: string, paths: string[], ttlMs = TREE_TTL_MS): string {
  const now = Date.now();
  sweepOffers(now);
  const token = randomBytes(24).toString("base64url");
  trees.set(token, { cellId, paths: [...paths], expires: now + ttlMs });
  return token;
}

/**
 * The file a check's pod is handed its landing's changed paths in
 * (AFK-3257): one path a line, each line ending in a newline, in
 * `pathsOf(change)`'s order, and nothing else; zero bytes for none.
 */
export const CHANGED_PATHS_FILE = "paths";

/** A landing's changed paths as the one-file tar its pod unpacks (AFK-3257). */
export function changedPathsTar(paths: string[]): Buffer {
  return plainTar([{ name: CHANGED_PATHS_FILE, data: Buffer.from(paths.map((p) => `${p}\n`).join(""), "utf8"), mtimeMs: Date.now() }]);
}

export function withdrawTree(token: string): void {
  trees.delete(token);
  dropUnoffered(Date.now());
}

/** Forget the offers past their life, and the archives no live offer names any more. */
function sweepOffers(now: number): void {
  for (const [t, o] of trees) if (o.expires < now) trees.delete(t);
  dropUnoffered(now);
}

/** The tree a token offers, the kit or a landing's changed paths, only to the cell it was offered to. */
export function offeredTree(cellId: string, token: string): { gitDir: string; sha: string } | { kitDir: string } | { paths: string[] } | null {
  const o = trees.get(token);
  if (!o || o.cellId !== cellId || o.expires < Date.now()) return null;
  if ("paths" in o) return { paths: o.paths };
  return "kitDir" in o ? { kitDir: o.kitDir } : { gitDir: o.gitDir, sha: o.sha };
}

/** How much of git's stderr a failed archive names. */
const STDERR_TAIL = 2_000;

/** How much of an archive's file a reader reads at a time. */
const READ_BYTES = 1 << 20;

/**
 * One commit's tree, archived once for every pod that asks for it while it is
 * offered (AFK-9651), rather than once a pod: git writes the tar into a file
 * on the server's own disk, and each ask follows that file on an fd of its
 * own, reading up to the bytes written so far, so no ask waits for the whole
 * archive (a cell agent gives up after `treeIdleMs` with nothing from the
 * hub). The file goes once no live offer names its tree, at the last
 * withdraw or expiry of the tree's tokens, and git with it where it still
 * runs. Nothing caps the files' bytes: there is one a tree on offer, so the
 * landings, builds and deploys in flight bound them, and each is no larger
 * than the lander's own checkout of the same tree. A tree's gzip, which a
 * check's pod asks for through its cell agent (AFK-13362), is an archive of
 * its own beside the plain tar. A landing's check starts the gzip as it
 * offers the tree (AFK-14359), so its pods' fetches find it built or nearly
 * built; any other offer's archive is started by the first ask for it.
 */
type Archive = {
  file: string;
  /** The bytes of the file written so far. */
  written: number;
  /** True once git has exited 0 and every byte of its tar is written. */
  done: boolean;
  /** Why the archive stopped short, which every reader still following hears. */
  failure: Error | null;
  /** git, while it runs. */
  child: ChildProcess | null;
  /** Readers waiting on the next write or the end. */
  waiters: Set<() => void>;
  /** How git packs it. */
  packing: TreePacking;
  /** When git was started on it, and when it was done (AFK-14220), as epoch milliseconds on the hub's clock. */
  startedAt: number;
  endedAt: number | null;
};

// On globalThis, beside the offers, since the tree route and the lander load
// this module in separate bundles (Verification standard 2.15): one map, and
// one clear of the directory a process.
const ga = globalThis as unknown as { __afkCellArchives?: Map<string, Archive>; __afkCellArchiveDir?: string };
const archives: Map<string, Archive> = (ga.__afkCellArchives ??= new Map());
const treeOf = (gitDir: string, sha: string) => `${gitDir}\0${sha}`;
const keyOf = (gitDir: string, sha: string, packing: TreePacking) => `${treeOf(gitDir, sha)}\0${packing}`;
/** The tree an archive's key names, whatever its packing. */
const treeOfKey = (key: string) => key.slice(0, key.lastIndexOf("\0"));

/**
 * A check's times with the hub's archives of the git trees its run was
 * offered (AFK-14220): its tree and each repo it mounts, by their tokens,
 * each in every packing git made of it. Read while the run's offers still
 * name them, since an archive goes with its last offer; a tree with no
 * archive kept, as after a restart, has none, and times with none are left
 * as they were.
 */
export function withArchives(times: CheckTimes, cellId: string, tree: string, repos: { name: string; tree: string }[]): CheckTimes {
  const built = [{ of: "tree", token: tree }, ...repos.map((r) => ({ of: `repos/${r.name}`, token: r.tree }))].flatMap((t) => archivesOf(cellId, t.of, t.token));
  return built.length > 0 ? { ...times, archives: built } : times;
}

/** The archives of the git tree a token offers a cell, in each packing git made of it. */
function archivesOf(cellId: string, of: string, token: string): CheckArchive[] {
  const o = offeredTree(cellId, token);
  if (!o || !("gitDir" in o)) return [];
  const out: CheckArchive[] = [];
  for (const packing of ["gzip", "tar"] as const) {
    const a = archives.get(keyOf(o.gitDir, o.sha, packing));
    if (a) out.push({ of, packing, startedAt: stamp(a.startedAt), endedAt: a.endedAt === null ? null : stamp(a.endedAt), bytes: a.written });
  }
  return out;
}

const stamp = (ms: number) => new Date(ms).toISOString();

/** How a tree's archive is packed: a plain tar, or that tar gzipped at level 1 (AFK-13362), which a cell carries in a third of the bytes. */
export type TreePacking = "tar" | "gzip";

/** The packing a cell agent's ask for a tree names: the gzip on `?packed=gzip`, which an agent before AFK-13362 never sends, and a plain tar otherwise. */
export function askedPacking(url: string): TreePacking {
  return new URL(url).searchParams.get("packed") === "gzip" ? "gzip" : "tar";
}

/** A process's archives sit in a directory of its own, named for its pid. */
const DIR_PREFIX = "afk-cell-trees-";

/** This process's directory of archives, made at its first use, which removes any a process no longer running, or this pid's earlier life, left behind. */
function archiveDir(): string {
  return (ga.__afkCellArchiveDir ??= freshDir());
}

function freshDir(): string {
  const root = tmpdir();
  for (const name of readdirSync(/*turbopackIgnore: true*/ root)) {
    if (!name.startsWith(DIR_PREFIX)) continue;
    const pid = Number(name.slice(DIR_PREFIX.length).split("-")[0]);
    if (pid !== process.pid && running(pid)) continue;
    void removeTree(path.join(/*turbopackIgnore: true*/ root, name));
  }
  const dir = path.join(/*turbopackIgnore: true*/ root, `${DIR_PREFIX}${process.pid}-${randomBytes(4).toString("hex")}`);
  mkdirSync(/*turbopackIgnore: true*/ dir, { mode: 0o700 });
  return dir;
}

function running(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function wake(a: Archive): void {
  const waiting = [...a.waiters];
  a.waiters.clear();
  for (const w of waiting) w();
}

/** Drop each archive no live offer names: git is stopped where it still runs, and its file removed, while readers already on it read on. */
function dropUnoffered(now: number): void {
  if (archives.size === 0) return;
  const offered = new Set<string>();
  for (const o of trees.values()) if ("gitDir" in o && o.expires >= now) offered.add(treeOf(o.gitDir, o.sha));
  for (const [key, a] of archives) {
    if (offered.has(treeOfKey(key))) continue;
    archives.delete(key);
    if (!a.done && !a.failure) {
      a.failure = new Error("the tree's offer ended before its archive did");
      a.child?.kill();
      wake(a);
    }
    rmSync(/*turbopackIgnore: true*/ a.file, { force: true });
  }
}

/** Start the one archive of a tree: its file exists once this returns, and git writes into it outside the asking request (2.44). */
function startArchive(gitDir: string, sha: string, packing: TreePacking, key: string): Archive {
  const file = path.join(/*turbopackIgnore: true*/ archiveDir(), `${randomBytes(8).toString("hex")}.${packing === "gzip" ? "tar.gz" : "tar"}`);
  const fd = openSync(/*turbopackIgnore: true*/ file, "w");
  const a: Archive = { file, written: 0, done: false, failure: null, child: null, waiters: new Set(), packing, startedAt: Date.now(), endedAt: null };
  archives.set(key, a);
  void outsideRequest(() => runArchive(a, key, gitDir, sha, fd)).catch((e: unknown) => log.warn("cells", `the tree of ${sha.slice(0, 12)} could not be archived: ${e instanceof Error ? e.message : String(e)}`));
  return a;
}

/** git's archive of a tree into its file, settled once git has gone and the file is closed. */
function runArchive(a: Archive, key: string, gitDir: string, sha: string, fd: number): Promise<void> {
  return new Promise((resolve) => {
    // Archiving the tree rather than the commit leaves out git's pax header,
    // which busybox's tar would unpack as a file. git gzips in its own
    // process, so the gzip costs the server's thread nothing.
    const format = a.packing === "gzip" ? ["--format=tar.gz", "-1"] : ["--format=tar"];
    const child = spawn("git", ["-C", gitDir, "archive", ...format, `${sha}^{tree}`], { cwd: tmpdir(), stdio: ["ignore", "pipe", "pipe"] });
    a.child = child;
    // Counted with the server's other git children (AFK-3957), and given back
    // once, on the first of its exit, close or error (2.31).
    gitChildStarted();
    let counted = true;
    const uncount = () => {
      if (!counted) return;
      counted = false;
      gitChildEnded();
    };
    child.on("exit", uncount);
    // git's stderr is read, or a failure writing past a pipe's buffer blocks
    // git; its tail names why the archive stopped (AFK-4722).
    let said = "";
    child.stderr.on("data", (d: Buffer) => (said = (said + d.toString()).slice(-STDERR_TAIL)));
    // The responses have gone out by the time git fails, so each cell hears
    // only a cut connection: the hub's log is where the reason is kept.
    const stop = (e: Error) => {
      if (a.done || a.failure) return;
      a.failure = e;
      log.warn("cells", `the tree of ${sha.slice(0, 12)} was cut: ${e.message}`);
      if (archives.get(key) === a) archives.delete(key);
      rmSync(/*turbopackIgnore: true*/ a.file, { force: true });
      wake(a);
    };
    // One write at a time, in order: stdout pauses while a chunk is written.
    let writing: Promise<void> = Promise.resolve();
    const writeAll = (d: Buffer) =>
      new Promise<void>((done) => {
        const from = (at: number) =>
          write(fd, d, at, d.length - at, null, (e, n) => {
            if (e) {
              stop(new Error(`the tree's archive could not be written: ${e.message}`));
              child.kill();
              return done();
            }
            a.written += n;
            if (at + n < d.length) return from(at + n);
            wake(a);
            done();
          });
        from(0);
      });
    child.stdout.on("data", (d: Buffer) => {
      child.stdout.pause();
      writing = writing.then(() => writeAll(d)).then(() => void child.stdout.resume());
    });
    let ended = false;
    const end = (failure: Error | null) => {
      if (ended) return;
      ended = true;
      uncount();
      a.child = null;
      void writing
        .then(() => {
          closeSync(fd);
          if (failure) stop(failure);
          else if (!a.failure) {
            a.done = true;
            a.endedAt = Date.now();
            wake(a);
          }
        })
        .catch((e: unknown) => stop(e instanceof Error ? e : new Error(String(e))))
        .finally(resolve);
    };
    // The exit code, not stdout's end, says whether the tar is whole.
    child.on("close", (code, signal) => end(code === 0 ? null : new Error(`git archive exited ${code ?? signal}${said.trim() ? `: ${said.trim()}` : ""}`)));
    child.on("error", (e) => end(e));
  });
}

/**
 * Start the one archive of an offered tree in `packing` ahead of any ask
 * (AFK-14359), where none is kept: {@link offerCheckTree} calls it as a
 * check offers its tree, so the archive is under way while the cell makes
 * the pod. Never
 * throws: where the archive can't start, it logs why, and the pod's own ask
 * starts it afresh. Call it after {@link offerTree}, since an archive no
 * live offer names is dropped.
 */
export function startTreeArchive(gitDir: string, sha: string, packing: TreePacking): void {
  const key = keyOf(gitDir, sha, packing);
  if (archives.has(key)) return;
  try {
    startArchive(gitDir, sha, packing, key);
  } catch (e) {
    log.warn("cells", `the tree of ${sha.slice(0, 12)} could not be archived ahead of its pods: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * A commit's files as a tar stream, or that tar gzipped where `packing` asks
 * (AFK-13362), from the one archive of that tree in that packing the server
 * keeps while it is offered (AFK-9651), started by the first ask for it
 * where {@link startTreeArchive} hasn't already (AFK-14359). A
 * reader's cancel closes its own fd and nothing else, so one pod's cut
 * download leaves every other whole (2.31), and an archive git fails errors
 * every reader still following it, with git's reason, rather than ending
 * as an empty, whole tar.
 */
export function treeArchive(gitDir: string, sha: string, packing: TreePacking = "tar"): ReadableStream<Uint8Array> {
  const key = keyOf(gitDir, sha, packing);
  const a = archives.get(key) ?? startArchive(gitDir, sha, packing, key);
  let fd: number | null = null;
  let at = 0;
  let reading = false;
  let sink!: Sink;
  const shut = () => {
    a.waiters.delete(step);
    if (fd === null || reading) return;
    close(fd, () => {});
    fd = null;
  };
  function step(): void {
    if (reading || fd === null) return;
    if (!sink.open) return shut();
    if (at < a.written) {
      reading = true;
      const buf = Buffer.allocUnsafe(Math.min(READ_BYTES, a.written - at));
      read(fd, buf, 0, buf.length, at, (e, n) => {
        reading = false;
        if (e) {
          shut();
          return sink.error(e);
        }
        if (!sink.open) return shut();
        at += n;
        sink.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, n));
      });
      return;
    }
    if (a.failure) {
      shut();
      return sink.error(a.failure);
    }
    if (a.done) {
      shut();
      return sink.close();
    }
    a.waiters.add(step);
  }
  return quietStream({
    start(s) {
      sink = s;
      if (a.failure) return sink.error(a.failure);
      try {
        fd = openSync(/*turbopackIgnore: true*/ a.file, "r");
      } catch (e) {
        sink.error(e);
      }
    },
    pull() {
      step();
    },
    cancel() {
      shut();
    },
  });
}

/**
 * What a hub can't yet run in a cell, or null where it can. A Mac check's
 * services run in a held pod of their own (AFK-3650), so they share one
 * loopback as a check pod's do.
 */
export function notInCells(check: Check): string | null {
  const ports = new Map<number, string>();
  for (const s of check.services) {
    for (const p of s.ports) {
      const other = ports.get(p);
      if (other) return `${check.name}'s services ${other} and ${s.name} both listen on ${p}, and a check's pod gives its services one loopback`;
      ports.set(p, s.name);
    }
  }
  return null;
}

/**
 * Env values as a pod's spec must carry them to arrive as written: Kubernetes
 * reads `$$` in a value as an escaped `$` and expands `$(NAME)`, which no
 * Colima container did. So every `$` is doubled, and a terminal journey's
 * PS4 keeps the `$$` that tells its steps apart (AFK-3683).
 */
export function literalEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, String(v).replaceAll("$", "$$$$")]));
}

/** A check's services, as its pod runs them beside it. */
function podServices(check: Check): CheckArgs["services"] {
  return check.services.map((s) => ({
    name: s.name,
    image: s.image!,
    command: s.command,
    env: literalEnv(s.env),
    ports: s.ports,
    files: s.files,
    aliases: s.aliases,
    health: s.health,
    memoryBytes: s.memoryBytes,
    cpuMillis: s.cpuMillis,
  }));
}

/** What a landing's run starts from warm (AFK-13247), where it does. */
function warmArg(warm: CheckWarm | undefined): Pick<CheckArgs, "warm"> {
  return warm ? { warm } : {};
}

/** A Verify ask's own pod's mark (AFK-14079), where it is one. */
function evictsNoDo(yes: boolean | undefined): Pick<CheckArgs, "evictsNoDo"> {
  return yes ? { evictsNoDo: true } : {};
}

/** The task for one check's pod. `tree` and `repos` are tokens from {@link offerTree}. */
export function checkArgs(opts: {
  clientId: string;
  runId: string;
  file: ChecksFile;
  check: Check;
  env: Record<string, string>;
  tree: string;
  repos: { name: string; tree: string }[];
  gateway?: RunGateway;
  /** Whether its pod hands files back to land (AFK-2585). */
  handsBack?: boolean;
  /** The test report its pod hands back, passed or failed (AFK-3178): the check's declared path. */
  report?: string;
  /** A record run's kit, a token from {@link offerKit} (AFK-3519). */
  kit?: string;
  /** A record run's token for its recording's route back (`expectRecording`, AFK-3519). */
  record?: string;
  /** How a record run's files are composed in its pod (AFK-3519). */
  compose?: CheckArgs["compose"];
  /** What the cell keeps of its setup (AFK-4099). */
  keep?: CheckKeep;
  /** What it keeps for the checks that need it, and what its needs kept for it (AFK-4127). */
  outputs?: CheckOutputs;
  /** What a landing's run of it starts from warm (AFK-13247). */
  warm?: CheckWarm;
  /** The candidate's tree hash, which a hub that restarted joins the run by (AFK-4042). */
  candidate?: string;
  /** The paths its landing changes, a token from {@link offerChangedPaths} (AFK-3257). */
  changed?: string;
  /** A Verify ask's own pod, which waits for room beside the Do that asked (AFK-14079). */
  evictsNoDo?: boolean;
}): CheckArgs {
  const { file, check } = opts;
  return {
    clientId: opts.clientId,
    name: `afk-check-${opts.runId.slice(0, 8).toLowerCase()}`,
    image: check.image!,
    run: check.run!,
    // A check that declares `setup: false` runs none (AFK-4130).
    setup: file.setup.length > 0 && check.setup !== false ? ["set -e", ...file.setup].join("\n") : null,
    setupImage: file.image ?? check.image!,
    env: literalEnv(opts.env),
    memoryBytes: check.memoryBytes,
    cpuMillis: check.cpuMillis,
    setupMemoryBytes: file.memoryBytes,
    setupCpuMillis: file.cpuMillis,
    timeoutMs: check.timeoutMs,
    services: podServices(check),
    tree: opts.tree,
    repos: opts.repos,
    ...(opts.gateway ? { gateway: opts.gateway } : {}),
    ...(opts.handsBack ? { handsBack: true, packHandBack: true } : {}),
    ...(opts.report ? { report: opts.report } : {}),
    ...(opts.kit ? { kit: opts.kit } : {}),
    ...(opts.record ? { record: opts.record } : {}),
    ...(opts.compose ? { compose: opts.compose } : {}),
    ...(opts.keep && check.setup !== false ? { keep: opts.keep } : {}),
    ...(opts.outputs && (opts.outputs.keep.length > 0 || opts.outputs.needs.length > 0) ? { outputs: opts.outputs } : {}),
    ...warmArg(opts.warm),
    ...(opts.candidate ? { candidate: opts.candidate } : {}),
    ...(opts.changed ? { changed: opts.changed } : {}),
    ...(check.cellPool ? { cellPool: true } : {}),
    ...evictsNoDo(opts.evictsNoDo),
    ...(check.arch ? { arch: check.arch } : {}),
  };
}

/** What a held pod's container says once every service beside it has passed its health check (AFK-3650): the agent's own words, never a service's. */
export const HELD_MARK = "[afk] the check's services are up";
/** What a held pod's own container holds (AFK-3650): it only sleeps. */
export const HELD_MEMORY_BYTES = 64 * 1024 ** 2;

/**
 * The task for a Mac check's held pod (AFK-3650): its services as sidecars,
 * with the candidate's tree for their `files:`, and nothing of its own to
 * run. No setup runs and no repo is mounted, as on Colima, where a Mac
 * check's services start from the tree alone. The agent picks what holds
 * the pod open.
 */
export function holdArgs(opts: { clientId: string; runId: string; check: Check; tree: string; gateway?: RunGateway }): CheckArgs {
  const { check } = opts;
  return {
    clientId: opts.clientId,
    name: `afk-check-${opts.runId.slice(0, 8).toLowerCase()}`,
    image: "",
    run: "",
    setup: null,
    setupImage: "",
    env: {},
    // The held container's own, as the agent sizes it (`heldArgs`): the services carry their own.
    memoryBytes: HELD_MEMORY_BYTES,
    cpuMillis: 50,
    setupMemoryBytes: HELD_MEMORY_BYTES,
    setupCpuMillis: null,
    timeoutMs: check.timeoutMs,
    services: podServices(check),
    tree: opts.tree,
    repos: [],
    ...(opts.gateway ? { gateway: opts.gateway } : {}),
    hold: true,
    // Pinned to its built services' architecture (AFK-12328).
    ...(check.arch ? { arch: check.arch } : {}),
  };
}

/**
 * A check's result reaches the hub in one `/api/cells/agent/report` body,
 * which the hub reads within `MACHINE_BODY_MAX`, 16 MiB (AFK-8992), its
 * hand-back's files and its packed report both in base64 inside it. This is
 * what every other part of that body may take: each container's output
 * tail, at most 32,000 characters, the hand-back's paths and lists, and the
 * JSON around them. Each of the two payloads then has half of what is left.
 * Written as numbers, so a cell's copies pin to them by type; checks.test.ts
 * works each out again from `MACHINE_BODY_MAX`.
 */
export const CHECK_RESULT_RESERVE_BYTES = 2_097_152;
/** Half the room a check's result body leaves past its reserve (AFK-8992): what its hand-back's files or its packed report take in base64. */
export const CHECK_PAYLOAD_BYTES = 7_340_032;
/**
 * The most a check's hand-back may be as its pod posts it to the cell's
 * agent (AFK-8992): its files in base64, and the rest of the reserve for its
 * paths and lists.
 */
export const HAND_BACK_MAX_POSTED_BYTES = 9_437_184;
/**
 * The most a check's hand-back may be, in the bytes it carries its files in
 * (AFK-2585): it carries only stale files. Its payload, in base64 (AFK-8992):
 * three quarters of `CHECK_PAYLOAD_BYTES`. A pod the hub asks to pack
 * (`packHandBack`, AFK-12596) carries each file gzipped, so this bounds the
 * gzip, and `HAND_BACK_MAX_UNPACKED_BYTES` the files themselves. afk's own
 * `copies` check hands back the largest: its whole tree came to 3,964,060
 * bytes on 23 Nov 2026, and a change to one harness tool's words rewrote
 * 6,210,056 bytes of eval mocks on 1 Dec 2026, which gzip to about 1.2 MB.
 */
export const HAND_BACK_MAX_FILE_BYTES = 5_505_024;
/**
 * The most a packed hand-back's files may unpack to, all together
 * (AFK-12596): what the hub holds of them at once as it reads and writes
 * them. It takes `REPORT_MAX_BYTES`, the most the lander already unpacks of
 * a check's gzipped report, and the most the pod's `hand-back` container is
 * sized to read whole with its gzip (`HAND_BACK_MEMORY` in
 * cell-agent/templates.mts), so a small gzip that unpacks huge is refused,
 * not held.
 */
export const HAND_BACK_MAX_UNPACKED_BYTES = REPORT_MAX_BYTES;
/** The reason a check's step reads where its hand-back was refused for its size (AFK-12596): the change's own failure, never one lost to the line. */
export const HAND_BACK_TOO_LARGE = "HandBackTooLarge";
/**
 * A hand-back refused for its size, as a landing's failure says it
 * (AFK-12596): what to do names no product's command, since every product's
 * checks share the hand-back; the check's own output, above it, may.
 * `why` is the refusal, as the cell's agent or the hub's reader says it.
 */
export function handBackTooLargeWords(why: string): string {
  return `the check passed, but ${why}: commit what the check regenerates on the branch, so its landing hands nothing back`;
}

/** How one container of a check's pod ended, as an agent says it, or null. */
function stepRead(v: unknown): CheckStep | null {
  const o = objectOf(v);
  if (!o) return null;
  return {
    code: typeof o.code === "number" && Number.isInteger(o.code) ? o.code : null,
    reason: typeof o.reason === "string" ? o.reason.slice(0, 200) : null,
    output: typeof o.output === "string" ? o.output : "",
  };
}

type HandBackRefusal = { error: string; tooLarge?: true };

const UNPACKED_PAST: HandBackRefusal = { error: `the check handed back files that unpack to more than ${HAND_BACK_MAX_UNPACKED_BYTES / 1024 ** 2} MiB, which no cell returns`, tooLarge: true };

/** One packed file's own bytes (AFK-12596), unpacked no further than `room`, the room left of `HAND_BACK_MAX_UNPACKED_BYTES`, or why not. */
function unpackHandBackFile(gzip: string, room: number): Buffer | HandBackRefusal {
  let raw: Buffer;
  try {
    raw = gunzipSync(Buffer.from(gzip, "base64"), { maxOutputLength: Math.max(1, room) });
  } catch (err) {
    if ((err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") return UNPACKED_PAST;
    return { error: "the cell's agent sent a hand-back file it couldn't unpack" };
  }
  return raw.length > room ? UNPACKED_PAST : raw;
}

/** A hand-back file's path and what carries its bytes in base64: `content` plain, or `gzip` packed (AFK-12596); null where it isn't one. */
function carriedOf(f: unknown): { path: string; carried: string; plain: boolean } | null {
  const base64 = (x: unknown): x is string => typeof x === "string" && /^[A-Za-z0-9+/]*={0,2}$/.test(x);
  const e = objectOf(f);
  if (typeof e?.path !== "string") return null;
  if (base64(e.content)) return { path: e.path, carried: e.content, plain: true };
  return base64(e.gzip) ? { path: e.path, carried: e.gzip, plain: false } : null;
}

/** One file of a hand-back as the hub keeps it, its own bytes in base64, counted against both bounds in `tally`, or why it can't be. */
function handBackFileRead(f: unknown, tally: { bytes: number; unpacked: number }): CheckHandBack["files"][number] | HandBackRefusal {
  const e = carriedOf(f);
  if (!e) return { error: "the cell's agent sent a hand-back file it couldn't read" };
  const { path, carried } = e;
  tally.bytes += Math.floor((carried.length * 3) / 4);
  if (tally.bytes > HAND_BACK_MAX_FILE_BYTES) return { error: `the check handed back more than ${HAND_BACK_MAX_FILE_BYTES / 1024 ** 2} MiB, which no cell returns`, tooLarge: true };
  if (e.plain) return { path, content: carried };
  const raw = unpackHandBackFile(carried, HAND_BACK_MAX_UNPACKED_BYTES - tally.unpacked);
  if (!Buffer.isBuffer(raw)) return raw;
  tally.unpacked += raw.length;
  return { path, content: raw.toString("base64") };
}

/**
 * What a check's pod handed back, as its agent says it (AFK-2585), or why it
 * can't be read; `undefined` where it sent none, as an agent from before does,
 * so the check stayed one that only verifies. A packed hand-back (AFK-12596)
 * is unpacked here, each file within the room left of
 * `HAND_BACK_MAX_UNPACKED_BYTES`, so what the hub keeps is always the files'
 * own bytes. `tooLarge` marks a refusal for size: the change's to answer for.
 */
function handBackRead(v: unknown): CheckHandBack | HandBackRefusal | undefined {
  if (v == null) return undefined;
  const o = objectOf(v);
  const strings = (a: unknown): a is string[] => Array.isArray(a) && a.every((x) => typeof x === "string");
  if (!o || !Array.isArray(o.files) || !strings(o.removed) || !strings(o.odd)) return { error: "the cell's agent sent a hand-back that isn't one" };
  const files: CheckHandBack["files"] = [];
  const tally = { bytes: 0, unpacked: 0 };
  for (const f of o.files) {
    const file = handBackFileRead(f, tally);
    if ("error" in file) return file;
    files.push(file);
  }
  return { files, removed: o.removed, odd: o.odd };
}

/**
 * The most a report may be gzipped, as a cell hands it back
 * (`REPORT_PACKED_MAX_BYTES` in cell-agent/templates.mts, AFK-3178): its
 * payload, in base64 (AFK-8992). vitest's json gzips 7.3 to 1 (src/lib/cells'
 * report, 23 Nov 2026), so afk's whole suite packs to about 1 MB.
 */
export const REPORT_PACKED_MAX_BYTES = 5_505_024;

const REPORT_MISSING: readonly CheckReportMissing[] = ["none", "link", "other", "large", "packed", "lost"];

/** What a check's pod handed back of its report, as its agent says it (AFK-3178), or `undefined` where it sent nothing, as an agent from before does. */
function reportBackRead(v: unknown): CheckReportBack | { garbled: true } | undefined {
  if (v === undefined || v === null) return undefined;
  const o = objectOf(v);
  if (o && typeof o.missing === "string" && (REPORT_MISSING as string[]).includes(o.missing)) return { missing: o.missing as CheckReportMissing };
  // Its base64, no longer than the gzip a cell may send.
  if (o && typeof o.gzip === "string" && o.gzip.length <= Math.ceil(REPORT_PACKED_MAX_BYTES / 3) * 4 && /^[A-Za-z0-9+/]*={0,2}$/.test(o.gzip)) return { gzip: o.gzip };
  return { garbled: true };
}

/**
 * A check's report as the lander reads it, from what its cell handed back
 * (AFK-3178): the text, or why there is none, in the words
 * `readReport` says it, never quoting what the check wrote. The gzip is
 * unpacked no further than the lander reads, so a small gzip that unpacks
 * huge is refused, not held.
 */
export function reportFromCell(back: CheckAnswer["report"], declared: string): { text: string } | { missing: string } {
  if (back === undefined) return { missing: `the cell's agent is older than the afk-cell that hands a report back (AFK-3178), so its report at ${declared} wasn't read` };
  if ("garbled" in back) return { missing: `the cell's agent sent a report at ${declared} that isn't one, so it wasn't read` };
  if ("missing" in back) {
    const why: Record<CheckReportMissing, string> = {
      none: `the check wrote no report at ${declared}`,
      link: `the check left a link at ${declared}'s copy, not a file, so it wasn't read`,
      other: `the check left something other than a file at ${declared}'s copy, so it wasn't read`,
      large: `its report at ${declared} is past the ${REPORT_MAX_BYTES / 1024 ** 2} MiB the lander reads`,
      packed: `its report at ${declared} is past the ${REPORT_PACKED_MAX_BYTES / 1024 ** 2} MiB, gzipped, a cell hands back`,
      lost: `its report at ${declared} never reached the cell's agent`,
    };
    return { missing: why[back.missing] };
  }
  try {
    return { text: gunzipSync(Buffer.from(back.gzip, "base64"), { maxOutputLength: REPORT_MAX_BYTES }).toString("utf8") };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") return { missing: `its report at ${declared} is past the ${REPORT_MAX_BYTES / 1024 ** 2} MiB the lander reads` };
    return { missing: `the cell's agent sent a report at ${declared} that isn't gzip, so it wasn't read` };
  }
}

/** How a record run's files went back, as its agent says it (AFK-3519), or `undefined` where it sent nothing, as an agent from before does. */
function recordingBackRead(v: unknown): CheckRecordingBack | undefined {
  if (v === undefined || v === null) return undefined;
  const o = objectOf(v);
  if (o?.sent === true) return { sent: true };
  return { error: o && typeof o.error === "string" ? o.error.slice(0, 2_000) : "the cell's agent said how the recording went in a shape that isn't one" };
}

/** How a check's keep went, as its agent says it (AFK-4099), or `undefined` from an agent from before. */
function keepBackRead(v: unknown): CheckKeepBack | undefined {
  const o = objectOf(v);
  if (!o) return undefined;
  return { restored: o.restored === true, staged: o.staged === true, note: typeof o.note === "string" ? o.note.slice(0, 500) : null };
}

/** The most containers a check pod's times carry: more is no pod a cell makes. */
const TIMES_MAX_STEPS = 32;

/**
 * The most tree fetches a check's times keep (AFK-14220): a pod fetches its
 * tree, its kit, its changed paths and each repo it mounts, and its agent
 * reads no more than 16 of them, so past that the answer isn't an agent's.
 */
const TIMES_MAX_FETCHES = 16;

/** The cluster autoscaler's events a fallen-back check's times may name (AFK-5383). */
const SCALE_WORD_REASONS = new Set<ScaleWordReason>(["TriggeredScaleUp", "Nominated", "NotTriggerScaleUp", "FailedScaleUp"]);

/** The most of an autoscaler's or a scheduler's message a check's times keep (AFK-5383), as its agent cuts them. */
export const SCALE_WORD_MESSAGE_MAX = 500;

/** An instant as Kubernetes writes one, read whole, or null. */
const instant = (v: unknown): string | null => (typeof v === "string" && v.length <= 40 && Number.isFinite(Date.parse(v)) ? v : null);

/**
 * When a check's pod and its containers ran, as its agent says it
 * (AFK-4131), or `undefined` from an agent from before, or one whose times
 * don't read: a run with none counts its time before its command as
 * unknown, never zero.
 */
function timesRead(v: unknown): CheckTimes | undefined {
  const o = objectOf(v);
  const podAt = instant(o?.podAt);
  if (!o || !podAt || !Array.isArray(o.steps)) return undefined;
  const steps: CheckTimes["steps"] = [];
  for (const x of o.steps.slice(0, TIMES_MAX_STEPS)) {
    const e = objectOf(x);
    const startedAt = instant(e?.startedAt);
    if (!e || typeof e.name !== "string" || !startedAt) continue;
    steps.push({ name: e.name.slice(0, 63), startedAt, endedAt: instant(e.endedAt) });
  }
  // Where its pod ran, in a cell with a checks pool (AFK-4739) or on the environments' pool (AFK-12688); absent from any other.
  const pool = POOLS_RAN.has(o.pool as NonNullable<CheckTimes["pool"]>) ? (o.pool as NonNullable<CheckTimes["pool"]>) : undefined;
  const fellBackAt = instant(o.fellBackAt);
  const fellBackOn = o.fellBackOn === "word" || o.fellBackOn === "wait" ? o.fellBackOn : undefined;
  // Why it fell back (AFK-5383): the autoscaler's word, dropped whole where its reason or time doesn't read, and the scheduler's message, both cut again here.
  const word = objectOf(o.autoscaler);
  const wordAt = instant(word?.at);
  const autoscaler = word && SCALE_WORD_REASONS.has(word.reason as ScaleWordReason) && wordAt ? { reason: word.reason as ScaleWordReason, message: typeof word.message === "string" ? word.message.slice(0, SCALE_WORD_MESSAGE_MAX) : "", at: wordAt } : null;
  const unschedulable = typeof o.unschedulable === "string" ? o.unschedulable.slice(0, SCALE_WORD_MESSAGE_MAX) : null;
  // On a pool shared with sessions (AFK-5532), the fall-back is a remake in the landing class.
  const remadeIn = o.remadeIn === "landing" ? o.remadeIn : undefined;
  // Before its pod (AFK-5295): each absent where it doesn't read, as from an agent or hub from before.
  const askedAt = instant(o.askedAt);
  const takenAt = instant(o.takenAt);
  // Where it ran and what pressed on it (AFK-4595): each absent where it doesn't read, so unknown, as from an agent from before.
  const node = typeof o.node === "string" && KUBE_NAME.test(o.node) ? o.node : undefined;
  const runtime = o.runtime === null ? null : typeof o.runtime === "string" && KUBE_NAME.test(o.runtime) ? o.runtime : undefined;
  const pressure = pressureRead(o.pressure);
  const beside = besideRead(o.beside);
  return {
    podAt,
    steps,
    ...(askedAt ? { askedAt } : {}),
    ...(takenAt ? { takenAt } : {}),
    ...(pool ? { pool } : {}),
    ...(fellBackAt ? { fellBackAt } : {}),
    ...(fellBackAt && fellBackOn ? { fellBackOn } : {}),
    ...(fellBackAt && autoscaler ? { autoscaler } : {}),
    ...(fellBackAt && unschedulable !== null ? { unschedulable } : {}),
    ...(fellBackAt && remadeIn ? { remadeIn } : {}),
    ...(node ? { node } : {}),
    ...(runtime !== undefined ? { runtime } : {}),
    ...(pressure ? { pressure } : {}),
    ...(beside ? { beside } : {}),
    ...fetchesRead(o.fetches),
  };
}

/** What a fetch may be named (AFK-14220): the tree, the kit, the changed paths, or a repo the check mounts. */
const FETCH_OF = /^(tree|kit|changed|repos\/[A-Za-z0-9._-]{1,100})$/;

/** A pod's tree fetches as its agent says them (AFK-14220), each dropped where it doesn't read; none at all where none does. */
function fetchesRead(v: unknown): { fetches?: CheckFetch[] } {
  if (!Array.isArray(v)) return {};
  const fetches = v.slice(0, TIMES_MAX_FETCHES).map(fetchRead).filter((f) => f !== null);
  return fetches.length > 0 ? { fetches } : {};
}

/** One tree fetch as its agent says it (AFK-14220), or null where any of it doesn't read. */
function fetchRead(v: unknown): CheckFetch | null {
  const e = objectOf(v);
  const of = typeof e?.of === "string" && FETCH_OF.test(e.of) ? e.of : null;
  const read = { of, startedAt: instant(e?.startedAt), fetchedAt: instant(e?.fetchedAt), endedAt: instant(e?.endedAt), bytes: whole(e?.bytes) };
  return Object.values(read).every((x) => x !== null && x !== undefined) ? (read as CheckFetch) : null;
}

/** A node's or a RuntimeClass's name, as Kubernetes allows one: a DNS subdomain. */
const KUBE_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

/** A count or a microsecond delta: a whole number, never negative. */
const whole = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);

/** One resource's pressure over a run (AFK-4595), or undefined where it doesn't read: its `avg10` a percentage. */
function deltaRead(v: unknown): PressureDelta | undefined {
  const o = objectOf(v);
  const someUsec = whole(o?.someUsec);
  const avg10 = o?.avg10;
  if (someUsec === undefined || typeof avg10 !== "number" || !Number.isFinite(avg10) || avg10 < 0 || avg10 > 100) return undefined;
  return { someUsec, avg10 };
}

/** A set's resources that read (AFK-4595), or undefined where none does. */
function pressureSetRead(v: unknown): PressureSet | undefined {
  const o = objectOf(v);
  if (!o) return undefined;
  const set: PressureSet = {};
  for (const r of ["cpu", "memory", "io"] as const) {
    const d = deltaRead(o[r]);
    if (d) set[r] = d;
  }
  return Object.keys(set).length > 0 ? set : undefined;
}

/** The pressure over a check's command (AFK-4595), or undefined where none of it reads, or whose kernel it doesn't say. */
function pressureRead(v: unknown): CheckPressure | undefined {
  const o = objectOf(v);
  if (!o || (o.kernelOf !== "node" && o.kernelOf !== "sandbox")) return undefined;
  const kernel = pressureSetRead(o.kernel);
  const cgroup = pressureSetRead(o.cgroup);
  const throttledUsec = whole(o.throttledUsec);
  if (!kernel && !cgroup && throttledUsec === undefined) return undefined;
  return { kernelOf: o.kernelOf, ...(kernel ? { kernel } : {}), ...(cgroup ? { cgroup } : {}), ...(throttledUsec !== undefined ? { throttledUsec } : {}) };
}

/** What else of its client's its node held (AFK-4595), at its start and end, each dropped where its counts don't read. */
function besideRead(v: unknown): CheckTimes["beside"] | undefined {
  const o = objectOf(v);
  if (!o) return undefined;
  const at = (x: unknown): CheckBeside | undefined => {
    const e = objectOf(x);
    const checks = whole(e?.checks);
    const sessions = whole(e?.sessions);
    return checks !== undefined && sessions !== undefined ? { checks, sessions } : undefined;
  };
  const start = at(o.start);
  const end = at(o.end);
  return start || end ? { ...(start ? { start } : {}), ...(end ? { end } : {}) } : undefined;
}

/**
 * A check run's time before its command (AFK-4131): from its pod's creation
 * to its `check` container's start, so its scheduling, pulls, tree and
 * setup. Null where it is unknown: no times, or the check never started.
 */
export function beforeCommandMs(times: CheckTimes | null | undefined): number | null {
  const check = times?.steps.find((s) => s.name === "check");
  if (!times || !check) return null;
  const ms = Date.parse(check.startedAt) - Date.parse(times.podAt);
  return Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : null;
}

/** How what a check keeps went, as its agent says it (AFK-4127), or `undefined` from an agent from before. */
function outputsBackRead(v: unknown): CheckOutputsBack | undefined {
  const o = objectOf(v);
  if (!o) return undefined;
  return { sent: o.sent === true, note: typeof o.note === "string" ? o.note.slice(0, 2_000) : null, ...(o.staged === true ? { staged: true } : {}) };
}

/** The commit a reused check's copy came from (AFK-4128), read whole, or `undefined` where it wasn't reused. */
function reusedRead(v: unknown): { from: string } | undefined {
  const o = objectOf(v);
  return o && typeof o.from === "string" && /^[0-9a-f]{7,64}$/.test(o.from) ? { from: o.from } : undefined;
}

const ADOPTED_HOW = new Set<CheckAdopted["how"]>(["joined", "kept", "unstarted", "lost"]);

/** How an adopt went (AFK-4042): a known way and a check pod's name, else nothing, which the hub reads as lost. */
function adoptedRead(v: unknown): CheckAdopted | undefined {
  if (!v || typeof v !== "object") return undefined;
  const { how, pod, why } = v as Record<string, unknown>;
  if (typeof how !== "string" || !ADOPTED_HOW.has(how as CheckAdopted["how"]) || typeof pod !== "string" || !/^afk-check-[a-z0-9-]{1,40}$/.test(pod)) return undefined;
  return { how: how as CheckAdopted["how"], pod, ...(typeof why === "string" ? { why: why.slice(0, 500) } : {}) };
}

/** The pools a check's times may say it ran on. */
const POOLS_RAN = new Set<NonNullable<CheckTimes["pool"]>>(["checks", "cell", "environments"]);

const POD_END_REASONS = new Set<PodEndReason>(["evicted", "oom_killed", "preempted", "node_lost", "deleted"]);

/** How the line ended a check's pod (AFK-4200): a known reason, and for a kill, the container and its limit; else nothing. */
function podEndRead(v: unknown): CheckPodEnd | undefined {
  const o = objectOf(v);
  if (!o || typeof o.reason !== "string" || !POD_END_REASONS.has(o.reason as PodEndReason)) return undefined;
  const container = typeof o.container === "string" && /^[a-z0-9-]{1,63}$/.test(o.container) ? o.container : undefined;
  const limitBytes = typeof o.limitBytes === "number" && Number.isFinite(o.limitBytes) && o.limitBytes > 0 ? o.limitBytes : null;
  return { reason: o.reason as PodEndReason, ...(container ? { container, limitBytes } : {}) };
}

/** A check pod's clamp (AFK-10860, AFK-13231): each pair of sizes, memory's and CPU's, kept where both are positive and the asked below the declared; nothing where neither is. */
function clampedRead(v: unknown): CheckClamp | undefined {
  const o = objectOf(v);
  if (!o) return undefined;
  const memory = clampPairRead(o, "declaredBytes", "askedBytes");
  const cpu = clampPairRead(o, "declaredMillis", "askedMillis");
  return memory || cpu ? { ...memory, ...cpu } : undefined;
}

/** One pair of a clamp's sizes, both positive and the asked below the declared, else null. */
function clampPairRead<D extends keyof CheckClamp, A extends keyof CheckClamp>(o: Record<string, unknown>, declared: D, asked: A): Pick<CheckClamp, D | A> | null {
  const d = o[declared];
  const a = o[asked];
  const ok = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
  return ok(d) && ok(a) && a < d ? ({ [declared]: d, [asked]: a } as Pick<CheckClamp, D | A>) : null;
}

/** A check task's answer, read through a table of every key it declares (AFK-2014). */
const CHECK_RESULT = {
  setup: stepRead,
  check: stepRead,
  error: (v) => (typeof v === "string" ? v : null),
  handBack: handBackRead,
  report: reportBackRead,
  recording: recordingBackRead,
  setupMs: (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined),
  keep: keepBackRead,
  times: timesRead,
  outputs: outputsBackRead,
  adopted: adoptedRead,
  reused: reusedRead,
  podEnd: podEndRead,
  clamped: clampedRead,
} satisfies Fields<CheckResult>;

/** A check task's answer as the hub reads it. */
export type CheckAnswer = Read<typeof CHECK_RESULT>;

export function checkResultOf(v: unknown): CheckAnswer {
  return readFields(CHECK_RESULT, v);
}

export type CellOutcomeState = "passed" | "failed" | "timed_out" | "error";

/** A check's own `timeout:` in whole seconds, as `timeout` takes it: at least one. */
const ownSeconds = (timeoutMs: number) => Math.max(1, Math.round(timeoutMs / 1000));

/** The line a check ended at its own `timeout:` says (AFK-12211), naming that bound. */
export const ownTimeoutLine = (timeoutMs: number) => `[afk] timed out after ${ownSeconds(timeoutMs)}s, its own timeout:`;

/** What a lone check prints first where its image has no `timeout`, so only its pod's deadline bounds it (AFK-12211). */
export const NO_TIMEOUT_LINE = "[afk] the check's image has no timeout command, so only its pod's deadline bounds it";

/**
 * The seconds past its start at which the cell ends a check's pod (its
 * `activeDeadlineSeconds`): setup and the check, each up to the check's
 * timeout, and ten minutes for their pulls. The cell's agent sets it
 * (`checkPod` in cell-agent/templates.mts), and a cell-agent case holds the
 * two to one figure; the hub only names it.
 */
export function podDeadlineS(args: Pick<CheckArgs, "setup" | "timeoutMs">): number {
  return Math.ceil(((args.setup ? 2 : 1) * args.timeoutMs) / 1000) + 600;
}

const deadlineLine = (args: Pick<CheckArgs, "setup" | "timeoutMs">, inSetup = false) =>
  `[afk] timed out${inSetup ? " in setup" : ""} at its pod's deadline, ${podDeadlineS(args)}s after it started: the check's ${ownSeconds(args.timeoutMs)}s timeout${args.setup ? ", once for setup and once for the check," : ""} and 600s for its pulls`;

/**
 * A lone check's command in a cell (AFK-12211), held to its own `timeout:`
 * as a pod's member is (`podScript`) and a carried check is
 * (`carryScript`): under `timeout` where the image has it, KILLed
 * `killGraceS` after its TERM ({@link CARRY_KILL_GRACE_S} in a cell). Where `timeout` ended it at the
 * bound, it prints {@link ownTimeoutLine} last and exits 124, whatever the
 * TERM or the KILL left, so a 137 there never reads as a memory kill. That
 * reads 143 too: busybox's `timeout`, alpine's, keeps the program in its own
 * process and TERMs it from a watcher, so the program's 143 is its exit
 * rather than coreutils' 124. Nothing
 * reads its output through a pipe, so a `timeout` that kills only its child
 * still ends the container at the bound.
 */
export function ownBoundRun(run: string, timeoutMs: number, killGraceS = CARRY_KILL_GRACE_S): string {
  const secs = ownSeconds(timeoutMs);
  return [
    `if command -v timeout >/dev/null 2>&1; then`,
    `  ${BOUND_CLOCK_SH}; timeout -k ${killGraceS} ${secs} sh -c ${shWord(run)}; c=$?`,
    `  if { [ "$c" = 124 ] || [ "$c" = 137 ] || [ "$c" = 143 ]; } && ${pastBoundSh(secs)}; then echo ${shWord(ownTimeoutLine(timeoutMs))}; exit 124; fi`,
    `  exit $c`,
    `fi`,
    `echo ${shWord(NO_TIMEOUT_LINE)}`,
    `exec sh -c ${shWord(run)}`,
  ].join("\n");
}

/**
 * The command a check's pod runs in a cell: a lone check's held to its own
 * bound (AFK-12211). A pod of several (`pod:`) holds each member to its own
 * already, a carried check's command does (AFK-10240), and a record run's
 * is its own, so each keeps the command it has.
 */
export function cellRunOf(run: string, check: Pick<Check, "pod" | "timeoutMs">, o: { carried: boolean; record: boolean }): string {
  return check.pod || o.carried || o.record ? run : ownBoundRun(run, check.timeoutMs);
}

/** Whether a check's step ended at its own `timeout:`, by the line {@link ownBoundRun} prints last and its exit: never a bare 124. */
function ownTimedOut(step: CheckStep, timeoutMs: number): boolean {
  return step.code === 124 && step.output.split("\n").includes(ownTimeoutLine(timeoutMs));
}

/** How a step ended, as a check's state. */
function stateOf(step: CheckStep): CellOutcomeState {
  if (step.reason === "DeadlineExceeded") return "timed_out";
  // Passed, but handed back more than a cell returns (AFK-12596): the change's failure, not the line's.
  if (step.reason === HAND_BACK_TOO_LARGE) return "failed";
  if (step.code === 0) return "passed";
  return step.code === null ? "error" : "failed";
}


/**
 * Where a step was killed at its memory limit (AFK-2586), the words of that
 * kill, naming the limit: OOMKilled, or a bare 137 that wasn't its pod's
 * deadline. Null where it wasn't killed so.
 */
function killedAtLimit(step: CheckStep, memoryBytes: number, error: string | null): string | null {
  // A pod past its deadline has its containers killed too, with the same 137 (AFK-4890).
  return killedWords({ reason: step.reason ?? undefined, exitCode: step.code ?? undefined, limitBytes: memoryBytes }, !!error && /deadline/i.test(error));
}

function killedNote(step: CheckStep, memoryBytes: number, error: string | null): string {
  if (step.reason !== "OOMKilled" && step.code !== 137) return "";
  if (!killedAtLimit(step, memoryBytes, error)) return "\n[afk] killed (exit 137) at its pod's deadline";
  return `\n[afk] killed (${step.reason === "OOMKilled" ? "OOMKilled" : "exit 137"}): it may have outgrown its memory limit of ${sized(memoryBytes)}`;
}

/**
 * A check pod's answer as the check's outcome. Setup ran first in the same
 * pod, so a setup that failed is the check's failure, with setup's output;
 * `setupFailed` says so, for the lander's one rerun of a setup that failed
 * on the network.
 */
/**
 * How long setup took, and what became of its keep (AFK-4099): one line,
 * so a check's output says what its pod's setup cost. Null from an agent
 * from before, which says neither.
 */
export function setupTook(result: Pick<CheckResult, "setupMs" | "keep">): string | null {
  if (typeof result.setupMs !== "number" && !result.keep) return null;
  const ran = typeof result.setupMs === "number" ? `setup took ${(result.setupMs / 1000).toFixed(1)}s` : "setup ran";
  const k = result.keep;
  const how = !k ? "" : k.restored ? ", from the kept copy" : k.staged ? "; what it made is kept once this landing lands" : k.note ? `, with nothing kept: ${k.note}` : "";
  return `[afk] ${ran}${how}`;
}

type CellOutcome = { state: CellOutcomeState; output: string; code: number | null; setupFailed: boolean; killed?: string };
type OutcomeArgs = Pick<CheckArgs, "memoryBytes" | "setupMemoryBytes" | "timeoutMs" | "setup">;

export function cellOutcome(result: Pick<CheckResult, "setup" | "check" | "error" | "setupMs" | "keep">, args: OutcomeArgs): CellOutcome {
  const parts: string[] = [];
  if (result.setup) parts.push(`[afk] setup:\n${result.setup.output}${killedNote(result.setup, args.setupMemoryBytes, result.error)}`);
  const took = setupTook(result);
  if (took) parts.push(took);
  if (result.setup && stateOf(result.setup) !== "passed") return setupEnded(result.setup, result.error, args, parts);
  if (!result.check) return endedBeforeCheck(result.error, args, parts);
  return checkEnded(result.check, result, args, parts);
}

/** A setup that didn't pass, as the check's failure, with its words after `parts`. */
function setupEnded(setup: CheckStep, error: string | null, args: OutcomeArgs, parts: string[]): CellOutcome {
  const state = stateOf(setup);
  if (state === "timed_out") parts.push(deadlineLine(args, true));
  if (error) parts.push(`[afk] ${error}`);
  const killed = killedAtLimit(setup, args.setupMemoryBytes, error);
  return { state, output: parts.join("\n"), code: setup.code, setupFailed: true, ...(killed ? { killed } : {}) };
}

/** A pod that ended before its check ran. */
function endedBeforeCheck(error: string | null, args: OutcomeArgs, parts: string[]): CellOutcome {
  parts.push(`[afk] ${error ?? "the check's pod ended before the check ran"}`);
  // Only the pod's own deadline times it out: a pull's gRPC DeadlineExceeded is its registry's (AFK-6315).
  const late = !!error?.includes("pod passed its deadline");
  if (late) parts.push(deadlineLine(args));
  return { state: late ? "timed_out" : "error", output: parts.join("\n"), code: null, setupFailed: false };
}

/** The check's own step, ended at its own `timeout:`, its pod's deadline, or by itself. */
function checkEnded(check: CheckStep, result: Pick<CheckResult, "setup" | "error">, args: OutcomeArgs, parts: string[]): CellOutcome {
  const error = result.error;
  // Its own `timeout:` ended it (AFK-12211): its command's last line already says so.
  const own = ownTimedOut(check, args.timeoutMs);
  const state = own ? "timed_out" : stateOf(check);
  parts.push(`${result.setup ? "[afk] check:\n" : ""}${check.output}${killedNote(check, args.memoryBytes, error)}`);
  if (state === "timed_out" && !own) parts.push(deadlineLine(args));
  if (error && state !== "passed") parts.push(`[afk] ${error}`);
  const killed = killedAtLimit(check, args.memoryBytes, error);
  return { state, output: parts.join("\n"), code: check.code, setupFailed: false, ...(killed ? { killed } : {}) };
}
