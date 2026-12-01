/**
 * Structural sharing for a refetched JSON payload (AFK-725): `next`, with every
 * part of it that is deep-equal to the same part of `prev` replaced by `prev`'s
 * own object. A wholly unchanged answer comes back as `prev` itself, so the
 * state write that follows is a no-op React skips; a partly changed one keeps
 * the identity of every unchanged row, so a memoised row skips its render.
 *
 * TanStack Query's `replaceEqualDeep`, cut to what `res.json()` can produce —
 * plain objects, arrays and primitives — with array items matched by `id`
 * (or a Backlog row's `todo.id`) before position.
 */
export function shareEqual<T>(prev: T, next: T): T {
  if (Object.is(prev, next)) return prev;
  if (Array.isArray(prev) && Array.isArray(next)) {
    // Rows are matched by their id where they have one, so a row that moved
    // — everything below an insertion, a drag — keeps its identity too.
    const byKey = new Map<string, unknown>();
    for (const item of prev) {
      const key = keyOf(item);
      if (key !== null) byKey.set(key, item);
    }
    let same = prev.length === next.length;
    const out = next.map((item, i) => {
      const key = keyOf(item);
      const match = key !== null && byKey.has(key) ? byKey.get(key) : i < prev.length ? prev[i] : undefined;
      const shared = match === undefined ? item : shareEqual(match, item);
      if (shared !== prev[i]) same = false;
      return shared;
    });
    return (same ? prev : out) as T;
  }
  if (isPlain(prev) && isPlain(next)) {
    const prevKeys = Object.keys(prev);
    const nextKeys = Object.keys(next);
    let same = prevKeys.length === nextKeys.length;
    const out: Record<string, unknown> = {};
    for (const key of nextKeys) {
      const shared = key in prev ? shareEqual(prev[key], next[key]) : next[key];
      if (!(key in prev) || shared !== prev[key]) same = false;
      out[key] = shared;
    }
    return (same ? prev : out) as T;
  }
  return next;
}

function isPlain(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** A row's identity across refetches: its `id`, or the `id` of the todo it carries. */
function keyOf(item: unknown): string | null {
  if (!isPlain(item)) return null;
  if (typeof item.id === "string") return `id:${item.id}`;
  if (isPlain(item.todo) && typeof item.todo.id === "string") return `todo:${item.todo.id}`;
  return null;
}
