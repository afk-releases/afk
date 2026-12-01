import { follow, sharedRead, type RequestNote } from "./request-note";
import { inCountedCall } from "./store/connection";
import { bumpCount, currentRecorder, noteTables, recordReads, type Generations, type Recorder } from "./store/reads";

/**
 * What every request passes, kept while what it read stands (AFK-3913,
 * Verification standard 2.27): the role world the hub's gate and the root
 * layout read, the link codes a chart Admin's sign-in checks, the scope a
 * route touches, who you are and the ref prefixes.
 *
 * A read is run with what it reads recorded, as a memoised route's is
 * (`store/reads.ts`): every table its statements name, and every table a
 * `db.cached` hit inside it names, at the generation each had. The next
 * call is answered from memory, with no statement, until any of those
 * generations moves. A write in this process bumps its tables before it
 * answers, so a role removed, a group mapping changed, a link code made or
 * spent, or a name changed is met by the very next request (Q2). Another
 * process's write bumps them as its NOTIFY is heard, and the store drops
 * everything kept when its LISTEN reconnects (`store/index.ts`).
 *
 * Unlike the read memo it doesn't hold hand nudges (`memoryVersion`): what
 * it keeps is the store's alone. Nothing stands longer than `GATE_KEEP_MS`,
 * as long as a sign-in is held (`HELD_MS` in `people.ts`). A read inside a
 * transaction, or in a call the suite counts cold, reads afresh, as
 * `db.cached` does. What decides reads afresh too (`loadRoleWorld`), so
 * only looks take what is kept.
 *
 * On `globalThis`: the proxy and the routes are bundled apart, and a write
 * either makes is judged by the one store's generations.
 */

/** How long a kept reading stands, at most, whatever is written. */
export const GATE_KEEP_MS = 60_000;

/** How many readings are kept, at most; the one read longest ago goes first. */
const MAX_KEPT = 2_000;

interface Read {
  generations: Generations;
  tables: string[];
  seen: number[];
}

interface Kept {
  value: unknown;
  at: number;
  until: number;
  reads: Read[];
}

interface State {
  kept: Map<string, Kept>;
  pending: Map<string, { bumps: number; note: RequestNote; done: Promise<Kept> }>;
}

const g = globalThis as unknown as { __afkGateKeptV1?: State; __afkConnection?: { db: { inTransaction(): boolean } } };

/** Whether this call runs inside a transaction on the platform's store (`store/bound/connection.ts`), whose reads nothing outside it may keep. */
function inTransaction(): boolean {
  return g.__afkConnection?.db.inTransaction() === true;
}

function state(): State {
  return (g.__afkGateKeptV1 ??= { kept: new Map(), pending: new Map() });
}

function stands(k: Kept, now: number): boolean {
  if (now >= k.until || now < k.at) return false;
  return k.reads.every((r) => r.tables.every((t, i) => r.generations.of(t) === r.seen[i]));
}

/** What a kept reading read, the computation it is used in read too: a memoised route stands on it. */
function pass(outer: Recorder | undefined, k: Kept): void {
  if (!outer) return;
  for (const r of k.reads) noteTables(outer, r.generations, r.tables, r.seen);
  outer.until = Math.min(outer.until, k.until);
}

/**
 * `read()`, kept under `key` until a table it read is written, for at most
 * `GATE_KEEP_MS`. Each caller gets a copy of its own. Calls that miss at once
 * share one read, so long as nothing at all was written since it began.
 */
export async function keptUntilWritten<T>(key: string, read: () => Promise<T>): Promise<T> {
  if (inCountedCall() || inTransaction()) return await read();
  const s = state();
  const outer = currentRecorder();
  const now = Date.now();
  const hit = s.kept.get(key);
  if (hit && stands(hit, now)) {
    pass(outer, hit);
    return structuredClone(hit.value) as T;
  }
  const bumps = bumpCount();
  const flying = s.pending.get(key);
  if (flying && flying.bumps === bumps) {
    const k = await follow(flying.note, flying.done);
    pass(outer, k);
    return structuredClone(k.value) as T;
  }
  const recorder: Recorder = { reads: new Map(), live: false, until: now + GATE_KEEP_MS };
  const { note, done } = sharedRead(async (): Promise<Kept> => {
    const value = await recordReads(recorder, read);
    return {
      value,
      at: now,
      // A reading of the live map isn't the store's to drop: it is never kept.
      until: recorder.live ? now : recorder.until,
      reads: [...recorder.reads].map(([generations, names]) => ({ generations, tables: [...names.keys()], seen: [...names.values()] })),
    };
  });
  const flight = { bumps, note, done };
  s.pending.set(key, flight);
  try {
    const k = await follow(note, done);
    s.kept.delete(key);
    // A reading that read nothing from the store has nothing to be dropped by: it isn't kept.
    if (k.reads.some((r) => r.tables.length > 1)) s.kept.set(key, k);
    if (s.kept.size > MAX_KEPT) s.kept.delete(s.kept.keys().next().value!);
    pass(outer, k);
    return structuredClone(k.value) as T;
  } finally {
    if (s.pending.get(key) === flight) s.pending.delete(key);
  }
}

/** Forget every kept reading: for tests. */
export function forgetGateKept(): void {
  state().kept.clear();
  state().pending.clear();
}
