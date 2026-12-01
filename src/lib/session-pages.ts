import { sessionPage, sessionsByIds, sessionsInScope } from "./store/bound/sessions";
import { verifyRoundsOf } from "./store/bound/verifications";
import { landingPicksOfRef } from "./store/bound/landings";
import { journeyRound } from "./journey-round";
import { liveSessions } from "./live-sessions";
import type { HarnessSession, LandingPick } from "./domain/sessions";
import type { SessionCursor, SessionScope } from "./domain/todos";

/**
 * A session list as a page (AFK-724): the latest few of a scope, with a way
 * to the ones before. Shared by every route that lists sessions under
 * something — a todo's, a product's todos', a role's — so they page alike.
 */

/** How many sessions a list sends at first, and per Load more. */
export const SESSION_PAGE = 20;

/** A page's cursor as the token the next request sends. */
export function encodeSessionCursor(cursor: SessionCursor): string {
  return Buffer.from(JSON.stringify([cursor.createdAt, cursor.id])).toString("base64url");
}

/** The cursor a token names, or null where it names none a page could have sent. */
export function decodeSessionCursor(token: string | null): SessionCursor | null {
  if (!token) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "string") {
      return { createdAt: value[0], id: value[1] };
    }
  } catch {
    // Not a token a route wrote.
  }
  return null;
}

/**
 * One page of a scope's sessions, oldest first as every session list reads
 * them, the token for the page before it, and how many the scope holds. `before=` names that token;
 * without it this is the latest page, and it also holds every session live
 * in the scope and the one `session=` names, whatever their age, so a list
 * never loses the row someone is looking at.
 */
export async function pagedSessions(
  scope: SessionScope,
  params: URLSearchParams,
): Promise<{ sessions: HarnessSession[]; more: string | null; total: number }> {
  const before = decodeSessionCursor(params.get("before"));
  const page = await sessionPage(scope, { before, limit: SESSION_PAGE });
  let sessions = page.sessions;
  if (!before) {
    const named = params.get("session");
    const pinned = [...liveSessions.listLive().map((s) => s.id), ...(named ? [named] : [])];
    const have = new Set(sessions.map((s) => s.id));
    const extra = (await sessionsInScope(scope, pinned.filter((id) => !have.has(id))));
    sessions = [...sessions, ...extra];
  }
  return {
    sessions: sessions.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)),
    more: page.more ? encodeSessionCursor(page.more) : null,
    // How many the scope holds, on the latest page.
    total: page.total,
  };
}

/**
 * A todo's sessions as Activity's region lists them (AFK-2289): its own page,
 * and on the latest page every Verify round's session too, each carrying the
 * round it read. A Verify is a session on the product that names the todo
 * (ADR 0095), so the todo's scope never holds it; a todo asks a few rounds,
 * so they all ride the latest page rather than paging with the Do's.
 * `total` stays the Do's count, the scope's: the rounds are not in it.
 *
 * The latest page carries every landing of the todo too (AFK-10697), in one
 * statement however many, with only what a picker row says; older pages
 * carry none.
 */
export async function todoSessionsPage(
  todo: { id: string; productId: string; ref: string },
  params: URLSearchParams,
): Promise<{ sessions: HarnessSession[]; more: string | null; total: number; landings?: LandingPick[] }> {
  const page = await pagedSessions({ kind: "todo", todoId: todo.id }, params);
  if (params.get("before")) return page;
  const [rounds, landings] = await Promise.all([
    verifyRoundsOf([todo.id]).then((all) => all.filter((r) => r.sessionId !== null)),
    landingPicksOfRef(todo.productId, todo.ref),
  ]);
  if (rounds.length === 0) return { ...page, landings };
  const byId = await sessionsByIds(rounds.map((r) => r.sessionId!));
  const verifiers = rounds.flatMap((r) => {
    const s = byId.get(r.sessionId!);
    return s ? [{ ...s, verify: journeyRound(r) }] : [];
  });
  const ids = new Set(verifiers.map((s) => s.id));
  return {
    ...page,
    sessions: [...page.sessions.filter((s) => !ids.has(s.id)), ...verifiers].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    ),
    landings,
  };
}
