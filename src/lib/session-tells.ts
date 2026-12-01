import type { Todo } from "./domain/todos";
import { isLiveStatus } from "./domain/sessions";
import type { LiveSessionFace } from "./live-session-face";
import { liveSessions } from "./live-sessions";
import { log } from "./log";
import { owedAnswers, TODO_EDITED_EVENT, todoEditsSaid, toldInFor } from "./owed-answers";
import { callerFor } from "./reach";
import { reachRun, type ReachedAs, type ReachResult } from "./reach-run";
import { callerSees } from "./ref-sight";
import type { NeedEnd } from "./domain/todos";
import { withinScope } from "./session-name";
import type { DoMessage } from "./store/do-messages";
import { getSession, getSessionByRef, listSessionsFor } from "./store/bound/sessions";
import { getTodo } from "./store/bound/products";
import { markDoMessageTold, saveDoMessage, todosWithUntoldDoMessages, untoldDoMessagesFor } from "./store/bound/do-messages";
import type { TodoEditor } from "./store/bound/todo-writes";
import type { InFlightKind } from "./takeover-types";
import { needEndsFor } from "./wait-loops";
import { HIDDEN_WRITER, needsWrittenMessage, savedDoMessage, todoEditedByMessage, type PlatformText } from "./wakes";

/**
 * The platform telling a Do or an asker something (AFK-764, AFK-1004,
 * AFK-1921, AFK-2732), moved out of `session-manager.ts` by AFK-5225 (SM8 of
 * AFK-5132's plan): the platform's word to the Do on a todo, a message to an
 * asker with open stored cards, a need written onto a Do's todo, and the
 * edits made to it, told once its quiet window runs out.
 */

/** How long a todo's edits go quiet before its live Do is told them (AFK-2732): one session often edits a body two or three times in a minute. */
export const TODO_EDIT_QUIET_MS = { ms: 30_000 };

/** Each todo's quiet window, on `globalThis` so every copy of this module restarts the same one. */
function editWindows(): Map<string, ReturnType<typeof setTimeout>> {
  const g = globalThis as unknown as { __afkTodoEditWindows?: Map<string, ReturnType<typeof setTimeout>> };
  return (g.__afkTodoEditWindows ??= new Map());
}

export class SessionTells {
  /**
   * The platform's word to the Do on a todo (AFK-1004: a held guardrail
   * change settled): into its turn where it is live; where it has parked,
   * saved for it and the Do stamped due, as a peer's message to a parked Do
   * is (`deliverToParked`, AFK-1649) — revived by the ready sweep inside the
   * caps, hearing what it is owed first. False where no Do can hear it:
   * none ran, the todo left Activity or closed, the user ended it by hand,
   * or another Do holds the todo.
   */
  async tellDoOnTodo(todoId: string, text: PlatformText, event: { type: string; payload: unknown }): Promise<boolean> {
    const todo = await getTodo(todoId);
    if (!todo) return false;
    const reached = await reachRun.reach({ doOf: todo }, async () => [{ message: text, event }], {
      ifLive: "tell",
      standIn: "none",
      byHand: "refuse",
      needs: "handle",
      offActivity: "first",
      parked: "due",
      saves: { sender: null },
    });
    return "told" in reached || "held" in reached || "due" in reached;
  }

  /** The asker a session is, for `tellAsker`: a Do as its todo's, anything else as itself; null where the store has no such session. */
  async askerOfSession(sessionId: string): Promise<{ todoId: string | null; sessionId: string } | null> {
    const record = await getSession(sessionId);
    if (!record) return null;
    return { todoId: record.altitude === "todo" && record.mode === "do" ? record.attachId : null, sessionId: record.id };
  }

  /**
   * The asker a peer's name names (AFK-5298), as a message's `from` gives
   * it: `<product>/do/<todo ref>` is that todo's newest Do, `<product>/<job>/<session ref>`
   * that session. Null where it names nothing the store has.
   */
  async askerNamed(name: string): Promise<{ todoId: string | null; sessionId: string } | null> {
    const bare = name.replace(/\s*\[[^\]]*\]\s*$/, "").trim();
    const within = withinScope(bare);
    if (within === null) return null;
    const [, job, ref, ...rest] = within.split("/");
    if (!job || !ref || rest.length > 0) return null;
    if (job === "do") {
      const todo = await getTodo(ref);
      const record = todo ? (await listSessionsFor("todo", todo.id)).filter((r) => r.mode === "do").at(-1) : undefined;
      return todo && record ? { todoId: todo.id, sessionId: record.id } : null;
    }
    const record = await getSessionByRef(ref);
    return record ? await this.askerOfSession(record.id) : null;
  }

  /**
   * Tell one asker with open stored cards the platform's message (AFK-764's
   * one-off rewrite). A parked Do has it saved and is stamped due, as a
   * peer's message to it is (AFK-1649): the ready sweep revives it inside
   * the caps, hearing what it is owed first. An exploration or a role is
   * its own session, revived as `deliverOriginAnswers` revives it, outside
   * the caps: it holds no Do slot. A live one hears it as a platform message.
   *
   * `"gone"` where no session can hear it: the user ended it by hand, the
   * todo closed or left Activity, or it has no resume handle — nothing will
   * ever reach it, so the caller stops trying. `"told"` where a live session
   * heard it; `"saved"` where a parked Do will at its revive; the revived
   * session where one is coming up, for the caller to read its
   * `startOutcome`. Throws where the revive could not start.
   *
   * `kept` (AFK-10898): a live Do's word is saved for its todo and claimed
   * told as it is said, so where its engine never takes it before the Do
   * parks or rests, its revive tells it again (`untellUnheard`), as a word
   * saved while it was parked is told.
   */
  async tellAsker(
    asker: { todoId: string | null; sessionId: string },
    message: (ref: string) => PlatformText,
    event: { type: string; payload: unknown },
    { kept = false }: { kept?: boolean } = {},
  ): Promise<"gone" | "told" | "saved" | LiveSessionFace> {
    const said = (ref: string, todoId?: string) => async (to: ReachedAs) => {
      if (!kept || !todoId || !to.live) return [{ message: message(ref), event }];
      const saved = await saveDoMessage(todoId, null, message(ref), event);
      const toldIn = toldInFor(to.live.id);
      if (!(await markDoMessageTold(saved.id, to.record.id, toldIn))) return [];
      return [{ message: savedDoMessage(saved), event, saved: [saved], toldIn }];
    };
    let reached: ReachResult<LiveSessionFace>;
    if (asker.todoId === null) {
      const record = await getSession(asker.sessionId);
      if (!record) return "gone";
      reached = await reachRun.reach({ session: record }, said(record.ref ?? record.title), {
        ifLive: "tell",
        standIn: "none",
        byHand: "refuse",
        needs: "resumable",
      });
    } else {
      const todo = await getTodo(asker.todoId);
      if (!todo) return "gone";
      reached = await reachRun.reach({ doOf: todo }, said(todo.ref, todo.id), {
        ifLive: "tell",
        standIn: "none",
        byHand: "refuse",
        needs: "resumable",
        offActivity: "first",
        parked: "due",
        saves: { sender: null },
      });
    }
    if ("told" in reached || "held" in reached) return "told";
    if ("due" in reached) return "saved";
    if ("woke" in reached) return reached.woke;
    return "gone";
  }

  /**
   * Tell the live Do on this todo that a need was written onto it (AFK-1921),
   * by whom, without stopping it: once it parks or rests, the need holds its
   * revive. A parked Do hears nothing, since the need joins what it waits on.
   * Whether a live Do heard it.
   */
  async tellDoOfNeeds(todoId: string, ends: readonly NeedEnd[], writerId: string | null): Promise<boolean> {
    const todo = await getTodo(todoId);
    if (!todo || ends.length === 0) return false;
    const reached = await reachRun.reach(
      { doOf: todo },
      async (to) => {
        // The ends and the writer as the Do may see them (AFK-4540): one on a
        // product it can't read is said, never named, and so is a writer.
        const reader = await callerFor(to.record.id, todo.productId);
        const sees = callerSees(reader);
        const refs = needEndsFor(ends, sees).map((n) => n.ref);
        const writer = writerId ? await callerFor(writerId) : null;
        const session = writerId ? await getSession(writerId) : null;
        const seen =
          !writer || writer.kind === "anyone" || (writer.productId ? sees(writer.productId) : reader.kind === "session" && (reader.platform || reader.clientId === writer.clientId));
        const who = !session ? "a session" : seen ? (session.ref ?? session.title) : null;
        return [{ message: needsWrittenMessage(todo.ref, refs, who), event: { type: "needs_written", payload: { todo: todo.ref, needs: refs, by: who ?? HIDDEN_WRITER } } }];
      },
      { ifLive: "tell", standIn: "none", byHand: "refuse", needs: "handle", offActivity: "first", parked: "leave" },
    );
    return "told" in reached;
  }

  /**
   * Someone edited this todo's title or body (AFK-2732), through the todo writes'
   * seam (`store/bound/todo-writes.ts`). Where its Do is live and the edit is not its own, the edit is
   * saved for it at once, unstamped, and the todo's quiet window starts
   * again: once it runs out, `tellDoOfEdits` tells the live Do every saved
   * edit as one. Whatever that misses — the Do stopped inside the window,
   * finishing or parking, or the server restarted — is told by its next
   * revive, which tells every saved word (`owedAnswersFor`). A Do already
   * parked is left to AFK-2590's notice at its revive, which reads edits
   * made after it stopped.
   */
  async noteTodoEdited(todo: Todo, by: TodoEditor): Promise<void> {
    if (todo.state !== "open" || todo.onActivityAt === null) return;
    const record = await owedAnswers.parkedDoOf(todo.id);
    const live = record ? liveSessions.live.get(record.id) : undefined;
    if (!record || !live || !isLiveStatus(live.status)) return;
    if (by && "session" in by && by.session === record.id) return;
    const who =
      by === null
        ? "the platform"
        : "person" in by
          ? JSON.stringify(by.person)
          : await (async () => {
              const s = await getSession(by.session);
              return s ? JSON.stringify(s.ref ?? s.title) : "a session";
            })();
    const editedAt = todo.updatedAt ?? new Date().toISOString();
    await saveDoMessage(todo.id, null, todoEditedByMessage(todo.ref, [who], editedAt), {
      type: TODO_EDITED_EVENT,
      payload: { todo: todo.ref, by: [who], editedAt },
    });
    this.quietThenTell(todo.id);
  }

  /** (Re)start this todo's quiet window, after which its live Do is told its saved edits. */
  quietThenTell(todoId: string): void {
    const windows = editWindows();
    clearTimeout(windows.get(todoId));
    const timer = setTimeout(() => {
      windows.delete(todoId);
      void this.tellDoOfEdits(todoId).catch((e) => log.error("session-manager", `could not tell todo ${todoId}'s Do of its edits`, e));
    }, TODO_EDIT_QUIET_MS.ms);
    timer.unref?.();
    windows.set(todoId, timer);
  }

  /**
   * Tell the live Do on this todo, as one message, every edit saved for it
   * and not yet told (AFK-2732): claimed told here, and untold where the
   * words never reach it. A Do finishing has it held to its turn end, and
   * one found parked then is left, its edits still saved for its revive.
   * Whether a live Do heard it.
   */
  async tellDoOfEdits(todoId: string): Promise<boolean> {
    const todo = await getTodo(todoId);
    if (!todo) return false;
    const reached = await reachRun.reach(
      { doOf: todo },
      async ({ record, live }) => {
        const claimed: DoMessage[] = [];
        // The message they go in, named before the claim (AFK-10649).
        const toldIn = live?.mintToldIn() ?? null;
        for (const m of await untoldDoMessagesFor(todo.id)) {
          if (m.event.type === TODO_EDITED_EVENT && (await markDoMessageTold(m.id, record.id, toldIn))) claimed.push(m);
        }
        return claimed.length > 0 ? [{ ...todoEditsSaid(todo.ref, claimed), toldIn }] : null;
      },
      { ifLive: "tell", standIn: "none", byHand: "refuse", needs: "handle", offActivity: "first", parked: "leave", key: `todo-edited-${todo.id}` },
    );
    return "told" in reached;
  }
}

export const sessionTells = new SessionTells();

/**
 * Edits a live Do had not yet been told when the server stopped (AFK-2732):
 * their quiet windows went with it, so each such todo's is started again.
 * A Do the new server adopts is told once it runs out; one that stopped is
 * told at its revive.
 */
export const todoEditsInFlight: InFlightKind = {
  name: "edits untold to live Dos",
  on: "both",
  async takeOver() {
    const todos = await todosWithUntoldDoMessages(TODO_EDITED_EVENT);
    for (const id of todos) sessionTells.quietThenTell(id);
    return { resumed: todos.length, lost: 0 };
  },
};
