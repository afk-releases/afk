/**
 * A todo's place is when it was filed (AFK-2910, ADR 0101): an order that
 * decides what starts, or what is handled first, takes the oldest filed
 * first, and a list a person or session reads shows the newest filed first.
 * This is the one decider for both, as SQL for the store's statements and
 * as a comparator for what sorts in memory, and the two agree.
 *
 * `created_at` is `statement_timestamp()`, so todos one statement writes (a
 * seed, a fixture, a multi-row insert) share a stamp; the real board holds
 * such ties. They break by the ref's number, which a product's counter hands
 * out in filing order, then by id, so the order is the same on every read.
 * The ref's number, never its text: as text AFK-999 sorts after AFK-1000.
 * The id compares bytewise (`COLLATE "C"`), as JavaScript compares strings.
 */

/** The SQL that orders todos oldest filed first, on the table alias `t` or none. */
export function oldestFiledSql(t = ""): string {
  const c = t ? `${t}.` : "";
  return `${c}created_at, substring(${c}ref from '[0-9]+$')::bigint, ${c}id COLLATE "C"`;
}

/** The SQL that orders todos newest filed first, on the table alias `t` or none. */
export function newestFiledSql(t = ""): string {
  const c = t ? `${t}.` : "";
  return `${c}created_at DESC, substring(${c}ref from '[0-9]+$')::bigint DESC, ${c}id COLLATE "C" DESC`;
}

interface Filed {
  id: string;
  ref: string | null;
  createdAt: string;
}

/** The ref's number, or Infinity where it has none, which sorts last as SQL's null does. */
function refNumber(ref: string | null): number {
  const m = ref ? /([0-9]+)$/.exec(ref) : null;
  return m ? Number(m[1]) : Infinity;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Oldest filed first, as `oldestFiledSql` orders. */
export function byFiling(a: Filed, b: Filed): number {
  const na = refNumber(a.ref);
  const nb = refNumber(b.ref);
  return cmp(a.createdAt, b.createdAt) || (na === nb ? 0 : na < nb ? -1 : 1) || cmp(a.id, b.id);
}

/** Newest filed first, as `newestFiledSql` orders. */
export function newestFiledFirst(a: Filed, b: Filed): number {
  return byFiling(b, a);
}
