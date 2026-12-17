import { needsClosure } from "./store/bound/needs";
import { sessionsByIds } from "./store/bound/sessions";
import { byFiling } from "./filing-order";
import { isLiveStatus, isRetiredMode, type SessionStatus, type StoredTodoMode } from "./domain/sessions";
import { type Todo, type ListedTodo } from "./domain/todos";
import { isAbandoned, isMet } from "./needs";
import { parkedColumn, placeRefusal, waitingOf } from "./standing";
import { restIdsOver, waitChainsFor } from "./activity";
import { type WaitChain } from "./domain/route-contracts";

/**
 * A todo's needs, read for the order (AFK-253; AFK-1184, ADR 0084): what a
 * press of Place brings along, what its work waits on, and whether a todo
 * in the order is stalled. All derived at read from todo state, the needs edges,
 * the order and the manager's live map.
 *
 * The closure of a todo is its unmet needs, transitively. The walk goes
 * through every open one whatever it carries — a placed need whose own need
 * was added later is exactly the case the press must name — and stops at a
 * closed one, which is either met or abandoned.
 *
 * It stops at an open hold too (AFK-525): an ask or a trust todo is never
 * placed, since nothing starts a Do on it, and never blocks, since it lifts
 * itself — its check passing, or the sitting accepting its amendment — and
 * the sitting already shows it. So placing work that waits on one places
 * the work alone, and the work is not stalled while it waits.
 */

/** Why a need in the closure takes a decision, in its one word: Place leaves it as it is, and the placed work waits on it (AFK-12885). */
export type ReadyBlock = "iced" | "scheduled" | "stopped" | "parked" | "won't do";

/**
 * A need that will not finish by itself and takes a human's decision:
 * abandoned, or by its standing (`standing.ts`, AFK-2011) stopped by a
 * person, iced, scheduled, or parked — on Activity with nothing live, where
 * Activity would put its card in Needs you (`parkedColumn`, AFK-10663). Null
 * for one that will, or can be marked.
 *
 * A stopped need (AFK-1184) waits for a person's Start whatever its row's
 * place, so it stalls what needs it (AFK-1988's row of AFK-2011), as
 * `stuckChains` already read it, and Place leaves it as it is.
 *
 * A Do parked on a wait that lifts without a person — its own Verify or
 * landing, a clock, a role's or a session's answer, a delivery whose chain
 * ends at work — is not a decision, so it neither waits on a person nor
 * stalls what needs it. One parked on a person's act — a card, the sitting, an
 * Accept, an install, a widening, a chain that ends at one, or nothing that
 * will wake it — reads `parked`. `parks` is the board's reading of each
 * (`readParks`); a need missing from it reads as Activity reads a card
 * with no chain, neither due nor held.
 */
export function readyBlock(
  need: Pick<ListedTodo, "id" | "state" | "outcome" | "icedAt" | "surfacesOn" | "onActivityAt" | "stoppedAt" | "hold" | "awaits" | "waitOn" | "waitMetAt" | "restAt" | "restFor">,
  liveOn: ReadonlySet<string>,
  parks: Parks = NO_PARKS,
): ReadyBlock | null {
  if (isAbandoned(need)) return "won't do";
  if (need.state !== "open") return null;
  if (liveOn.has(need.id)) return null;
  if (need.onActivityAt !== null) {
    // Owed answers are read only of a met wait, which `listDueRests` already names due or held.
    const column = parkedColumn(need, parks.chains.get(need.id) ?? null, false, parks.due.has(need.id), parks.held.has(need.id));
    return column === "needs_you" ? "parked" : null;
  }
  const waiting = waitingOf(need, 0);
  return waiting === "stopped" || waiting === "iced" || waiting === "scheduled" ? waiting : null;
}

/**
 * The board's parks as Activity reads them, for `readyBlock` (AFK-10663):
 * the Dos whose wait is over (`due`, AFK-775) and those an open need holds
 * past it (`held`, AFK-2787), as `restIdsOver` reads them, and where each
 * parked Do's chain of waits ends (`chains`, AFK-1923).
 */
export interface Parks {
  due: ReadonlySet<string>;
  held: ReadonlySet<string>;
  chains: ReadonlyMap<string, WaitChain>;
}

const NO_PARKS: Parks = { due: new Set(), held: new Set(), chains: new Map() };

/** `Parks` for these needs: the parked ones among them, with nothing live on them. */
async function readParks(needs: Iterable<ListedTodo>, liveOn: ReadonlySet<string>, now: number): Promise<Parks> {
  const parked = new Map<string, ListedTodo>();
  for (const n of needs) if (n.state === "open" && n.onActivityAt !== null && !liveOn.has(n.id)) parked.set(n.id, n);
  if (parked.size === 0) return NO_PARKS;
  const { due, held } = await restIdsOver(now);
  // Read only where one of them waits on a chain (a todo, its needs, a session, a delivery) or is held: a Verify, a landing or a clock reads none.
  return { due, held, chains: await waitChainsFor([...parked.values()], held) };
}

/** What a press of Place on one todo meets. */
export interface ReadyClosure {
  /** The open needs, neither in the order nor started, whose rows the press places too — oldest filed first. */
  marks: ListedTodo[];
  /** The needs that take a decision, which the press leaves as they are and its work waits on, each with its word — oldest filed first. */
  blockedBy: { todo: ListedTodo; why: ReadyBlock }[];
}

/**
 * Whether a todo in the order cannot progress by itself: something in its
 * closure is a blocker, or open and outside the order. A todo outside the
 * order is never stalled — it is simply not queued.
 */
export function isStalled(queued: boolean, closure: ReadyClosure): boolean {
  return queued && (closure.marks.length > 0 || closure.blockedBy.length > 0);
}

/**
 * The closure of each of these todos, keyed by id. The edges come in one
 * recursive read for every root at once (AFK-721), so a board costs the same
 * two statements whatever its size or depth; `known` is the todos the caller
 * already holds, which that read need not fetch again. `inOrder` is every
 * todo in some product's order (`ProductOrder.inOrder`).
 */
export async function readyClosures(
  todoIds: string[],
  liveOn: ReadonlySet<string>,
  inOrder: ReadonlySet<string>,
  known: ListedTodo[] = [],
  now = Date.now(),
): Promise<Map<string, ReadyClosure>> {
  return await readyClosuresOver(await needsClosure(todoIds, known), todoIds, liveOn, inOrder, now);
}

/** `readyClosures` over the edges `needsClosure` already read, for a caller that read them first. */
export async function readyClosuresOver(
  reached: ReadonlyMap<string, ListedTodo[]>,
  todoIds: string[],
  liveOn: ReadonlySet<string>,
  inOrder: ReadonlySet<string>,
  now = Date.now(),
): Promise<Map<string, ReadyClosure>> {
  // A rest an open need holds (AFK-1921) is where that need's chain ends, as Activity reads it.
  const parks = await readParks([...reached.values()].flat(), liveOn, now);
  const needsOf = new Map<string, ListedTodo[]>();
  for (const [id, needs] of reached) needsOf.set(id, needs.filter((n) => !isMet(n)));

  const out = new Map<string, ReadyClosure>();
  for (const rootId of new Set(todoIds)) {
    const seen = new Set<string>([rootId]);
    const marks: ListedTodo[] = [];
    const blockedBy: ReadyClosure["blockedBy"] = [];
    const stack = [rootId];
    while (stack.length > 0) {
      for (const need of needsOf.get(stack.pop()!) ?? []) {
        if (seen.has(need.id)) continue;
        seen.add(need.id);
        if (need.state === "open" && need.hold !== null) continue;
        const why = readyBlock(need, liveOn, parks);
        if (why) blockedBy.push({ todo: need, why });
        else if (!inOrder.has(need.id) && need.onActivityAt === null) marks.push(need);
        if (need.state === "open") stack.push(need.id);
      }
    }
    marks.sort(byFiling);
    blockedBy.sort((a, b) => byFiling(a.todo, b.todo));
    out.set(rootId, { marks, blockedBy });
  }
  return out;
}

/** One todo's closure. */
export async function readyClosure(todoId: string, liveOn: ReadonlySet<string>, inOrder: ReadonlySet<string>): Promise<ReadyClosure> {
  return (await readyClosures([todoId], liveOn, inOrder)).get(todoId)!;
}

/**
 * Why this todo itself cannot be put in the order, read once for a human's
 * Place (`POST /api/todos/[id]/place`).
 */
export function readySelfBlock(
  todo: Pick<ListedTodo, "state" | "onActivityAt" | "stoppedAt" | "icedAt" | "surfacesOn" | "hold" | "awaits">,
): string | null {
  switch (placeRefusal(todo)) {
    case "closed":
      return "only an open todo can be placed";
    case "ask":
      return "it is an ask — its next step is the user's, never a Do's";
    case "trust":
      return "it is a trust todo — it closes when its amendment is accepted, never by a Do";
    case "issue":
      return "it is a linked todo — it waits on another team's issue, never a Do";
    case "request":
      return "it is a request — it waits on another team's answer, never a Do";
    case "activity":
      return "it is on Activity — already started";
    case "iced":
      return "it is iced — thaw it first";
    case "scheduled":
      return "it is scheduled — surface it first";
    case null:
      return null;
  }
}

/**
 * The live sessions on todos: which todo each is on, and whether it is a Do.
 * The map says what is live — `listLive` carries ended ones too, so the status
 * is asked — and the row, which never changes on these fields, says what it
 * is. Never the `sessions` table for liveness: rows lie about that (ADR 0003).
 *
 * `answering` is a Do the platform woke only to answer another Do's
 * questions (`wokenByRoute`, AFK-673): live, but not at work on its own todo,
 * so it holds no Do slot. The user speaking to it clears the flag, and it
 * counts again.
 */
/** A live session as the live map lists it, with what it holds of itself where it does (AFK-726). */
export interface LiveSessionView {
  id: string;
  status: SessionStatus;
  wokenByRoute?: boolean;
  known?: { altitude: string; attachId: string; mode: StoredTodoMode | null } | null;
}

export async function liveTodoSessions(
  liveSessions: LiveSessionView[],
): Promise<{ todoId: string; sessionId: string; isDo: boolean; answering: boolean }[]> {
  // What a live session holds of itself from birth (AFK-726); the rest read
  // in one statement (AFK-721), and none at all when every one is known.
  const unknown = liveSessions.filter((s) => isLiveStatus(s.status) && !s.known).map((s) => s.id);
  return liveTodoSessionsOf(liveSessions, unknown.length > 0 ? await sessionsByIds(unknown) : new Map());
}

/**
 * `liveTodoSessions` given the rows of the sessions not `known` (AFK-2177),
 * for a read that has them already: the Working menu reads every row it
 * names in one pass.
 */
export function liveTodoSessionsOf(
  liveSessions: LiveSessionView[],
  rows: ReadonlyMap<string, { altitude: string; attachId: string; mode: StoredTodoMode | null }>,
): { todoId: string; sessionId: string; isDo: boolean; answering: boolean }[] {
  const out: { todoId: string; sessionId: string; isDo: boolean; answering: boolean }[] = [];
  for (const live of liveSessions) {
    if (!isLiveStatus(live.status)) continue;
    const row = live.known ?? rows.get(live.id);
    if (!row || row.altitude !== "todo") continue;
    out.push({
      todoId: row.attachId,
      sessionId: live.id,
      isDo: !isRetiredMode(row.mode),
      answering: live.wokenByRoute === true,
    });
  }
  return out;
}

/** The live Dos that hold a Do slot, for both caps and the pill: every live Do but one only answering (AFK-673). */
export function slotDos<T extends { isDo: boolean; answering: boolean }>(liveTodos: T[]): T[] {
  return liveTodos.filter((s) => s.isDo && !s.answering);
}
