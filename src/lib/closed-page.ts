import { TODO_KINDS, type ClosedTodoCursor, type ClosedTodoFilter, type TodoKind } from "./domain/todos";
import { keysOf } from "./todo-people";

/**
 * The closed half's paging, as a URL says it (AFK-724): the board's filter in
 * `kind=`, `by=`, `owner=` (AFK-1132) and `epics=`, the comma-separated values the page already
 * holds under the same names, its search in `q=` (AFK-833), and a page's
 * cursor as one opaque token.
 */

const KINDS: readonly (TodoKind | "none")[] = [...TODO_KINDS, "none"];

/** The filter a request names. An unknown word is dropped, as the board drops it. */
export function closedFilterOf(params: URLSearchParams): ClosedTodoFilter {
  const list = <T extends string>(name: string, values: readonly T[]): T[] => {
    const named = new Set((params.get(name) ?? "").split(","));
    return values.filter((v) => named.has(v));
  };
  const epics = (params.get("epics") ?? "").split(",").filter(Boolean);
  const words = (params.get("q") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  // Who filed it and whose it is name people by id, which no list can check:
  // an id nobody carries matches nothing, as the board shows it.
  return { kinds: list("kind", KINDS), by: keysOf(params.get("by")), owners: keysOf(params.get("owner")), epics, words };
}

/** A page's cursor as the token the next request sends. */
export function encodeClosedCursor(cursor: ClosedTodoCursor): string {
  return Buffer.from(JSON.stringify([cursor.closedAt, cursor.id])).toString("base64url");
}

/** The cursor a token names, or null where it names none a page could have sent. */
export function decodeClosedCursor(token: string | null): ClosedTodoCursor | null {
  if (!token) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      (value[0] === null || typeof value[0] === "string") &&
      typeof value[1] === "string"
    ) {
      return { closedAt: value[0], id: value[1] };
    }
  } catch {
    // Not a token this route wrote.
  }
  return null;
}
