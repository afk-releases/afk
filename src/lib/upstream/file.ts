import { randomUUID } from "node:crypto";
import { adapterFor, trackerOf, wikiOf } from "../connections/check";
import { readConnectionCredential } from "../connections/credential";
import { definiteRefusal, NoConfidentialRoute, TOOLS, type ConnectionAdapter, type ConnectionContext } from "../connections/types";
import type { Product } from "../domain/products";
import type { LinkedIssue, Todo } from "../domain/todos";
import type { JudgeAsk, JudgeCost } from "../guardrails/research-check";
import { log } from "../log";
import { withHeld } from "../stored-card";
import { callerFor, mayRead, type Caller } from "../reach";
import { redactText } from "../redaction";
import { currentRules } from "../redaction-rules";
import { listConnections } from "../store/bound/connections";
import type { ConnectionRow } from "../store/connections";
import { deferQuestion } from "../store/bound/deferred-questions";
import { getDoc, signedDocFor } from "../store/bound/docs";
import { getProduct, getTodo } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import { teamOfProduct } from "../store/bound/teams";
import { recordResearchSpend } from "../store/bound/spend";
import { fileHold, setTodoState } from "../store/bound/todo-writes";
import { patchTodoIssue, setClaimBody, setTodoIssue } from "../store/bound/products";
import { BY_PLATFORM, bySession } from "../domain/todos";
import { workingAgreementInForce } from "../working-agreement-places";
import { addIssueReplies, linkedIssueCounts, lockProductForFiling, putWikiPage, wikiPageByTitle } from "../store/bound/upstream";
import type { ApproveUpstreamCard, UpstreamCard } from "./card";
import { AGREEMENT_ROLES, parseAgreement, type AgreementRole, type AgreementTerms } from "../working-agreement";
import { capGate, issueDraft, issueFields, issueFooter, reachGate, termsGate, UpstreamRefused, type UpstreamWrite } from "./gates";
import { judgeUpstream, upstreamJudgeOn, UPSTREAM_JUDGE_MODEL, type UpstreamWriteHow } from "./judge";
import { askPaused, notePause, stopLabelOf } from "./pause";

/**
 * Filing upstream (AFK-2655): an issue, a comment on afk's own issue, and a
 * wiki page, each through the four gates `gates.ts` names, on afk's server,
 * with the connection's credential read here and never handed to a session.
 * Only an issue makes a linked todo: a hold on the unmanaged product's list
 * standing for it, with its key beside its ref.
 */

/** What a caller can swap: the judge, in tests; the card, where the surface has one. */
export interface UpstreamDeps {
  judge?: JudgeAsk;
  approve?: ApproveUpstreamCard;
  /** The spend a judge's call cost, in tests; the session's ledger otherwise. */
  onSpend?: (c: JudgeCost) => void;
}

/** The answers on a security finding's card where the tracker has no confidential route. */
export const FINDING_ANSWERS = { take: "I'll take it to the team", drop: "Drop it" } as const;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Everything the gates read, gathered once per write. */
interface Gathered {
  product: Product;
  caller: Caller;
  agreement: string | null;
  terms: AgreementTerms | null;
  connections: ConnectionRow[];
}

async function gather(write: UpstreamWrite, productId: string, sessionId: string | null | undefined, ownProductId: string | undefined): Promise<Gathered> {
  const product = await getProduct(productId);
  if (!product) throw new Error(`no product ${productId} — call list_products for the valid ids`);
  // 1. Reach, in code.
  const caller = await callerFor(sessionId, ownProductId);
  const refused = reachGate(caller, product);
  if (refused) throw new UpstreamRefused("reach", null, refused, write);
  // 2. The terms, in code.
  const meta = await signedDocFor(product.id, "ops_manager");
  const doc = meta ? await getDoc(meta.id) : null;
  const parsed = doc ? parseAgreement(doc.content) : null;
  const terms = parsed && parsed.errors.length === 0 ? parsed.terms : null;
  const connections = await listConnections(product.id);
  const counts = write === "issue" ? await capCounts(product.id) : { open: 0, lastWeek: 0 };
  const failed = termsGate(write, {
    productName: product.name,
    terms,
    inForce: await inForceNow(product, connections, terms, write),
    tracker: connections.some((c) => c.kind === "tracker"),
    wiki: connections.some((c) => c.kind === "wiki"),
    counts,
    role: await roleOn(sessionId, product.id),
  });
  if (failed) throw new UpstreamRefused("terms", failed.at, failed.why, write);
  return { product, caller, agreement: doc?.content ?? null, terms, connections };
}

/**
 * Whether the agreement is in force as the tracker stands now (AFK-2656):
 * where it is accepted, the tracker is asked for the team's stop label before
 * the write, so a pause holds at once rather than at the next sweep, and
 * taking the label off lets the write through. A tracker that can't be asked
 * refuses the write, since afk can't tell it isn't paused. Where only a place
 * the use pointed at before can't be asked, the agreement stands as last
 * written, paused or not (AFK-12462).
 */
async function inForceNow(product: Product, connections: ConnectionRow[], terms: AgreementTerms | null, write: UpstreamWrite): Promise<Awaited<ReturnType<typeof workingAgreementInForce>>> {
  const standing = await workingAgreementInForce(product.id);
  if (!standing.inForce && standing.why !== "paused") return standing;
  const conn = connections.find((c) => c.kind === "tracker");
  const adapter = conn ? adapterFor(conn.tool) : null;
  if (!conn || !adapter) return standing;
  const label = stopLabelOf(terms);
  let by: string | null | undefined;
  try {
    const credential = await readConnectionCredential(conn.credentialRef);
    by = await askPaused(adapter, { tool: conn.tool, place: conn.place, reach: conn.reach, credential, clientId: product.clientId }, conn, label);
  } catch (e) {
    throw new UpstreamRefused("terms", "stop.label", `afk couldn't ask ${TOOLS[conn.tool].name} whether ${product.name}'s team paused it (${(e as Error).message}), so it writes nothing until it can.`, write);
  }
  if (by === undefined) return standing;
  await notePause(product, conn, by, label, new Date());
  return await workingAgreementInForce(product.id, { paused: by !== null });
}

/** afk's linked todos on a product, as the caps count them. */
async function capCounts(productId: string): Promise<{ open: number; lastWeek: number }> {
  const c = await linkedIssueCounts(productId, new Date(Date.now() - WEEK_MS).toISOString());
  return { open: c.open, lastWeek: c.since };
}

/** The role a session is on this product, where it is one the agreement's `roles` licenses. */
async function roleOn(sessionId: string | null | undefined, productId: string): Promise<AgreementRole | null> {
  if (!sessionId) return null;
  const row = await getSession(sessionId);
  if (!row || row.altitude !== "product" || row.attachId !== productId) return null;
  return (AGREEMENT_ROLES as readonly string[]).includes(row.job) ? (row.job as AgreementRole) : null;
}

/** A connection's adapter and the context a call to it works from, or the adapter gate's refusal. */
async function reachOf(conn: ConnectionRow, product: Product, write: UpstreamWrite): Promise<{ adapter: ConnectionAdapter; ctx: ConnectionContext }> {
  const adapter = adapterFor(conn.tool);
  if (!adapter) throw new UpstreamRefused("adapter", null, `afk has no adapter that reaches ${TOOLS[conn.tool].name} here.`, write);
  const credential = await readConnectionCredential(conn.credentialRef);
  return { adapter, ctx: { tool: conn.tool, place: conn.place, reach: conn.reach, credential, clientId: product.clientId } };
}

/** The redaction rules: a write that holds anything they match is refused, never redacted and sent, nor put on a card. */
async function noSecret(write: UpstreamWrite, title: string, body: string): Promise<void> {
  const { count } = redactText(`${title}\n${body}`, await currentRules());
  if (count > 0) throw new UpstreamRefused("judge", "a secret", "it holds something the redaction rules match, and afk never quotes a secret to another team.", write);
}

/**
 * The redaction rules, then the judge (3), which reads the write against
 * the agreement's sections, failing closed. A `restricted` issue, a
 * finding going by the confidential route, is judged as one, and a page
 * names the parent it goes under.
 */
async function judged(g: Gathered, write: UpstreamWrite, title: string, body: string, sessionId: string, deps: UpstreamDeps, how: UpstreamWriteHow = {}): Promise<void> {
  await noSecret(write, title, body);
  let ask = deps.judge;
  let onSpend = deps.onSpend ?? (() => {});
  if (!ask) {
    // The account the filing session runs on, whatever its engine, as its other own calls do (AFK-7009).
    const { ownCallAccount } = await import("../session-pick");
    const account = await ownCallAccount(sessionId);
    if (!account) throw new UpstreamRefused("judge", null, "afk's judge has no account to run on just now.", write);
    ask = upstreamJudgeOn(account, UPSTREAM_JUDGE_MODEL);
    const productId = g.caller.kind === "session" ? g.caller.productId : null;
    onSpend = (c) =>
      void recordResearchSpend({ sessionId, productId, accountId: account.id, label: "upstream judge", cumUsd: c.cumUsd, modelUsage: c.modelUsage, model: c.model }).catch((e) =>
        log.error("upstream", `judge spend for ${sessionId}: ${(e as Error).message}`),
      );
  }
  const verdict = await judgeUpstream(g.agreement ?? "", write, title, body, ask, onSpend, how);
  if (!verdict.ok) throw new UpstreamRefused("judge", verdict.section, verdict.reason, write);
}

/** The work an issue is for: the todo `forRef` names, else a Do's own; checked readable by the caller. */
async function workOf(caller: Caller, sessionId: string, forRef: string | undefined): Promise<Todo | null> {
  let todo: Todo | null = null;
  if (forRef) {
    todo = await getTodo(forRef);
    if (!todo || !(await mayRead(caller, { productId: todo.productId }, { what: `todo ${forRef}` }))) throw new Error(`no todo ${forRef} — pass \`for\` as the ref of the work that needs the issue`);
    return todo;
  }
  const row = await getSession(sessionId);
  return row?.altitude === "todo" ? await getTodo(row.attachId) : null;
}

/** Whether the tracker is public now: read from the tool where it can say, else the connection's word. */
async function isPublic(adapter: ConnectionAdapter, ctx: ConnectionContext, conn: ConnectionRow): Promise<boolean> {
  if (adapter.capabilities.publicTracker === "reads") return (await adapter.whoAmI(ctx)).public === true;
  if (adapter.capabilities.publicTracker === "declared") return conn.public;
  return false;
}

/** What `add_todo` on an unmanaged product returns. */
export type FiledUpstream =
  | { filed: true; todo: Todo; issue: LinkedIssue; work: Todo | null }
  | { filed: false; card: "finding"; work: Todo | null; question: string }
  | { filed: false; card: "public"; stored?: string; declined?: string };

/**
 * The footer an issue carries (`issueFooter`): the team that runs the
 * product it is filed in (AFK-14305), the managed product whose work needs
 * it (the work's, or else the calling session's), and that work.
 */
async function footerOf(g: Gathered, work: Todo | null, stopLabel: string): Promise<string> {
  const [workProduct, team] = await Promise.all([workProductOf(g, work), teamOfProduct(g.product.id)]);
  return issueFooter({ team: team?.name ?? null, product: workProduct?.name ?? "afk", work: work ? { ref: work.ref, title: work.title } : null, stopLabel });
}

/** The managed product whose work needs the issue: the work's, or else the calling session's own. */
async function workProductOf(g: Gathered, work: Todo | null): Promise<Product | null> {
  if (work) return await getProduct(work.productId);
  return g.caller.kind === "session" && g.caller.productId ? await getProduct(g.caller.productId) : null;
}

/**
 * File an issue in an unmanaged product's tracker through the four gates
 * (AFK-2655), and make its linked todo. A security finding (`confidential`)
 * goes by the tracker's confidential route, judged as a restricted issue;
 * where there is none, it goes to the work's owner as a stored card, past
 * the redaction rules but not the judge, since nothing leaves afk
 * (AFK-9148), and nothing is filed. On a public
 * tracker the filing first waits on a card where this session's cards go:
 * the owner of its own work, or its product's steerers while that is unowned.
 */
export async function fileUpstream(
  input: { productId: string; title: string; body: string; confidential?: boolean; forRef?: string; sessionId: string | null | undefined; ownProductId?: string },
  deps: UpstreamDeps = {},
): Promise<FiledUpstream> {
  const g = await gather("issue", input.productId, input.sessionId, input.ownProductId);
  const sessionId = input.sessionId!;
  const terms = g.terms!;
  const conn = g.connections.find((c) => c.kind === "tracker")!;
  const work = await workOf(g.caller, sessionId, input.forRef);
  const confidential = input.confidential === true;
  const known = adapterFor(conn.tool);
  const routed = confidential && terms.tracker.confidential && known?.capabilities.confidential && known.tracker?.fileConfidentially;
  if (confidential && !routed) {
    await noSecret("issue", input.title, input.body);
    return await findingCard(g, sessionId, work, input.title, input.body);
  }
  await judged(g, "issue", input.title, input.body, sessionId, deps, { restricted: confidential });
  const { adapter, ctx } = await reachOf(conn, g.product, "issue");
  const tracker = trackerOf(adapter);
  const footer = await footerOf(g, work, terms.stop.label);
  const draft = issueDraft(input.title, input.body, footer, issueFields(terms, confidential));
  const route = routed && tracker.fileConfidentially ? tracker.fileConfidentially.bind(tracker) : null;
  if (!confidential && (await isPublic(adapter, ctx, conn))) {
    if (!deps.approve) throw new UpstreamRefused("terms", "tracker", `${g.product.name}'s tracker is public, so an issue there waits on a person's card, and this surface raises none.`, "issue");
    const card: UpstreamCard = { kind: "upstream-issue", product: g.product.name, tracker: `${TOOLS[conn.tool].name} ${conn.place}`, for: work?.ref ?? null, title: draft.title, body: draft.body, fields: draft.fields ?? {} };
    const verdict = await deps.approve(card);
    if (verdict.stored) return { filed: false, card: "public", stored: verdict.stored };
    if (!verdict.approved) return { filed: false, card: "public", declined: verdict.reason ?? "" };
    // A stored card's Accept is spent with the filing it licensed (AFK-2452).
    return await withHeld(verdict, (spend) => spend(() => fileAndLink(g, conn, ctx, tracker.file.bind(tracker), draft, false, work, sessionId, input)));
  }
  try {
    return await fileAndLink(g, conn, ctx, route ?? tracker.file.bind(tracker), draft, confidential, work, sessionId, input);
  } catch (e) {
    // A Jira project with no security level afk may set (AFK-2652): the finding goes by card instead.
    if (e instanceof NoConfidentialRoute) return await findingCard(g, sessionId, work, input.title, input.body);
    throw e;
  }
}

/**
 * Take the filing's claim, file the issue, then link it. The claim is the
 * linked todo itself, filed before the tracker is called in a transaction
 * that locks the product's row and counts the caps again (`capGate`), so two
 * filings at once can't both take the last place the agreement allows. The
 * issue's key is written onto it once the tracker has filed it; where the
 * tracker refuses, the claim is closed as won't do, and counts no more.
 */
async function fileAndLink(
  g: Gathered,
  conn: ConnectionRow,
  ctx: ConnectionContext,
  file: (ctx: ConnectionContext, issue: ReturnType<typeof issueDraft>) => Promise<{ key: string; url: string }>,
  draft: ReturnType<typeof issueDraft>,
  restricted: boolean,
  work: Todo | null,
  sessionId: string,
  input: { title: string; body: string },
): Promise<FiledUpstream> {
  const where = `${TOOLS[conn.tool].name} ${conn.place}`;
  const { hold: claim } = await fileHold({
    productId: g.product.id,
    hold: "issue",
    title: input.title.trim(),
    body: `Being filed by afk in ${where}.`,
    action: null,
    check: null,
    filedBy: { creator: "agent", sessionId },
    forTodos: [],
    before: async () => {
      await lockProductForFiling(g.product.id);
      const over = capGate(g.product.name, g.terms!, await capCounts(g.product.id));
      if (over) throw new UpstreamRefused("terms", over.at, over.why, "issue");
    },
  });
  let ref: { key: string; url: string };
  try {
    ref = await file(ctx, draft);
  } catch (e) {
    const name = TOOLS[conn.tool].name;
    // A timeout or a failure whose outcome afk can't know may have filed it (Verification standard 2.6): the claim stays open and counted, and says so.
    if (!definiteRefusal(e)) {
      await setClaimBody(bySession(sessionId), claim.id, `afk asked ${where} to file this, and couldn't tell whether it did: ${(e as Error).message} Whoever reads ${where} for it closes this todo where it isn't there.\n\n${input.body.trim()}`).catch((err) =>
        log.error("upstream", `could not say on ${claim.ref} that its filing's outcome is unknown: ${(err as Error).message}`),
      );
      throw new UpstreamRefused("adapter", null, `${name} didn't say whether it filed it (${(e as Error).message}). ${claim.ref} stands for it, open and counted against the caps.`, "issue", true);
    }
    await setTodoState(BY_PLATFORM, claim.id, "closed", "wont_do", "platform").catch((err) => log.error("upstream", `could not close ${claim.ref}, whose filing failed: ${(err as Error).message}`));
    if (e instanceof NoConfidentialRoute || e instanceof UpstreamRefused) throw e;
    throw new UpstreamRefused("adapter", null, `${name} said: ${(e as Error).message}`, "issue");
  }
  const issue: LinkedIssue = { key: ref.key, url: ref.url, connectionId: conn.id, tool: conn.tool, place: conn.place, restricted, forRef: work?.ref ?? null };
  const said = `Filed by afk in ${where} as ${restricted ? "a restricted issue " : ""}${ref.key}${restricted ? "" : `: ${ref.url}`}${work ? `, for ${work.ref}` : ""}.`;
  // A restricted issue's words stay where only those it names see them.
  const todo = (await setTodoIssue(bySession(sessionId), claim.id, issue, restricted ? said : `${said}\n\n${input.body.trim()}`)) ?? claim;
  return { filed: true, todo, issue, work };
}

/**
 * A security finding the tracker can't take confidentially, as a stored card
 * to the owner of the work, or the steerers while it is unowned: it carries
 * the finding as written, and neither answer files anything.
 */
async function findingCard(g: Gathered, sessionId: string, work: Todo | null, title: string, body: string): Promise<FiledUpstream> {
  const productId = work?.productId ?? (g.caller.kind === "session" ? g.caller.productId : null) ?? g.product.id;
  const question = `A security finding for ${g.product.name}'s team, which its tracker can't take confidentially, so afk filed nothing there: carry it to them by your own route, or drop it.\n\n**${title.trim()}**\n\n${body.trim()}`;
  await deferQuestion({
    productId,
    todoId: work?.id ?? null,
    sessionId,
    question,
    header: "Security finding",
    options: [{ label: FINDING_ANSWERS.take }, { label: FINDING_ANSWERS.drop }],
  });
  return { filed: false, card: "finding", work, question };
}

/** Comment on the issue a linked todo stands for, through the gates. afk comments only on issues it filed: those a linked todo names. */
export async function commentUpstream(
  input: { todo: string; body: string; sessionId: string | null | undefined; ownProductId?: string; forRef?: string | null },
  deps: UpstreamDeps = {},
): Promise<{ todo: Todo; key: string }> {
  const linked = await getTodo(input.todo);
  if (!linked || linked.hold !== "issue" || !linked.issue) throw new Error(`${input.todo} is not a linked todo: afk comments only on the issues it filed, each a linked todo on its unmanaged product`);
  const g = await gather("comment", linked.productId, input.sessionId, input.ownProductId);
  const conn = g.connections.find((c) => c.kind === "tracker")!;
  if (conn.tool !== linked.issue.tool || conn.place !== linked.issue.place) {
    throw new UpstreamRefused("terms", "tracker", `${linked.ref}'s issue ${linked.issue.key} was filed in ${linked.issue.place}, which is no longer ${g.product.name}'s tracker connection.`, "comment");
  }
  await judged(g, "comment", "", input.body, input.sessionId!, deps);
  const { adapter, ctx } = await reachOf(conn, g.product, "comment");
  try {
    await trackerOf(adapter).comment(ctx, linked.issue.key, input.body.trim());
  } catch (e) {
    throw new UpstreamRefused("adapter", null, `${TOOLS[conn.tool].name} said: ${(e as Error).message}`, "comment", !definiteRefusal(e));
  }
  // The todo pane shows afk's own reply beside the team's, under the work it was posted for (AFK-2656).
  const forRef = input.forRef !== undefined ? input.forRef : ((await workOf(g.caller, input.sessionId!, undefined).catch(() => null))?.ref ?? null);
  await addIssueReplies(linked.id, [{ author: conn.identity.name, body: input.body.trim(), at: new Date().toISOString(), byAfk: true, forRef }]).catch((e) =>
    log.error("upstream", `could not keep afk's reply on ${linked.ref}: ${(e as Error).message}`),
  );
  return { todo: linked, key: linked.issue.key };
}

/**
 * Close the issue an open linked todo stands for as won't do (AFK-9058),
 * through the reach and terms gates and the adapter, before `close_todo`
 * closes the linked todo itself: a refusal at any of them closes neither.
 * A close carries no words, so no judge reads it. The issue is stamped
 * `closedByAfkAt` before the tracker is asked, so the sweep reads its
 * not-planned close as afk's own and wakes nobody, even where the tracker
 * timed out and the linked todo stayed open. A claim whose filing never
 * named a key has no issue to close, and closes here alone.
 */
export async function closeUpstream(input: { todo: Todo; sessionId: string | null | undefined; ownProductId?: string }): Promise<{ key: string | null }> {
  const linked = input.todo;
  if (!linked.issue || linked.state !== "open") return { key: null };
  const g = await gather("close", linked.productId, input.sessionId, input.ownProductId);
  const conn = g.connections.find((c) => c.kind === "tracker")!;
  if (conn.tool !== linked.issue.tool || conn.place !== linked.issue.place) {
    throw new UpstreamRefused("terms", "tracker", `${linked.ref}'s issue ${linked.issue.key} was filed in ${linked.issue.place}, which is no longer ${g.product.name}'s tracker connection.`, "close");
  }
  const { adapter, ctx } = await reachOf(conn, g.product, "close");
  const tracker = trackerOf(adapter);
  if (!tracker.close) throw new UpstreamRefused("adapter", null, `afk's ${TOOLS[conn.tool].name} adapter can't close an issue, so close ${linked.issue.key} there by hand.`, "close");
  await patchTodoIssue(linked.id, { closedByAfkAt: new Date().toISOString() });
  try {
    await tracker.close(ctx, linked.issue.key, "wont_do");
  } catch (e) {
    const unknown = !definiteRefusal(e);
    // Refused for certain: the issue stays open, and a later close by the team is theirs.
    if (!unknown) await patchTodoIssue(linked.id, { closedByAfkAt: null }).catch((err) => log.error("upstream", `could not clear ${linked.ref}'s close stamp: ${(err as Error).message}`));
    throw new UpstreamRefused("adapter", null, `${TOOLS[conn.tool].name} said: ${(e as Error).message}`, "close", unknown);
  }
  return { key: linked.issue.key };
}

/**
 * Write a page in the team's wiki under the agreement's parent, through the
 * gates: a new page, or the one afk made with this title, the only kind it
 * updates.
 */
export async function writeWikiPage(
  input: { productId: string; title: string; content: string; sessionId: string | null | undefined; ownProductId?: string },
  deps: UpstreamDeps = {},
): Promise<{ url: string; updated: boolean; product: string }> {
  const g = await gather("page", input.productId, input.sessionId, input.ownProductId);
  const conn = g.connections.find((c) => c.kind === "wiki")!;
  const parent = g.terms!.wiki!.parent;
  const title = input.title.trim();
  await judged(g, "page", title, input.content, input.sessionId!, deps, { parent });
  const made = await wikiPageByTitle(g.product.id, conn.tool, conn.place, title);
  const { adapter, ctx } = await reachOf(conn, g.product, "page");
  let page: { id: string; url: string };
  try {
    page = await wikiOf(adapter).putPage(ctx, { parent, title, body: input.content, ...(made ? { id: made.pageId } : {}) });
  } catch (e) {
    throw new UpstreamRefused("adapter", null, `${TOOLS[conn.tool].name} said: ${(e as Error).message}`, "page", !definiteRefusal(e));
  }
  await putWikiPage({ id: made?.id ?? randomUUID(), productId: g.product.id, tool: conn.tool, place: conn.place, pageId: page.id, url: page.url, parent, title, createdBySession: made?.createdBySession ?? input.sessionId ?? null });
  return { url: page.url, updated: !!made, product: g.product.name };
}
