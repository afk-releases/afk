import { type DeferredQuestion, HELD_FOR_ORIGIN } from "./domain/cards";
import { isRoleJob } from "./domain/sessions";
import type { Origin } from "./grill";
import { holderOf } from "./owed-answers";
import { ROLE_COPY } from "./role-copy";
import { originRef } from "./session-rows";
import { heldSettledOfSession } from "./store/bound/deferred-questions";
import { getProduct } from "./store/bound/products";
import { callToldSince, getSession, keptAnswersFor, lastTurnBegun, lostAnswersFor } from "./store/bound/sessions";
import type { AskQuestionSpec, OriginAnswerItem } from "./question-types";

/**
 * What one holder already settled of a call asked again (AFK-7558): the
 * holder, as a route's origin, the answers and forwards it gave, in the
 * queue's order from its head, and the held rows they came from.
 */
export interface Settled {
  origin: Origin;
  items: OriginAnswerItem[];
  rows: DeferredQuestion[];
}

/**
 * What a holder already settled of `questions`, from the head, for as long
 * as one holder settled them, that this session has not heard (AFK-9860,
 * read from the one record of it): what a role or origin settled of what
 * this session had held for it, untold or told by message and not yet
 * heard, and no tell into its call since spent; what one answered while the session was away (`origin_answer_kept`,
 * AFK-7438) and no tell it has heard since spent; and what one answered
 * live whose tell into the call was lost with the runner before it began a
 * request (`lostAnswersFor`, AFK-9958), as when the pod went as the answer
 * landed. Whether or not that holder is still live. A Do whose runner was
 * lost asks the same batch again in the same words, so each is matched by
 * its exact text. What it heard, a told row its runner began a request
 * after, routes afresh as a question asked again on purpose. Null where the
 * head is not settled.
 *
 * `rerun` is the CLI's id of the call asking (AFK-10649): one asked again
 * under the same id after an adoption gets back what was told into it and
 * not yet heard, as though its runner had been lost.
 */
export async function settledFor(askerId: string, questions: AskQuestionSpec[], rerun: string | null = null): Promise<Settled | null> {
  const texts = questions.map((q) => q.question);
  const held = new Map<string, DeferredQuestion>();
  // A held row is spent once an answer or forward of its question is told
  // into this session's call after it was answered, and not lost: returned
  // here, or answered afresh by a route.
  const since = await callToldSince(askerId, texts, rerun);
  let lastTurn: string | null | undefined;
  for (const row of await heldSettledOfSession(askerId)) {
    // A held command's forward placed it for the user (AFK-7220): not an answer.
    if (!texts.includes(row.question) || row.command) continue;
    if (await heard(row)) continue;
    if (row.answeredAt && Date.parse(row.answeredAt) <= (since.get(row.question) ?? -1)) held.delete(row.question);
    else held.set(row.question, row);
  }
  /** Whether the record says the asker heard it: heard, or, told by the release before and naming no session, told before the asker last began a turn. */
  async function heard(row: DeferredQuestion): Promise<boolean> {
    if (row.heardAt) return true;
    if (!row.toldAt || row.toldTo) return false;
    lastTurn ??= await lastTurnBegun(askerId);
    return lastTurn !== null && Date.parse(row.toldAt) <= Date.parse(lastTurn);
  }
  const kept = new Map<string, { holderId: string; filedAs?: string; item: OriginAnswerItem }>();
  for (const k of await keptAnswersFor(askerId, texts, rerun)) {
    for (const item of k.items) kept.set(item.question, { holderId: k.holderId, filedAs: k.filedAs, item: item as unknown as OriginAnswerItem });
  }
  // A kept answer is newer than one given live before it, so it goes first.
  for (const u of await lostAnswersFor(askerId, texts, rerun)) {
    for (const item of u.items) if (!kept.has(item.question)) kept.set(item.question, { holderId: u.holderId, filedAs: u.filedAs, item: item as unknown as OriginAnswerItem });
  }
  let first: { holderId: string; row?: DeferredQuestion; filedAs?: string } | null = null;
  const items: OriginAnswerItem[] = [];
  const rows: DeferredQuestion[] = [];
  for (const q of questions) {
    const row = held.get(q.question);
    const k = row ? undefined : kept.get(q.question);
    const holderId = row ? row.deliveredTo : k?.holderId;
    if (!holderId || (first && first.holderId !== holderId)) break;
    first ??= { holderId, ...(row ? { row } : {}), ...(k?.filedAs ? { filedAs: k.filedAs } : {}) };
    if (row) {
      rows.push(row);
      items.push(
        row.roleForwarded
          ? { question: row.question, forward: true, why: row.why ?? "" }
          : { question: row.question, labels: row.labels ?? [], ...(row.typed ? { other: row.typed } : {}), why: row.why ?? "" },
      );
    } else {
      items.push(k!.item);
    }
  }
  if (!first) return null;
  return { origin: await holderOrigin(first.holderId, first.row, first.filedAs), items, rows };
}

/**
 * The holder as a route names it: its ref, and what it calls itself where it
 * is a role. A role that held or kept it as the todo's filer (`heldOrigin`,
 * or `filedAs` on what it kept) is the origin, with `filedAs` and no `role`,
 * as the live route names it (AFK-9211): what it sends on gets the role
 * rung, which a role reached by the hop never does.
 */
async function holderOrigin(holderId: string, row?: DeferredQuestion, filedAs?: string): Promise<Origin> {
  const record = await getSession(holderId);
  const ref = await originRef(record);
  if (row) {
    const label = ref ?? (await holderOf(row)).label;
    if (!row.heldFor || row.heldFor === HELD_FOR_ORIGIN) return { sessionId: holderId, ref, label };
    if (row.heldOrigin) return { sessionId: holderId, ref, label, filedAs: ROLE_COPY[row.heldFor].self };
    const product = row.heldOn ? (await getProduct(row.heldOn))?.name : undefined;
    return { sessionId: holderId, ref, label, role: ROLE_COPY[row.heldFor].self, ...(product ? { product } : {}) };
  }
  const label = ref ?? record?.title ?? holderId;
  if (filedAs) return { sessionId: holderId, ref, label, filedAs };
  return record?.altitude === "product" && isRoleJob(record.job) ? { sessionId: holderId, ref, label, role: ROLE_COPY[record.job].self } : { sessionId: holderId, ref, label };
}
