import type { Actor } from "./domain/jobs";
import type { TodoCreator } from "./domain/todos";

/**
 * The todo board's two people cuts (AFK-1132, P5 of the multi-user plan):
 * *Created by* a person or a session, and *Owner*, yours, unowned or a
 * person. One key per row for each, so the open halves narrow in the
 * browser and the closed half on the server by the same words, in `?by=`
 * and `?owner=`.
 *
 * The chips are only ever the people on the rows the reader was already
 * sent, never a list of everyone on the hub: a name is personal data, and
 * the board is the reader's own reach.
 */

/** `?by=`'s word for every todo a session filed. */
export const BY_SESSION = "session";
/** `?by=`'s word for a todo filed by hand before its filer was recorded (AFK-1036): nobody's name to give it. */
export const BY_UNNAMED = "unnamed";
/** `?owner=`'s word for the rows nobody owns. */
export const UNOWNED = "none";

/** Who filed a row, as `?by=` names it, or null where it doesn't say (rows from before creators were kept). */
export function byKeyOf(t: { creator: TodoCreator | null; filer: Actor | null }): string | null {
  if (t.creator === "agent") return BY_SESSION;
  if (t.creator !== "human") return null;
  return t.filer?.id ?? BY_UNNAMED;
}

/** Whose a row is, as `?owner=` names it. */
export function ownerKeyOf(t: { owner: Actor | null }): string {
  return t.owner?.id ?? UNOWNED;
}

/** The words a `?by=` or `?owner=` holds. */
export function keysOf(param: string | null): string[] {
  return (param ?? "").split(",").filter(Boolean);
}

/**
 * `?by=`'s words before people (AFK-1132), so a link handed round before
 * still narrows: `agent` is a session's filing, `human` anyone's by hand.
 */
const BY_ANY_PERSON = "human";
const BY_AGENT = "agent";

/** Whether a row passes both cuts: an empty cut keeps everything. */
export function peopleMatch(
  t: { creator: TodoCreator | null; filer: Actor | null; owner: Actor | null },
  by: string[],
  owners: string[],
): boolean {
  const key = byKeyOf(t);
  const filed =
    by.length === 0 ||
    (key !== null && by.includes(key)) ||
    (t.creator === "agent" && by.includes(BY_AGENT)) ||
    (t.creator === "human" && by.includes(BY_ANY_PERSON));
  return filed && (owners.length === 0 || owners.includes(ownerKeyOf(t)));
}

/** A person a chip offers: who, and how many rows of the half carry them. */
export interface PersonChip extends Actor {
  n: number;
}

/**
 * The people a section offers, from the counts and the names the rows gave:
 * you first, then by name, and any pressed person no longer counted kept at
 * nought, so the filter you are looking through never silently goes.
 */
export function personChips(
  counts: Record<string, number>,
  names: Record<string, string>,
  youId: string | null,
  pressed: string[],
  words: readonly string[],
): PersonChip[] {
  const ids = new Set([...Object.keys(counts), ...pressed].filter((k) => !words.includes(k) && k !== BY_AGENT && k !== BY_ANY_PERSON));
  return [...ids]
    .map((id) => ({ id, name: names[id] ?? "Someone", n: counts[id] ?? 0 }))
    .sort((a, b) => (a.id === youId ? -1 : b.id === youId ? 1 : a.name.localeCompare(b.name)));
}

/** Counts by each cut over some rows, with the names the rows carry. */
export function peopleCounts(rows: { creator: TodoCreator | null; filer: Actor | null; owner: Actor | null }[]): {
  by: Record<string, number>;
  owners: Record<string, number>;
  names: Record<string, string>;
} {
  const by: Record<string, number> = {};
  const owners: Record<string, number> = {};
  const names: Record<string, string> = {};
  for (const t of rows) {
    const b = byKeyOf(t);
    if (b !== null) by[b] = (by[b] ?? 0) + 1;
    const o = ownerKeyOf(t);
    owners[o] = (owners[o] ?? 0) + 1;
    if (t.filer) names[t.filer.id] = t.filer.name;
    if (t.owner) names[t.owner.id] = t.owner.name;
  }
  return { by, owners, names };
}

/**
 * The closed half's WHERE for both cuts (AFK-1132), for either store:
 * `inList` is the store's way of saying "column IN this JSON array".
 */
export function peopleWhere(
  by: string[],
  owners: string[],
  inList: (column: string) => string,
): { parts: string[]; args: unknown[] } {
  const parts: string[] = [];
  const args: unknown[] = [];
  if (by.length > 0) {
    const ors: string[] = [];
    const ids = by.filter((k) => ![BY_SESSION, BY_UNNAMED, BY_AGENT, BY_ANY_PERSON].includes(k));
    if (by.includes(BY_SESSION) || by.includes(BY_AGENT)) ors.push("creator = 'agent'");
    if (by.includes(BY_ANY_PERSON)) ors.push("creator = 'human'");
    if (by.includes(BY_UNNAMED)) ors.push("(creator = 'human' AND creator_person_id IS NULL)");
    if (ids.length > 0) {
      ors.push(`(creator = 'human' AND ${inList("creator_person_id")})`);
      args.push(JSON.stringify(ids));
    }
    parts.push(`(${ors.join(" OR ")})`);
  }
  if (owners.length > 0) {
    const ids = owners.filter((k) => k !== UNOWNED);
    const ors: string[] = [];
    if (ids.length > 0) {
      ors.push(inList("owner_person_id"));
      args.push(JSON.stringify(ids));
    }
    if (owners.includes(UNOWNED)) ors.push("owner_person_id IS NULL");
    parts.push(`(${ors.join(" OR ")})`);
  }
  return { parts, args };
}
