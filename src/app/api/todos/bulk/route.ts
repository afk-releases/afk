import { byPersonIf } from "@/lib/domain/todos";
import { NextResponse } from "next/server";
import { refusal } from "@/lib/access";
import { getTodo, liftTodoStop, setTodoIced, setTodoSurfacesOn } from "@/lib/store/bound/products";
import { setTodoState } from "@/lib/store/bound/todo-writes";
import type { Todo } from "@/lib/domain/todos";
import { gatedClose } from "@/lib/holds";
import { actorFrom } from "@/lib/actor";
import { scheduleBlock, surfacesOnProblem } from "@/lib/scheduled";
import { dayKey } from "@/lib/board-calendar";
import { liveTodoIds } from "@/lib/todo-maps";
import { nudgeTick } from "@/lib/ready-sweep";
import { stepsRefusal } from "@/lib/person-only";
import { selectionReopenRefusal, writeTodoState } from "@/lib/requests/close";
import { requestPressed, selectionCloseRefusal } from "@/lib/requests/press";
import type { Actor } from "@/lib/domain/jobs";

export const dynamic = "force-dynamic";

/**
 * One act on many todos (AFK-227): what Backlog's selection bar writes.
 *
 * `{ ids, iced?, surfacesOn?, state?, outcome?, stopped? }` — each key means what it
 * means on `PATCH /api/todos/[id]`, applied to every id. The whole request
 * is checked for every id before anything is written, so a refusal leaves
 * every row as it was. Nothing here moves a todo: its place is when it was
 * filed (AFK-2910).
 */
export async function POST(req: Request) {
  // Who is acting, recorded on each todo it closes (AFK-1036).
  const person = await actorFrom(req);
  const body = await req.json();
  const refuse = (error: string, status = 400) => NextResponse.json({ error }, { status });

  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    return refuse("ids is a non-empty list of todo refs or ids");
  }
  if (!body.ids.every((id: unknown) => typeof id === "string")) {
    return refuse("ids is a non-empty list of todo refs or ids");
  }
  const todos: Todo[] = [];
  for (const id of body.ids as string[]) {
    const todo = await getTodo(id);
    if (!todo) return refuse(`${id} not found`, 404);
    // Every todo in the selection is a Member's of its product to change (AFK-1039).
    const refused = refusal(req, "steer", { kind: "product", id: todo.productId }, todo.ref);
    if (refused) return refused;
    if (!todos.some((t) => t.id === todo.id)) todos.push(todo);
  }

  const state: unknown = body.state;
  if ("state" in body && state !== "open" && state !== "closed") {
    return refuse("state is open or closed");
  }
  // Nor closes or reopens an ask or a trust todo for a proof's steps (AFK-7224), nor reopens a request whose team is gone (AFK-14676),
  // nor closes a request raised in a tracker (AFK-14678).
  if ("state" in body) {
    const refused = await stateRefusal(req, todos, state);
    if (refused) return refused;
  }
  // Closing without naming an outcome means done, as on the single route.
  const outcome = body.outcome === "wont_do" ? "wont_do" : "done";
  // What each row will be once the state is written, for the checks below.
  const open = (todo: Todo) => (state === undefined ? todo.state === "open" : state === "open");
  // Done never bypasses an ask's check (AFK-684), and a selection cannot
  // show what each check found: an ask with a fixed check is closed on its
  // own, where a refusal can say why.
  if (state === "closed" && outcome === "done") {
    const gated = todos.find(gatedClose);
    if (gated) return refuse(`${gated.ref} is an ask whose check runs when it is closed done — close it from its own pane`, 409);
  }
  // Won't do on an open ask takes a reason, which reaches its asker
  // (AFK-864): a selection cannot carry one per ask.
  if (state === "closed" && outcome === "wont_do") {
    const ask = todos.find((t) => t.hold === "ask" && t.state === "open");
    if (ask) return refuse(`${ask.ref} is an ask — Won't do on it takes your reason, so decline it from its own pane`, 409);
  }

  const day: unknown = body.surfacesOn;
  if ("surfacesOn" in body) {
    if (day !== null && typeof day !== "string") {
      return refuse("surfacesOn is a YYYY-MM-DD day or null");
    }
    const problem = day === null ? null : surfacesOnProblem(day, dayKey(new Date()));
    if (problem) return refuse(problem);
    const closed = day !== null && todos.find((t) => !open(t));
    if (closed) return refuse(`${closed.ref} is closed — only an open todo can be scheduled`, 409);
    // Nobody may be on a todo given a day (AFK-417).
    if (day !== null) {
      const live = await liveTodoIds();
      for (const todo of todos) {
        const blocked = scheduleBlock(todo, live);
        if (blocked) return refuse(blocked, 409);
      }
    }
  }

  if ("iced" in body) {
    if (typeof body.iced !== "boolean") return refuse("iced is true or false");
    if (body.iced) {
      const closed = todos.find((t) => !open(t));
      if (closed) return refuse(`${closed.ref} is closed — only an open todo can be iced`, 409);
      const started = todos.find((t) => t.onActivityAt !== null);
      if (started) {
        return refuse(`${started.ref} is on Activity — take it off Activity first`, 409);
      }
    }
  }

  // Lift N stops, upkeep's press (AFK-5674): `stopped: false`. A hold has
  // no stop to lift; a todo no longer stopped is skipped, never re-stopped.
  if ("stopped" in body) {
    if (body.stopped !== false) return refuse("stopped is false, to lift the stop");
    const hold = todos.find((t) => t.hold !== null);
    if (hold) return refuse(`${hold.ref} is ${hold.hold === "ask" ? "an ask" : "a trust todo"}, which no Do starts — it has no stop to lift`, 409);
  }

  let lifted = false;
  for (const todo of todos) {
    // A day or ice lands only while the row is as the checks above read it
    // (AFK-654): a todo started since refuses here, after the rows before it
    // were written — the one conflict the up-front checks cannot see.
    try {
      if (state === "closed" || state === "open") await pressState(todo, state, outcome, person);
      if ("surfacesOn" in body) {
        await setTodoSurfacesOn(
          byPersonIf(person), todo.id,
          day as string | null,
          day === null ? undefined : { onActivityAt: todo.onActivityAt },
        );
      }
      if ("iced" in body) {
        await setTodoIced(byPersonIf(person), todo.id, body.iced);
      }
    } catch (e) {
      return refuse(e instanceof Error ? e.message : String(e), 409);
    }
    if ("stopped" in body && (await liftTodoStop(byPersonIf(person), todo.id))) lifted = true;
  }
  // One tick for the request, as Place does, so a free slot takes a lifted todo whose turn has come.
  if (lifted) nudgeTick();
  const ids = todos.map((t) => t.id);
  return NextResponse.json({ todos: await Promise.all(ids.map(async (id) => (await getTodo(id))!)) });
}

/** Why a selection's state can't be written: a proof's steps on an ask or a trust todo (AFK-7224), a reopen of a request whose team is gone (AFK-14676), or a close of a request raised in a tracker (AFK-14678); null where nothing refuses it. */
async function stateRefusal(req: Request, todos: readonly Todo[], state: unknown): Promise<Response | null> {
  for (const todo of todos) {
    const steps = stepsRefusal(req, todo);
    if (steps) return steps;
  }
  const refused = state === "open" ? await selectionReopenRefusal(todos) : await selectionCloseRefusal(todos);
  return refused ? NextResponse.json({ error: refused }, { status: 409 }) : null;
}

/**
 * One row of the selection closed or reopened, as its page writes it: the
 * person closes it, or reopens it and so holds it (AFK-1271); a request
 * whose team went since the check above refuses here (AFK-14676); and a
 * request's closing is kept straight after its own write, with no reason,
 * since a later row can still refuse (AFK-14678).
 */
async function pressState(todo: Todo, state: "open" | "closed", outcome: "done" | "wont_do", person: Actor | null): Promise<void> {
  const press = await requestPressed(todo, state);
  const now = await writeTodoState(todo, state, () => setTodoState(byPersonIf(person), todo.id, state, outcome, state === "closed" ? "user" : null, person));
  await press.after(now, person, "");
}
