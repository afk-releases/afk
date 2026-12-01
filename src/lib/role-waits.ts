import { listPendingAmendments, openFirstDraftFor } from "./store/bound/amendments";
import { openDeferredQuestionsOfSession } from "./store/bound/deferred-questions";
import { getProduct, getTodo } from "./store/bound/products";
import { openProposalsCarrying } from "./store/bound/proposals";
import { getSession } from "./store/bound/sessions";
import { AMENDED_DOCUMENTS, type AmendedDocument } from "./domain/amendments";
import { type PolicyAmendment } from "./domain/policy-amendments";
import { type WakeJob, type WakeOwner } from "./domain/sessions";
import { amendmentSubject } from "./inbox/amendments";
import { questionSubject } from "./inbox/questions";
import { liveRoles } from "./role-sessions";

/** The live session holding a role, and the Inbox items it waits on, each as a person's Inbox names it. */
export interface RoleWait {
  ref: string | null;
  items: string[];
}

/**
 * What holds a role a person's wake was refused `already-live` for
 * (AFK-9082): its live session, by ref, and the Inbox items it waits on, so
 * Run now says which to answer rather than only that the role is running.
 * A pass that drafted its document rests on the person's First draft for
 * days, and nothing else ends it. The items are the session's own stored
 * questions and pending amendments, and the open First draft of the role's
 * own document, whoever filed it, since a fresh pass would only wait on it
 * again (`fileFirstDraftOnce`). Each is worded and skipped by the Inbox's
 * own deciders (`amendmentSubject`, `questionSubject`), so the words match
 * the row the person looks for. Null where no session of the role is live:
 * another wake is under way.
 */
export async function roleWait(owner: WakeOwner, job: WakeJob): Promise<RoleWait | null> {
  const live = await liveRoles.findLiveRoleSession(owner, job);
  if (!live) return null;
  const [row, questions, pending, firstDraft, product] = await Promise.all([
    getSession(live.id),
    openDeferredQuestionsOfSession(live.id),
    owner.altitude === "product" ? listPendingAmendments(owner.id) : Promise.resolve([]),
    owner.altitude === "product" && isAmended(job) ? openFirstDraftFor(owner.id, job) : Promise.resolve(null),
    owner.altitude === "product" ? getProduct(owner.id) : Promise.resolve(undefined),
  ]);
  const managed = product?.managed !== false;
  const amendments = pending.filter((a) => a.sessionId === live.id && a.id !== firstDraft?.id);
  const items: string[] = [];
  for (const a of firstDraft ? [firstDraft, ...amendments] : amendments) {
    const words = await amendmentWords(a, managed);
    if (words) items.push(words);
  }
  // The Inbox lists a session's stored questions as one item, under its newest's subject and its first's kind (`questionItems`);
  // one held behind its batch's first isn't listed yet (AFK-1581).
  const listed = questions.filter((q) => !q.awaitsPremise);
  if (listed.length) {
    const newest = listed.reduce((a, b) => (b.createdAt >= a.createdAt ? b : a));
    items.push(`the ${listed[0].command ? "Command" : "Question"} “${questionSubject(newest)}”`);
  }
  return { ref: row?.ref ?? null, items };
}

function isAmended(job: WakeJob): job is AmendedDocument {
  return (AMENDED_DOCUMENTS as readonly string[]).includes(job);
}

/**
 * An amendment as its Inbox row names it, by the Inbox's own subject
 * (`amendmentSubject`) and its trust todo's ref, or null where the Inbox
 * lists none: its trust todo isn't open, or it is an Architecture change an
 * open proposal carries, answered there (`amendmentItems`).
 */
async function amendmentWords(a: PolicyAmendment, managed: boolean): Promise<string | null> {
  const trust = await getTodo(a.trustTodoId);
  if (!trust || trust.state !== "open") return null;
  if (a.document === "architect" && (await openProposalsCarrying([trust.id])).has(trust.id)) return null;
  return `“${amendmentSubject(a, managed)}” (${trust.ref})`;
}
