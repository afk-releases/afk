import { workOffMain } from "./close-on-main";
import { exportedSelection } from "./docs-export";
import { PARKED_AHEAD_DOCS, type ParkedAhead } from "./domain/activity";
import { installationRoleDoc } from "./domain/sessions";
import { aheadWords } from "./park-ahead-words";
import type { DocVersionMeta } from "./domain/documents";
import { BY_PLATFORM, type Todo } from "./domain/todos";
import { listTodoVersions } from "./store/bound/doc-versions";
import { landedOfRef, lastLandedOf } from "./store/bound/landings";
import { getProduct, getTodo } from "./store/bound/products";
import { appendTodoBody } from "./store/bound/todo-writes";

/**
 * What a park leaves ahead of main (AFK-7028).
 *
 * A Do corrects the product's documents before it asks for a Verify, so until
 * its landing an edited document describes its branch rather than main. afk
 * parks a Do from its rest (stalled, still asking, an hour on a task) or when
 * its cell gateway refuses its token, and where nobody revives it, nothing
 * on the todo said a branch was waiting: on 11 Nov 2026 a parked Do's
 * testing document described an e2e helper only its branch had, and another
 * Do filed work on the premise that main had it.
 *
 * So at a park afk reads, once, each branch under `s/<ref>/` whose tip main
 * lacks and the documents the todo's sessions wrote since its newest
 * landing that a landing of its product exports, keeps them on the
 * `session_ended` event for the Inbox's card, and appends a dated line to
 * the todo naming them. Documents with no branch still count: a Do corrects
 * them before it pushes, so its edits may describe code only its pod held.
 * Only what the lander's export carries counts (AFK-12716): a product's
 * documents, and where a repo of the product exports its installation's set
 * (`.afk/docs.yaml`), its LEFT_OUT documents, its roles' policies and its
 * client's tree too. A todo's or a session's documents and every record
 * reach no main, so they park nothing.
 */

/** The reads a park makes, handed in so the logic is tested without git or a store. */
export interface ParkReads {
  todo(id: string): Promise<Pick<Todo, "id" | "ref" | "productId" | "body"> | null>;
  /** The branches under the todo's namespace that main lacks, in every repo of its product. */
  branchesOffMain(todo: Pick<Todo, "ref" | "productId">): Promise<ParkedAhead["branches"]>;
  /** When the todo's newest landing landed, on any repo, or null. */
  lastLanded(todo: Pick<Todo, "ref" | "productId">): Promise<string | null>;
  /** What a landing of the todo's product exports, as the lander's export reads it. */
  exportSet(todo: Pick<Todo, "productId">): Promise<ExportSet>;
  /** The versions the todo's sessions wrote at or after `since`, newest first. */
  versionsSince(todoId: string, since: string | null): Promise<DocVersionMeta[]>;
  append(todoId: string, text: string): Promise<void>;
}

/**
 * What a landing of a product exports: its own documents, and with
 * `installation`, where a repo of it asks for its installation's set, its
 * client's tree and its roles' policies too.
 */
export interface ExportSet {
  productId: string;
  clientId: string;
  installation: boolean;
}

/** Pages of `doc_history` a park reads at most: past that, the line counts what it names. */
const VERSION_PAGES = 5;

export const PARK_READS: ParkReads = {
  todo: (id) => getTodo(id),
  async branchesOffMain(todo) {
    const product = await getProduct(todo.productId);
    if (!product) return [];
    const off = await workOffMain(product, todo.ref, (repo) => lastLandedOf(product.id, repo, todo.ref));
    return off.flatMap((o) => (o.branch && o.head ? [{ repo: o.repo, branch: o.branch, head: o.head }] : []));
  },
  async exportSet(todo) {
    const product = await getProduct(todo.productId);
    if (!product) return { productId: todo.productId, clientId: "", installation: false };
    const landed = product.repos.filter((r) => r.lander && r.cloned);
    if (landed.length === 0) return { productId: product.id, clientId: product.clientId, installation: false };
    // Loaded at the park alone: lander.ts is wide, and installationExport stays
    // in it, a guardrail file, since it decides a public repo's refusal.
    const { installationExport } = await import("./lander");
    let installation = false;
    for (const repo of landed) {
      if (await installationExport(product, repo)) installation = true;
    }
    return { productId: product.id, clientId: product.clientId, installation };
  },
  async lastLanded(todo) {
    return (await landedOfRef(todo.productId, todo.ref))[0]?.endedAt ?? null;
  },
  async versionsSince(todoId, since) {
    const out: DocVersionMeta[] = [];
    const from = since ? Date.parse(since) : -Infinity;
    let before: string | undefined;
    for (let i = 0; i < VERSION_PAGES; i++) {
      const page = await listTodoVersions(todoId, { before, limit: 20 });
      for (const v of page.versions) {
        if (Date.parse(v.at) < from) return out;
        out.push(v);
      }
      if (!page.next) break;
      before = page.next;
    }
    return out;
  },
  async append(todoId, text) {
    await appendTodoBody(BY_PLATFORM, todoId, text);
  },
};

/** The kinds of version that leave a document's text saying something new. */
const WRITES = new Set(["create", "edit", "move"]);

/**
 * Whether a version is of a document a landing exports, decided as the
 * lander's export decides it (`syncDocsStore`): a product's own documents by
 * `exportedSelection`, its roles' as `installationRoleDoc` keeps them and its
 * client's tree only where the product exports its installation's set. A
 * role's documents are kept out of the product's own, as the product's
 * listing leaves them out. Each version carries the owner it was written
 * under, and records never go.
 */
export function exported(v: DocVersionMeta, set: ExportSet): boolean {
  if (v.record) return false;
  if (v.productId === null) return set.installation && v.clientId === set.clientId;
  if (v.roleJob !== null) return roleExported(v.productId, v.roleJob, v.title, set);
  const listed = [{ id: v.documentId, title: v.title, folder: v.folder, record: v.record }];
  return exportedSelection(listed, set.installation ? { client: [], roles: [] } : null).length > 0;
}

/** Whether a role's document on a product goes in that product's export: only in an installation's set. */
function roleExported(productId: string, job: string, title: string, set: ExportSet): boolean {
  if (!set.installation) return false;
  return productId === set.productId && installationRoleDoc(job, title);
}

/** What versions leave ahead: each exported document's newest write, newest first. */
export function docsAhead(versions: DocVersionMeta[], set: ExportSet): Pick<ParkedAhead, "docs" | "moreDocs"> {
  const seen = new Set<string>();
  const all: ParkedAhead["docs"] = [];
  for (const v of versions) {
    if (seen.has(v.documentId)) continue;
    seen.add(v.documentId);
    if (!WRITES.has(v.kind) || !exported(v, set)) continue;
    all.push({ id: v.documentId, title: v.title, version: v.version });
  }
  return { docs: all.slice(0, PARKED_AHEAD_DOCS), moreDocs: Math.max(0, all.length - PARKED_AHEAD_DOCS) };
}

/** Whether a park left anything ahead of main. */
export const leftAhead = (a: ParkedAhead): boolean => a.branches.length > 0 || a.docs.length > 0;

/** The dated line a park appends to its todo. */
export function parkedLine(a: ParkedAhead, at: Date): string {
  const day = at.toISOString().slice(0, 16).replace("T", " ");
  return `**Parked by afk** ${day} UTC, with work ahead of main: ${aheadWords(a)}`;
}

/**
 * Read what a park of a Do on this todo leaves ahead of main, and append the
 * line to the todo unless its body already says the same. Null where it
 * leaves nothing, or the todo is gone.
 */
export async function noteAheadAtPark(todoId: string, now: Date, reads: ParkReads = PARK_READS): Promise<ParkedAhead | null> {
  const todo = await reads.todo(todoId);
  if (!todo) return null;
  const [branches, since, set] = await Promise.all([reads.branchesOffMain(todo), reads.lastLanded(todo), reads.exportSet(todo)]);
  const ahead: ParkedAhead = { branches, ...docsAhead(await reads.versionsSince(todo.id, since), set) };
  if (!leftAhead(ahead)) return null;
  // A revived Do parked again at the same state adds nothing; one that wrote
  // a document or moved its branch since says so again.
  if (!todo.body.includes(aheadWords(ahead))) await reads.append(todo.id, parkedLine(ahead, now));
  return ahead;
}
