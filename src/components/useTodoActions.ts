"use client";

import type { ItemSpot } from "@/lib/order";
import { useRouter } from "next/navigation";
import { useSessionUrlState } from "./SessionPane";
import { failTodo, pressTodo } from "./todo-press";
import { failureOf } from "./usePressFailure";
import { holdAfter } from "./journey-hold";
import { useWriter, type Sender, type Writer } from "./useWrite";
import type { ReadyStep } from "@/lib/place-steps";
import type { TodoSessionMode } from "@/lib/domain/sessions";
import { reviveFailure } from "@/lib/revive-words";
import type { Todo, ListedTodo, TodoKind, TodoOutcome } from "@/lib/domain/todos";

/**
 * Everything the todo pane's actions do, in one place.
 *
 * The pane renders on three surfaces — a product's master list, Activity and
 * Backlog's sheet — and every one of these is the same act wherever it is pressed. Extracted
 * with the component rather than after it, because the alternative was forty
 * lines of handler bodies in two files able to disagree about what pressing
 * Done means.
 *
 * `onChanged` is each surface's own refresh: the board reloads a product, the
 * Activity view reloads the board. `onSelect` is how a surface keeps the todo
 * you just acted on in the pane — the todo does not vanish from under the
 * press, it stays and shows its outcome and the opposite button.
 *
 * Every act that moves where the todo stands, or when it starts, holds its
 * journey line from afk's answer (`holdAfter`, AFK-3494) until a journey
 * read after it lands, so the line never draws the order from before it.
 *
 * `openStarted` is whether a start opens the session it started. A surface
 * that launches a run of todos from one table passes false: each press opening
 * its transcript over that table would make the second press unreachable
 * (AFK-151). `"page"` opens it on its own page (AFK-831), for a surface with
 * no session pane beside it: Todos, and a todo on its own page (AFK-833).
 */
export function useTodoActions(
  onChanged: () => void | Promise<void>,
  onSelect?: (ref: string) => void,
  { openStarted = true }: { openStarted?: boolean | "page" } = {},
) {
  const router = useRouter();
  // The same param the session pane reads, so a started session opens rather
  // than merely being reported.
  const [, setOpenSession] = useSessionUrlState();
  // Each act's sender, at the todo's own product (AFK-2771): its surface draws
  // the control by the same need, through useWrite.
  const writer = useWriter();

  return {
    /**
     * Close or reopen. Reopening also takes the todo off Activity (ADR 0002).
     * The todo reads Closing… or Reopening… on every row that draws it until
     * afk answers and the surface has read the outcome, and a second press
     * meanwhile sends nothing (AFK-4707).
     */
    async setState(todo: ListedTodo, state: "open" | "closed", outcome?: TodoOutcome) {
      const send = writer("PATCH", `/api/todos/${encodeURIComponent(todo.id)}`, todo.productId);
      if (!send) return;
      const release = pressTodo(todo.ref, state === "open" ? "Reopening…" : "Closing…");
      if (!release) return;
      let failed: string | null = null;
      try {
        // A failure is said in failureLine's words, a door's 504 alone (AFK-4706), on every row that draws the todo (AFK-11246).
        const res = holdAfter(todo, await send({
          body: { state, outcome },
        }));
        failed = failureOf(state === "open" ? "Couldn't reopen it" : "Couldn't close it", res);
        onSelect?.(todo.ref);
        await onChanged();
      } finally {
        release(failed);
      }
    },

    /**
     * Schedule it for a day, or pass null to surface it now (AFK-153). Kept
     * selected the way a close is: it moves to Scheduled, or back to Open in
     * its filing place, and stays in the pane rather than vanishing from under the
     * press.
     */
    async schedule(todo: ListedTodo, day: string | null) {
      const send = writer("PATCH", `/api/todos/${encodeURIComponent(todo.id)}`, todo.productId);
      if (!send) return;
      const release = pressTodo(todo.ref, day ? "Scheduling…" : "Surfacing…");
      if (!release) return;
      let failed: string | null = null;
      try {
        const res = holdAfter(todo, await send({
          body: { surfacesOn: day },
        }));
        failed = failureOf(day ? "Could not schedule it" : "Could not surface it", res);
        onSelect?.(todo.ref);
        await onChanged();
      } finally {
        release(failed);
      }
    },

    /**
     * Put it in the icebox, or thaw it into its filing place (AFK-201). Kept
     * selected as a schedule is: it moves halves and stays in the pane. The
     * Backlog's sheet and drag call this too, so the name is load-bearing.
     */
    async ice(todo: ListedTodo, on: boolean) {
      const send = writer("PATCH", `/api/todos/${encodeURIComponent(todo.id)}`, todo.productId);
      if (!send) return;
      const release = pressTodo(todo.ref, on ? "Icing…" : "Thawing…");
      if (!release) return;
      let failed: string | null = null;
      try {
        const res = holdAfter(todo, await send({
          body: { iced: on },
        }));
        failed = failureOf(on ? "Could not ice it" : "Could not thaw it", res);
        onSelect?.(todo.ref);
        await onChanged();
      } finally {
        release(failed);
      }
    },

    /**
     * Lift the stop and nothing else (AFK-5674): it keeps its filing place,
     * row and needs, and no Do starts at the press. The todo reads *Lifting
     * the stop…* on every row that draws it until afk answers.
     */
    async liftStop(todo: ListedTodo) {
      const send = writer("PATCH", `/api/todos/${encodeURIComponent(todo.id)}`, todo.productId);
      if (!send) return;
      const release = pressTodo(todo.ref, LIFTING_WORD);
      if (!release) return;
      let failed: string | null = null;
      try {
        const res = holdAfter(todo, await send({
          body: { stopped: false },
        }));
        failed = failureOf("Could not lift the stop", res);
        onSelect?.(todo.ref);
        await onChanged();
      } finally {
        release(failed);
      }
    },

    /** Make it a milestone, last on its product's strip, or clear the mark (AFK-2676). */
    async milestone(todo: ListedTodo, on: boolean) {
      const send = writer("PATCH", `/api/todos/${encodeURIComponent(todo.id)}`, todo.productId);
      if (!send) return;
      const release = pressTodo(todo.ref, on ? "Marking it a milestone…" : "Clearing the milestone…");
      if (!release) return;
      let failed: string | null = null;
      try {
        const res = holdAfter(todo, await send({
          body: { milestone: on },
        }));
        failed = failureOf(on ? "Could not make it a milestone" : "Could not clear the milestone", res);
        onSelect?.(todo.ref);
        await onChanged();
      } finally {
        release(failed);
      }
    },

    /**
     * Place its row with the needs the press named, or take the row out
     * (AFK-1184). The server refuses a `with` that is not what it would place
     * now; the refusal reads on every row that draws the todo, and the refresh redraws the button with what is.
     */
    async ready(todo: ListedTodo, on: boolean, withRefs: string[] = []) {
      await markReady(writer, todo, on, withRefs);
      onChanged();
    },

    /**
     * Place the item a todo's pane acts on where Place's menu says (AFK-3594):
     * the top, after an item, the end, or into a milestone. A refusal reads on
     * every row that draws the todo.
     */
    async placeItem(todo: ListedTodo, item: string, at: ItemSpot) {
      const send = writer("POST", `/api/products/${encodeURIComponent(todo.productId)}/place`, todo.productId);
      if (!send) return;
      const release = pressTodo(todo.ref, "Placing…");
      if (!release) return;
      let failed: string | null = null;
      try {
        const res = holdAfter(todo, await send({
          body: { item, at },
        }));
        failed = failureOf(`Could not place ${todo.ref}`, res);
        await onChanged();
      } finally {
        release(failed);
      }
    },

    /** Thaw its iced row (AFK-1184): back where it was in the order, or in *Not placed yet*. */
    async thawRow(todo: ListedTodo) {
      const release = pressTodo(todo.ref, "Thawing…");
      if (!release) return;
      let failed: string | null = null;
      try {
        failed = await iceRow(writer, todo, false);
        await onChanged();
      } finally {
        release(failed);
      }
    },

    /** Ice its row (AFK-1184): nothing in it starts until a person thaws it. */
    async iceRow(todo: ListedTodo) {
      const release = pressTodo(todo.ref, "Icing…");
      if (!release) return;
      let failed: string | null = null;
      try {
        failed = await iceRow(writer, todo, true);
        await onChanged();
      } finally {
        release(failed);
      }
    },

    /**
     * Place several todos' rows (AFK-254; AFK-1184): `readyPlan`'s steps, one
     * row at a time in the order given, stopping at the first refusal — or, with
     * `on` false, each taken out. Gives the refused step's failure line, for
     * the press that placed them to read beside it as well as on the row
     * (AFK-11246), or null.
     */
    async readyMany(steps: ReadyStep[], on: boolean): Promise<string | null> {
      let failed: string | null | undefined = null;
      for (const step of steps) {
        failed = await markReady(writer, step.todo, on, step.with);
        if (failed !== null) break;
      }
      onChanged();
      return failed ?? null;
    },

    /**
     * Start a session on the todo in the job the pressed button names, and
     * open it in the pane. ▶ Start is this with `do`, which the server also
     * puts on Activity.
     *
     * Not a prefilled composer — a todo session's assignment is the todo, so
     * there is nothing for a human to type, and the session has to be born at
     * the todo altitude to get its own briefing.
     */
    async startSession(
      todo: ListedTodo,
      mode: TodoSessionMode,
      options: StartOptions = {},
    ): Promise<{ unresumed: boolean }> {
      const send = writer("POST", `/api/todos/${encodeURIComponent(todo.ref)}/sessions`, todo.productId);
      if (!send) return { unresumed: false };
      failTodo(todo.ref, null);
      const res = await send<{ id?: string; unresumed?: boolean }>({ body: { mode, ...pressedAs(options) } });
      const { ok, data } = res;
      failTodo(todo.ref, failureOf(options.revive ? reviveFailure(todo.ref) : `Could not start a session on ${todo.ref}`, res));
      onChanged();
      if (!ok || !data.id) return { unresumed: false };
      if (openStarted === "page") router.push(`/sessions/${encodeURIComponent(data.id)}`);
      else if (openStarted) setOpenSession(data.id, "push");
      return { unresumed: data.unresumed === true };
    },

    /** Cut one of its needs: the edge goes, and so does whatever it held back. */
    async cutNeed(todo: ListedTodo, ref: string) {
      const send = writer("DELETE", `/api/todos/${encodeURIComponent(todo.ref)}/needs?ref=${encodeURIComponent(ref)}`, todo.productId);
      if (!send) return;
      const release = pressTodo(todo.ref, `Cutting ${ref}…`);
      if (!release) return;
      let failed: string | null = null;
      try {
        const res = holdAfter(todo, await send());
        failed = failureOf(`Could not cut ${ref}`, res);
        await onChanged();
      } finally {
        release(failed);
      }
    },

    /** Take it off Activity: back to the plain list, keeping what it learned. */
    async leaveActivity(todo: ListedTodo) {
      const send = writer("DELETE", `/api/todos/${encodeURIComponent(todo.ref)}/activity`, todo.productId);
      if (!send) return;
      const release = pressTodo(todo.ref, "Taking it off Activity…");
      if (!release) return;
      let failed: string | null = null;
      try {
        const res = holdAfter(todo, await send({
        }));
        failed = failureOf(`Could not take ${todo.ref} off Activity`, res);
        await onChanged();
      } finally {
        release(failed);
      }
    },
  };
}

/** What a todo reads while a press of Lift the stop is out on it (AFK-5674). */
export const LIFTING_WORD = "Lifting the stop…";

/**
 * Lift several todos' stops in one request (AFK-5674): upkeep's Lift N
 * stops. Each reads *Lifting the stop…* until `refresh` has read the
 * outcome; a todo with a press of its own already out keeps that press's word.
 * `send` is its caller's sender for `POST /api/todos/bulk`, at the product.
 */
export async function liftStops(send: Sender, refs: string[], refresh: () => Promise<unknown>): Promise<void> {
  const releases = refs.map((ref) => pressTodo(ref, LIFTING_WORD)).filter((r) => r !== null);
  let failed: string | null = null;
  try {
    const res = await send({ body: { ids: refs, stopped: false } });
    failed = failureOf(refs.length === 1 ? "Could not lift the stop" : "Could not lift the stops", res);
    await refresh();
  } finally {
    for (const release of releases) release(failed);
  }
}

/** Every act on a todo, as `useTodoActions` makes them: what the pane is handed (AFK-1098). */
export type TodoActions = ReturnType<typeof useTodoActions>;

/**
 * One Place, or one taking out, of a todo's row (AFK-1184's route): its
 * failure line, also left on the todo, null where it landed, or undefined
 * where the gate refuses it and nothing was sent.
 */
async function markReady(writer: Writer, todo: ListedTodo, on: boolean, withRefs: string[]): Promise<string | null | undefined> {
  const send = writer(on ? "POST" : "DELETE", `/api/todos/${encodeURIComponent(todo.id)}/place`, todo.productId);
  if (!send) return undefined;
  failTodo(todo.ref, null);
  const res = holdAfter(todo, await send({ body: on ? { with: withRefs } : undefined }));
  const failed = failureOf(on ? `Could not place ${todo.ref}` : `Could not take ${todo.ref} out of your order`, res);
  failTodo(todo.ref, failed);
  return failed;
}

/** Ice or thaw a todo's row (AFK-1184): its failure line, or null where afk took it. */
async function iceRow(writer: Writer, todo: ListedTodo, on: boolean): Promise<string | null> {
  const send = writer("POST", `/api/todos/${encodeURIComponent(todo.id)}/place`, todo.productId);
  if (!send) return null;
  const res = holdAfter(todo, await send({ body: { ice: on } }));
  return failureOf(on ? `Could not ice ${todo.ref}'s row` : `Could not thaw ${todo.ref}'s row`, res);
}

/**
 * How a start is pressed. `despiteNeeds` is Start anyway: a Do on a todo whose
 * needs are not all done, which the server refuses without it (AFK-170).
 * `revive` is the press reading Revive, which resumes the todo's newest Do
 * (AFK-11146), and `fresh` ⋯'s Start a fresh Do, which revives nothing.
 */
export interface StartOptions {
  despiteNeeds?: boolean;
  revive?: boolean;
  fresh?: boolean;
}

/** The flags a start sends, only those set. */
function pressedAs({ despiteNeeds, revive, fresh }: StartOptions): StartOptions {
  return { ...(despiteNeeds ? { despiteNeeds: true } : {}), ...(revive ? { revive: true } : {}), ...(fresh ? { fresh: true } : {}) };
}
