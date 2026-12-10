import { amendmentsByIds, getAmendment, undoNotice, writeNotice } from "./store/bound/amendments";
import { getDoc, signedDocFor } from "./store/bound/docs";
import { getProduct } from "./store/bound/products";
import { fileHold, setTodoState } from "./store/bound/todo-writes";
import { recordResearchSpend } from "./store/bound/spend";
import { amendmentGate, applyAmendment, draftOnTrust, staleEditCheck, type AmendmentEdit } from "./amendments";
import { gateState } from "./approvals";
import { judgeNarrowing, narrowingJudgeOn, NARROWING_JUDGE_MODEL, noticeBlocks, undoAvailable, undoneContent } from "./narrowing";
import { applyEdit } from "./apply-edit";
import { fresh, roleFrom } from "./inbox/shared";
import { log } from "./log";
import { bySession, type Todo } from "./domain/todos";
import type { JudgeAsk } from "./guardrails/research-check";
import type { Account } from "./domain/clients";
import type { InboxItem, InboxSettled, NoticeDetail } from "./domain/activity";
import type { Actor } from "./domain/jobs";
import type { PolicyAmendment } from "./domain/policy-amendments";
import { isNoticeDocument, NOTICE_WORDS, type NoticeDocument } from "./domain/amendments";

/**
 * Notices (AFK-7227, plan c45e90cb part 7): a Security standard change the
 * Security lead files as narrowing, or an Ops policy change the ops manager
 * files so (AFK-13648), which afk's judge finds only narrows
 * (`narrowing.ts`), written at once with no Accept and reaching the user in
 * the Inbox's History, unread, with Undo. Undo is a person's alone, and
 * writes the old lines back while the document still holds the notice's
 * lines as it wrote them. Everything else stays an amendment.
 */

/** A Security standard notice's subject on its History row and its pane's chip; an Ops policy one's is `NOTICE_WORDS`'. */
export const NOTICE_SUBJECT = NOTICE_WORDS.security_lead.subject;

/** What filing a narrowing came to: written as a notice, or filed as an amendment, with why. */
export type FiledNarrowing =
  | { written: true; trust: Todo; holds: Todo[]; amendment: PolicyAmendment }
  | { written: false; trust: Todo; holds: Todo[]; amendment: PolicyAmendment; why: string };

/**
 * File a change the Security lead marked as narrowing: judged before
 * anything is filed (AFK-7185's answer), so a narrowing never waits in For
 * you. Found narrowing, its trust todo is filed and closed done, and the
 * edit is written with its History row in one transaction; otherwise, or
 * where the write fails, the trust todo carries it as an ordinary
 * amendment, and `why` says what kept it one. Throws where the edit doesn't
 * apply, as `file_trust` does.
 */
export async function fileNarrowing(args: {
  productId: string;
  sessionId: string;
  title: string;
  body: string;
  forTodos: string[];
  edit: AmendmentEdit;
  /** The document it narrows, by its keeper: the Security standard unless named. */
  document?: NoticeDocument;
  /** The judge and its spend: the filing session's account where none is given. */
  judge?: JudgeAsk;
  onSpend?: Parameters<JudgeAsk>[1];
}): Promise<FiledNarrowing> {
  if (args.edit.replaceAll) throw new Error("a narrowing is one old_string → new_string edit: replace_all can't be one");
  const document = args.document ?? "security_lead";
  const words = NOTICE_WORDS[document];
  const applies = await applyAmendment(args.productId, args.edit, document);
  if ("error" in applies) throw new Error(applies.error);
  const standard = (await getDoc(applies.docId))!.content;
  const judged = await judgeNarrowing(standard, { ...args.edit, document }, ...(await judgeFor(args, (account) => narrowingJudgeOn(account, NARROWING_JUDGE_MODEL, document))));
  const { hold, work } = await fileHold({
    productId: args.productId,
    hold: "trust",
    title: args.title,
    body: args.body,
    action: null,
    check: null,
    filedBy: { creator: "agent", sessionId: args.sessionId },
    forTodos: args.forTodos,
  });
  const asAmendment = async (why: string): Promise<FiledNarrowing> => ({
    written: false,
    trust: hold,
    holds: work,
    amendment: await draftOnTrust(args.productId, hold, args.sessionId, args.edit, document),
    why,
  });
  if (!judged.narrows) return await asAmendment(judged.why);
  const product = await getProduct(args.productId);
  const blocks = noticeBlocks(standard, args.edit.oldString, args.edit.newString);
  let amendment: PolicyAmendment;
  try {
    amendment = await writeNotice({
      productId: args.productId,
      document,
      trustTodoId: hold.id,
      sessionId: args.sessionId,
      oldString: args.edit.oldString,
      newString: args.edit.newString,
      judged: judged.judged,
      ...blocks,
      // Written only over the text the judge read: a standard that moved since is judged again, as an amendment.
      edit: (policy) =>
        policy?.content === standard && policy.acceptedAt
          ? { content: applyEdit(policy.content, args.edit.oldString, args.edit.newString, false) }
          : { error: `the ${words.document} moved while afk's judge read it` },
      row: (id) => JSON.stringify(noticeRow(id, hold, { id: args.productId, name: product?.name ?? "" }, document)),
      // An edit waiting on the lines the notice rewrote settles unwritten (AFK-10265).
      stale: await staleEditCheck(args.productId, document),
    });
  } catch (e) {
    return await asAmendment(`it could not be written as a notice: ${(e as Error).message}.`);
  }
  await setTodoState(bySession(args.sessionId), hold.id, "closed", "done", args.sessionId);
  return { written: true, trust: hold, holds: work, amendment };
}

/**
 * The judge to ask and where its cost goes: the filing session's own account, as upstream's judge runs (AFK-7009).
 * The narrowing judge unless `on` makes another, such as the Reword judge (AFK-11188), its spend under `label`.
 */
export async function judgeFor(
  args: { productId: string; sessionId: string; judge?: JudgeAsk; onSpend?: Parameters<JudgeAsk>[1] },
  on: (account: Account) => JudgeAsk = (account) => narrowingJudgeOn(account, NARROWING_JUDGE_MODEL),
  label = "narrowing judge",
): Promise<[JudgeAsk, Parameters<JudgeAsk>[1]]> {
  if (args.judge) return [args.judge, args.onSpend ?? (() => {})];
  const { ownCallAccount } = await import("./session-pick");
  const account = await ownCallAccount(args.sessionId);
  if (!account) return [async () => { throw new Error("it has no account to run on just now"); }, () => {}];
  return [
    on(account),
    (c) =>
      void recordResearchSpend({ sessionId: args.sessionId, productId: args.productId, accountId: account.id, label, cumUsd: c.cumUsd, modelUsage: c.modelUsage, model: c.model }).catch((e) =>
        log.error("notices", `judge spend for ${args.sessionId}: ${(e as Error).message}`),
      ),
  ];
}

/** A notice's History row, as its stay keeps it: Scale in --info, from its document's keeper, its trust todo's title as the headline. */
export function noticeRow(id: string, trust: Pick<Todo, "ref" | "title">, product: { id: string; name: string }, document: NoticeDocument = "security_lead"): InboxItem {
  return {
    ...fresh(),
    key: `notice:${id}`,
    kind: "amendment",
    ref: trust.ref,
    title: trust.title,
    product,
    client: null,
    from: roleFrom(product.name, document),
    subject: NOTICE_WORDS[document].subject,
    snippet: trust.title,
    at: new Date().toISOString(),
    notice: { id },
    settled: { how: "Written", at: null, then: "" },
  };
}

/** Whether a notice's Undo still stands, read against the standard as it is now. */
function undoOf(a: PolicyAmendment, standard: string | null): NoticeDetail["undo"] {
  if (a.notice?.undone) return "undone";
  return standard !== null && a.notice && undoAvailable(standard, a.notice) ? "available" : "gone";
}

/** How a notice's History row reads: Undone by whoever, Written · Undo available, or Written. */
export function noticeSettled(a: PolicyAmendment, standard: string | null): InboxSettled {
  const undo = undoOf(a, standard);
  if (undo === "undone") return a.notice!.undone!.by ? { how: "Undone", by: a.notice!.undone!.by, at: null, then: "" } : { how: "Undone", at: null, then: "" };
  return { how: undo === "available" ? "Written · Undo available" : "Written", at: null, then: "" };
}

/** A notice as its pane draws it, against the standard as it is now, with who may Undo it: its gate's Policy approvers (AFK-7550). */
export async function noticeDetail(a: PolicyAmendment): Promise<NoticeDetail | null> {
  if (!a.notice) return null;
  const gate = amendmentGate(a, null, null);
  const [standard, state] = await Promise.all([standardOf(a.productId, a.document), gateState(gate.key, gate.group, gate.scope)]);
  const undone = a.notice.undone;
  return {
    at: a.notice.at,
    judged: a.notice.judged,
    undo: undoOf(a, standard),
    approvers: state.approvers,
    ...(undone ? { undone: { at: undone.at, by: undone.by } } : {}),
  };
}

/** A product's Security standard or Ops policy as it stands, or null where it has none. */
async function standardOf(productId: string, document: PolicyAmendment["document"]): Promise<string | null> {
  if (!isNoticeDocument(document)) return null;
  const meta = await signedDocFor(productId, document);
  return meta ? ((await getDoc(meta.id))?.content ?? null) : null;
}

/**
 * Each notice row among these History rows, settled as it reads now
 * (AFK-7227): its stay keeps the row it was written with, and whether Undo
 * still stands is read here, against the document each notice wrote, in
 * one read of the notices and one of each product's document of each kind.
 */
export async function settleNoticeRows(items: InboxItem[]): Promise<void> {
  const rows = items.filter((i) => i.notice);
  if (rows.length === 0) return;
  const notices = await amendmentsByIds(rows.map((i) => i.notice!.id));
  const keyOf = (a: PolicyAmendment) => `${a.productId}:${a.document}`;
  const docs = [...new Map([...notices.values()].map((a) => [keyOf(a), a] as const)).values()];
  const standards = new Map(await Promise.all(docs.map(async (a) => [keyOf(a), await standardOf(a.productId, a.document)] as const)));
  for (const item of rows) {
    const a = notices.get(item.notice!.id);
    if (a) item.settled = noticeSettled(a, standards.get(keyOf(a)) ?? null);
  }
}

/**
 * A person's Undo (AFK-7227): the old lines back as a new version naming
 * them, and the reason kept for the document's keeper, who is told it. Why
 * it can't be, where it isn't a notice, was undone, or the document has
 * changed in those lines since.
 */
export async function undoNoticeBy(id: string, by: Actor | null, note: string): Promise<PolicyAmendment | { error: string }> {
  // An edit waiting on the lines the Undo puts back settles unwritten (AFK-10265).
  const a = await getAmendment(id);
  const stale = a ? await staleEditCheck(a.productId, a.document) : null;
  const document = a && isNoticeDocument(a.document) ? a.document : "security_lead";
  return await undoNotice(id, by, note, (content, notice) => undoneContent(content, notice, document), stale);
}
