import { getHeapSpaceStatistics } from "node:v8";
import { keptBytes } from "./fold-cache";
import { memoKeeps } from "./read-memo";

/**
 * What the server's heap holds, keep by keep (AFK-12742): a count of each
 * in-process keep, read once a minute beside the heap in `server_readings`
 * (`server-readings.ts`), so a heap that climbs across a lead names what
 * climbs with it. The hold profiler refuses past a heap of 1,200 MB
 * (`stall-profile.ts`) and a heap snapshot holds the thread for seconds, so
 * this reads only what costs nothing to read:
 *
 * - **Each keep on `globalThis`** (`__afk…`, `__harness…`), where nearly every
 *   module keeps its state so that both of Next's bundles share it: a Map's
 *   or a Set's size, an array's length, and those of each field of an object
 *   holding them, as `__afkFoldCache.folds`. A field is read by its count,
 *   never walked. An object with more than {@link MAX_FIELDS} fields is a
 *   dictionary, read as its count of keys, never as its values: listing the
 *   keys is the one part of the reading that grows with what it reads.
 * - **The read memo by kind of key, and the sizes its answers noted when
 *   stored** (`memoKeeps`), and the kept folds' bytes as their budget counts
 *   them (`keptBytes`, AFK-11529).
 * - **V8's heap spaces** in use, and what lies outside the heap (`external`,
 *   `arrayBuffers`), in bytes.
 *
 * Names ending `bytes` or `size` are sizes; every other is a count.
 */

/**
 * The fields of one object on `globalThis` read, at most, before it is taken
 * as a dictionary. It protects the minute's tick from listing every field of
 * an object keyed by session, todo or request. A state object afk keeps there
 * holds a handful of named fields (`__afkReadMemoV3` holds 7,
 * `__afkServerReadings` 9), so 64 leaves room for any such object to grow
 * while anything past it can only be keyed by data.
 */
export const MAX_FIELDS = 64;

const KEEP_NAME = /^__(afk|harness)/;

/** A Map's or a Set's size, or an array's length; null for anything else. */
function counted(v: unknown): number | null {
  if (v instanceof Map || v instanceof Set) return v.size;
  if (Array.isArray(v)) return v.length;
  return null;
}

/** Each keep `root` holds under an afk name, counted, with each counted field of one that is an object. */
export function globalKeeps(root: object = globalThis): Record<string, number> {
  const out: Record<string, number> = {};
  for (const name of Object.getOwnPropertyNames(root)) {
    if (!KEEP_NAME.test(name)) continue;
    try {
      countInto(out, name, (root as Record<string, unknown>)[name]);
    } catch {
      // A getter that throws is a keep this reading can't count.
    }
  }
  return out;
}

/** One keep `v` under `name` into `out`: its count, else each counted field's, else, as a dictionary, its count of keys. */
function countInto(out: Record<string, number>, name: string, v: unknown): void {
  const n = counted(v);
  if (n !== null) {
    out[name] = n;
    return;
  }
  if (!v || typeof v !== "object") return;
  const fields = Object.keys(v);
  if (fields.length > MAX_FIELDS) {
    out[name] = fields.length;
    return;
  }
  for (const field of fields) {
    const f = counted((v as Record<string, unknown>)[field]);
    if (f !== null) out[`${name}.${field}`] = f;
  }
}

/** V8's heap spaces in use, and what lies outside the heap, in bytes. */
export function heapSpaces(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of getHeapSpaceStatistics()) out[`v8 ${s.space_name} bytes`] = s.space_used_size;
  const mem = process.memoryUsage();
  out["external bytes"] = mem.external;
  out["array buffers bytes"] = mem.arrayBuffers;
  return out;
}

/** Every keep as one reading reads it now. */
export function readKeeps(): Record<string, number> {
  return { ...globalKeeps(), ...memoKeeps(), "fold cache bytes": keptBytes(), ...heapSpaces() };
}
