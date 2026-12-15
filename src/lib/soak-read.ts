import { firstServerStart, lastServerReading, newestServerReadings, uncleanServerEnds } from "./store/bound/server-readings";
import { countLongStalls } from "./store/bound/stall-readings";
import { getSetting } from "./store/bound/settings";
import { listProducts } from "./store/bound/products";
import { listPoolMembers } from "./store/bound/pools";
import { spendTotals } from "./store/bound/spend";
import { PROOF_SETTING, SOAK_BUILD_CAUSES, SOAK_BUILD_SETTING, SOAK_SETUP_SETTING, type ProofCause, type ReleaseProof, type SoakBuild, type SoakBuildCause, type SoakSetup } from "./domain/chrome-status";
import type { ServerReading } from "./store/server-readings";
import type { SoakEndReport } from "./store/soak-events";
import type { Sight } from "./sight";

/**
 * What a soak reads of this board itself (AFK-5517, part 12 of AFK-5244's
 * plan): the figures a product's load command prints as `afk-soak: memory`,
 * `crashes` and `stalls` (`load-spec.ts`), for the version this board runs,
 * read from what its server processes already keep (`server-readings.ts`,
 * `stall-log.ts`). afk's own load command (`scripts/soak-load.mjs`) reads
 * them from `GET /api/status/soak` on the place it soaks, so afk needs no
 * reach into staging's cluster to judge it.
 *
 * - **Memory**: the leader's newest working set (RSS where it has no
 *   cgroup), in MiB, from a row written within {@link FRESH_MS}; null where
 *   none was, so a quiet board reads as missing, never as steady.
 * - **Heap, external and native** (AFK-13490): from the same row, the old
 *   generation a mark-compact leaves the leader (`live-heap.ts`), V8's
 *   `external` (every Buffer and ArrayBuffer), and its native memory, RSS
 *   less V8's committed heap, each the lowest over the ten minutes before
 *   the row was written, in MiB; null where the row has none. The soak
 *   judges the first two where both runs gave them, since the working set
 *   counts V8's garbage and young generation, which fill for an hour or two
 *   after a start with nothing kept, and shows native unjudged.
 * - **Crashes**: the unclean ends that processes of this version found since
 *   its first process started: each a process killed, crashed or that lost
 *   its lease with no stop mark, counted once however many hours' rows its
 *   finder wrote. A restart by `rollout restart` stops cleanly and counts
 *   none.
 * - **Ends** (AFK-13579): each of those ends as the store keeps it, so the
 *   hub reads a crash's figures whatever replaces the pod after it: the
 *   process (holder and role), when its finder started, its last write's
 *   time, working set and limit, RSS and heap (`lastServerReading`), and its
 *   last lease failure with the error. Numbers and error messages only.
 * - **Stalls**: the long stalls (5 s or more) of this version since then,
 *   each counted once from its own row (`long_stalls`, AFK-13296), so the
 *   figure never falls or stands still where a holder's spell in
 *   `stall_spells` starts again at one.
 *
 * - **Proof** (AFK-5519): this board's own release proof of the version it
 *   runs, where its chart has it prove one (`release-proof.ts`, staging's
 *   hub): passed, failed, running, or unrun where it couldn't run, with the
 *   fixture todo it ran on, and why it couldn't where that was the day's
 *   proofs spent or the key's spend cap (AFK-10322); null where it proves
 *   nothing or hasn't reached this version.
 * - **Proof spend** (AFK-11646): what this board's ledger bills this UTC
 *   month to the account the proof's client runs on, whatever spent it,
 *   with its last 72 hours, the proofs' share and how many sessions they
 *   were, beside the key's monthly limit the chart gives
 *   (`AFK_RELEASE_PROOF_LIMIT_USD`), so the hub can tell the ops manager
 *   before the key stops; null where it proves nothing or has no limit.
 *
 * - **Build** (AFK-12618): this board's build of its own release in its
 *   cell, under the agent this version brought (`soak-build.ts`, staging's
 *   hub): passed, failed, running (waiting for a quiet board or building), or
 *   unrun where staging itself kept it from running, with the agent's memory
 *   limit it built under, its pod's at the build's start and end, and the
 *   agent's peak across it; null where it builds nothing or hasn't reached
 *   this version.
 *
 * - **Setup** (AFK-14021): this board's run of afk's own setup in its cell,
 *   under the agent this version brought (`soak-setup.ts`, staging's hub):
 *   passed, failed or unrun as `soak-setup.ts` judges it, running while it
 *   waits or runs, with what each pod's setup did with the kept copy and the
 *   tail of setup's output in the pod that decided it; null where it runs
 *   nothing or hasn't reached this version.
 *
 * Figures only, and the proof's todo ref: no session, product or person.
 * They are the whole install's, so `/api/status/soak` is gated as
 * `/api/status` is, and sends them only to a reader holding a role
 * somewhere ({@link soakCut}).
 */

export interface SoakFigures {
  version: string;
  /** When this version's first process kept here started; null where none has written yet. */
  since: string | null;
  memoryMib: number | null;
  /** The leader's old generation after a mark-compact, its lowest over ten minutes, in MiB (AFK-13490); null or absent where unread. */
  heapMib?: number | null;
  /** The leader's RSS less V8's committed heap, its lowest over ten minutes, in MiB (AFK-13490); null or absent where unread. */
  nativeMib?: number | null;
  /** The leader's V8 `external`, its lowest over ten minutes, in MiB (AFK-13490); null or absent where unread. */
  externalMib?: number | null;
  crashes: number | null;
  /** Each end `crashes` counts, oldest first (AFK-13579); null or absent where unread. */
  ends?: SoakEnd[] | null;
  stalls: number | null;
  proof: SoakFigureProof | null;
  /** The board's build of its own release in its cell, where it builds one (AFK-12618). */
  build?: SoakFigureBuild | null;
  /** The board's run of afk's own setup in its cell, where it runs one (AFK-14021). */
  setup?: SoakFigureSetup | null;
  /** The proof key's month, where this board proves releases and knows its limit (AFK-11646). */
  proofSpend?: ProofSpend | null;
}

/** A process of the version that ended with no stop mark, as the store keeps it (AFK-13579). */
export type SoakEnd = SoakEndReport;

/** The proof's account's month on this board's ledger, against the key's limit (AFK-11646). Dollars. */
export interface ProofSpend {
  /** The UTC month, `2026-11`. */
  month: string;
  /** Everything billed to the account this month. */
  usd: number;
  /** Of it, the 72 hours before the reading. */
  last72hUsd: number;
  /** Of it, the proof product's sessions, and how many those were. */
  proofsUsd: number;
  proofs: number;
  limitUsd: number;
}

/** The key's monthly limit, in dollars, where the chart gives one (AFK-11646). */
export function proofLimitUsd(env: Record<string, string | undefined> = process.env): number | null {
  const n = Number(env.AFK_RELEASE_PROOF_LIMIT_USD ?? "");
  return Number.isFinite(n) && n > 0 ? n : null;
}

const cents = (usd: number) => Math.round(usd * 100) / 100;

/** The proof's account's month to date, read from the ledger, where the board proves releases and knows the key's limit (AFK-11646). */
export async function readProofSpend(now = new Date(), env: Record<string, string | undefined> = process.env): Promise<ProofSpend | null> {
  const slug = env.AFK_RELEASE_PROOF?.trim();
  const limitUsd = proofLimitUsd(env);
  if (!slug || limitUsd === null) return null;
  const product = (await listProducts("active")).find((p) => p.slug === slug);
  if (!product) return null;
  const accounts = (await listPoolMembers()).filter((m) => m.level.kind === "client" && m.level.id === product.clientId).map((m) => m.accountId);
  if (accounts.length === 0) return null;
  const month = now.toISOString().slice(0, 7);
  const from = `${month}-01T00:00:00.000Z`;
  const to = now.toISOString();
  const recent = new Date(Math.max(Date.parse(from), now.getTime() - 72 * 3600_000)).toISOString();
  const [mine, proofs] = await Promise.all([
    spendTotals(accounts.flatMap((accountId) => [{ from, to, accountId }, { from: recent, to, accountId }])),
    spendTotals([{ from, to }], { productId: product.id }),
  ]);
  const sum = (k: number) => mine.filter((_, i) => i % 2 === k).reduce((n, t) => n + t.costUsd, 0);
  return { month, usd: cents(sum(0)), last72hUsd: cents(sum(1)), proofsUsd: cents(proofs[0]?.costUsd ?? 0), proofs: proofs[0]?.sessions ?? 0, limitUsd };
}

/** The board's release proof of the running version, as the soak's load reports it. */
export interface SoakFigureProof {
  state: "passed" | "failed" | "running" | "unrun";
  todo: string | null;
  /** Why an unrun one couldn't run, where the soak's line names it (AFK-10322). */
  cause: ProofCause | null;
}

/** The kept proof, where it is of this version: a skipped one couldn't run (AFK-5519). Pure, for the suite. */
export function proofFigure(raw: string | null, version: string): SoakFigureProof | null {
  let p: ReleaseProof | null = null;
  try {
    p = raw ? (JSON.parse(raw) as ReleaseProof) : null;
  } catch {
    return null;
  }
  if (!p?.commit || version.length < 7 || !p.commit.startsWith(version.slice(0, 7)) || !version.startsWith(p.commit.slice(0, 7))) return null;
  const state = p.state === "passed" || p.state === "failed" ? p.state : p.state === "skipped" ? "unrun" : "running";
  const cause = state === "unrun" && (p.cause === "spent" || p.cause === "cap") ? p.cause : null;
  return { state, todo: p.todo ?? null, cause };
}

/** The board's build of its own release, as the soak's load reports it (AFK-12618). */
export interface SoakFigureBuild {
  state: "passed" | "failed" | "running" | "unrun";
  /** The memory limit of the cell agent it built under, in bytes, the higher of its pod's at the build's start and end; null where either is unsaid. */
  limitBytes: number | null;
  /** The agent's highest own memory across the build (`peaks` in `CellAgentPod`), in MiB; null where it said none. */
  peakMib: number | null;
  /** What kept an `unrun` build from a verdict; null on any other, or where the board kept none. */
  cause: SoakBuildCause | null;
}

/** The kept build, where it is of this version: one waiting or building is running. Pure, for the suite. */
export function buildFigure(raw: string | null, version: string): SoakFigureBuild | null {
  const b = keptBuild(raw);
  if (!b || !ofVersion(b.commit, version)) return null;
  const state = SAID_BUILD.has(b.state) ? (b.state as SoakFigureBuild["state"]) : "running";
  const [start, end, peak] = [wholeBytes(b.limitBytes), wholeBytes(b.endLimitBytes), wholeBytes(b.peakBytes)];
  const limitBytes = start === null || end === null ? null : Math.max(start, end);
  return { state, limitBytes, peakMib: peak === null ? null : Math.ceil(peak / 2 ** 20), cause: unrunCause(state, b.cause) };
}

/** What kept an unrun build from a verdict, where the board kept a cause it knows; null on any other build. */
function unrunCause(state: SoakFigureBuild["state"], cause: unknown): SoakBuildCause | null {
  return state === "unrun" && SOAK_BUILD_CAUSES.includes(cause as SoakBuildCause) ? (cause as SoakBuildCause) : null;
}

/** The board's run of afk's own setup in its cell, as the soak's load reports it (AFK-14021). */
export interface SoakFigureSetup {
  state: "passed" | "failed" | "running" | "unrun";
  /** What kept an `unrun` run from a verdict; null on any other. */
  cause: SoakBuildCause | null;
  /** What each pod of its newest try did with the kept copy, in order (`SetupHow`). */
  pods: string[];
  /** The tail of setup's output in the pod that decided it; null until one did. */
  tail: string | null;
  /** Why it failed or stands unrun; null on any other. */
  why: string | null;
}

/** The kept setup run, where it is of this version: one waiting or running is running. Pure, for the suite. */
export function setupFigure(raw: string | null, version: string): SoakFigureSetup | null {
  const r = keptBuild(raw) as unknown as SoakSetup | null;
  if (!r || !ofVersion(r.commit, version)) return null;
  const state = SAID_BUILD.has(r.state) ? (r.state as SoakFigureSetup["state"]) : "running";
  const why = state === "failed" || state === "unrun" ? textOf(r.why) : null;
  return { state, cause: unrunCause(state, r.cause), pods: Array.isArray(r.pods) ? r.pods.filter((p) => typeof p === "string") : [], tail: textOf(r.tail), why };
}

/** A kept text, or null where it is none. */
const textOf = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** The build states a figure says as they stand; any other is running. */
const SAID_BUILD = new Set<string>(["passed", "failed", "unrun"]);

/** The board's kept build, or null where it can't be read. */
function keptBuild(raw: string | null): SoakBuild | null {
  try {
    return raw ? (JSON.parse(raw) as SoakBuild) : null;
  } catch {
    return null;
  }
}

/** Whether a kept commit is the version's: each starts with the other's first seven characters. */
function ofVersion(commit: unknown, version: string): boolean {
  if (typeof commit !== "string") return false;
  if (Math.min(commit.length, version.length) < 7) return false;
  return commit.startsWith(version.slice(0, 7)) && version.startsWith(commit.slice(0, 7));
}

/** A positive whole number of bytes, or null. */
function wholeBytes(n: unknown): number | null {
  return Number.isSafeInteger(n) && (n as number) > 0 ? (n as number) : null;
}

/** How recent the leader's row must be for its memory to count. */
export const FRESH_MS = 10 * 60_000;

const mib = (bytes: number | null | undefined) => (bytes === null || bytes === undefined ? null : Math.round(bytes / 1024 / 1024));

/** The leader's live heap, native and external memory in MiB (AFK-13490), each null where its row has none. */
const heldMib = (leader: ServerReading | null) => ({ heapMib: mib(leader?.liveHeapBytes), nativeMib: mib(leader?.nativeBytes), externalMib: mib(leader?.externalBytes) });

/** This version's unclean ends, once each: a finder writes one row an hour and role, each naming the end it found. */
export function endsOf(version: string, unclean: ServerReading[]): ServerReading[] {
  return [...new Map(unclean.filter((r) => r.version === version && r.unclean).map((r) => [r.unclean!.holder, r] as const)).values()];
}

/** An end's figures: its finder's record of it, with the heap of the last row it wrote itself, where one is kept. Pure, for the suite. */
export function soakEnd(r: ServerReading, last: ServerReading | null): SoakEnd {
  const u = r.unclean!;
  return {
    holder: u.holder,
    role: u.role,
    foundAt: r.started,
    lastAt: u.lastAt,
    cgBytes: u.cgBytes,
    cgMax: u.cgMax,
    rssBytes: u.rssBytes,
    heapBytes: last?.heapBytes ?? null,
    heapLimit: last?.heapLimit ?? null,
    liveHeapBytes: last?.liveHeapBytes ?? null,
    leaseFailedAt: u.leaseFailedAt,
    leaseError: u.leaseError,
    exitCause: u.exitNote?.cause ?? null,
    exitReason: u.exitNote?.reason ?? null,
    // Its container's exit, never its last lines, which stay on this board (AFK-6322).
    ...(u.terminated ? { termCode: u.terminated.exitCode, termReason: u.terminated.reason, termSignal: u.terminated.signal, termAt: u.terminated.finishedAt } : {}),
  };
}

/** The figures from what the store keeps. Pure, for the suite. */
export function soakFigures(version: string, since: string | null, newest: ServerReading[], unclean: ServerReading[], longStalls: number, proof: SoakFigureProof | null = null): SoakFigures {
  if (!since) return { version, since: null, memoryMib: null, crashes: null, stalls: null, proof };
  const mine = newest.filter((r) => r.version === version);
  const leader = mine.find((r) => r.role === "leader") ?? (mine.length === 1 ? mine[0] : null);
  const bytes = leader ? (leader.cgBytes ?? leader.rssBytes) : null;
  return {
    version,
    since,
    memoryMib: mib(bytes),
    ...heldMib(leader),
    crashes: endsOf(version, unclean).length,
    stalls: longStalls,
    proof,
  };
}

/** This board's figures for the version it runs. */
export async function readSoakFigures(now = new Date(), version = process.env.NEXT_PUBLIC_AFK_VERSION || "unknown"): Promise<SoakFigures> {
  const [since, proof, proofSpend, build, setup] = await Promise.all([
    firstServerStart(version),
    getSetting(PROOF_SETTING).then((raw) => proofFigure(raw, version)),
    readProofSpend(now).catch(() => null),
    getSetting(SOAK_BUILD_SETTING).then((raw) => buildFigure(raw, version)),
    getSetting(SOAK_SETUP_SETTING).then((raw) => setupFigure(raw, version)),
  ]);
  if (!since) return { ...soakFigures(version, null, [], [], 0, proof), ends: null, proofSpend, build, setup };
  const [newest, unclean, longStalls] = await Promise.all([
    newestServerReadings(new Date(now.getTime() - FRESH_MS).toISOString()),
    uncleanServerEnds(since),
    countLongStalls(version, since),
  ]);
  const ends = await Promise.all(endsOf(version, unclean).map(async (r) => soakEnd(r, await lastServerReading(r.pod, r.unclean!.holder))));
  return { ...soakFigures(version, since, newest, unclean, longStalls, proof), ends, proofSpend, build, setup };
}

/** The figures as a reader sees them: whole to anyone holding a role, a staging place's replay driver among them; blank to anyone else. */
export function soakCut(figures: SoakFigures, sight: Sight): SoakFigures {
  const holds = sight.all !== null || Object.keys(sight.clients).length > 0 || Object.keys(sight.products).length > 0;
  return holds ? figures : { version: figures.version, since: null, memoryMib: null, heapMib: null, nativeMib: null, externalMib: null, crashes: null, ends: null, stalls: null, proof: null, proofSpend: null, build: null, setup: null };
}
