import { randomUUID } from "node:crypto";
import type { PgDb } from "./connection";

/** A soak's event: a run of the product's load command, or a restart afk made the place carry (AFK-5515). */
export type SoakEventKind = "load" | "restart";
/** `lost`: the line lost it, or afk's own restart cut it (AFK-12657), so it is no reading of the candidate's. */
export type SoakEventState = "running" | "passed" | "failed" | "lost";
/** A place's release proof of the version, as a load run reported it (AFK-5519, `SoakProof` in load-spec.ts). */
export interface SoakProof {
  state: "passed" | "failed" | "running" | "unrun";
  todo: string | null;
  /** Why an `unrun` one couldn't run, where the run said (AFK-10322): the day's proofs `spent`, or the key's spend `cap`. */
  cause: "spent" | "cap" | null;
}

/** A place's build of its own release in its cell, as a load run reported it (AFK-12618, `LoadBuild` in load-spec.ts). */
export interface SoakBuildReport {
  state: "passed" | "failed" | "running" | "unrun";
  /** The memory limit of the cell agent it built under, in bytes; null where the run didn't say. */
  limitBytes: number | null;
  /** The agent's highest own memory across the build (`peaks` in `CellAgentPod`), in MiB; null where the run didn't say. */
  peakMib: number | null;
}

/** A place's run of afk's own setup in its cell, as a load run reported it (AFK-14021, `LoadSetup` in load-spec.ts). */
export interface SoakSetupReport {
  state: "passed" | "failed" | "running" | "unrun";
  /** What each pod of its newest try did with the kept copy, in order. */
  pods: string[];
  /** What kept an `unrun` run from a verdict; null where the run didn't say. */
  cause: string | null;
  /** Why a failed or unrun run stands so; null where the run didn't say. */
  why: string | null;
  /** The tail of setup's output in the pod that decided a failed run; null where the run didn't say. */
  tail: string | null;
}

/**
 * A process of the candidate that ended with no stop mark on the place, as a
 * load run reported the place's store keeping it (AFK-13579): `UncleanEnd`
 * in `server-readings.ts`, with the heap of the last row it wrote itself.
 * Numbers, times, its last lease error, and why it exited where it left a
 * note in its pod (AFK-13589).
 */
export interface SoakEndReport {
  holder: string;
  role: string;
  /** When the process after it in its pod started, and found it ended; null where the run didn't say. */
  foundAt: string | null;
  /** Its last write of its readings. */
  lastAt: string;
  cgBytes: number | null;
  cgMax: number | null;
  rssBytes: number | null;
  /** V8's used heap and its limit at its last write, and its live heap there (AFK-13490); null where the place keeps no row of its own. */
  heapBytes: number | null;
  heapLimit: number | null;
  liveHeapBytes: number | null;
  leaseFailedAt: string | null;
  leaseError: string | null;
  /** Why it exited, from the note it left in its pod (`exit-note.ts`, AFK-13589): its cause and the line it logged; null or absent where it left none, or the run didn't say. */
  exitCause?: string | null;
  exitReason?: string | null;
  /** Its container's exit code, Kubernetes's reason, signal and end, as the process after it read them from its pod (AFK-6322); absent where unread. Never its last lines. */
  termCode?: number | null;
  termReason?: string | null;
  termSignal?: number | null;
  termAt?: string | null;
}

/** One soak event on a staging place, as `soak_events` keeps it. */
export interface SoakEvent {
  id: string;
  productId: string;
  /** The staging target the candidate soaks on. */
  target: string;
  /** The candidate: the version that target's delivery carried. */
  version: string;
  kind: SoakEventKind;
  /** The journey round it followed, from 1: one of each kind per round. */
  round: number;
  state: SoakEventState;
  /** What a load run's output reported, each null where it printed none. */
  load: number | null;
  memoryMib: number | null;
  /** What the place's heap keeps, its memory outside it, and its Buffers and ArrayBuffers, in MiB, as a load run reported them (AFK-13490); null or absent where it printed none. */
  heapMib?: number | null;
  nativeMib?: number | null;
  externalMib?: number | null;
  crashes: number | null;
  stalls: number | null;
  /** The place's release proof of the version, as a load run reported it (AFK-5519); null where it printed none. */
  proof: SoakProof | null;
  /** The place's build of its own release, as a load run reported it (AFK-12618); null where it printed none. */
  build?: SoakBuildReport | null;
  /** The place's run of afk's own setup, as a load run reported it (AFK-14021); null or absent where it printed none. */
  setup?: SoakSetupReport | null;
  /** What the place keeps of each crash the run showed (AFK-13579), oldest first; null or absent where it printed no `ends` line. */
  ends?: SoakEndReport[] | null;
  /** A restart's declared tool call. */
  toolCallId: string | null;
  /** Why it failed or was lost, or a passed run's note. */
  error: string | null;
  startedAt: string;
  endedAt: string | null;
}

interface Row {
  id: string;
  product_id: string;
  target: string;
  version: string;
  kind: string;
  round: number;
  state: string;
  load: number | null;
  memory_mib: number | null;
  heap_mib?: number | null;
  native_mib?: number | null;
  external_mib?: number | null;
  crashes: number | null;
  stalls: number | null;
  proof: string | null;
  proof_todo: string | null;
  proof_cause: string | null;
  build: string | null;
  build_limit_bytes: number | string | null;
  build_peak_mib: number | null;
  ends?: SoakEndReport[] | string | null;
  setup?: SoakSetupReport | string | null;
  tool_call_id: string | null;
  error: string | null;
  started_at: string | Date;
  ended_at: string | Date | null;
}

const iso = (v: string | Date) => (v instanceof Date ? v : new Date(v)).toISOString();
const num = (v: number | string | null | undefined) => (v === null || v === undefined ? null : Number(v));

const STATES = new Set<string>(["running", "passed", "lost"]);
/** A row's state: one a later release writes reads as failed, never as a pass. */
const stateOf = (state: string): SoakEventState => (STATES.has(state) ? (state as SoakEventState) : "failed");

const BUILD_STATES = new Set<string | null>(["passed", "failed", "running", "unrun"]);

/** A row's build, as a load run reported it (AFK-12618); null where it printed none, or a word a later release writes. */
const buildOf = (r: Row): SoakBuildReport | null => (BUILD_STATES.has(r.build) ? { state: r.build as SoakBuildReport["state"], limitBytes: num(r.build_limit_bytes), peakMib: num(r.build_peak_mib) } : null);

/** A passed end's live heap, native and external memory, as their three columns (AFK-13490). */
const heldColumns = (p: { heapMib?: number | null; nativeMib?: number | null; externalMib?: number | null } | null) => [p?.heapMib ?? null, p?.nativeMib ?? null, p?.externalMib ?? null];

/** A passed end's build, as its three columns. */
const buildColumns = (b: SoakBuildReport | null | undefined) => [b?.state ?? null, b?.limitBytes ?? null, b?.peakMib ?? null];

/** A passed end's ends as the statement binds them: JSON text, or null where the run printed none. */
const endsParam = (p: { ends?: SoakEndReport[] | null } | null) => (p?.ends ? JSON.stringify(p.ends) : null);

/** A row's ends, which a driver hands back as JSON text or parsed; null where the run printed none. */
const endsOf = (r: Row): SoakEndReport[] | null => {
  const v: unknown = typeof r.ends === "string" ? JSON.parse(r.ends) : (r.ends ?? null);
  return Array.isArray(v) ? (v as SoakEndReport[]) : null;
};

/** A passed end's setup as the statement binds it: JSON text, or null where the run printed none. */
const setupParam = (p: { setup?: SoakSetupReport | null } | null) => (p?.setup ? JSON.stringify(p.setup) : null);

/** A row's setup, which a driver hands back as JSON text or parsed; null where the run printed none, or a state a later release writes. */
const setupOf = (r: Row): SoakSetupReport | null => {
  const v = (typeof r.setup === "string" ? JSON.parse(r.setup) : (r.setup ?? null)) as SoakSetupReport | null;
  if (!v || !BUILD_STATES.has(v.state)) return null;
  const text = (t: unknown) => (typeof t === "string" ? t : null);
  return { state: v.state, pods: Array.isArray(v.pods) ? v.pods.filter((p) => typeof p === "string") : [], cause: text(v.cause), why: text(v.why), tail: text(v.tail) };
};

const toEvent = (r: Row): SoakEvent => ({
  id: r.id,
  productId: r.product_id,
  target: r.target,
  version: r.version,
  kind: r.kind === "restart" ? "restart" : "load",
  round: Number(r.round),
  state: stateOf(r.state),
  load: num(r.load),
  memoryMib: num(r.memory_mib),
  heapMib: num(r.heap_mib),
  nativeMib: num(r.native_mib),
  externalMib: num(r.external_mib),
  crashes: num(r.crashes),
  stalls: num(r.stalls),
  proof:
    r.proof === "passed" || r.proof === "failed" || r.proof === "running" || r.proof === "unrun"
      ? { state: r.proof, todo: r.proof_todo, cause: r.proof === "unrun" && (r.proof_cause === "spent" || r.proof_cause === "cap") ? r.proof_cause : null }
      : null,
  build: buildOf(r),
  setup: setupOf(r),
  ends: endsOf(r),
  toolCallId: r.tool_call_id,
  error: r.error,
  startedAt: iso(r.started_at),
  endedAt: r.ended_at ? iso(r.ended_at) : null,
});

/** What a soak event ended with. */
export type SoakEventEnd =
  | { state: "passed"; load?: number | null; memoryMib?: number | null; heapMib?: number | null; nativeMib?: number | null; externalMib?: number | null; crashes?: number | null; stalls?: number | null; proof?: SoakProof | null; build?: SoakBuildReport | null; setup?: SoakSetupReport | null; ends?: SoakEndReport[] | null; toolCallId?: string | null; note?: string | null }
  | { state: "failed" | "lost"; error: string; toolCallId?: string | null };

/**
 * A candidate's soak events on a staging place (AFK-5515, part 5 of
 * AFK-5244's plan): what `staging-rounds.ts` runs between rounds, and what
 * the soak's load, restarts and readings lines read. One of each kind per
 * round, held by the table's key, so a claim made twice writes once.
 */
export function makeSoakEvents(db: PgDb) {
  return {
    /** Claim a round's event of one kind, running: null where it is already claimed. */
    async claimSoakEvent(input: { productId: string; target: string; version: string; kind: SoakEventKind; round: number }): Promise<SoakEvent | null> {
      const id = randomUUID();
      const r = await db
        .prepare(
          `INSERT INTO soak_events (id, product_id, target, version, kind, round, state) VALUES (?, ?, ?, ?, ?, ?, 'running')
           ON CONFLICT (product_id, target, version, kind, round) DO NOTHING`,
        )
        .run(id, input.productId, input.target, input.version, input.kind, input.round);
      if (r.changes === 0) return null;
      return toEvent((await db.prepare(`SELECT * FROM soak_events WHERE id = ?`).get(id)) as Row);
    },

    /** A running event ended. Whether it ended it. */
    async endSoakEvent(id: string, end: SoakEventEnd): Promise<boolean> {
      const p = end.state === "passed" ? end : null;
      const r = await db
        .prepare(
          `UPDATE soak_events SET state = ?, load = ?, memory_mib = ?, heap_mib = ?, native_mib = ?, external_mib = ?, crashes = ?, stalls = ?, proof = ?, proof_todo = ?, proof_cause = ?, build = ?, build_limit_bytes = ?, build_peak_mib = ?, setup = ?, ends = ?, tool_call_id = ?, error = ?, ended_at = statement_timestamp()
            WHERE id = ? AND state = 'running'`,
        )
        .run(
          end.state,
          p?.load ?? null,
          p?.memoryMib ?? null,
          ...heldColumns(p),
          p?.crashes ?? null,
          p?.stalls ?? null,
          p?.proof?.state ?? null,
          p?.proof?.todo ?? null,
          p?.proof?.cause ?? null,
          ...buildColumns(p?.build),
          setupParam(p),
          endsParam(p),
          end.toolCallId ?? null,
          end.state === "passed" ? (end.note ?? null) : end.error,
          id,
        );
      return r.changes > 0;
    },

    /** A candidate's events on a staging target, oldest first. */
    async soakEventsOf(productId: string, target: string, version: string): Promise<SoakEvent[]> {
      const rows = (await db
        .prepare(`SELECT * FROM soak_events WHERE product_id = ? AND target = ? AND version = ? ORDER BY started_at, seq`)
        .all(productId, target, version)) as Row[];
      return rows.map(toEvent);
    },

    /**
     * A version's events on a staging target where the version is named by
     * its commit, whole or abbreviated to 7 characters or more, as
     * `sameCommit` (`release-state.ts`) matches them: what the soak reads of
     * the version a later step runs, since a delivery's version and a load
     * run's can be the same commit at different lengths (AFK-12718). It seeks
     * the table's key on the commit's first 7 characters, a range every such
     * version sits in (hex sorts below `g`), so it walks only versions that
     * share them, however long the target's history. Oldest first.
     */
    async soakEventsOfCommit(productId: string, target: string, commit: string): Promise<SoakEvent[]> {
      if (commit.length < 7) return [];
      const head = commit.slice(0, 7);
      const rows = (await db
        .prepare(
          `SELECT * FROM soak_events WHERE product_id = ? AND target = ? AND version >= ? AND version < ?
            AND (starts_with(version, ?::text) OR starts_with(?::text, version)) AND length(version) >= 7
            ORDER BY started_at, seq`,
        )
        .all(productId, target, head, `${head}g`, commit, commit)) as Row[];
      return rows.map(toEvent);
    },

    /** Events a previous lifetime left running end lost, saying so: none of them can still be running, and none of it was the candidate's (AFK-12657). */
    async interruptSoakEvents(): Promise<number> {
      const r = await db
        .prepare(`UPDATE soak_events SET state = 'lost', error = 'afk restarted while it ran', ended_at = statement_timestamp() WHERE state = 'running'`)
        .run();
      return r.changes;
    },
  };
}

export type SoakEvents = ReturnType<typeof makeSoakEvents>;
