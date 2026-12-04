import { AsyncLocalStorage } from "node:async_hooks";

/**
 * What a read depended on, for the derived memo (AFK-729, ADR 0062): every
 * table a computation's statements named, so a later request can tell, with
 * no SQL, whether anything it read has been written since.
 *
 * The store keeps a `Generations` and bumps it from the statements it runs,
 * in `connection.ts` (which `db.cached` has read since AFK-653). A
 * computation run inside `recordReads` collects, per store, the tables its
 * statements named; `read-memo.ts` keeps that beside the answer.
 */

/** Per table, a count of the writes seen; and a count of writes whose tables could not be read. */
export class Generations {
  private readonly counts = new Map<string, number>();
  /** Bumped by a write that touches everything: a script, a DELETE with no table. */
  everything = 0;

  /** A table's count; `*` is `everything`, which every read depends on. */
  of(table: string): number {
    return table === "*" ? this.everything : (this.counts.get(table) ?? 0);
  }

  bump(tables: readonly string[] | "all"): void {
    shared().bumps++;
    if (tables === "all") {
      this.everything++;
      return;
    }
    for (const t of tables) this.counts.set(t, this.of(t) + 1);
  }
}

/**
 * This module's state, on `globalThis`: Next can load a module once per
 * bundle, and the store (made once, by whichever bundle came first) must
 * record into the same context the memo reads, or a computation would
 * record nothing and its memo would stand on no tables at all.
 */
interface Shared {
  /** Every bump in this process, on any store: a computation that saw none can trust what it read at its start. */
  bumps: number;
  recording: AsyncLocalStorage<Recorder>;
  named: Map<string, string[]>;
}

const g = globalThis as unknown as { __afkReads?: Shared };

function shared(): Shared {
  return (g.__afkReads ??= { bumps: 0, recording: new AsyncLocalStorage<Recorder>(), named: new Map() });
}

export function bumpCount(): number {
  return shared().bumps;
}

export interface Recorder {
  /**
   * Per store, the names its statements used, each at the generation it had
   * when first used: a write before the read is in what was read, and one
   * after it moves the generation past what is kept here.
   */
  reads: Map<Generations, Map<string, number>>;
  /** Whether the computation read the live map (`session-manager.ts`). */
  live: boolean;
  /** When the soonest time-bound answer it used runs out, as epoch ms. */
  until: number;
  /**
   * The soonest time an answer it used names afk reading something again
   * (`standUntil`), as epoch ms: one that settles to its net is still never
   * answered past it (AFK-12538). Absent where none was named.
   */
  stand?: number;
}

/** Run `fn`, collecting what it reads into `recorder`. */
export function recordReads<T>(recorder: Recorder, fn: () => Promise<T>): Promise<T> {
  return shared().recording.run(recorder, fn);
}

/**
 * Run `fn` outside whatever computation this call is part of, so what it
 * reads is not that computation's: work a read starts and does not wait on,
 * such as Overview's once-a-minute figures (AFK-979).
 */
export function outsideReads<T>(fn: () => T): T {
  return shared().recording.exit(fn);
}

/** The recorder of the computation this call is part of, if any. */
export function currentRecorder(): Recorder | undefined {
  return shared().recording.getStore();
}

/**
 * Every identifier a statement names, lower-cased: a superset of its tables.
 * Reading FROM and JOIN alone would miss `FROM a, b`, a CTE's body and a
 * subquery's; an identifier that is a column or a keyword names no table
 * anything writes, so its generation never moves and it costs a lookup.
 */
export function namesIn(text: string): string[] {
  const named = shared().named;
  let names = named.get(text);
  if (!names) {
    names = [...new Set([...text.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)].map((m) => m[0].toLowerCase()))];
    if (named.size > 10_000) named.clear();
    named.set(text, names);
  }
  return names;
}

/** A statement about to run: inside a recorded computation, its tables are noted. */
export function noteStatement(generations: Generations, text: string): void {
  const r = currentRecorder();
  if (!r) return;
  noteTables(r, generations, namesIn(text));
}

/**
 * Tables a read depended on: a statement's, or a `db.cached` hit's, at their
 * generations now; or an answer used inside this one, at the generations it
 * was read at (`seen`). The oldest generation of a table wins.
 */
export function noteTables(
  r: Recorder | undefined,
  generations: Generations,
  tables: readonly string[],
  seen?: readonly number[],
): void {
  if (!r) return;
  let kept = r.reads.get(generations);
  if (!kept) {
    r.reads.set(generations, (kept = new Map()));
    kept.set("*", generations.everything);
  }
  tables.forEach((t, i) => {
    const at = seen ? seen[i] : generations.of(t);
    const had = kept.get(t);
    if (had === undefined || at < had) kept.set(t, at);
  });
}

/** The computation read the live map. */
export function noteLive(): void {
  const r = currentRecorder();
  if (r) r.live = true;
}
