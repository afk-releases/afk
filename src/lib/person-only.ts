import { HOLD_WORD } from "./holds";
import type { TodoHold } from "./domain/todos";
import { NextResponse } from "next/server";
import { personFrom, STEPS_DRIVER } from "./sign-in";
import { PROOF_SESSION_NAME, pressedByFrom } from "./proof-session";
import { unsealedTodoRefusal } from "./gateway/environment-driver";

/**
 * A person-only route's own refusal (AFK-1951, AFK-1909's plan, Derived):
 * a press that records a person's words, licenses writes or leads to placing
 * work is a person's alone, since an agent never poses as a person. A
 * session's token reaches no such route at all (`whoIs`), but an
 * environment's driver reaches the board's API as a Member (AFK-1367), so
 * the route refuses anything the proxy did not name as a person or the
 * Mac's own loopback — and a call no proxy named, which fails closed.
 */
export function notAPersonRefusal(req: Request, what: string): NextResponse | null {
  if (pressedByAPerson(req)) return null;
  return NextResponse.json({ error: `${what} is a person's press alone, never a session's, a driver's or a machine's` }, { status: 403 });
}

/**
 * Whether the proxy named a person, or the Mac's own loopback, as the one
 * pressing: what {@link notAPersonRefusal} lets through, for a route any
 * Member reaches that acts differently for a machine (AFK-12520).
 */
export function pressedByAPerson(req: Request): boolean {
  const who = personFrom(req);
  return who === "loopback" || !!who?.startsWith("person:");
}

/**
 * A proof's steps' refusal (AFK-7224, the Security standard's *Staging,
 * promotion and rollback*) on a route other drivers may take: Done, Decline
 * or reopening an ask or a trust todo answers an Inbox item, which stays a
 * person's act, and only the todo says it is held, never the path.
 */
export function stepsRefusal(req: Request, held: { ref: string; hold: string | null } | null | undefined): NextResponse | null {
  if (!held?.hold) return null;
  // Proof session, a proof's steps on a fixture board (AFK-9601), answers an ask's Done or Decline, and never a trust todo's.
  if (pressedByFrom(req)) {
    if (held.hold === "ask") return null;
    const error =
      held.hold === "trust"
        ? `${held.ref} is a trust todo: trust is accepted only through its Amendment, never by ${PROOF_SESSION_NAME} closing or reopening it`
        : `${held.ref} is ${HOLD_WORD[held.hold as TodoHold] ?? "a hold"}: closing or reopening it is a person's press, never ${PROOF_SESSION_NAME}'s`;
    return NextResponse.json({ error }, { status: 403 });
  }
  if (!personFrom(req)?.startsWith(STEPS_DRIVER)) return null;
  const what = HOLD_WORD[held.hold as TodoHold] ?? "a hold";
  return NextResponse.json({ error: `${held.ref} is ${what}: closing or reopening it answers an Inbox item, a person's press alone, never a proof's steps` }, { status: 403 });
}

/**
 * A proof's steps' refusal of a todo's text (AFK-10787, the Security
 * standard's *Staging, promotion and rollback*): on staging's fixture board
 * they file a todo past a proof's own size, or with acceptance criteria at
 * all (AFK-11905), only as a copy of an afk todo that `copy_for_replay`
 * vetted, under the hub's seal over exactly its title, body and criteria
 * (`unsealedTodoRefusal`). Anyone else files as before, and files no
 * criteria through this route, which take a seal alone.
 */
export function stepsTextRefusal(req: Request, text: { title: string; body: string; acceptance?: string; seal?: unknown }): NextResponse | null {
  if (!personFrom(req)?.startsWith(STEPS_DRIVER) && !pressedByFrom(req)) return criteriaRefusal(text.acceptance);
  const refused = unsealedTodoRefusal(text);
  return refused ? NextResponse.json({ error: refused }, { status: 403 }) : null;
}

/** Anyone's but a proof's steps' refusal of criteria on a todo's filing: they come only sealed, through the steps (AFK-11905). */
function criteriaRefusal(acceptance: string | undefined): NextResponse | null {
  return acceptance ? NextResponse.json({ error: "a todo's criteria are filed here only as copy_for_replay sealed them, through a proof's steps" }, { status: 403 }) : null;
}

/**
 * A proof's steps' refusal of a repo's settings (AFK-12862, on the
 * Security lead's answer): on staging's fixture board they switch a fixture
 * repo's toolchain, so a replay product's sessions run on its devcontainer,
 * and nothing else of it. Its push, lander, public, DCO, branches and pull
 * requests stay a person's (AFK-9217). Anyone else is answered as before.
 */
export function stepsRepoRefusal(req: Request, body: Record<string, unknown>): NextResponse | null {
  if (!personFrom(req)?.startsWith(STEPS_DRIVER)) return null;
  const others = Object.keys(body ?? {}).filter((k) => k !== "name" && k !== "toolchain");
  if (others.length === 0) return null;
  return NextResponse.json({ error: `a proof's steps set a repo's toolchain alone, never its ${others.join(", ")}` }, { status: 403 });
}

/**
 * A driver's refusal of a new product's connections (AFK-12989, the Security
 * standard's *Staging, promotion and rollback*): `POST /api/products`
 * refuses a driver, steps and Proof session included, any `connections` at
 * all, since nothing there marks a use as the steps' own. The same request
 * without them makes the product as before, and a proof's steps on
 * staging's fixture board then bind each use through the product's own
 * connections route (`steps-connections.ts`, AFK-13709), which a replay's
 * driver and steps without their session's ref never reach (`STEPS_NEVER`).
 */
export function driverConnectionsRefusal(req: Request, connections: unknown): NextResponse | null {
  if (!Array.isArray(connections) || connections.length === 0) return null;
  if (!personFrom(req)?.startsWith("driver:") && !pressedByFrom(req)) return null;
  return NextResponse.json({ error: "a driver never binds a new product's connections: make the product without them, then a person uses each from Settings, or a proof's steps bind each through the product's connections" }, { status: 403 });
}

/**
 * Proof session's refusal on a level's setting (AFK-13307, the Security
 * standard's amendment AFK-13643): a proof's steps on staging's fixture
 * board set a fixture product's pool and models alone, never a client's
 * or All clients'. Null for anyone else, and at a product's level.
 */
export function proofSessionLevelRefusal(req: Request, kind: "all" | "client" | "product", what: string): NextResponse | null {
  if (kind === "product" || !pressedByFrom(req)) return null;
  return NextResponse.json({ error: `afk refused this request: Proof session sets a fixture product's ${what} alone, never a client's or All clients'.` }, { status: 403 });
}
