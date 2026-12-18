import { NextResponse } from "next/server";
import type { RoleScope } from "./domain/jobs";
import type { Todo } from "./domain/todos";
import { actorFrom } from "./actor";

/**
 * What a Guest may do on a route the gate let them through on their own
 * item (AFK-14304, the Security standard's *Routes*), which the route's
 * handler holds them to, since the gate reads only the path: on a team's
 * item the holder's presses, and for its people answers typed in afk
 * alone; on an Ask assigned to them its Done and On it alone (AFK-14300),
 * beside Can't do this…, which has a route of its own. Anyone with a role there is held as before.
 */

/** Who presses, and whether they reach this scope only as a Guest, read afresh: null for anyone who isn't a person. */
async function guestOnly(req: Request, scope: RoleScope): Promise<{ id: string; name: string; only: boolean } | null> {
  const actor = await actorFrom(req);
  if (!actor) return null;
  const { loadRoleWorld, guestOnlyAt } = await import("./roles");
  return { ...actor, only: guestOnlyAt(await loadRoleWorld(), actor.id, scope) };
}

const refused = (error: string) => NextResponse.json({ error }, { status: 403 });

/** Whether the person pressing reaches this scope only as a Guest (AFK-14304), read afresh. */
export async function pressesAsGuest(req: Request, scope: RoleScope): Promise<boolean> {
  return (await guestOnly(req, scope))?.only === true;
}

/** Where a Guest may say they stand on an Ask assigned to them (AFK-14300). */
const GUEST_STATES = new Set<unknown>(["not_started", "on_it"]);

/** The keys a Guest's Done on an Ask may carry: closing it done, with the answers their pane holds, or anyway. */
const DONE_KEYS = new Set(["state", "outcome", "answers", "anyway"]);

/**
 * A Guest's change to an Ask, refused unless it is Done (AFK-14304), or
 * where they stand on it, Not started or On it (AFK-14300): Won't
 * do…, Send as work… and every other edit of the todo stay with those who
 * steer at its product. Null where it may go on.
 */
export async function guestTodoPress(req: Request, productId: string, body: Record<string, unknown>): Promise<{ refused: Response } | { asGuest: boolean }> {
  const who = await guestOnly(req, { kind: "product", id: productId });
  if (!who?.only) return { asGuest: false };
  const done = body.state === "closed" && body.outcome === "done" && Object.keys(body).every((k) => DONE_KEYS.has(k));
  // Where they stand on it (AFK-14300): Not started or On it, which `pressState` holds them to again.
  const stands = Object.keys(body).length === 1 && GUEST_STATES.has((body.person as { set?: unknown } | null)?.set);
  return done || stands ? { asGuest: true } : { refused: refused("As a Guest you press Done on an Ask assigned to you, set it On it, or press Can't do this…: its Admins do the rest.") };
}

/**
 * A todo route's answer as a Guest is sent it (AFK-14304): the todo cut to
 * what they read of their own Ask (`guestTodo`), and nothing else the
 * answer carried. Any answer that isn't the todo goes as it is.
 */
export async function guestAnswer(res: Response): Promise<Response> {
  if (!res.ok) return res;
  const body = (await res.json().catch(() => null)) as { todo?: Todo } | null;
  const { guestTodo } = await import("./guest-ask");
  return NextResponse.json(body?.todo ? { todo: guestTodo(body.todo) } : {}, { status: res.status });
}

/**
 * A Guest's press on a team's item (AFK-14304): its holder has the holder's
 * presses (raising, answering, the next conversation, and filing a
 * conversation or reading one again, AFK-14460), and one of its people
 * records answers typed in afk alone. Nothing else of the record.
 * Null where it may go on.
 */
export async function guestTeamRefusal(req: Request, teamId: string, act: TeamAct, body: Record<string, unknown>): Promise<Response | null> {
  const press = await guestTeamPress(req, teamId, act, body);
  return "refused" in press ? press.refused : null;
}

/** A press on a team's item, as a Guest's is held: raising, answering, a change to the record, or filing a conversation or reading one again. */
type TeamAct = "raise" | "answer" | "record" | "file";

/** `guestTeamRefusal`, saying too whether the press is a Guest's, whose answer then carries none of the record. */
export async function guestTeamPress(req: Request, teamId: string, act: TeamAct, body: Record<string, unknown>): Promise<{ refused: Response } | { asGuest: boolean }> {
  const refusal = await teamRefusal(req, teamId, act, body);
  return refusal === undefined ? { asGuest: false } : refusal ? { refused: refusal } : { asGuest: true };
}

/** Undefined where the presser isn't a Guest alone there, null where a Guest may, else the refusal. */
async function teamRefusal(req: Request, teamId: string, act: TeamAct, body: Record<string, unknown>): Promise<Response | null | undefined> {
  const { teamAt } = await import("./store/bound/teams");
  const team = await teamAt(teamId);
  if (!team) return undefined;
  const who = await guestOnly(req, { kind: "client", id: team.clientId });
  if (!who?.only) return undefined;
  const holds = team.holderId === who.id;
  if (act === "record") {
    const only = Object.keys(body).every((k) => k === "nextConversationAt");
    return holds && only ? null : refused("As a Guest you set the next conversation on a team you hold, and change nothing else of its record.");
  }
  if (holds) return null;
  return act === "answer" && body.how === "typed" ? null : refused(NOT_HOLDER[act]);
}

/** Why a press is refused to one of a team's people who holds Guest: theirs are answers typed in afk alone. */
const NOT_HOLDER: Record<Exclude<TeamAct, "record">, string> = {
  raise: "Its holder marks a request raised: as one of the team's people you record answers typed in afk.",
  answer: "As one of the team's people you record answers typed in afk.",
  file: "Its holder files a conversation with the team, or has afk read one again: as one of the team's people you record answers typed in afk.",
};
