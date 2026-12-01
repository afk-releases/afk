import type { ConnectionAdapter, ConnectionContext } from "../connections/types";
import { TOOLS } from "../connections/types";
import type { Product } from "../domain/products";
import type { ListedTodo, Todo } from "../domain/todos";
import { log } from "../log";
import { deferQuestion, withdrawDeferredQuestion } from "../store/bound/deferred-questions";
import { getDoc, signedDocFor } from "../store/bound/docs";
import { needsForTodos } from "../store/bound/needs";
import { getTodo, linkedTodosAt, patchTodoIssue } from "../store/bound/products";
import { setAgreementPaused } from "../store/bound/upstream";
import type { ConnectionRow } from "../store/connections";
import { AGREEMENT_DEFAULTS, parseAgreement, type AgreementTerms } from "../working-agreement";
import { issueWhere, pauseCard, TEAM_ANSWERS, type WaitingWork } from "./issue-words";

/**
 * The team's stop label (AFK-2656): one label on any of afk's open issues
 * pauses the Working agreement, and taking it off resumes it. Both the
 * issue sweep and the terms gate ask the tracker, the gate before each
 * write, so a pause holds at once. Whichever reads the change first writes
 * the paused state (`setAgreementPaused`, AFK-2655's field) and tells, once:
 * a card to each owner whose work waits on the team, naming all of it, and
 * on resuming those cards withdrawn.
 */

/** The agreement's terms as they stand on a product, or null where none reads. */
export async function agreementTermsOf(productId: string): Promise<AgreementTerms | null> {
  const meta = await signedDocFor(productId, "ops_manager");
  const doc = meta ? await getDoc(meta.id) : null;
  const parsed = doc ? parseAgreement(doc.content) : null;
  return parsed && parsed.errors.length === 0 ? parsed.terms : null;
}

/** The stop label the agreement names, or the default's. */
export function stopLabelOf(terms: AgreementTerms | null): string {
  return terms?.stop.label ?? AGREEMENT_DEFAULTS.stop.label;
}

/** The linked todos a product's tracker use follows: those it filed, wherever it pointed then, and every one at its tool and place, whichever use filed it (AFK-12404). */
export async function linkedOf(conn: ConnectionRow): Promise<Todo[]> {
  return conn.productId ? await linkedTodosAt(conn.productId, conn.id, conn.tool, conn.place) : [];
}

/**
 * The keys of those filed through another use, which the tracker is asked
 * about beside its own account's: after a move to another connection, its
 * account is not the one that filed them (AFK-12404). Gone ones are left out.
 */
export function filedElsewhere(conn: ConnectionRow, linked: readonly Todo[]): string[] {
  return linked.filter((t) => t.issue && !t.issue.gone && t.issue.connectionId !== conn.id).map((t) => t.issue!.key);
}

/**
 * The key of one of afk's open issues carrying the stop label, null where
 * none does, or undefined where the tracker can't say: its own account's
 * issues, and the open ones filed through another use.
 */
export async function askPaused(adapter: ConnectionAdapter, ctx: ConnectionContext, conn: ConnectionRow, label: string): Promise<string | null | undefined> {
  if (!adapter.tracker?.pausedBy) return undefined;
  const open = (await linkedOf(conn)).filter((t) => t.state === "open");
  return await adapter.tracker.pausedBy(ctx, label, filedElsewhere(conn, open));
}

/**
 * What the tracker said of the stop label, written: a pause where an issue
 * carries it and none stood, a resume where none does and one stood. Only the
 * caller that moved the state tells, so a pause is told once however many
 * read it at once.
 */
export async function notePause(product: Product, conn: ConnectionRow, by: string | null, label: string, now: Date): Promise<"paused" | "resumed" | null> {
  if (by !== null) {
    if (!(await setAgreementPaused(product.id, now.toISOString()))) return null;
    log.info("upstream", `${product.slug}: the team added ${label} to ${by}, so the Working agreement is paused`);
    await tellPaused(product, conn, by, label).catch((e) => log.error("upstream", `${product.slug}: could not tell the owners that the team paused afk: ${(e as Error).message}`));
    return "paused";
  }
  if (!(await setAgreementPaused(product.id, null))) return null;
  log.info("upstream", `${product.slug}: the team took ${label} off afk's issues, so the Working agreement is resumed`);
  await withdrawPauseCards(conn).catch((e) => log.error("upstream", `${product.slug}: could not withdraw the pause cards: ${(e as Error).message}`));
  return "resumed";
}

/** The open work each linked todo stands in the way of: what needs it, and the work it was filed for. */
export async function worksOf(linked: readonly Todo[]): Promise<Map<string, ListedTodo[]>> {
  const edges = await needsForTodos(linked.map((t) => t.id));
  const out = new Map<string, ListedTodo[]>();
  for (const t of linked) {
    const works = (edges.get(t.id)?.neededBy ?? []).filter((w) => w.state === "open");
    const named = t.issue?.forRef ? await getTodo(t.issue.forRef) : null;
    if (named && named.state === "open" && !works.some((w) => w.id === named.id)) works.push(named);
    out.set(t.id, works);
  }
  return out;
}

/** Whom a card about this work goes to: its owner, or its product's steerers while it is unowned. */
export function ownerKey(work: Pick<ListedTodo, "owner" | "productId">): string {
  return work.owner ? `person:${work.owner.id}` : `steerers:${work.productId}`;
}

/** The waiting work as a card names it. */
export function waiting(work: Pick<ListedTodo, "ref" | "title">, linked: Todo): WaitingWork {
  return { workRef: work.ref, workTitle: work.title, linkedRef: linked.ref, key: linked.issue?.key ?? "" };
}

async function tellPaused(product: Product, conn: ConnectionRow, by: string, label: string): Promise<void> {
  const linked = (await linkedOf(conn)).filter((t) => t.state === "open" && t.issue && !t.issue.gone);
  const works = await worksOf(linked);
  const groups = new Map<string, { first: ListedTodo; sessionId: string | null; items: WaitingWork[]; linked: Set<string> }>();
  for (const t of linked) {
    for (const work of works.get(t.id) ?? []) {
      const key = ownerKey(work);
      const group = groups.get(key) ?? { first: work, sessionId: null, items: [], linked: new Set<string>() };
      group.sessionId ??= t.creatorSessionId;
      group.items.push(waiting(work, t));
      group.linked.add(t.id);
      groups.set(key, group);
    }
  }
  const where = issueWhere(product.name, TOOLS[conn.tool].name);
  const cards = new Map<string, string[]>();
  for (const group of groups.values()) {
    if (!group.sessionId) {
      log.warn("upstream", `${product.slug}: no session filed ${[...group.linked].join(", ")}, so no card tells ${group.first.ref}'s owner of the pause`);
      continue;
    }
    const words = pauseCard({ where, label, key: by, items: group.items });
    const q = await deferQuestion({
      productId: group.first.productId,
      todoId: group.first.id,
      sessionId: group.sessionId,
      question: words.question,
      header: words.header,
      options: [{ label: TEAM_ANSWERS.take }, { label: TEAM_ANSWERS.leave }],
    });
    for (const id of group.linked) cards.set(id, [...(cards.get(id) ?? []), q.id]);
  }
  for (const [id, ids] of cards) await patchTodoIssue(id, { pauseCards: ids });
}

async function withdrawPauseCards(conn: ConnectionRow): Promise<void> {
  const linked = (await linkedOf(conn)).filter((t) => (t.issue?.pauseCards?.length ?? 0) > 0);
  const ids = new Set(linked.flatMap((t) => t.issue!.pauseCards!));
  for (const id of ids) await withdrawDeferredQuestion(id, "the team took the stop label off, so afk resumed");
  for (const t of linked) await patchTodoIssue(t.id, { pauseCards: [] });
}
