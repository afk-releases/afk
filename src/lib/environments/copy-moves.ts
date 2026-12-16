import { spawn } from "node:child_process";
import { createHash, generateKeyPair, randomBytes } from "node:crypto";
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { getSetting, setSettingQuietly } from "../store/bound/settings";
import { listProducts, todosByRefs } from "../store/bound/products";
import type { Product } from "../domain/products";
import { type Kube, pack, PACK_BYTES } from "../delivery/delivery-job";
import { kubeAs, run, tool } from "../delivery/exec";
import { COPY_INSTALL_LABEL, COPY_TOOLS_IMAGE, copyMoveJob, logLines, sealKey, unseal } from "../delivery/throwaway-job";
import { groupOf } from "../afk-tools/throwaway";
import { bareRepoPath } from "../git-remote";
import { kvDelete, kvRead, kvWrite, openBaoConfig, serverLogin } from "../openbao";
import { afkHome } from "../repo-path";
import { newSigningPair } from "../move-archive";
import { log } from "../log";
import type { ClockSpec } from "../clock";
import type { CopyHolder } from "./copies";
import { asCopy, buildOnce, commitFor, copyNameFor, credentialOf, fullCopies, fullCopyDeps, installEnv, keepRecovery, runOnCopy, sealArg, type SandboxReach, treeArchives, withoutSealed } from "./full-copies";
import type { FullCopy } from "./full-copy-lines";
import { claimCopyMap } from "./copy-maps";
import { MOVE_RUNS, SPOILS, type CopyRun, type MoveRun, type Spoil } from "./move-runs";

/**
 * An installation's move between two full copies one Do holds (AFK-10068):
 * P13's `deploy/hub/export.sh` and `import.sh`, which need a copy's admin,
 * its Secrets and its OpenBao's recovery keys, none of which a holder ever
 * gets (the Security standard's *Full copies*). So afk runs them, in four
 * runs, each a Job in the sandbox runner's namespace shaped as the copy's
 * install is, with that one copy's admin credential, from the copy's commit:
 *
 * - **keys** makes the archive key on afk's side, has move.py make the
 *   copy's signing key in its OpenBao with the copy's recovery keys, and sets
 *   both public halves on the copy's hub, which renders its export;
 * - **export** runs export.sh, and leaves the archive in a hold pod in the
 *   copy, which afk's own code reads out, opaque, into a mode-600 file;
 * - **import** puts that archive into a hold pod in another copy of the same
 *   holder, whether or not the copy it came from still runs (AFK-10307),
 *   then runs import.sh there with the archive key, the signing key's public
 *   half and the copy's recovery keys, and cells.py with the source's, kept
 *   at export; a `spoil` makes the archive tampered, or names another hub's
 *   signing key, so the holder sees it refused;
 * - **nightly** forces the copy's CronJob afk-export `times` times onto a
 *   directory on its hub's node, and reads how many archives it kept;
 * - **rejoin** joins the copy's cell to its hub again once an import has
 *   made that hub the exported one's, which knows only the exported copy's
 *   cell (AFK-10931): deploy/copy/install.sh's cell phase, a first install's
 *   join with a fresh token, so the copy's cell agent is let in.
 *
 * Each run's hold and work pods in the copy go in a namespace of that run's
 * own ({@link MoveRecord}'s `ns`), which the run deletes as it ends and the
 * next deletes as it starts, so a run started straight after another never
 * meets the last one's pods while their namespace terminates (AFK-10931).
 *
 * Between the runs, afk's server alone keeps the archive (in a file under
 * its home, mode 600, at most {@link MOVE_ARCHIVE_CAP}), the archive key,
 * the signing key's public half and, from the export on, the exported copy's
 * recovery keys (in OpenBao, `afk/copy-moves/<ref>`), and each live copy's
 * recovery keys (beside its admin credential). So an export, the copy's end
 * and an import into a fresh copy follow one another, as an Admin's move
 * does, with one copy up at a time. None reaches a session's pod or a log:
 * what crosses a log is sealed to a key of that run alone, and taken out of
 * what the holder reads. afk never unpacks the archive. All of it goes when
 * the holder's todo closes, and in any case {@link MOVE_KEPT_MS} after the
 * first export, however often it exports again ({@link sweepCopyMoves}).
 *
 * Refused: a run on a copy the caller doesn't hold, and an import of an
 * archive another holder's copy made, or into the copy it came from.
 *
 * One more run shares the record, the one-at-a-time rule and the restart's
 * handling (AFK-13415): **deliver**, a second commit delivered into a ready
 * copy, as afk's deliveries change a hub and a cell. The cell builds the
 * commit's images, afk copies them into the copy's hub Zot, and a Job of
 * the same shape runs that commit's deploy/copy/install.sh in its deliver
 * phase from that commit's tree and sources: cluster-base, then the hub,
 * each diffed, applied and checked; then a wait for the cell agent's own
 * upgrade to the chart the new hub names; then the cell's fence, as a
 * fence delivery runs it. afk then puts back the metadata block and reads
 * the copy's health, as after an install. The copy keeps its own commit,
 * so asking for it again keeps it.
 */

export { MOVE_RUNS, SPOILS, type CopyRun, type MoveRun, type Spoil };

/** The largest archive afk keeps for a move: a fixture board's is megabytes. */
export const MOVE_ARCHIVE_CAP = 2 * 1024 ** 3;

/** How long afk keeps a move's archive and keys after its first export (or its keys, where nothing was exported), though the holder's todo stays open. */
export const MOVE_KEPT_MS = 7 * 24 * 3_600_000;

/** The most exports a `nightly` run forces. */
export const NIGHTLY_MOST = 10;

/** Where a nightly export writes on the copy's hub's node, as the local sample's Mac folder stands in. */
export const NIGHTLY_DIR = "/var/lib/afk-export";

/** A run on a copy, as the setting `copy_move_runs` keeps it by the copy's group. */
export interface MoveRecord {
  group: string;
  product: string;
  ref: string;
  holder: CopyHolder;
  run: CopyRun;
  spoil?: Spoil;
  times?: number;
  /** A deliver run's commit, which the copy takes (AFK-13415). */
  commit?: string;
  state: "running" | "succeeded" | "failed";
  startedAt: string;
  /** The run's own namespace in the copy, for its hold and work pods (AFK-10931); absent on a record from before. */
  ns?: string;
  endedAt?: string;
  /** The run's log's tail, with nothing sealed in it. */
  output: string;
}

/** What afk keeps for a holder's move, by its todo, in the setting `copy_moves_held`: nothing secret. */
export interface MoveHeld {
  product: string;
  ref: string;
  holder: CopyHolder;
  /** The copy the keys were made on, which the archive comes from: its group, and the time it was asked for, which tells it from a later copy of the same name. */
  from: string;
  fromAt?: string;
  keysAt: string;
  /** The archive afk holds: `at` is the move's first export, kept when it exports again, since the week afk keeps it counts from there (AFK-10437). */
  exported?: { at: string; bytes: number; sha256: string };
}

/** The move's keys, in OpenBao: one base64 line each. */
interface MoveKeys {
  archiveKey: string;
  archivePub: string;
  signingPub?: string;
  /** The exported copy's OpenBao recovery keys, one a line, kept at export for an import after that copy has ended (AFK-10307). */
  recoveryFrom?: string;
}

const RUNS = "copy_move_runs";
const HELD = "copy_moves_held";

async function readSetting<T>(key: string): Promise<Record<string, T>> {
  try {
    return JSON.parse((await getSetting(key)) ?? "{}") as Record<string, T>;
  } catch {
    return {};
  }
}

const g = globalThis as unknown as { __afkCopyMoves?: Promise<unknown>; __afkMoveKeeps?: Promise<unknown>; __afkMovesHere?: Set<string> };

/** Each read-modify-write of either setting as one step, as full copies' are. */
function serially<T>(fn: () => Promise<T>): Promise<T> {
  const next = (g.__afkCopyMoves ?? Promise.resolve()).then(fn, fn);
  g.__afkCopyMoves = next.catch(() => {});
  return next;
}

/**
 * What a move keeps, written or deleted as one step: the keys and export
 * runs' writes of the keys and the held row, and the sweep's deletion of a
 * move, so a run never writes back keys the sweep has just deleted
 * (AFK-10436). Its own chain, since each step calls {@link change}.
 */
function keeping<T>(fn: () => Promise<T>): Promise<T> {
  const next = (g.__afkMoveKeeps ?? Promise.resolve()).then(fn, fn);
  g.__afkMoveKeeps = next.catch(() => {});
  return next;
}

async function change<T>(key: string, id: string, fn: (was: T | undefined) => T | null): Promise<void> {
  await serially(async () => {
    const all = await readSetting<T>(key);
    const now = fn(all[id]);
    if (now) all[id] = now;
    else delete all[id];
    await setSettingQuietly(key, JSON.stringify(all));
  });
}

/**
 * The copies whose step this lifetime runs, by group, on globalThis since the
 * tool and the clock load this module in different bundles: a `running`
 * record whose copy isn't here was cut off by a restart (AFK-10304).
 */
export const movesHere = () => (g.__afkMovesHere ??= new Set<string>());

const heldId = (ref: string) => ref.toLowerCase();
/** Whether `c` is the copy a move's keys were made on, and not a later copy of the same name. */
const isFrom = (h: MoveHeld, c: FullCopy) => c.group === h.from && (!h.fromAt || c.requestedAt === h.fromAt);
const keysPath = (ref: string) => `copy-moves/${heldId(ref)}`;

/** Where the archive of a holder's move is kept: under afk's home, mode 600 in a directory of mode 700. */
export const archiveFileOf = (ref: string, home = afkHome()) => path.join(/*turbopackIgnore: true*/ home, "copy-moves", `${heldId(ref)}.afkmove`);

/** The world a move runs in; tests stand parts of it in. */
export const moveDeps = {
  copies: fullCopies,
  sandboxOf: (p: Product) => fullCopyDeps.sandboxOf(p),
  credentialOf,
  keepRecovery,
  packTree,
  runOnCopy,
  fetchArchive,
  putArchive,
  keys: {
    read: async (ref: string): Promise<MoveKeys | null> => {
      const config = openBaoConfig();
      if (!config) throw new Error("this afk is not on OpenBao, so it has nowhere to keep a move's keys");
      return (await kvRead(await serverLogin(config), "afk", keysPath(ref), config)) as MoveKeys | null;
    },
    write: async (ref: string, k: MoveKeys): Promise<void> => {
      const config = openBaoConfig();
      if (!config) throw new Error("this afk is not on OpenBao, so it has nowhere to keep a move's keys");
      await kvWrite(await serverLogin(config), "afk", keysPath(ref), { ...k }, config);
    },
    remove: async (ref: string): Promise<void> => {
      const config = openBaoConfig();
      if (config) await kvDelete(await serverLogin(config), "afk", keysPath(ref), config);
    },
  },
  home: () => afkHome(),
  /** Whether the holder's todo is still open: what a move keeps goes at its close. */
  todoOpen: async (ref: string): Promise<boolean> => (await todosByRefs([ref])).get(ref.toUpperCase())?.state === "open",
  pollMs: 5_000,
  productOf: async (id: string): Promise<Product | undefined> => (await listProducts()).find((p) => p.id === id),
  activeMoveJobs,
  /** What a deliver run takes from a copy's making (AFK-13415): through fullCopyDeps, so a test standing either in stands in both. */
  buildOnce: (p: Product, sha: string) => buildOnce(p, sha),
  copyImages: (...a: Parameters<typeof fullCopyDeps.copyImages>) => fullCopyDeps.copyImages(...a),
  packInstall: (...a: Parameters<typeof fullCopyDeps.packInstall>) => fullCopyDeps.packInstall(...a),
  guard: (...a: Parameters<typeof fullCopyDeps.guard>) => fullCopyDeps.guard(...a),
  ready: (copy: FullCopy) => fullCopyDeps.ready(copy),
};

/** A run as its holder reads it. */
export interface MoveReport {
  copy: string;
  run: CopyRun;
  spoil?: Spoil;
  commit?: string;
  state: MoveRecord["state"];
  output: string;
  next: string;
}

function reportOf(r: MoveRecord): MoveReport {
  const cutOff = r.state === "running" && !movesHere().has(r.group);
  const refused = r.spoil && r.state === "failed" && /refused/i.test(r.output);
  return {
    copy: r.group,
    run: r.run,
    ...(r.spoil ? { spoil: r.spoil } : {}),
    // Absent but on a delivery: JSON leaves out a key that holds nothing.
    commit: r.commit,
    state: r.state,
    output: r.output.split("\n").slice(-30).join("\n"),
    next:
      r.state === "running"
        ? cutOff
          ? CUT_OFF_RUNNING
          : "still running: call again with the same move to read it."
        : refused
          ? `refused, as a ${r.spoil} archive should be: the output says what import.sh refused, and nothing was written.`
          : r.state === "succeeded"
            ? NEXT[r.run]
            : "failed: the output says why. Call again with again: true to run it again.",
  };
}

/** What a step a restart cut off says while its Job still runs, and once it has ended (AFK-10304). */
export const CUT_OFF_RUNNING = "the hub restarted during this step, and its Job still runs: afk fails the step once that Job ends, and then you call again with again: true.";
export const CUT_OFF = "the hub restarted during this step, so afk lost its own part of it: call again with again: true to run it again.";

const NEXT: Record<CopyRun, string> = {
  keys: 'the move\'s keys are made and the hub\'s export is set: next, move: "export" on this copy.',
  export: 'afk holds the archive: next, move: "import" into another copy of yours (second: true, or without it), this one still running or ended and made again.',
  import: "imported: the copy's board is the exported one's. Drive it with your kubeconfig and board sign-in.",
  nightly: "the output names the archives the nightly export kept.",
  rejoin: "the copy's cell is joined to its hub again: Settings › Cells on the copy's board shows it Connected. The exported copy's cell is still there, holding the clients: put each client in this cell there before a Do runs.",
  deliver: "delivered: the output shows each part's change set, its check, and the cell agent's chart before and after its own upgrade. Drive the copy with your kubeconfig and board sign-in; deliver another commit, or this one again with again: true.",
};

/** A holder's run on one of its copies: started, or read where it is the run that copy last had. */
export async function startMove(product: Product, o: { holder: CopyHolder; ref: string; second: boolean; run: CopyRun; spoil?: Spoil; times?: number; commit?: string; again?: boolean }): Promise<MoveReport> {
  const sandbox = await moveDeps.sandboxOf(product);
  const group = groupOf(sandbox.config, o.ref, copyNameFor(false, o.second));
  const copies = await moveDeps.copies();
  const copy = copies.find((c) => c.group === group);
  if (!copy || copy.holder !== o.holder) throw new Error(`you hold no full copy ${group}: afk runs a move only on a copy its caller holds`);
  refuseAsked(copy, o);
  const was = (await readSetting<MoveRecord>(RUNS))[group];
  if (was?.state === "running" && !movesHere().has(group)) await settleCutOff(sandbox, was);
  // The read, the choice and the claim in one step: two calls at once start one run.
  const claimed = await serially(async () => {
    const runs = await readSetting<MoveRecord>(RUNS);
    const last = runs[group];
    if (last?.state === "running") {
      if (last.run !== o.run) throw new Error(`${group} is running its ${last.run} run: one run at a time on a copy`);
      return { report: reportOf(last) };
    }
    if (last && !o.again && askOf(last) === askOf(o)) return { report: reportOf(last) };
    if (copy.state !== "ready") throw new Error(`${group} is ${copy.state}, not ready: a move runs on a ready copy`);
    const held = (await readSetting<MoveHeld>(HELD))[heldId(o.ref)];
    await planRun(copy, held, copies, o);
    const startedAt = new Date().toISOString();
    const record: MoveRecord = { group, product: product.id, ref: o.ref, holder: o.holder, run: o.run, ...(o.spoil ? { spoil: o.spoil } : {}), ...(o.times ? { times: o.times } : {}), ...(o.commit ? { commit: o.commit } : {}), state: "running", startedAt, ns: moveNamespace(startedAt), output: "" };
    movesHere().add(group);
    await setSettingQuietly(RUNS, JSON.stringify({ ...runs, [group]: record }));
    return { report: reportOf(record), record };
  });
  if (claimed.record) void runMove(product, sandbox, copy, claimed.record).catch((e) => log.warn("copy-moves", `${group}: ${(e as Error).message}`));
  return claimed.report;
}

/** What a run's own words refuse, before anything is read: a spoil off an import, a nightly run's bound, a rejoin or a delivery on a kind copy, a delivery with no commit. */
function refuseAsked(copy: FullCopy, o: { run: CopyRun; spoil?: Spoil; times?: number; commit?: string }): void {
  if (o.spoil && o.run !== "import") throw new Error("only an import takes a spoil");
  if (o.run === "nightly" && !(Number.isInteger(o.times) && o.times! >= 1 && o.times! <= NIGHTLY_MOST)) throw new Error(`a nightly run takes times, 1 to ${NIGHTLY_MOST}`);
  if (o.run === "rejoin" && copy.kind) throw new Error("a kind copy's sample joins its own cell: afk runs no rejoin on one");
  refuseDelivery(copy, o);
}

/** A delivery into a copy (AFK-13415): of a commit, into a full copy, never a kind copy, whose sample is no install afk delivers to; and a commit given no other run. */
function refuseDelivery(copy: FullCopy, o: { run: CopyRun; commit?: string }): void {
  if (o.run !== "deliver") {
    if (o.commit) throw new Error("only a delivery takes a commit");
    return;
  }
  if (copy.kind) throw new Error("a kind copy holds the local sample, which takes no delivery: afk delivers only into a full copy");
  if (!o.commit) throw new Error("a delivery names the commit it delivers");
}

/** The run a full copy call asks afk for: a move's step, or a delivery into the copy (AFK-13415), never both. */
export function runAsked(o: { move?: CopyRun; deliver?: string }): CopyRun | undefined {
  if (o.move && o.deliver) throw new Error("a call runs a move's step or a delivery, not both");
  return o.deliver ? "deliver" : o.move;
}

/** A delivery's commit, held to the reach a copy's own commit is (AFK-13415): main or the holder's todo's own branches. */
export async function deliveredCommit(product: Product, deliver: string | undefined, ref: string): Promise<string | undefined> {
  return deliver ? (await commitFor(product, deliver, ref)).sha : undefined;
}

/** What a holder asked of a run, to read whether a call asks the run a copy last had again: its step, spoil, commit and holder. */
const askOf = (r: Pick<MoveRecord, "run" | "spoil" | "commit" | "holder">) => [r.run, r.spoil ?? "", r.commit ?? "", r.holder].join(" ");

/** A run's own namespace in its copy: its start, and a few random bytes, so two runs never share one. */
export const moveNamespace = (startedAt: string) => `${MOVE_NS}-${Date.parse(startedAt).toString(36)}-${randomBytes(3).toString("hex")}`;

/** The runs that need nothing but the copy's admin credential. */
const ADMIN_ALONE: ReadonlySet<CopyRun> = new Set(["rejoin", "deliver"]);

/** What a run needs before it starts, refused where it can't. */
async function planRun(copy: FullCopy, held: MoveHeld | undefined, copies: FullCopy[], o: { holder: CopyHolder; run: CopyRun }): Promise<void> {
  const recovery = async (c: FullCopy) => {
    const keys = (await moveDeps.credentialOf(c.group)).recovery;
    if (!keys) throw new Error(`${c.group}'s install handed afk no OpenBao recovery keys (a copy made before AFK-10068, or one whose install was taken up after a restart): ask for a new copy`);
    return keys;
  };
  if (o.run === "keys") {
    await recovery(copy);
    if (held && !isFrom(held, copy) && copies.some((c) => isFrom(held, c))) throw new Error(`the move's keys are already made on ${held.from}: export from there`);
    return;
  }
  // A rejoin and a delivery need only the copy's admin, which every run holds.
  if (ADMIN_ALONE.has(o.run)) return;
  if (o.run === "export" || o.run === "nightly") {
    if (!held || !isFrom(held, copy)) throw new Error(`make the move's keys on ${copy.group} first (move: "keys")`);
    return;
  }
  // An import: of an archive another copy of this holder made, which may have ended since (AFK-10307).
  if (!held?.exported) throw new Error('afk holds no archive of yours: export one first (move: "export")');
  if (held.holder !== o.holder) throw new Error("the archive afk holds for this todo was made from another holder's copy: afk imports only an archive of the same holder's copy");
  if (isFrom(held, copy)) throw new Error(`the archive came from ${copy.group}: import it into another copy of yours`);
  await recovery(copy);
}

async function say(group: string, fn: (r: MoveRecord) => MoveRecord): Promise<void> {
  await change<MoveRecord>(RUNS, group, (r) => (r ? fn(r) : null));
}

/** A run, start to end, its record left saying how it ended. */
async function runMove(product: Product, sandbox: SandboxReach, copy: FullCopy, r: MoveRecord): Promise<void> {
  try {
    const out = await RUNNERS[r.run](product, sandbox, copy, r);
    await say(r.group, (x) => ({ ...x, state: "succeeded", endedAt: new Date().toISOString(), output: tailOf(out) }));
  } catch (e) {
    await say(r.group, (x) => ({ ...x, state: "failed", endedAt: new Date().toISOString(), output: tailOf(errorOutput(e)) }));
  } finally {
    movesHere().delete(r.group);
  }
}

/**
 * A step a restart cut off (AFK-10304), once no move Job of its copy runs in
 * the sandbox: failed, for each of the four, a Job that succeeded included,
 * since afk's own part of the step (the signing key unsealed, the archive
 * read out, the recovery keys kept) went with the lifetime that ran it. Only
 * where the record still reads `running` from the same start, so an outcome
 * the lifetime before wrote as it went stands. An export's part-read archive
 * goes with it; the archive afk holds stays.
 */
async function settleCutOff(sandbox: SandboxReach, r: MoveRecord): Promise<void> {
  if (await moveDeps.activeMoveJobs(sandbox, r.group)) return;
  let failed = false;
  await say(r.group, (x) =>
    x.state === "running" && x.startedAt === r.startedAt && !movesHere().has(x.group)
      ? ((failed = true), { ...x, state: "failed", endedAt: new Date().toISOString(), output: CUT_OFF })
      : x,
  );
  if (!failed) return;
  log.info("copy-moves", `${r.group}: its ${r.run} step, cut off by a restart, is failed`);
  if (r.run === "export") await rm(/*turbopackIgnore: true*/ `${archiveFileOf(r.ref, moveDeps.home())}.partial`, { force: true });
}

/** How many of a copy's move Jobs still run in the sandbox runner's namespace. */
async function activeMoveJobs(sandbox: SandboxReach, group: string): Promise<number> {
  return kubeAs({ context: sandbox.context, credential: sandbox.credential }, async (k: Kube) => {
    const r = await k(["-n", sandbox.config.namespace, "get", "jobs", "-l", `${COPY_INSTALL_LABEL}=${group},afk.dev/copy-phase=move`, "-o", "json"]);
    if (!r.ok) throw new Error(`${group}'s move Jobs couldn't be read: ${r.out.slice(-300)}`);
    const items = (JSON.parse(r.stdout) as { items?: { status?: { succeeded?: number; failed?: number } }[] }).items ?? [];
    return items.filter((j) => !((j.status?.succeeded ?? 0) > 0 || (j.status?.failed ?? 0) > 0)).length;
  });
}

const tailOf = (out: string) => withoutSealed(out).split("\n").slice(-60).join("\n");
const errorOutput = (e: unknown) => [(e as Error)?.message ?? String(e), (e as { output?: string })?.output ?? ""].filter(Boolean).join("\n");

/**
 * The copy's commit's {@link MOVE_TREE} as the maps a run mounts, in order
 * (AFK-11730): one archive of the whole while it fits a ConfigMap, and past
 * the cap one a group of {@link treeArchives}, each map named by its archive.
 */
export async function moveTreeMaps(repo: string, sha: string, limit = PACK_BYTES): Promise<{ name: string; tree: Buffer }[]> {
  const trees = await treeArchives(repo, sha, MOVE_TREE, limit);
  return trees.map((tree) => ({ name: `copy-move-${createHash("sha256").update(tree).digest("hex").slice(0, 16)}`, tree }));
}

/** The copy's commit's tree a run needs, packed for it: the names of its maps, which the run's Job unpacks in order. */
async function packTree(product: Product, sandbox: SandboxReach, sha: string): Promise<string[]> {
  const maps = await moveTreeMaps(bareRepoPath(product.slug, "afk"), sha);
  await kubeAs({ context: sandbox.context, credential: sandbox.credential }, async (k: Kube) => {
    for (const [i, { name, tree }] of maps.entries()) {
      const what = maps.length > 1 ? `packing the move's tree, part ${i + 1} of ${maps.length}` : "packing the move's tree";
      await claimCopyMap(name);
      await pack(k, sandbox.config.namespace, name, what, async () => ({ labels: { [COPY_INSTALL_LABEL]: "source" }, binaryData: { "tree.tgz": tree.toString("base64") } }));
    }
  });
  return maps.map((m) => m.name);
}

/** What of afk's tree a move runs: export.sh, import.sh and OpenBao's scripts beside the hub's chart, the copy's hub directory with seal.py and install.sh, and the cell's install that a rejoin runs. */
export const MOVE_TREE = ["deploy/hub", "deploy/copy", "deploy/cell", "deploy/delivery.sh"];

/** One Job of a run, with `files` beside the copy's credential and `env` beside the tree. */
async function job(product: Product, sandbox: SandboxReach, copy: FullCopy, r: MoveRecord, script: string, files: Record<string, string> = {}, env: Record<string, string> = {}): Promise<string> {
  const sources = await moveDeps.packTree(product, sandbox, copy.sha);
  const all = { AFK_MOVE_NS: nsOf(r), ...env };
  return moveDeps.runOnCopy(product, sandbox, copy, `move-${r.run}`, files, (name, secret) =>
    copyMoveJob({ job: name, namespace: sandbox.config.namespace, group: copy.group, image: COPY_TOOLS_IMAGE, sources, secret, env: all, script }),
  );
}

/** The namespace a move run's pods went in before each run had its own (AFK-10931), and the stem of each run's own. */
export const MOVE_NS = "afk-move";

/** A run's namespace: its own, or the one every run shared, for a record from before. */
const nsOf = (r: Pick<MoveRecord, "ns">) => r.ns ?? MOVE_NS;

/**
 * Shell every run's script starts with: the copy's kubectl and helm, the
 * run's own namespace ($AFK_MOVE_NS), made once every earlier run's is on
 * its way out, and a hold pod there on the hub's own image.
 */
export const MOVE_PRELUDE = String.raw`set -euo pipefail
k() { kubectl --context copy "$@"; }
# set -u refuses a run handed no namespace.
NS=$AFK_MOVE_NS
# One run at a time on a copy, so every other run's namespace is an ended run's: deleted, never waited on.
own_ns() {
  for old in $(k get namespaces -l afk.dev/move=run -o jsonpath='{.items[*].metadata.name}') ${MOVE_NS}; do
    [ "$old" = "$NS" ] || k delete namespace "$old" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  done
  k create namespace "$NS" --dry-run=client -o yaml | k apply -f - >/dev/null
  k label namespace "$NS" afk.dev/move=run --overwrite >/dev/null
}
hold() {
  IMAGE=$(k -n afk get deploy afk-hub -o jsonpath='{.spec.template.spec.containers[0].image}')
  own_ns
  k apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Pod
metadata: { name: afk-move-hold, namespace: $NS, labels: { afk.dev/move: hold } }
spec:
  restartPolicy: Never
  automountServiceAccountToken: false
  securityContext: { runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true, fsGroup: 1000, seccompProfile: { type: RuntimeDefault } }
  containers:
    - name: hold
      image: $IMAGE
      command: [sleep, "86400"]
      securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: [ALL] } }
      volumeMounts: [{ name: hold, mountPath: /hold }]
  volumes: [{ name: hold, emptyDir: {} }]
YAML
  k -n "$NS" wait --for=condition=Ready pod/afk-move-hold --timeout=300s >/dev/null
}
until_held() {
  for _ in $(seq 1 360); do
    k -n "$NS" exec afk-move-hold -- test -e "/hold/$1" 2>/dev/null && return 0
    sleep 5
  done
  echo "✗ afk didn't $2 within 30 minutes"
  return 1
}
gone() { k delete namespace "$NS" --ignore-not-found --wait=false >/dev/null 2>&1 || true; }
`;

const KEYS_SCRIPT = String.raw`
echo "== The signing key, in the copy's OpenBao (move.py new-keys)"
AFK_MOVE_RECOVERY_KEYS=/credential/recovery python3 -I deploy/hub/openbao/move.py --context copy new-keys > /tmp/work/new-keys.out 2>&1 \
  || { grep -vE '^  [A-Za-z0-9+/]{40,}=*$' /tmp/work/new-keys.out | tail -20; exit 1; }
SIGNING=$(sed -nE 's/^  ([A-Za-z0-9+/]{40,}=*)$/\1/p' /tmp/work/new-keys.out | tail -1)
grep -vE '^  [A-Za-z0-9+/]{40,}=*$' /tmp/work/new-keys.out || true
rm -f /tmp/work/new-keys.out
[ -n "$SIGNING" ] || { echo "✗ move.py printed no signing key"; exit 1; }
echo "== Both public halves on the copy's hub (export.archiveKey, export.signingKey)"
helm --kube-context copy upgrade afk-hub deploy/hub/chart --namespace afk --reuse-values \
  --set-string "export.archiveKey=$(cat /credential/archive-key.pub)" --set-string "export.signingKey=$SIGNING" --wait --timeout 10m >/dev/null
k -n afk get cronjob afk-export >/dev/null
echo "✓ the hub's export is set: CronJob afk-export"
echo "AFK-SIGNING: $(printf %s "$SIGNING" | python3 -I deploy/copy/seal.py "$AFK_COPY_SEAL")"
`;

const EXPORT_SCRIPT = String.raw`
trap gone EXIT
# export.sh reads the hub's name from the values install.sh wrote, which this run has no copy of.
mkdir -p deploy/copy/.state && cp deploy/copy/hub/values.yaml deploy/copy/.state/hub-values.yaml
echo "== export.sh"
bash deploy/hub/export.sh deploy/copy/hub --out /tmp/work/out.afkmove
echo "== Handing the archive to afk"
hold
echo "AFK-MOVE-SHA: $(sha256sum < /tmp/work/out.afkmove | cut -d' ' -f1)"
k -n "$NS" exec -i afk-move-hold -- sh -c 'umask 077; cat > /hold/archive.afkmove && touch /hold/archive.ready' < /tmp/work/out.afkmove
rm -f /tmp/work/out.afkmove
until_held archive.fetched "fetch the archive"
echo "✓ afk holds the archive"
`;

const IMPORT_SCRIPT = String.raw`
trap gone EXIT
echo "== Taking the archive from afk"
hold
until_held archive.ready "put the archive in"
(umask 077; k -n "$NS" exec afk-move-hold -- cat /hold/archive.afkmove > /tmp/work/in.afkmove)
gone
echo "== import.sh"
{ cat /credential/archive-key; echo; cat /credential/signing-key; echo; } \
  | AFK_MOVE_RECOVERY_KEYS=/credential/recovery bash deploy/hub/import.sh deploy/copy/hub /tmp/work/in.afkmove --replace
rm -f /tmp/work/in.afkmove
echo "== OpenBao pointed at this hub's server, with the exported copy's recovery keys (cells.py)"
python3 -I deploy/hub/openbao/cells.py --context copy --keys-stdin < /credential/recovery-from > /dev/null
echo "✓ OpenBao points at this hub's server"
`;

const NIGHTLY_SCRIPT = String.raw`
trap gone EXIT
NODE=$(k -n afk get pods -l app=afk-hub -o jsonpath='{.items[0].spec.nodeName}')
own_ns
# The directory on the hub's node a scheduled export writes to, as the Mac's folder stands in, made the export's (uid 1000).
dir_pod() {
  k -n "$NS" delete pod "$1" --ignore-not-found >/dev/null
  k apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Pod
metadata: { name: $1, namespace: $NS }
spec:
  restartPolicy: Never
  nodeName: $NODE
  automountServiceAccountToken: false
  containers:
    - name: dir
      image: $(k -n afk get deploy afk-hub -o jsonpath='{.spec.template.spec.containers[0].image}')
      command: [sh, -c, "$2"]
      securityContext: { runAsUser: $3 }
      volumeMounts: [{ name: out, mountPath: /out }]
  volumes: [{ name: out, hostPath: { path: $AFK_MOVE_DIR, type: DirectoryOrCreate } }]
YAML
  k -n "$NS" wait --for=jsonpath='{.status.phase}'=Succeeded "pod/$1" --timeout=300s >/dev/null
}
dir_pod afk-move-dir "chown 1000:1000 /out && chmod 700 /out" 0
echo "== The hub's export scheduled, onto $AFK_MOVE_DIR on its node"
helm --kube-context copy upgrade afk-hub deploy/hub/chart --namespace afk --reuse-values \
  --set-string 'export.schedule=0 3 * * *' --set-string "export.hostPath=$AFK_MOVE_DIR" --wait --timeout 10m >/dev/null
for i in $(seq 1 "$AFK_MOVE_TIMES"); do
  JOB="afk-export-forced-$i-$(date -u +%s)"
  k -n afk create job --from=cronjob/afk-export "$JOB" >/dev/null
  if ! k -n afk wait --for=condition=complete "job/$JOB" --timeout=30m >/dev/null; then
    k -n afk logs "job/$JOB" --all-containers --tail=20 || true
    echo "✗ export $i of $AFK_MOVE_TIMES didn't complete"
    exit 1
  fi
  echo "✓ export $i of $AFK_MOVE_TIMES"
  sleep 2
done
dir_pod afk-move-list "ls -1 /out" 1000
KEPT=$(k -n "$NS" logs pod/afk-move-list)
echo "kept: $(printf '%s\n' "$KEPT" | grep -c '\.afkmove$' || true) archives"
printf '%s\n' "$KEPT"
`;

// The copy's own install, at its commit, in the phase that joins its cell again: it makes no move namespace.
const REJOIN_SCRIPT = String.raw`
echo "== The cell joined to the imported hub (deploy/copy/install.sh, its cell phase)"
AFK_COPY_PHASE=cell bash deploy/copy/install.sh
`;

// The delivered commit's own install, in its deliver phase (AFK-13415): it makes no move namespace.
const DELIVER_SCRIPT = String.raw`
echo "== The commit delivered into the copy (deploy/copy/install.sh, its deliver phase)"
AFK_COPY_PHASE=deliver bash deploy/copy/install.sh
`;

/** Each run's script, after {@link MOVE_PRELUDE}. */
export const MOVE_SCRIPTS: Record<CopyRun, string> = { keys: KEYS_SCRIPT, export: EXPORT_SCRIPT, import: IMPORT_SCRIPT, nightly: NIGHTLY_SCRIPT, rejoin: REJOIN_SCRIPT, deliver: DELIVER_SCRIPT };

type Runner = (product: Product, sandbox: SandboxReach, copy: FullCopy, r: MoveRecord) => Promise<string>;

/**
 * A delivery into a copy (AFK-13415): the commit's images built and copied
 * into the copy's hub Zot, the commit's tree and sources packed, its
 * install's deliver phase run as a Job on the copy, then the metadata block
 * put back and the copy's health read.
 */
async function deliverInto(product: Product, sandbox: SandboxReach, copy: FullCopy, r: MoveRecord): Promise<string> {
  const sha = r.commit!;
  const lines: string[] = [];
  const { entries } = await moveDeps.buildOnce(product, sha);
  lines.push(`built ${entries.map((e) => `${e.name}@${e.digest.slice(7, 19)}`).join(", ")} at ${sha.slice(0, 12)}`);
  await moveDeps.copyImages(product, copy, entries, (l) => void lines.push(l));
  const sources = await moveDeps.packInstall(product, sandbox, { sha });
  const env = { AFK_MOVE_NS: nsOf(r) };
  const out = await moveDeps.runOnCopy(product, sandbox, copy, "move-deliver", {}, (name, secret, host) =>
    copyMoveJob({ job: name, namespace: sandbox.config.namespace, group: copy.group, image: COPY_TOOLS_IMAGE, sources, secret, env: { ...env, ...installEnv({ ...copy, sha }, host, entries) }, script: MOVE_PRELUDE + DELIVER_SCRIPT }),
  );
  const held = await moveDeps.guard(product, sandbox, copy);
  const notReady = await moveDeps.ready(copy);
  const end = [held ? "afk-no-metadata held" : "the delivery lifted afk-no-metadata; it is put back"];
  if (notReady) throw Object.assign(new Error(`delivered, but ${notReady}`), { output: [...lines, out, ...end].join("\n") });
  return [...lines, out, ...end, `✓ ${sha.slice(0, 12)} delivered into ${copy.group}, which keeps its own commit ${copy.sha.slice(0, 12)}`].join("\n");
}

const RUNNERS: Record<CopyRun, Runner> = {
  async keys(product, sandbox, copy, r) {
    // Made off the server's thread: an RSA-4096 pair takes hundreds of milliseconds.
    const { privateKey, publicKey } = await promisify(generateKeyPair)("rsa", { modulusLength: 4096 });
    const archiveKey = (privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).toString("base64");
    const archivePub = (publicKey.export({ format: "der", type: "spki" }) as Buffer).toString("base64");
    const seal = sealKey();
    const recovery = (await moveDeps.credentialOf(copy.group)).recovery!;
    const out = await job(product, sandbox, copy, r, MOVE_PRELUDE + KEYS_SCRIPT, { recovery, "archive-key.pub": archivePub }, { AFK_COPY_SEAL: sealArg(seal.publicPem) });
    const sealed = logLines(out, "SIGNING")[0];
    if (!sealed) throw Object.assign(new Error("the run handed back no signing key"), { output: out });
    const signingPub = unseal(seal.privateKey, sealed);
    await keeping(async () => {
      await moveDeps.keys.write(r.ref, { archiveKey, archivePub, signingPub });
      // An archive of keys made before is no longer the move's: it goes with them.
      rmSync(archiveFileOf(r.ref, moveDeps.home()), { force: true });
      await change<MoveHeld>(HELD, heldId(r.ref), () => ({ product: product.id, ref: r.ref, holder: r.holder, from: copy.group, fromAt: copy.requestedAt, keysAt: new Date().toISOString() }));
    });
    return out;
  },

  async export(product, sandbox, copy, r) {
    const file = archiveFileOf(r.ref, moveDeps.home());
    let over = false;
    const fetched = moveDeps.fetchArchive(copy.group, file, { ns: nsOf(r), over: () => over });
    // Read beside the run, which waits for afk to take the archive before it ends.
    const out = await job(product, sandbox, copy, r, MOVE_PRELUDE + EXPORT_SCRIPT).catch(async (e) => {
      over = true;
      await fetched.catch(() => {});
      rmSync(file, { force: true });
      throw e;
    });
    const got = await fetched;
    const want = logLines(out, "MOVE-SHA")[0];
    if (!want || want !== got.sha256) {
      rmSync(file, { force: true });
      throw Object.assign(new Error(`the archive afk read hashes ${got.sha256.slice(0, 12)}, not the ${(want ?? "nothing").slice(0, 12)} the run wrote`), { output: out });
    }
    const recoveryFrom = (await moveDeps.credentialOf(copy.group)).recovery!;
    await keeping(async () => {
      // The sweep may have deleted the move while the run exported: then nothing of it is kept, the archive just read included.
      const keys = (await moveRecords()).held[heldId(r.ref)] ? await moveDeps.keys.read(r.ref) : null;
      if (!keys) {
        rmSync(file, { force: true });
        throw Object.assign(new Error('afk holds no keys for this move: make them again (move: "keys")'), { output: out });
      }
      // The copy's recovery keys, kept with the move's own, so an import still opens its OpenBao once this copy has ended.
      await moveDeps.keys.write(r.ref, { ...keys, recoveryFrom });
      await change<MoveHeld>(HELD, heldId(r.ref), (h) => (h ? { ...h, exported: { at: h.exported?.at ?? new Date().toISOString(), bytes: got.bytes, sha256: got.sha256 } } : null));
    });
    return `${out}\nafk holds the archive: ${got.bytes} bytes, sha256 ${got.sha256.slice(0, 12)}…`;
  },

  async import(product, sandbox, copy, r) {
    const keys = await moveDeps.keys.read(r.ref);
    if (!keys?.signingPub) throw new Error("afk holds no keys for this move: make them again (move: \"keys\")");
    const file = archiveFileOf(r.ref, moveDeps.home());
    if (!existsSync(file) || !keys.recoveryFrom) throw new Error("afk holds no archive for this move: export one again (move: \"export\")");
    const signing = r.spoil === "foreign" ? newSigningPair().publicLine : keys.signingPub;
    let over = false;
    const put = moveDeps.putArchive(copy.group, file, r.spoil === "tampered", { ns: nsOf(r), over: () => over });
    // Awaited once the run has ended; a run that fails first is the failure the holder reads.
    put.catch(() => {});
    const files = { "archive-key": keys.archiveKey, "signing-key": signing, recovery: (await moveDeps.credentialOf(copy.group)).recovery!, "recovery-from": keys.recoveryFrom };
    const out = await job(product, sandbox, copy, r, MOVE_PRELUDE + IMPORT_SCRIPT, files).finally(() => {
      over = true;
    });
    await put;
    // This copy's OpenBao is the exported one's now, and opens with its recovery keys.
    await moveDeps.keepRecovery(copy.group, files["recovery-from"]);
    return out;
  },

  async nightly(product, sandbox, copy, r) {
    return job(product, sandbox, copy, r, MOVE_PRELUDE + NIGHTLY_SCRIPT, {}, { AFK_MOVE_TIMES: String(r.times ?? 1), AFK_MOVE_DIR: NIGHTLY_DIR });
  },

  async rejoin(product, sandbox, copy, r) {
    // The sandbox's egress appliance, which the cell's values let it reach, as at the install.
    return job(product, sandbox, copy, r, MOVE_PRELUDE + REJOIN_SCRIPT, {}, copy.egress ? { AFK_COPY_EGRESS: copy.egress } : {});
  },

  deliver: deliverInto,
};

/** kubectl against a copy, by afk's own code, through a kubeconfig file of the copy's own (asCopy): its exit and stderr's tail. */
function kubectlStream(env: Record<string, string>, context: string, args: string[], io: { stdin?: NodeJS.ReadableStream; stdout?: NodeJS.WritableStream }): Promise<{ code: number; err: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(tool("kubectl"), ["--context", context, ...args], { env: { ...process.env, ...env }, stdio: [io.stdin ? "pipe" : "ignore", io.stdout ? "pipe" : "ignore", "pipe"] });
    let err = "";
    p.stderr!.on("data", (d: Buffer) => (err = (err + d.toString()).slice(-2000)));
    if (io.stdout) p.stdout!.pipe(io.stdout as NodeJS.WritableStream);
    if (io.stdin) io.stdin.pipe(p.stdin!);
    p.on("error", reject);
    p.on("close", (code) => resolve({ code: code ?? 1, err }));
  });
}

/** kubectl's words for a command in a run's hold pod, in the run's own namespace. */
const holdIn = (ns: string) => ["-n", ns, "exec", "afk-move-hold", "--"];

/** A run's hold pod as afk's own code reaches it: in the run's namespace, until the run is `over`. */
export interface Hold {
  ns: string;
  over: () => boolean;
}

/** Wait for the hold pod in a copy to have `file`, by afk's own code through the copy's API: an hour at most, or until the run is over. */
async function heldThere(env: Record<string, string>, context: string, hold: Hold, file: string): Promise<void> {
  const { ns, over } = hold;
  for (let i = 0; i < 720 && !over(); i++) {
    const r = await run(tool("kubectl"), ["--context", context, ...holdIn(ns), "test", "-e", `/hold/${file}`], { env, timeout: 60_000 });
    if (r.ok) return;
    await new Promise((res) => setTimeout(res, moveDeps.pollMs));
  }
  throw new Error(over() ? "the run ended first" : `the copy's hold pod had no ${file} within an hour`);
}

/** Bytes past the cap end the read: afk keeps no archive larger. */
function capped(cap: number): Transform & { bytes: () => number; hash: () => string } {
  let n = 0;
  const h = createHash("sha256");
  const t = new Transform({
    transform(chunk: Buffer, _e, cb) {
      n += chunk.length;
      if (n > cap) return cb(new Error(`the archive is larger than the ${cap} bytes afk keeps for a move`));
      h.update(chunk);
      cb(null, chunk);
    },
  });
  let digest = "";
  return Object.assign(t, { bytes: () => n, hash: () => (digest ||= h.digest("hex")) });
}

/**
 * The archive an export run left in its copy's hold pod, read out by afk's own
 * code, opaque, into `file` (mode 600, in a directory of mode 700): its bytes
 * and sha256. Then the pod is told, so the run ends.
 */
async function fetchArchive(group: string, file: string, hold: Hold): Promise<{ bytes: number; sha256: string }> {
  const { ns } = hold;
  return asCopy(group, async (env, context) => {
    await heldThere(env, context, hold, "archive.ready");
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    chmodSync(path.dirname(file), 0o700);
    const partial = `${file}.partial`;
    const count = capped(MOVE_ARCHIVE_CAP);
    const out = createWriteStream(partial, { mode: 0o600 });
    const written = pipeline(count, out);
    const r = await kubectlStream(env, context, [...holdIn(ns), "cat", "/hold/archive.afkmove"], { stdout: count });
    await written.catch((e) => {
      rmSync(partial, { force: true });
      throw e;
    });
    if (r.code !== 0) {
      rmSync(partial, { force: true });
      throw new Error(`reading the archive out of ${group} failed: ${r.err.slice(-300)}`);
    }
    rmSync(file, { force: true });
    renameSync(partial, file);
    chmodSync(file, 0o600);
    const touched = await run(tool("kubectl"), ["--context", context, ...holdIn(ns), "touch", "/hold/archive.fetched"], { env, timeout: 60_000 });
    if (!touched.ok) throw new Error(`${group}'s hold pod wasn't told the archive was read: ${touched.out.slice(-300)}`);
    return { bytes: count.bytes(), sha256: count.hash() };
  });
}

/** One byte of the ciphertext flipped, half way in: an archive whose signature no longer holds. */
export function tamper(size: number): Transform {
  const at = Math.floor(size / 2);
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _e, cb) {
      if (at >= seen && at < seen + chunk.length) {
        chunk = Buffer.from(chunk);
        chunk[at - seen] ^= 0xff;
      }
      seen += chunk.length;
      cb(null, chunk);
    },
  });
}

/** The archive afk holds, put by afk's own code into an import run's hold pod in `group`, tampered where asked; then the pod is told. */
async function putArchive(group: string, file: string, tampered: boolean, hold: Hold): Promise<void> {
  const { ns } = hold;
  await asCopy(group, async (env, context) => {
    await heldThere(env, context, hold, ".");
    const source = tampered ? createReadStream(file).pipe(tamper(statSync(file).size)) : createReadStream(file);
    const r = await kubectlStream(env, context, ["-n", ns, "exec", "-i", "afk-move-hold", "--", "sh", "-c", "umask 077; cat > /hold/archive.afkmove && touch /hold/archive.ready"], { stdin: source });
    if (r.code !== 0) throw new Error(`putting the archive into ${group} failed: ${r.err.slice(-300)}`);
  });
}

/** The run each copy last had, and what afk holds for each move, as recorded. */
export async function moveRecords(): Promise<{ runs: Record<string, MoveRecord>; held: Record<string, MoveHeld> }> {
  return { runs: await readSetting<MoveRecord>(RUNS), held: await readSetting<MoveHeld>(HELD) };
}

/**
 * What afk keeps for a holder's move, deleted when the holder's todo closes,
 * and in any case {@link MOVE_KEPT_MS} after its first export (AFK-10437),
 * or after its keys where nothing was exported (AFK-10307): not when the holder's copies end,
 * since an import may follow into a fresh one. A copy's last run's record goes
 * once the copy is gone. Returns the moves it deleted.
 */
export async function sweepCopyMoves(now = Date.now()): Promise<number> {
  const copies = await moveDeps.copies();
  const { runs, held } = await moveRecords();
  let n = 0;
  for (const id of Object.keys(held)) {
    const ref = held[id].ref;
    try {
      const gone = await keeping(async () => {
        // Read again inside the step: a run may have made the keys again since.
        const h = (await moveRecords()).held[id];
        if (!h) return false;
        const why = !(await moveDeps.todoOpen(h.ref)) ? `${h.ref} has closed` : now - Date.parse(h.exported?.at ?? h.keysAt) >= MOVE_KEPT_MS ? `its ${h.exported ? "first export" : "keys"} is ${MOVE_KEPT_MS / 86_400_000} days old` : null;
        if (!why) return false;
        await rm(/*turbopackIgnore: true*/ archiveFileOf(h.ref, moveDeps.home()), { force: true });
        await rm(/*turbopackIgnore: true*/ `${archiveFileOf(h.ref, moveDeps.home())}.partial`, { force: true });
        await moveDeps.keys.remove(h.ref);
        await change<MoveHeld>(HELD, id, () => null);
        log.info("copy-moves", `${h.ref}: the move's archive and keys deleted, since ${why}`);
        return true;
      });
      if (gone) n++;
    } catch (e) {
      log.warn("copy-moves", `${ref}: the move's archive and keys couldn't be deleted yet: ${(e as Error).message}`);
    }
  }
  for (const group of Object.keys(runs)) if (!copies.some((c) => c.group === group)) await change<MoveRecord>(RUNS, group, () => null);
  // A step a restart cut off, failed once its Job has ended, though its holder doesn't call again (AFK-10304).
  for (const r of Object.values(runs)) {
    if (r.state !== "running" || movesHere().has(r.group) || !copies.some((c) => c.group === r.group)) continue;
    try {
      const product = await moveDeps.productOf(r.product);
      if (product) await settleCutOff(await moveDeps.sandboxOf(product), r);
    } catch (e) {
      log.warn("copy-moves", `${r.group}: its cut-off step couldn't be read: ${(e as Error).message}`);
    }
  }
  return n;
}

/** The moves' clock: every two minutes, as the full copies' is, so what a move keeps goes soon after its holder's todo closes. */
export const copyMovesClock: ClockSpec = {
  name: "copy moves",
  everyMs: 2 * 60_000,
  first: 120_000,
  tick: () => sweepCopyMoves().then(() => {}),
};
