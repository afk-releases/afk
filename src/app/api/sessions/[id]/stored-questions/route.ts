import { NextResponse } from "next/server";
import { deferredBatch } from "@/lib/store/bound/deferred-questions";
import { getProduct, getTodo } from "@/lib/store/bound/products";
import { getSession } from "@/lib/store/bound/sessions";
import { sharedQueuedLines } from "@/lib/queued-lines";
import { againstRecommendation, openQuestionsOfView, pickText, storedCards } from "@/lib/deferred-questions";
import { answersMayQueue } from "@/lib/standing";
import type { DeferredQuestion, StoredCard } from "@/lib/domain/cards";
import type { HarnessSession } from "@/lib/domain/sessions";
import type { Todo } from "@/lib/domain/todos";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * The stored cards this session's view draws (AFK-588): questions it raised
 * in a turn the user did not start, waiting for them as today's card does
 * rather than holding the session. A Do's are its todo's, whichever of its
 * sessions asked. Nothing staged for a sitting — the deck has those.
 *
 * `queued` is the line the view draws where the stored card was, once its
 * Do is answered and parked (AFK-626): why it has not resumed yet, a slot or
 * the needs holding it (AFK-2787). Null otherwise. It is the line Activity's
 * card draws, from one shared read (AFK-2957).
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  const session = await getSession(id);
  if (!session) return NextResponse.json({ questions: [], queued: null });
  // The Do's todo, read once beside its open questions: the queued line
  // needs only it, so it reads beside the cards rather than after them (AFK-8532).
  const todoRead = doTodoOf(session);
  const [questions, queued] = await Promise.all([questionsOf(session, todoRead), todoRead.then(queuedFor)]);
  return NextResponse.json({ questions, queued });
});

async function doTodoOf(session: HarnessSession): Promise<Todo | null> {
  return session.altitude === "todo" ? ((await getTodo(session.attachId)) ?? null) : null;
}

async function questionsOf(session: HarnessSession, todoRead: Promise<Todo | null>): Promise<StoredCard[]> {
  const [todo, open] = await Promise.all([todoRead, openQuestionsOfView(session)]);
  const cards = await storedCards(open, todo ? new Map([[todo.id, todo]]) : undefined);
  const [askers, batches] = await Promise.all([
    readEach(cards.map((q) => q.sessionId), (sessionId) => askerOf(cards.find((q) => q.sessionId === sessionId)!, todo)),
    readEach(cards.flatMap((q) => (q.batchId ? [q.batchId] : [])), deferredBatch),
  ]);
  return await Promise.all(cards.map(async (q) => ({
    id: q.id,
    question: q.question,
    header: q.header,
    multiSelect: q.multiSelect,
    options: q.options,
    forwardedBy: q.forwardedBy,
    why: q.why,
    canvasUrl: q.canvasUrl,
    design: q.design,
    hasImage: q.hasImage,
    hand: q.hand,
    toPerson: q.toPerson,
    command: q.command,
    card: q.card,
    asker: askers.get(q.sessionId) ?? "",
    ...(q.batchId ? { batch: placeIn(q, batches.get(q.batchId) ?? []) } : {}),
    // A hand-over's card says where no ops manager is on (AFK-566).
    ...(q.hand && !(q.productId && (await getProduct(q.productId))?.rolesOn.includes("ops_manager")) ? { opsOff: true } : {}),
  })));
}

/** `read` once for each distinct key, side by side. */
async function readEach<T>(keys: string[], read: (key: string) => Promise<T>): Promise<Map<string, T>> {
  const distinct = [...new Set(keys)];
  return new Map(await Promise.all(distinct.map(async (k) => [k, await read(k)] as const)));
}

/** Who resumes once its batch is answered: a Do by its todo's ref, anyone else by its own. */
async function askerOf(q: DeferredQuestion, todo: Todo | null): Promise<string> {
  if (q.todoId) return (q.todoId === todo?.id ? todo : await getTodo(q.todoId))?.ref ?? "";
  const session = await getSession(q.sessionId);
  return session?.ref ?? session?.title ?? "";
}

/**
 * A card's place in its stored batch (AFK-761): counted over what was not
 * withdrawn, with the answers given above it.
 */
function placeIn(q: DeferredQuestion, batch: DeferredQuestion[]): NonNullable<StoredCard["batch"]> {
  const kept = batch.filter((b) => !b.withdrawnAt);
  const settled = kept.filter((b) => b.answeredAt && (b.position ?? 0) < (q.position ?? 0));
  return {
    id: q.batchId ?? "",
    at: settled.length + 1,
    of: kept.length,
    settled: settled.map((b) => ({
      title: b.header ?? b.question,
      answer: pickText(b.labels ?? [], b.typed),
      recommended: b.options.some((o) => o.recommended) && !againstRecommendation(b),
      ...(b.answeredBy ? { by: b.answeredBy } : {}),
    })),
  };
}

/**
 * The line from the queued lines every look shares (AFK-2957), as
 * Activity's card draws it: no admission of its own on each nudge. A Do
 * whose wait isn't met can hold no line, so its look reads none (AFK-8532).
 */
async function queuedFor(todo: Todo | null): Promise<string | null> {
  if (!todo || todo.onActivityAt === null || !answersMayQueue(todo)) return null;
  return (await sharedQueuedLines()).lines.get(todo.id) ?? null;
}
