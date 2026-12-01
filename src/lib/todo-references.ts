import { listDocsMentioning } from "./store/bound/docs";
import { knownTodoPrefixes } from "./store/bound/identity";
import { landingsOfRef } from "./store/bound/landings";
import { getProduct, listTodosMentioning, todosByIds } from "./store/bound/products";
import { listSessionsFor } from "./store/bound/sessions";
import { indexFor, type ReferenceIndex } from "./repo-index";
import { scopeOfSession } from "./scope-of";
import { hrefForSession } from "./session-where";
import { liveStatus } from "./live-status";
import { withSessionSpend } from "./spend-figure";
import { landingStateWord, landingTitle, minutesWords } from "./landing-words";
import type { Landing } from "./domain/chrome-status";
import { pullOf } from "./pull-requests/record";
import type { DocMeta } from "./domain/documents";
import type { RoleScope } from "./domain/jobs";
import type { Product } from "./domain/products";
import type { ReferenceRow, TodoReferences } from "./domain/references";
import type { HarnessSession } from "./domain/sessions";
import type { Todo, ListedTodo } from "./domain/todos";

/**
 * A todo's references, in the two sections the design draws.
 *
 * The cut is not kind, it is who speaks. **Mentions** are todos and documents:
 * somebody wrote prose naming this todo. **Work** is sessions, commits and
 * pull requests: something happened because of it — a trail, newest first,
 * with the kinds interleaved so a pull request sits between the commits it
 * carried.
 *
 * Everything cheap is answered from the store on this call; the git and gh
 * half comes from the product's index, in whatever state it is in. This
 * module owns the section split, the row filling, the order and the gaps, and
 * nothing else knows how a reference row is shaped.
 */
export async function referencesFor(todo: ListedTodo, opts: { landings?: boolean } = {}): Promise<TodoReferences> {
  const product = await getProduct(todo.productId);
  // A todo whose product has been deleted out from under it has no repos to
  // scan, so it gets the empty index rather than no answer: its mentions and
  // its sessions are still worth showing.
  const empty: ReferenceIndex = { commits: new Map(), pulls: new Map(), gaps: [] };
  const { index, scan } = product
    ? indexFor(product, await knownTodoPrefixes())
    : { index: empty, scan: "settled" as const };

  const commits = index.commits.get(todo.ref) ?? [];
  // A landing through a pull request (AFK-10415): its pushes' rows read as one, the newest, and the scan's row for the same pull request folds into it.
  const landings = opts.landings ? onePerPull(await landingsOfRef(todo.productId, todo.ref)) : [];
  const landed = new Set(landings.flatMap((l) => (pullOf(l.result) ? [`${l.repoName}#${pullOf(l.result)!.number}`] : [])));
  const pulls = (index.pulls.get(todo.ref) ?? []).filter((p) => !landed.has(`${p.repo}#${p.number}`));
  const multiRepo = (product?.repos.length ?? 0) > 1;

  const work: ReferenceRow[] = [
    ...await sessionRows(todo),
    // Only for a reader that asks: the release before's rows know no landing kind (AFK-4952).
    ...landings.map(landingRow),
    ...commits.map((c) => ({
      kind: "commit" as const,
      id: `commit:${c.repo}:${c.sha.slice(0, 7)}`,
      token: c.sha.slice(0, 7),
      title: multiRepo ? `${c.repo}: ${c.subject}` : c.subject,
      meta: "",
      href: c.href,
      external: c.href !== null,
      at: c.at,
      repo: c.repo,
    })),
    ...pulls.map((p) => ({
      kind: "pull_request" as const,
      id: `pull:${p.repo}:${p.number}`,
      token: `#${p.number}`,
      title: p.title,
      // The word in the meta column comes from prState, which carries its
      // colour too — a second copy here would be one of them going stale.
      meta: "",
      href: p.url || null,
      external: p.url !== "",
      at: p.at,
      repo: p.repo,
      prState: p.state,
    })),
  ].sort(newestFirst);

  return {
    mentions: [...await todoRows(todo, product), ...await docRows(todo)],
    work,
    scan,
    gaps: index.gaps,
    multiRepo,
  };
}

/**
 * One of this todo's landings, as the todo page's Work section lists it
 * (AFK-4952): its state word, and "Landing on afk as 9fc4e07 · 14 min", which
 * the page ends with the moment it ended, started or was asked, worded in the
 * reader's zone from `at`. It opens the landing's page.
 */
export function landingRow(l: Landing): ReferenceRow {
  const ended = l.state !== "queued" && l.state !== "running" && l.state !== "in_review";
  const pr = pullOf(l.result);
  // A pull request's time is mostly people's on GitHub, so its row names the pull request rather than a time (AFK-10415).
  const took = ended && l.endedAt && !pr ? ` · ${minutesWords(Date.parse(l.endedAt) - Date.parse(l.startedAt ?? l.askedAt))}` : "";
  const title = `${landingTitle(l)}${pr ? ` · pull request #${pr.number}` : ""}${took}`;
  const word = landingStateWord(l);
  return {
    kind: "landing",
    id: `landing:${l.id}`,
    token: "landing",
    title,
    meta: "",
    href: `/landings/${encodeURIComponent(l.id)}`,
    external: false,
    at: (ended ? l.endedAt : l.state === "running" ? l.startedAt : null) ?? l.askedAt,
    repo: l.repoName,
    landingState: word,
    momentWord: ended ? null : l.state === "running" && l.startedAt ? "started" : "asked",
  };
}

/** A todo's landings, newest first, with each pull request's pushes as one: its newest row (AFK-10415). */
function onePerPull(landings: Landing[]): Landing[] {
  const seen = new Set<string>();
  return landings.filter((l) => {
    const pr = pullOf(l.result);
    if (!pr) return true;
    const key = `${l.repoName}#${pr.number}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** A trail reads newest first; a row with no moment sinks rather than leads. */
function newestFirst(a: ReferenceRow, b: ReferenceRow): number {
  return (b.at ?? "").localeCompare(a.at ?? "");
}

/**
 * Todos naming this one, in the order searchTodos gives them: open before
 * closed, open ones newest filed first. A closed one is struck through rather than dropped —
 * "this was tried and ruled out" is exactly what you came here to find.
 *
 * A todo from another product carries that product's name as its meta, which
 * is the only thing distinguishing it from one on this board.
 */
async function todoRows(todo: ListedTodo, product: Product | null): Promise<ReferenceRow[]> {
  return await Promise.all((await listTodosMentioning(todo.ref, todo.id)).map(async (t) => ({
    kind: "todo" as const,
    id: `todo:${t.ref}`,
    token: t.ref,
    title: t.title,
    meta: t.productId === product?.id ? "" : ((await getProduct(t.productId))?.name ?? ""),
    href: `/todos/${encodeURIComponent(t.ref)}`,
    external: false,
    at: null,
    closed: t.state === "closed",
    scope: { kind: "product" as const, id: t.productId },
  })));
}

/**
 * Documents naming this todo, at any altitude — a client's tree, a product's,
 * another todo's attachments. This todo's own attachments are excluded by the
 * store: they are already listed six pixels above.
 */
async function docRows(todo: ListedTodo): Promise<ReferenceRow[]> {
  const docs = await listDocsMentioning(todo.ref, todo.id);
  const scopeOf = await docScopes(docs);
  return docs.map((d: DocMeta) => ({
    kind: "doc" as const,
    id: `doc:${d.id}`,
    token: "",
    title: d.title,
    meta: d.folder,
    href: `/docs/${encodeURIComponent(d.id)}`,
    external: false,
    at: null,
    scope: scopeOf(d),
  }));
}

/**
 * Each document's scope (AFK-1131), what a reader's sight is checked
 * against: the todos owning them read once for the lot, so the
 * read doesn't grow with the board. A session's own document is rare enough
 * to be looked up where there is one.
 */
async function docScopes(docs: DocMeta[]): Promise<(d: DocMeta) => RoleScope | null> {
  const [todos, sessions] = await Promise.all([
    todosByIds(docs.flatMap((d) => (!d.productId && !d.clientId && d.todoId ? [d.todoId] : []))),
    Promise.all(
      docs
        .filter((d) => !d.productId && !d.clientId && !d.todoId && d.sessionId)
        .map(async (d) => [d.sessionId!, await scopeOfSession(d.sessionId!)] as const),
    ),
  ]);
  const ofSession = new Map(sessions);
  const product = (id: string | undefined): RoleScope | null => (id ? { kind: "product", id } : null);
  return (d) => {
    if (d.productId) return { kind: "product", id: d.productId };
    if (d.clientId) return { kind: "client", id: d.clientId };
    if (d.todoId) return product(todos.get(d.todoId)?.productId);
    return d.sessionId ? (ofSession.get(d.sessionId) ?? null) : null;
  };
}

/**
 * This todo's sessions. `live` and the pulsing dot are the same fact, so it
 * comes from the manager rather than from the stored status — sessions never
 * reach `ended` on their own (TODO-56), and a stored one would show every
 * session ever started as forever in flight.
 *
 * The token is the mode, not the ref: every session in this list is on this
 * todo, under a heading already about it, so a column of identical refs would
 * say nothing. The href is the server's own, spelled by `hrefForSession` and
 * rendered verbatim — TODO-104's rule, unchanged.
 */
async function sessionRows(todo: ListedTodo): Promise<ReferenceRow[]> {
  const sessions = await withSessionSpend(
    await liveStatus.withLiveStatus(await listSessionsFor("todo", todo.id)),
    { todoId: todo.id },
  );
  return await Promise.all(sessions.map(async (s: HarnessSession) => ({
    kind: "session" as const,
    id: `session:${s.id}`,
    // Null mode is a session from before todos had more than one job — Do,
    // which is what every todo session was then.
    token: s.mode ?? "do",
    title: s.title,
    meta: "",
    href: await hrefForSession(s),
    external: false,
    at: s.createdAt,
    live: s.status !== "ended" && s.status !== "error",
    spendUsd: s.spendUsd,
  })));
}
