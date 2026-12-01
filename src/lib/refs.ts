/**
 * Human refs: the durable, speakable name for a piece of intent — TODO-31,
 * AFK-12.
 *
 * A ref names a todo, an epic (AFK-205), or the exploration that drew one
 * (AFK-174), and none of them can move: a todo is born on a product and dies
 * there, an epic is homed where it was made, and an exploration is attached
 * where it started. Everything else that used to carry one — bugs, tasks,
 * features, initiatives, prototypes — left with the pivot to Client →
 * Product → Todo, and a product is addressed by its id. An exploration and an
 * epic take their numbers from the todos' counter, under their prefix, so the
 * shape below is the one shape there is.
 *
 * So a todo's prefix is *chosen* — per client, optionally overridden per
 * product (TODO-121) — rather than fixed by its kind. Everything below that
 * takes a `todoPrefixes` list is taking those chosen prefixes; TODO itself is
 * always known, which is what keeps every ref minted before this existed
 * resolving forever.
 *
 * The UUID stays the primary key and every foreign key's target; the ref is
 * the identity humans and agents speak. Numbers are never reused — see
 * ref_counters in store/identity.ts.
 */

import type { TodoPrefix } from "./domain/clients";

/** What a todo prefix falls back to when no client or product has chosen one. */
export const DEFAULT_TODO_PREFIX = "TODO";

/**
 * Letters only, and at least two of them: a one-letter prefix ("X-1") would
 * match ordinary prose, and digits invite the same trouble from the other end
 * ("H1-2024"). Eight is long enough for any client shorthand anyone will say
 * out loud.
 */
const PREFIX_SHAPE = /^[A-Z]{2,8}$/;

/**
 * Uppercase and check a chosen todo prefix, or throw saying why. The one
 * gate: the store, the API routes and the MCP tools all come through here, so
 * a prefix that reaches a row is a prefix the ref regex and the /todos/<ref>
 * resolver can both handle.
 *
 * Nothing is reserved any more. The kinds that used to own BUG and TASK are
 * gone, so a client that wants its todos called BUG-1 may have them — there is
 * no second kind left for the ref to be ambiguous with.
 */
export function normalizeTodoPrefix(input: string): string {
  const prefix = input.trim().toUpperCase();
  if (!PREFIX_SHAPE.test(prefix)) {
    throw new Error(
      `prefix must be 2–8 letters A–Z, got ${JSON.stringify(input.trim())}`,
    );
  }
  return prefix;
}

/**
 * Walk the chain — the product's own choice, else its client's, else TODO —
 * and say which rung answered. Pure, and the only place the order is written:
 * `todoPrefixFor` resolves one product against the database, while the tool
 * surfaces resolve a whole list against one `listClients()` read, and those
 * two agreeing is not something worth trusting to two copies of an `??`.
 *
 * The source is not decoration. A resolved prefix alone cannot be read: AFK
 * and LH look alike, and only the source says which one survives a rotation
 * of the client's. Every readout carries both for that reason.
 */
export function resolveTodoPrefix(
  own: string | null | undefined,
  client: string | null | undefined,
): { prefix: string; source: TodoPrefix["source"] } {
  if (own) return { prefix: own, source: "product" };
  if (client) return { prefix: client, source: "client" };
  return { prefix: DEFAULT_TODO_PREFIX, source: "default" };
}

/** Uppercased, deduplicated, prefix-shaped, with the default always present. */
function allPrefixes(todoPrefixes: readonly string[]): string[] {
  const seen = new Set<string>([DEFAULT_TODO_PREFIX]);
  for (const p of todoPrefixes) {
    const upper = p.trim().toUpperCase();
    if (PREFIX_SHAPE.test(upper)) seen.add(upper);
  }
  return [...seen];
}

/**
 * A bare ref in free text. Distinct prefixes are what make this safe to run
 * over every todo body and document without a link syntax — which is why the
 * chosen prefixes are passed in rather than the pattern matching any
 * uppercase-hyphen-digits shape: that would link UTF-8, ISO-8601 and GPT-4.
 * Case-insensitive on the way in; canonical form is uppercase.
 *
 * A factory, not a constant: a global regex carries `lastIndex` between calls,
 * and a shared one would skip matches in the next string it is used on.
 */
export function refPattern(todoPrefixes: readonly string[] = []): RegExp {
  return new RegExp(`\\b(${allPrefixes(todoPrefixes).join("|")})-(\\d+)\\b`, "gi");
}

/**
 * What ends a peer's name just before its ref: `<slug>/<job>/`, as
 * session-name.ts builds them (`afk/explore/AFK-1824`, `dev-2393/afk/do/AFK-34`).
 * Case-sensitive, since a slug and a job are lowercase: `AFK-1836/AFK-1837`
 * and a branch's `s/AFK-1835/x` are refs and keep their links.
 */
const PEER_NAME_HEAD = /(?:^|[^a-z0-9._-])[a-z0-9._-]+\/[a-z]+\/$/;

/** One ref found in free text: where it sits and its canonical form. */
export interface FoundRef {
  index: number;
  length: number;
  ref: string;
}

/**
 * Every ref in a string, by the chosen prefixes, for the two things that
 * turn them into pills: the prose auto-linker (remark-refs) and `RefText`.
 * A peer's name (afk/explore/AFK-1824) is an address, which already says the
 * job, so the ref at its end is not one (AFK-1839).
 */
export function findRefs(text: string, todoPrefixes: readonly string[] = []): FoundRef[] {
  const pattern = refPattern(todoPrefixes);
  const found: FoundRef[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (PEER_NAME_HEAD.test(text.slice(0, match.index))) continue;
    found.push({ index: match.index, length: match[0].length, ref: normalizeRef(match[0]) });
  }
  return found;
}

/** Uppercase, whitespace-trimmed. `todo-31` and `TODO-31` are the same ref. */
export function normalizeRef(input: string): string {
  return input.trim().toUpperCase();
}

/**
 * Does this text name that exact ref? `\b` on both ends is the same boundary
 * refPattern uses, and it is what keeps AFK-7 out of AFK-70 and AFK-7a.
 * Case-insensitive: `todo-31` and `TODO-31` are the same ref.
 *
 * A matcher for one known ref, where refPattern finds any ref in prose — the
 * two directions of the same rule, kept in one file so they cannot drift.
 * The store's mention queries narrow with LIKE and then decide with this: a
 * `%AFK-7%` scan also matches AFK-70, and only the boundary knows better.
 */
export function mentionsRef(text: string, ref: string): boolean {
  const escaped = normalizeRef(ref).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`, "i").test(text);
}

/** Parse one ref, whole-string. Returns null for a UUID or anything else. */
export function parseRef(
  input: string,
  todoPrefixes: readonly string[] = [],
): { prefix: string; number: number } | null {
  const m = /^([A-Z]{2,8})-(\d+)$/.exec(normalizeRef(input));
  if (!m) return null;
  if (!allPrefixes(todoPrefixes).includes(m[1])) return null;
  return { prefix: m[1], number: Number(m[2]) };
}

/**
 * True when the string is ref-shaped rather than a UUID. Deliberately a shape
 * check and not a lookup against the known prefixes: its one caller resolves
 * either identity to a UUID, and a chosen prefix it has never heard of must
 * still reach the ref column. An unknown ref simply finds no row.
 */
export function isRef(input: string): boolean {
  return /^[A-Z]{2,8}-\d+$/.test(normalizeRef(input));
}

/**
 * Where a ref lives in the app: /todos/TODO-46, the todo on its own page
 * (AFK-833), which resolves an epic's or an exploration's ref onward to where
 * it renders. A prefix nobody has
 * chosen resolves to null, which is what keeps UTF-8-shaped prose out of the
 * link renderer.
 */
export function refHref(
  input: string,
  todoPrefixes: readonly string[] = [],
): string | null {
  if (!parseRef(input, todoPrefixes)) return null;
  return `/todos/${normalizeRef(input)}`;
}
