/**
 * The hub reads what an agent sends field by field, so nothing else of the
 * body reaches it (AFK-2014). Each reader is a table with one entry for every
 * key of the declared type, written `satisfies Fields<T>`: a key added to the
 * type without a reader, or a reader for a key it doesn't declare, fails the
 * typecheck, so a new field can't be dropped by a reader that forgot it, as
 * AFK-966's warm pools and AFK-1292's pools once were.
 */
export type Fields<T> = { [K in keyof Required<T>]: (v: unknown, body: Record<string, unknown>) => unknown };

/** What a table reads: each key its reader's answer. */
export type Read<R> = { [K in keyof R]: R[K] extends (...a: never[]) => infer V ? V : never };

/**
 * A body read through its table. Each reader is given its own key's value and
 * the whole body; a key whose reader answers `undefined` is left out, as an
 * agent from before that field sends none.
 */
export function readFields<R extends Record<string, (v: unknown, body: Record<string, unknown>) => unknown>>(table: R, v: unknown): Read<R> {
  const body = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  for (const [k, read] of Object.entries(table)) {
    const value = read(body[k], body);
    if (value !== undefined) out[k] = value;
  }
  return out as Read<R>;
}

/** An object, or none. */
export const objectOf = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
