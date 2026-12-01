import { listDeliveryChains } from "./store/bound/chains";
import { getLetThrough, letThroughsWaiting } from "./store/bound/journey-answers";
import type { LetThrough } from "./store/journey-answers";
import { getRecording, todoRecordingsOf } from "./store/bound/journey-recordings";
import { getJourney } from "./store/bound/journeys";
import { getProduct, getTodo } from "./store/bound/products";
import { getStill, stillsOfTodos } from "./store/bound/stills";
import { failureCause } from "./todo-accepts";
import type { LetThroughPanePayload } from "./domain/journeys";

/**
 * A Do's ask to let a failed recording or still through its todo's Accepts,
 * as its Inbox pane reads it (AFK-5870): the failure whole, the Do's words
 * and the answer. Null where the product has no such ask.
 */
export async function readLetThroughPane(productId: string, id: string): Promise<LetThroughPanePayload | null> {
  const ask = await getLetThrough(id);
  if (!ask) return null;
  const [product, todo] = await Promise.all([getProduct(productId), getTodo(ask.todoId)]);
  if (!product || !todo || todo.productId !== productId) return null;
  const [journey, failed, waiting, chains, again] = await Promise.all([
    ask.journeyId ? getJourney(ask.journeyId) : Promise.resolve(null),
    ask.kind === "journey" ? getRecording(ask.line) : getStill(ask.line),
    ask.answer === null ? letThroughsWaiting([productId]) : Promise.resolve([]),
    listDeliveryChains(productId),
    ask.answer === null ? recordedAgainAt(ask) : Promise.resolve(null),
  ]);
  const failedStep = failed && "failedStep" in failed ? failed.failedStep : null;
  const endedAt = failed ? ("endedAt" in failed ? failed.endedAt : failed.takenAt) : null;
  return {
    id: ask.id,
    kind: ask.kind,
    productName: product.name,
    todo: { ref: todo.ref, title: todo.title },
    line: failed && "line" in failed ? failed.line : null,
    gatesAccepted: chains.some((c) => c.spec.steps.some((s) => s.gates.some((g) => g.gate === "journeys-accepted"))),
    journey: journey ? { ref: journey.ref, title: journey.title, href: `/p/${encodeURIComponent(product.slug)}/journeys/${encodeURIComponent(journey.ref)}` } : null,
    sha: ask.sha,
    failedStep,
    cause: failureCause(failed?.error ?? null),
    error: failed?.error ?? null,
    endedAt,
    askedWords: ask.askedWords,
    askedAt: ask.askedAt,
    answered: ask.answer ? { how: ask.answer, at: ask.answeredAt ?? ask.askedAt, by: ask.personName, words: ask.words ?? "" } : null,
    recordedAgainAt: again,
    open: waiting.some((w) => w.id === ask.id),
  };
}

/** When a newer recording of the journey, or still of the todo in that repo, ended an unanswered ask; null where none has. */
export async function recordedAgainAt(ask: LetThrough): Promise<string | null> {
  if (ask.kind === "journey") {
    const newer = (await todoRecordingsOf(ask.todoId)).find((r) => r.journeyId === ask.journeyId);
    return newer && newer.id !== ask.line ? (newer.endedAt ?? newer.changedAt) : null;
  }
  const newer = (await stillsOfTodos([ask.todoId])).filter((s) => s.repoName === ask.repoName && s.branch !== null).sort((a, b) => b.namedAt.localeCompare(a.namedAt))[0];
  return newer && newer.id !== ask.line ? (newer.takenAt ?? newer.namedAt) : null;
}
