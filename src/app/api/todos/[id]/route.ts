import { NextResponse } from "next/server";
import { guestAnswer, guestTodoPress } from "@/lib/guest-acts";
import { getTodo, liftTodoStop, setTodoIced, setTodoIncident, setTodoAwait, setTodoSurfacesOn } from "@/lib/store/bound/products";
import { setMilestone } from "@/lib/store/bound/roadmap";
import { setTodoState } from "@/lib/store/bound/todo-writes";
import { incidentProblem, byPersonIf } from "@/lib/domain/todos";
import { closeDone, refusedAt } from "@/lib/ask-close";
import { decline } from "@/lib/ask-send-back";
import { actorFrom } from "@/lib/actor";
import { bringByPerson, bringNeedsAlong } from "@/lib/place";
import { sightFrom } from "@/lib/access";
import { scheduleBlock, surfacesOnProblem } from "@/lib/scheduled";
import { dayKey } from "@/lib/board-calendar";
import { liftedByHandLine } from "@/lib/awaits";
import { liveTodoIds, todoPaneFor } from "@/lib/todo-maps";
import { readRoute } from "@/lib/read-memo";
import { paneFor } from "@/lib/ref-sight";
import { nudgeTick } from "@/lib/ready-sweep";
import { stepsRefusal } from "@/lib/person-only";
import { pressedByFrom } from "@/lib/proof-session";
import { writtenAt } from "@/lib/written-at";
import { requestPressed } from "@/lib/requests/press";
import { requestFor } from "@/lib/requests/view";
import { personPatch, saysWhereTheyStand } from "@/lib/person-state/route";
import { personFrom, personIdOf } from "@/lib/sign-in";
import type { TodoPane } from "@/lib/domain/route-contracts";
import type { Todo } from "@/lib/domain/todos";
import type { Actor } from "@/lib/domain/jobs";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * One todo whole, by id or ref, with what its pane draws (AFK-724): what a
 * list row opens into, since rows carry no body, prefetched on hover or
 * focus so a row usually opens with it already here.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  const todo = await getTodo(id);
  if (!todo) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(await todoPaneFor(todo));
}, { memo: true, sight: async (pane: TodoPane, sight, req) => requestPane(await paneFor(pane, sight), personIdOf(personFrom(req)), sight) });

/** A request's pane says whether the reader holds its team (AFK-14296), which draws its presses, and what a tidy wrote on it, cut for them (AFK-14298). */
function requestPane(pane: TodoPane, personId: string | null, sight: Parameters<typeof requestFor>[2]): TodoPane {
  return pane.request ? { ...pane, request: requestFor(pane.request, personId, sight) } : pane;
}

export async function PATCH(req: Request, ctx: Params) {
  const { id } = await ctx.params;
  const body = await req.json();
  // A Guest's change to an Ask assigned to them is its Done alone, and its answer only what they read of it (AFK-14304).
  const target = await getTodo(id);
  const guest = target ? await guestTodoPress(req, target.productId, body as Record<string, unknown>) : { asGuest: false };
  if ("refused" in guest) return guest.refused;
  // Where the person stands on an Ask or a request (AFK-14300): a press of its own, beside nothing else.
  if (target && saysWhereTheyStand(body)) {
    const { sessionStarts } = await import("@/lib/session-starts");
    return await personPatch(req, { todo: target, body: body.person, guest: guest.asGuest, start: (f, claim) => sessionStarts.startRequestFiler(f, claim) });
  }
  const res = await patchTodo(req, id, body);
  return guest.asGuest ? guestAnswer(res) : res;
}

async function patchTodo(req: Request, id: string, body: Awaited<ReturnType<Request["json"]>>): Promise<Response> {
  // Who is acting, recorded on whatever this changes (AFK-1036). Proof session
  // (AFK-9601) answers an ask's Done or Decline here alone: any other change
  // a proof's steps make here stays their machine act, recorded as nobody's.
  const pressed = pressedByFrom(req) !== null;
  const person = pressed && !("state" in body && (await getTodo(id))?.hold === "ask") ? null : await actorFrom(req);
  // The day it surfaces on (AFK-153): a day to schedule it, or a present null
  // to surface it now — Surface now, where an absent key means this request
  // was never about the schedule. Refused before anything is written, so a
  // bad day never half-applies a request.
  const day: unknown = body.surfacesOn;
  let unstarted: { onActivityAt: string | null } | undefined;
  if ("surfacesOn" in body) {
    if (day !== null && typeof day !== "string") {
      return NextResponse.json({ error: "surfacesOn is a YYYY-MM-DD day or null" }, { status: 400 });
    }
    const problem = day === null ? null : surfacesOnProblem(day, dayKey(new Date()));
    if (problem) return NextResponse.json({ error: problem }, { status: 400 });
    if (day !== null && (await getTodo(id))?.state === "closed") {
      return NextResponse.json(
        { error: "only an open todo can be scheduled" },
        { status: 409 },
      );
    }
    // Nobody may be on a todo given a day (AFK-417) — held to at the write
    // too, by the stamp read here (AFK-654), so a Start in between refuses.
    const target = day === null ? undefined : await getTodo(id);
    const blocked = target ? scheduleBlock(target, await liveTodoIds()) : null;
    if (blocked) return NextResponse.json({ error: blocked }, { status: 409 });
    if (target) unstarted = { onActivityAt: target.onActivityAt };
  }
  // Ice or Thaw (AFK-201). Refused before anything is written, as a bad day
  // is: only an open todo nobody has started can be iced.
  if ("iced" in body) {
    if (typeof body.iced !== "boolean") {
      return NextResponse.json({ error: "iced is true or false" }, { status: 400 });
    }
    const target = await getTodo(id);
    if (body.iced && target?.state === "closed") {
      return NextResponse.json({ error: "only an open todo can be iced" }, { status: 409 });
    }
    if (body.iced && target && target.onActivityAt !== null) {
      return NextResponse.json(
        { error: "a todo on Activity cannot be iced — take it off Activity first" },
        { status: 409 },
      );
    }
  }
  // Lift the stop (AFK-5674): `stopped: false`, and nothing sets one here.
  // No Do starts a hold, so an ask or a trust todo has no stop to lift.
  if ("stopped" in body) {
    if (body.stopped !== false) {
      return NextResponse.json({ error: "stopped is false, to lift the stop" }, { status: 400 });
    }
    const target = await getTodo(id);
    if (target?.hold) {
      return NextResponse.json({ error: `${target.ref} is ${target.hold === "ask" ? "an ask" : "a trust todo"}, which no Do starts — it has no stop to lift` }, { status: 409 });
    }
  }
  // The incident mark (AFK-1181): one line on what is live and broken now,
  // or a present null to take it off. Refused before anything is written.
  const incident: unknown = body.incident;
  if ("incident" in body) {
    if (incident !== null && typeof incident !== "string") {
      return NextResponse.json({ error: "incident is one line, or null" }, { status: 400 });
    }
    const problem = typeof incident === "string" ? incidentProblem(incident) : null;
    if (problem) return NextResponse.json({ error: problem }, { status: 400 });
    if (typeof incident === "string" && incident.trim() && (await getTodo(id))?.state === "closed") {
      return NextResponse.json({ error: "only an open todo can be marked an incident" }, { status: 409 });
    }
  }
  // The milestone mark (AFK-2676): true makes it one, last on its
  // product's strip; false clears it.
  if ("milestone" in body && typeof body.milestone !== "boolean") {
    return NextResponse.json({ error: "milestone is true or false" }, { status: 400 });
  }
  // The state, the kind and a lifted wait are refused here too, before
  // anything is written (AFK-1114): a request with one bad field writes none
  // of the others. An unknown state is refused, as the bulk route does.
  if ("state" in body && body.state !== "open" && body.state !== "closed") {
    return NextResponse.json({ error: "state is open or closed" }, { status: 400 });
  }
  // Done, Decline or reopening an ask or a trust todo answers an Inbox
  // item, which a proof's steps never do (AFK-7224).
  if ("state" in body) {
    const steps = stepsRefusal(req, await getTodo(id));
    if (steps) return steps;
  }
  // Won't do on an open ask is a decline (AFK-864), which takes a reason.
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (body.state === "closed" && body.outcome === "wont_do" && !reason) {
    const asked = await getTodo(id);
    if (asked?.hold === "ask" && asked.state === "open") {
      return NextResponse.json({ error: "say why you won't do this ask" }, { status: 400 });
    }
  }
  // afk reads a todo's kind from its text, and nobody sets it (AFK-3404). A
  // tab still on a release before may send one from its old picker.
  if ("kind" in body) {
    return NextResponse.json({ error: "afk reads a todo's kind from its text; nobody sets it" }, { status: 400 });
  }
  if ("awaits" in body && body.awaits !== null) {
    return NextResponse.json({ error: "awaits is null, to lift the wait" }, { status: 400 });
  }
  // Its title and body are a session's to write (update_todo, edit_todo):
  // the pane reads them, and a title or body sent here is ignored (TODO-73).
  let todo = await getTodo(id);
  if (body.state === "open" || body.state === "closed") {
    const pressed = await pressState(id, todo, body, { person, reason });
    if (pressed instanceof Response) return pressed;
    todo = pressed.todo;
  }
  // The store refuses a day or ice on a todo started since the checks above
  // (AFK-654): a conflict, said as one.
  try {
    if ("surfacesOn" in body) {
      todo = await setTodoSurfacesOn(byPersonIf(person), id, day as string | null, unstarted);
    }
    // A thawed todo keeps its filing place (AFK-2910).
    if ("iced" in body) {
      todo = await setTodoIced(byPersonIf(person), id, body.iced);
    }
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 409 });
  }
  // Only the stop goes: the filing place, the row and the needs stay, and a
  // Start or a close that won the race is left as written. The sweep
  // starts it at its place, so it is ticked as Place does.
  if ("stopped" in body) {
    if (await liftTodoStop(byPersonIf(person), id)) nudgeTick();
    todo = await getTodo(id);
  }
  if ("incident" in body) {
    const was = (await getTodo(id))?.incidentAt ?? null;
    todo = await setTodoIncident(byPersonIf(person), id, incident as string | null);
    // An incident is in the order wherever its row is, so its outside needs come along (AFK-1375).
    if (was === null && todo?.incidentAt) await bringNeedsAlong([todo.id], bringByPerson(sightFrom(req), byPersonIf(person)));
  }
  if ("milestone" in body) {
    const marking = await getTodo(id);
    if (marking) {
      await setMilestone(byPersonIf(person), marking.id, body.milestone);
      todo = await getTodo(marking.id);
    }
  }
  // Lift a wait by hand (AFK-1180): `awaits: null`, from the todo page's
  // Lift. Setting one is the tools' — a person says it in a line on the
  // todo, and its filer or the Delivery lead writes it.
  if ("awaits" in body) {
    const waiting = await getTodo(id);
    if (waiting?.awaits) todo = await setTodoAwait(byPersonIf(person), id, null, liftedByHandLine(waiting.awaits, person?.name || "you"));
  }
  if (!todo) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  // When the write was answered, which a pane holds its journey line until a read after (AFK-3494).
  return NextResponse.json({ todo, writtenAt: writtenAt() });
}

/**
 * A person's close or reopen of the todo (`state` open or closed), with
 * the reason they gave: the written todo, or the refusal to answer. A
 * request raised in a tracker follows its issue (AFK-14295), and a request
 * reopens only while its team is there (AFK-14676).
 */
async function pressState(id: string, todo: Todo | null, body: Awaited<ReturnType<Request["json"]>>, by: { person: Actor | null; reason: string }): Promise<Response | { todo: Todo | null }> {
  const { person, reason } = by;
  const request = await requestPressed(todo, body.state);
  if (request.refused) return NextResponse.json({ error: request.refused }, { status: 409 });
  // Closing without naming an outcome means done — the same default the
  // close_todo tool takes, so the two ways in agree.
  const outcome = body.outcome === "wont_do" ? "wont_do" : "done";
  if (body.state === "closed" && outcome === "done") {
    // Done never bypasses an ask's check (AFK-684): a refusal leaves it
    // open and says what the check found, or why it could not run, which
    // is where the pane offers Close anyway (`anyway`).
    // Who closed it, for the Inbox's History (AFK-790): this route is yours.
    // Done on an ask whose steps take answers sends what the pane still holds unticked, by step (AFK-10867).
    const answers = body.answers && typeof body.answers === "object" && !Array.isArray(body.answers) ? (body.answers as Record<string, unknown>) : undefined;
    const closed = await closeDone(id, { anyway: body.anyway === true, by: "user", person, answers });
    if (!closed.closed) {
      return NextResponse.json({ error: closed.message, ask: { outcome: closed.outcome, message: closed.message, ...refusedAt(closed) } }, { status: 409 });
    }
    todo = closed.todo;
  } else if (body.state === "closed" && todo?.hold === "ask" && todo.state === "open") {
    // Won't do on an open ask is a decline (AFK-864): it takes a reason,
    // which goes on its body and to its asker, so the work it held is
    // re-aimed or closed rather than left waiting on an unmet need.
    todo = (await decline(todo.id, reason, { person })).todo;
  } else {
    // The person closes it, or reopens it and so holds it (AFK-1271).
    const written = await request.write(() => setTodoState(byPersonIf(person), id, body.state, outcome, body.state === "closed" ? "user" : null, person));
    if (written.refused) return NextResponse.json({ error: written.refused }, { status: 409 });
    todo = written.todo;
  }
  // A request's closing is kept with how it closed, and a reopen clears it (AFK-14295).
  await request.after(todo, person, reason);
  return { todo };
}
