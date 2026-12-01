/**
 * The todos a turn served (AFK-1945): what a manager's spend is charged to.
 *
 * Every wake of a role or an exploration already writes an event naming what
 * woke it, before the turn it starts ends in a `result`. This reads those
 * events, the ones logged since the session's last charged turn, and the
 * `result` itself, and names the refs they serve:
 *
 * - `questions_routed`'s `todo`: a Do's questions, a loose end, a held
 *   delivery, routed to its origin or a role;
 * - `peer_message_revived`'s `todo` (not its `session`, which names a
 *   session rather than a todo);
 * - `readiness_asked`'s `todos`, the ops manager's readiness list, cold
 *   wake included;
 * - a Do's message: the `result`'s `origin`, or a relayed peer message's
 *   `from`, naming a sender `…/do/<ref>`.
 *
 * A turn a person typed into serves none of them: it is theirs. A wake's own
 * first prompt is written as a `user_input` too, so it carries `wake` and is
 * not read as typed. Pure, so the live charge, the adoption backfill, the
 * whole-log backfill and the history stamp all name a turn alike; which
 * events fall in the turn is each writer's, and the refs are resolved to
 * todos by the store (`spend.ts`), since a ref may name a session.
 */

/** One event as stored in `session_events`: its type and payload. */
export interface TurnEvent {
  type: string;
  payload: unknown;
}

/** The event types a turn's subject is read from: low-volume, never `sdk`. */
export const SUBJECT_EVENTS = [
  "questions_routed",
  "peer_message_revived",
  "readiness_asked",
  "peer_message_relayed",
  "user_input",
] as const;

/** A Do's session name, `<product>/do/<ref>`, as ListAgents and `origin` carry it. */
const DO_NAME = /\/do\/([A-Za-z][A-Za-z0-9]*-\d+)$/;

/** A payload as the store hands it back: an object, or its JSON text. */
function parsed(payload: unknown): unknown {
  if (typeof payload !== "string") return payload;
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

const field = (payload: unknown, key: string): unknown => {
  const p = parsed(payload);
  return p && typeof p === "object" ? (p as Record<string, unknown>)[key] : undefined;
};

/** The Do's ref a sender's name carries, or null where it is not a Do's. */
export function doRefOf(name: unknown): string | null {
  return typeof name === "string" ? (DO_NAME.exec(name.trim())?.[1] ?? null) : null;
}

/**
 * The refs a turn served, each once, in the order they reached it: empty
 * where a person typed into it or nothing named a todo. `origin` is the
 * `result`'s own (`SDKMessageOrigin`), where the CLI gave one.
 */
export function turnSubject(events: readonly TurnEvent[], origin?: unknown): string[] {
  const refs: string[] = [];
  const add = (ref: unknown) => {
    if (typeof ref === "string" && ref && !refs.includes(ref)) refs.push(ref);
  };
  for (const e of events) {
    switch (e.type) {
      case "user_input":
        if (field(e.payload, "wake") !== true) return [];
        break;
      case "questions_routed":
      case "peer_message_revived":
        add(field(e.payload, "todo"));
        break;
      case "readiness_asked": {
        const todos = field(e.payload, "todos");
        if (Array.isArray(todos)) todos.forEach(add);
        break;
      }
      case "peer_message_relayed":
        add(doRefOf(field(e.payload, "from")));
        break;
    }
  }
  if (field(origin, "kind") === "peer") add(doRefOf(field(origin, "name")) ?? doRefOf(field(origin, "from")));
  return refs;
}

/** A todo a ref names, with the client its product belongs to. */
export interface SubjectTodo {
  id: string;
  clientId: string | null;
}

/**
 * The todos a turn is charged to, from the refs it served: those that name a
 * todo, on the session's own client. A ref naming a session (an
 * exploration's) names no todo, and a todo on another client's product is
 * left out, since that client paid nothing and clients stay apart. One todo
 * is stamped on the row; several share it equally (`spend_shares`).
 */
export function turnTodos(refs: readonly string[], todos: ReadonlyMap<string, SubjectTodo>, clientId: string | null): string[] {
  const ids: string[] = [];
  for (const ref of refs) {
    const todo = todos.get(ref);
    if (todo && clientId !== null && todo.clientId === clientId && !ids.includes(todo.id)) ids.push(todo.id);
  }
  return ids;
}
