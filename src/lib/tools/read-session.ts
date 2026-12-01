import { z } from "zod";
import { recordHistoryQuery } from "../store/bound/history";
import { getProduct, getTodo } from "../store/bound/products";
import { getSession, getSessionByRef, listSessionsFor, sessionEventAt, sessionEventKinds } from "../store/bound/sessions";
import type { HarnessSession } from "../domain/sessions";
import type { Todo } from "../domain/todos";
import { foldOf, RESULT_HEAD } from "../fold-cache";
import { historyReach, isPlatformProduct, readsRoundExploration } from "../history/reach";
import { planVerificationOfSession } from "../store/bound/plan-verifications";
import { callerFor, mayRead, placeOf, reachRefusal } from "../reach";
import { QUESTIONS_TOOL, resultText, type Item } from "../transcript";
import { redactEvent } from "../redact-read";
import { currentRules } from "../redaction-rules";
import { slimEvent } from "../slim-event";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * `read_session` (AFK-425): one session reads another's cards and its
 * conversation, live or ended, as the board's own session screen folds it.
 *
 * Its reach is query_history's, on the ops manager's word at AFK-425 (the
 * policy AFK-856 accepted for transcripts): every session on product afk;
 * an exploration or a role on any other product, within what its product
 * reaches (AFK-993) and never product afk's sessions; a plan Verify there,
 * its running round's exploration alone, as the client's role (AFK-6285, on
 * the Security lead's word); no Do, Chat, pass or other Verify there.
 * Served on a session's own surface only, never the anonymous front door,
 * and every call is recorded in history_queries against the caller.
 *
 * What it serves is `foldOf`'s fold, the stream's own (ADR 0011), redacted
 * under the rules as they now read (AFK-994), made between turns of the
 * thread and read as rows, never as one JSON (AFK-11490). A page breaks
 * between items, from the end back, and an item bigger than a page comes
 * alone. The fold holds a long result to its head (AFK-11515): the page
 * names each item so cut in `cut`, and `result` reads one whole from the
 * event the fold cut it from, a page at a time. What the fold leaves out is
 * counted, never dropped silently.
 */

export interface ReadSessionDeps {
  fold(sessionId: string): Promise<{ seq: number; items: readonly Item[]; cuts?: ReadonlyMap<string, number> }>;
  record: typeof recordHistoryQuery;
}

const LIVE: ReadSessionDeps = { fold: foldOf, record: recordHistoryQuery };

/**
 * Roughly how much of the conversation one read returns, as JSON, and how
 * much of one result a `result` read returns. Claude Code shows an MCP
 * tool's answer inline up to 25,000 tokens (`MAX_MCP_OUTPUT_TOKENS`'
 * default) and writes a longer one to a file: a page of 80,000 came back as
 * a file at 79,562 characters on 28 Nov 2026, so fewer than 3.2 characters
 * a token there (AFK-11515). Half of it leaves room for a first read's
 * cards and for denser text.
 */
export const PAGE_CHARS = 40_000;

/** What a page says of the items `cut` names (AFK-11515). */
export const CUT_WORDS = `Each item named in \`cut\` holds only the head of its tool result. Pass its id as \`result\` to read that result whole, ${PAGE_CHARS.toLocaleString("en-GB")} characters a read, and pass the \`next\` it gives as \`from\` to read on.`;

export const READ_SESSION_DESCRIPTION = `Read another session: what it asked, what it was answered, and what it did. Takes a ref or a session id. An exploration's ref (or a pass's, or a role's) points to one session. A todo's ref covers every session that has been on it: you get the newest, and \`sessions\` lists them all, so you can name another by id. read_todo's \`filedBy.sessionId\` is an id it takes. Live and ended sessions alike, though a session still live can just be messaged (SendMessage). The first read starts with \`cards\`: every question it put (ask_questions, with each question's text, options and for_user / kind / loose_end, without the result the session's own process returned), each answer a person gave, each one the session's origin gave, and each permission card and whether it was allowed. Who settled a question, the answer and the why come only from those answers, which afk writes itself: a question with no answer among them went unanswered, whatever its result in \`items\` says. Then \`items\`: the conversation as the session screen shows it, with every message, the thinking, and every tool call's full input and result. A tool result past ${RESULT_HEAD.toLocaleString("en-GB")} characters is held to its head, and in a long session older ones to less, bar the results the session screen reads as cards: \`cut\` names each such item on the page, and passing its id as \`result\` reads that result whole, a page at a time. Each item's \`id\` starts with the seq of the event it came from. A long conversation comes back in pages from the end. \`before\` shows there is more, and passing it back reads the page before. \`notShown\` counts the events in that stretch of the log that are not items of their own, by kind: images (shown as [image]), turn results (cost, duration, stop reason), inits, hooks, status changes, rate limits, and the streamed fragments and tool results already inside the items. This is for seeing what a session asked, answered or did, not for the timing, cost or hooks of a run. Secrets are taken out as afk's redaction rules now read them; one no rule matches can still come back, and you never look for, repeat, copy or use a credential you read. Every session on afk reads every client's sessions; an exploration or a role on another product reads the sessions of the products it reaches, never afk's own; a plan Verify there reads the exploration its running round reviews and no other session; a Do, a Chat, a pass or another Verify there is refused. Every call is recorded against this session.`;

export function readSessionTools(opts: { productId: string; sessionId: string }, deps: ReadSessionDeps = LIVE): HarnessTool[] {
  return [
    defTool(
      "read_session",
      READ_SESSION_DESCRIPTION,
      {
        session: z.string().min(1).describe("A ref (AFK-12, an exploration's or a todo's) or a session id"),
        before: z
          .string()
          .min(1)
          .optional()
          .describe("The `before` a previous read of this session gave, to read the page before it"),
        result: z
          .string()
          .min(1)
          .optional()
          .describe("An item's id, from `cut` or `items`, to read that tool call's result whole"),
        from: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("With `result`: the `next` a previous read of that result gave, to read on from that character"),
      },
      async ({ session, before, result, from }) => {
        const started = Date.now();
        const [self, product] = await Promise.all([getSession(opts.sessionId), getProduct(opts.productId)]);
        if (!self || !product) throw new Error("read_session: this session is not known to afk");
        const history = historyReach({ job: self.job, productSlug: product.slug, clientId: product.clientId });
        // A plan Verify off afk reads its own round's exploration alone, as the client's role (AFK-6285).
        const round = "refused" in history && self.job === "verify" ? await planVerificationOfSession(opts.sessionId) : null;
        if ("refused" in history && !(round && readsRoundExploration(self.job, isPlatformProduct(product), "plan"))) throw new Error(REFUSED);
        const reach = "refused" in history ? ({ role: "client", clientId: product.clientId } as const) : history;
        const clientId = reach.role === "client" ? reach.clientId : null;
        const record = (target: string, items: number, error: string | null) =>
          deps.record({
            sessionId: opts.sessionId,
            clientId,
            sql: readSql(target, { before, result, from }),
            rows: items,
            ms: Date.now() - started,
            cut: null,
            error,
          });
        try {
          // Reach is checked before anything is said of what the name names
          // (AFK-2404): a name nothing answers to is refused as one out of
          // reach is, so a refusal never tells which ids and refs exist.
          if (round && round.state !== "running") throw new Error(ROUND_ENDED(round.round));
          const found = await resolve(session);
          if (round && !(found && "target" in found && found.target.id === round.explorationSessionId)) throw new Error(ROUND_ONLY);
          if (!found && reach.role !== "client") throw new Error(`no session, exploration or todo ${session}`);
          const place = !found ? null : "todo" in found ? await placeOf({ todoId: found.todo.id }) : await placeOf({ sessionId: found.target.id });
          const label = found && "target" in found ? (found.target.ref ?? found.target.id) : session;
          if (!(await mayRead(await callerFor(opts.sessionId), place, { what: `Read session ${label}`, kind: "history" }))) {
            throw new Error(reachRefusal(`session ${session}`));
          }
          if (!found) throw new Error(`no session, exploration or todo ${session}`);
          if ("todo" in found) throw new Error(`no session has been on ${found.todo.ref}`);
          const { target, others } = found;
          if (reach.role === "client" && place?.productId) {
            const owner = await getProduct(place.productId);
            if (owner && isPlatformProduct(owner)) throw new Error(`session ${label} is afk's own, and only afk's sessions read those: they carry every client's work`);
          }
          const snap = await deps.fold(target.id);
          const head = sessionHead(target);
          if (result !== undefined) {
            const whole = await wholeResult(target.id, snap, result, from ?? 0);
            await record(target.id, 1, null);
            return JSON.stringify({ session: head, result: whole });
          }
          const page = pageOf(snap.items, before);
          const cut = cutIds(page.items, snap.cuts);
          const notShown = await notShownIn(target.id, snap.items, page);
          await record(target.id, page.items.length, null);
          return JSON.stringify({
            session: head,
            ...(others.length > 0 ? { sessions: others } : {}),
            ...(before === undefined ? { cards: snap.items.filter(isCard).map(asCard) } : {}),
            items: page.items,
            ...(page.start > 0 ? { before: snap.items[page.start].id } : {}),
            ...(cut.length > 0 ? { cut, cutWords: CUT_WORDS } : {}),
            notShown,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await record(session, 0, message);
          throw new Error(`read_session: ${message.replace(/^read_session: /, "")}`);
        }
      },
    ),
  ];
}

const REFUSED =
  "read_session is for explorations and roles on this product, and every session on afk itself, not a Do, a Chat or a pass here: transcripts contain what was printed into them. A session still live can be messaged, an exploration on this product can read it, and this product's todos and documents are read with the harness's other tools.";

const ROUND_ONLY =
  "a plan Verify on this product reads one session, the exploration whose draft its round reviews, named by its ref or its session id as the round's task gives them. Every other session is refused, and query_history is not served here.";

const ROUND_ENDED = (n: number) => `round ${n} has ended, and a plan Verify reads its exploration only while its round runs.`;

type Listed = { id: string; job: string; title: string; createdAt: string };

/**
 * The session a ref or id names, and the others on the same todo, newest
 * first; the todo alone where a ref names one no session has been on; null
 * where nothing answers to the name.
 */
async function resolve(name: string): Promise<{ target: HarnessSession; others: Listed[] } | { todo: Todo } | null> {
  const byId = await getSession(name);
  if (byId) return { target: byId, others: [] };
  const byRef = await getSessionByRef(name);
  if (byRef) return { target: byRef, others: [] };
  const todo = await getTodo(name);
  if (!todo) return null;
  const on = (await listSessionsFor("todo", todo.id)).reverse();
  if (on.length === 0) return { todo };
  const others =
    on.length > 1
      ? on.map((s) => ({ id: s.id, job: s.job ?? "do", title: s.title, createdAt: s.createdAt }))
      : [];
  return { target: on[0], others };
}

/** What history_queries records of a read: the session, and where the read was given a place in it. */
function readSql(target: string, at: { before?: string; result?: string; from?: number }): string {
  const page = at.before ? ` before ${at.before}` : "";
  const whole = at.result ? ` result ${at.result}${at.from ? ` from ${at.from}` : ""}` : "";
  return `read_session ${target}${page}${whole}`;
}

/** The session a read names, as its answer heads it. */
function sessionHead(target: HarnessSession) {
  return {
    id: target.id,
    ...(target.ref ? { ref: target.ref } : {}),
    title: target.title,
    job: target.job ?? (target.altitude === "todo" ? "do" : "explore"),
    createdAt: target.createdAt,
  };
}

/** The ids of the page's items whose result the fold cut (AFK-11515). */
function cutIds(items: readonly Item[], cuts: ReadonlyMap<string, number> | undefined): (string | undefined)[] {
  return items.filter((i) => i.kind === "tool" && cuts?.has(i.toolId)).map((i) => i.id);
}

/**
 * One tool call's result whole (AFK-11515), from `from` for a page: read
 * from the event the fold cut it from, slimmed and redacted under the rules
 * as they now read, as the fold read it; a result the fold holds whole comes
 * from its row.
 */
async function wholeResult(
  sessionId: string,
  snap: { items: readonly Item[]; cuts?: ReadonlyMap<string, number> },
  id: string,
  from: number,
): Promise<{ id: string; name: string; chars: number; from: number; text: string; next?: number }> {
  const item = snap.items.find((i) => i.id === id);
  if (item?.kind !== "tool") throw new Error(`no tool call ${id} in this session: pass an item's id from \`cut\` or \`items\``);
  const seq = snap.cuts?.get(item.toolId);
  let text = item.result;
  if (seq !== undefined) {
    const event = await sessionEventAt(sessionId, seq);
    const read = event ? redactEvent(slimEvent(event), await currentRules()) : null;
    const blocks = (read?.payload as { message?: { content?: unknown } } | null)?.message?.content;
    const block = Array.isArray(blocks) ? (blocks as { type?: string; tool_use_id?: string; content?: unknown }[]).find((b) => b?.type === "tool_result" && b.tool_use_id === item.toolId) : undefined;
    if (block) text = resultText(block.content);
  }
  if (text === undefined) throw new Error(`tool call ${id} has no result yet`);
  const end = from + PAGE_CHARS;
  return { id, name: item.name, chars: text.length, from, text: text.slice(from, end), ...(end < text.length ? { next: end } : {}) };
}

/** A question the session put, an answer to one, or a permission card. */
function isCard(item: Item): boolean {
  if (item.kind === "tool") return item.name === QUESTIONS_TOOL;
  return item.kind === "answer" || item.kind === "origin_answer" || item.kind === "dropped_answers" || item.kind === "permission";
}

/**
 * A card as `cards` gives it: a question's row without its result, which
 * the session's own process writes and could make up (AFK-4079), so who
 * settled it is said only by the answers afk wrote.
 */
function asCard(item: Item): Item {
  if (item.kind !== "tool") return item;
  const { result: _result, ...asked } = item;
  return asked;
}

/** The seq an item came from: its id up to the first dot. */
function seqOf(item: Item | undefined): number {
  return item?.id ? Number(item.id.split(".")[0]) : 0;
}

/**
 * The page ending just before `before` (the end, where it is absent): items
 * taken from the end back while they fit, and at least one.
 */
export function pageOf(items: readonly Item[], before: string | undefined): { items: Item[]; start: number; end: number } {
  let end = items.length;
  if (before !== undefined) {
    end = items.findIndex((i) => i.id === before);
    if (end < 0) throw new Error(`no item ${before} in this session: pass a \`before\` a read of it gave`);
  }
  let start = end;
  let size = 0;
  while (start > 0) {
    const next = JSON.stringify(items[start - 1]).length;
    if (start < end && size + next > PAGE_CHARS) break;
    size += next;
    start -= 1;
  }
  return { items: items.slice(start, end), start, end };
}

/** Words for the kinds a reader will meet, keyed as sessionEventKinds keys them. */
const KIND_WORDS: Record<string, string> = {
  "sdk/stream_event": "streamed fragments, already in the items",
  "sdk/user": "tool results and prompts, already in the items",
  "sdk/assistant": "assistant messages, already in the items",
  "sdk/result/success": "turn results (cost, duration, stop reason)",
  "sdk/system/init": "inits (model, cwd, tools)",
  "sdk/system/hook_response": "hook responses",
  "sdk/system/hook_started": "hooks started",
  "sdk/system/status": "status changes",
  "sdk/rate_limit_event": "rate-limit events",
  "sdk/system/thinking_tokens": "thinking token counts",
  "sdk/system/task_started": "background tasks started",
  "sdk/system/task_notification": "background-task notices",
  rest: "rest verdicts",
  status: "status changes",
};

/**
 * What the page's stretch of the log holds that no item of its own heads,
 * counted by kind, with the images its items carry only as [image].
 */
async function notShownIn(
  sessionId: string,
  all: readonly Item[],
  page: { items: Item[]; start: number; end: number },
): Promise<Record<string, number>> {
  const after = page.start > 0 ? seqOf(all[page.start - 1]) : 0;
  const upTo = page.end < all.length ? seqOf(all[page.end]) - 1 : Number.MAX_SAFE_INTEGER;
  const heads = new Set(page.items.map(seqOf));
  const counts: Record<string, number> = {};
  for (const { seq, kind } of await sessionEventKinds(sessionId, after, upTo)) {
    if (heads.has(seq)) continue;
    const word = KIND_WORDS[kind] ?? kind;
    counts[word] = (counts[word] ?? 0) + 1;
  }
  const images = page.items.reduce(
    (n, i) => n + (i.kind === "tool" && i.result ? i.result.split("[image]").length - 1 : 0),
    0,
  );
  if (images > 0) counts["images, shown as [image]"] = images;
  return counts;
}
