/**
 * AFK-760's one-off rewrites, which Postgres migration 15 runs (as the
 * SQLite store's migration 112 did, before AFK-794 deleted it).
 *
 * **One record per asker.** Before AFK-760 a stored question was an Inbox
 * item of its own, keyed `question:<id>`; now it is its asker's, keyed
 * `questions:<todoId>` for a Do and `questions:<sessionId>` for anyone else.
 * Each asker's old records become one under the new key, carrying what they
 * knew: seen or pushed by any of them is seen or pushed, so nothing already
 * seen pushes again. Its appearance is left null for the push tick to adopt
 * without calling it new.
 *
 * **A withdrawal's reason, recovered.** `deferred_questions.withdrawn_reason`
 * came with AFK-761; a question withdrawn before it has none. Where its
 * asker took it back with `withdraw_questions`, the reason is in that tool
 * call in its transcript, naming the question by its id or its text.
 */
import { placedCommand } from "../domain/cards";

/** One `inbox_pushes` row as a migration reads it, with its question's asker. */
export interface OldQuestionPush {
  key: string;
  arrived_at: string | Date;
  pushed_at: string | Date | null;
  seen_at: string | Date | null;
  tag: string | null;
  gone_at: string | Date | null;
  cleared_at: string | Date | null;
  todo_id: string | null;
  session_id: string;
}

export interface AskerPush {
  key: string;
  arrivedAt: string;
  pushedAt: string | null;
  seenAt: string | null;
  tag: string | null;
  goneAt: string | null;
  clearedAt: string | null;
}

const iso = (v: string | Date | null): string | null => (v === null ? null : new Date(v).toISOString());

/** The question an old key names, or null where it is not a question's. */
export function oldQuestionId(key: string): string | null {
  return key.startsWith("question:") ? key.slice("question:".length) : null;
}

/**
 * The Inbox key of a stored question's asker (AFK-760): its todo's for a Do,
 * its session's otherwise. A command or hand-over the ops manager placed
 * for the asker (AFK-7220) is an item of its own, since its sender is the
 * ops manager. A question re-placed into the item of the one it replaces
 * (AFK-14540) sits under that item's key.
 */
export function askerKey(q: { todoId: string | null; sessionId: string; command?: unknown; hand?: unknown; forwardedBy?: string | null; itemKey?: string | null }): string {
  if (q.itemKey) return q.itemKey;
  return `questions:${q.todoId ?? q.sessionId}${placedCommand(q) ? ":placed" : ""}`;
}


/** Each asker's old records as one: the earliest arrival, and the latest of every stamp that all of them have. */
export function mergeAskerPushes(rows: OldQuestionPush[]): AskerPush[] {
  const groups = new Map<string, OldQuestionPush[]>();
  for (const row of rows) {
    const key = askerKey({ todoId: row.todo_id, sessionId: row.session_id });
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const latest = (vs: (string | null)[]) => vs.filter((v): v is string => v !== null).sort().at(-1) ?? null;
  return [...groups].map(([key, group]) => {
    const stamps = (pick: (r: OldQuestionPush) => string | Date | null) => group.map((r) => iso(pick(r)));
    const gone = stamps((r) => r.gone_at);
    const cleared = stamps((r) => r.cleared_at);
    const pushed = group.filter((r) => r.pushed_at !== null).sort((a, b) => iso(a.pushed_at)!.localeCompare(iso(b.pushed_at)!));
    return {
      key,
      arrivedAt: stamps((r) => r.arrived_at).sort()[0]!,
      pushedAt: latest(stamps((r) => r.pushed_at)),
      seenAt: latest(stamps((r) => r.seen_at)),
      tag: pushed.at(-1)?.tag ?? null,
      // Gone only once every one of them has gone; still in the Inbox otherwise.
      goneAt: gone.every((g) => g !== null) ? latest(gone) : null,
      clearedAt: cleared.every((c) => c !== null) ? latest(cleared) : null,
    };
  });
}

/** A question withdrawn with no reason on its row. */
export interface ReasonlessWithdrawal {
  id: string;
  question: string;
  withdrawn_at: string | Date;
}

/** One `sdk` event of a session that could have taken it back. */
export interface WithdrawCall {
  payload: unknown;
  created_at: string | Date;
}

/** How long after the call its withdrawal may be stamped: the call is recorded as it is made, the row as it runs. */
const CALL_SLACK_MS = 5 * 60_000;

/** The `withdraw_questions` calls in an `sdk` event: each one's questions and reason. */
export function withdrawCallsIn(payload: unknown): { questions: string[]; reason: string }[] {
  const event = (typeof payload === "string" ? safeParse(payload) : payload) as {
    type?: string;
    message?: { content?: unknown };
  } | null;
  if (!event || event.type !== "assistant" || !Array.isArray(event.message?.content)) return [];
  const calls: { questions: string[]; reason: string }[] = [];
  for (const block of event.message.content as { type?: string; name?: string; input?: { questions?: unknown; reason?: unknown } }[]) {
    if (block?.type !== "tool_use" || !block.name?.endsWith("withdraw_questions")) continue;
    const questions = Array.isArray(block.input?.questions) ? block.input.questions.filter((q): q is string => typeof q === "string").map((q) => q.trim()) : [];
    const reason = typeof block.input?.reason === "string" ? block.input.reason.trim() : "";
    if (questions.length > 0 && reason) calls.push({ questions, reason });
  }
  return calls;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The reason each withdrawal was given, from its askers' calls: the latest
 * `withdraw_questions` call made before it was withdrawn that names it, by
 * id or by its exact text. A question nobody's call names was withdrawn by
 * the platform's own sweeps, and keeps no reason.
 */
export function recoverReasons(withdrawn: ReasonlessWithdrawal[], events: WithdrawCall[]): Map<string, string> {
  const calls = events
    .flatMap((e) => withdrawCallsIn(e.payload).map((c) => ({ ...c, at: new Date(e.created_at).getTime() })))
    .sort((a, b) => a.at - b.at);
  const out = new Map<string, string>();
  for (const q of withdrawn) {
    const by = new Date(q.withdrawn_at).getTime() + CALL_SLACK_MS;
    const call = calls.filter((c) => c.at <= by && (c.questions.includes(q.id) || c.questions.includes(q.question.trim()))).at(-1);
    if (call) out.set(q.id, call.reason);
  }
  return out;
}
