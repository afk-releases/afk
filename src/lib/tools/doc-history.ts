import { z } from "zod";
import { getDocVersion, latestDocVersion, listDocVersions, listProductVersions, listTodoVersions } from "../store/bound/doc-versions";
import { getDoc } from "../store/bound/docs";
import { getProduct, getTodo, todosByIds } from "../store/bound/products";
import { sessionsByIds } from "../store/bound/sessions";
import type { DocMeta, DocVersion, DocVersionMeta } from "../domain/documents";
import { lineRuns } from "../doc-delta";
import { callerFor, mayRead, placeOf, placeOfRow, reachRefusal, type Caller } from "../reach";
import { currentRules } from "../redaction-rules";
import { redactText } from "../redaction";
import { defTool, type HarnessTool } from "../harness-tool";
import { purgedLine } from "../doc-purge";
import { WINDOW_TIME, windowIso } from "./window-instant";

/**
 * A document's history for sessions (AFK-1969): `doc_history` lists versions
 * and diffs two, and `read_doc`'s `version` reads one (`readDocVersion`).
 *
 * Every version is read under the reach of the owner it was written under,
 * never the document's owner now: text written before a document moved away
 * stays with the place it was written at, and a deleted document's versions
 * keep its last owner. A document grant opens only the versions written
 * under the owner the document has now, since that owner gave it. The text
 * goes through the redaction rules transcripts are read through, since a
 * version keeps what a later edit took out.
 */

/** How long a diff may run before it is cut, with a note. */
export const DIFF_CAP = 40_000;

/** How many versions a page lists. */
const PAGE = 20;

/** Lines of context kept either side of a change in a diff. */
const CONTEXT = 2;

type Where = Pick<DocVersionMeta, "productId" | "clientId" | "todoId" | "sessionId">;

const sameOwner = (a: Where, b: Where) =>
  a.productId === b.productId && a.clientId === b.clientId && a.todoId === b.todoId && a.sessionId === b.sessionId;

/**
 * Whether the caller reads versions written under this owner of this
 * document: by its reach, or by a grant of the document where the owner is
 * the one the document has now. Each owner is asked once per call, so afk's
 * own sessions log one read of another client's per owner, not per version.
 */
function versionReach(caller: Caller, documentId: string, current: DocMeta | null, what: string) {
  const seen = new Map<string, Promise<boolean>>();
  return (v: Where): Promise<boolean> => {
    const key = `${v.productId}|${v.clientId}|${v.todoId}|${v.sessionId}`;
    let held = seen.get(key);
    if (!held) {
      held = (async () => {
        const place = await placeOfRow(v);
        if (await mayRead(caller, place, { what })) return true;
        return caller.kind === "session" && caller.documents.has(documentId) && current !== null && sameOwner(current, v);
      })();
      seen.set(key, held);
    }
    return held;
  };
}

interface Writer {
  session: string;
  ref?: string;
  job: string;
  title: string;
}

/**
 * Who wrote each version, in words: its session's ref (its todo's, or an
 * exploration's or a role's own), job and title, or the person who accepted it.
 */
async function writers(versions: DocVersionMeta[]): Promise<Map<string, Writer>> {
  const sessions = await sessionsByIds(versions.flatMap((v) => (v.writerSessionId ? [v.writerSessionId] : [])));
  const todos = await todosByIds([...sessions.values()].flatMap((s) => (s.altitude === "todo" ? [s.attachId] : [])));
  const out = new Map<string, Writer>();
  for (const [id, s] of sessions) {
    const ref = s.altitude === "todo" ? todos.get(s.attachId)?.ref : (s.ref ?? undefined);
    out.set(id, { session: id, ...(ref ? { ref } : {}), job: s.job, title: s.title });
  }
  return out;
}

/** The owner a version was written under, nulls dropped. */
function ownerOfVersion(v: DocVersionMeta): Record<string, string | boolean> {
  if (v.productId) return { productId: v.productId, ...(v.roleJob ? { roleJob: v.roleJob } : {}) };
  if (v.clientId) return { clientId: v.clientId };
  if (v.todoId) return { todoId: v.todoId };
  return { sessionId: v.sessionId!, ...(v.record ? { record: true } : v.plan ? { plan: true } : {}) };
}

/** One row of a listing. */
function row(v: DocVersionMeta, who: Map<string, Writer>, withDocument: boolean) {
  return {
    ...(withDocument ? { documentId: v.documentId } : {}),
    version: v.version,
    kind: v.kind,
    at: v.at,
    title: v.title,
    ...(v.description ? { description: v.description } : {}),
    folder: v.folder,
    owner: ownerOfVersion(v),
    ...(v.writerSessionId ? { writtenBy: who.get(v.writerSessionId) ?? { session: v.writerSessionId } } : {}),
    ...(v.personName ? (v.kind === "purge" ? { purgedBy: v.personName } : { acceptedBy: v.personName }) : {}),
    added: v.added,
    removed: v.removed,
  };
}

/**
 * The diff between two texts as a session reads it: lines removed `- `,
 * added `+ `, a little context `  `, and the unchanged stretches between
 * folded to a count. Cut at `DIFF_CAP` with a note.
 */
export function diffText(a: string, b: string): { text: string; cut: boolean } {
  const out: string[] = [];
  const runs = lineRuns(a, b);
  const shown = (l: string) => (l.endsWith("\n") ? l.slice(0, -1) : `${l}\n\\ no newline at the end`);
  runs.forEach((run, i) => {
    if (run.kind === "change") {
      for (const l of run.removed) out.push(`- ${shown(l)}`);
      for (const l of run.added) out.push(`+ ${shown(l)}`);
      return;
    }
    const lines = run.lines;
    const head = i === 0 ? 0 : CONTEXT;
    const tail = i === runs.length - 1 ? 0 : CONTEXT;
    if (lines.length <= head + tail + 1) {
      for (const l of lines) out.push(`  ${shown(l)}`);
      return;
    }
    for (const l of lines.slice(0, head)) out.push(`  ${shown(l)}`);
    out.push(`… ${lines.length - head - tail} unchanged lines`);
    for (const l of lines.slice(lines.length - tail)) out.push(`  ${shown(l)}`);
  });
  const text = out.join("\n");
  if (text.length <= DIFF_CAP) return { text, cut: false };
  return { text: text.slice(0, DIFF_CAP), cut: true };
}

/** A version's text through the redaction rules, with how many places were taken out. */
async function redacted(text: string): Promise<{ text: string; redacted: number }> {
  const { text: out, count } = redactText(text, await currentRules());
  return { text: out, redacted: count };
}

/**
 * One version of a document, as `read_doc` with `version` returns it: held
 * to the reach of the owner it was written under, its text redacted. Reads a
 * deleted document's versions too.
 */
export async function readDocVersion(docId: string, version: number, writer: string | null, product?: string): Promise<DocVersion & { redacted: number }> {
  const caller = await callerFor(writer, product);
  const v = await getDocVersion(docId, version);
  if (!v || v.kind === "purge") {
    const latest = await latestDocVersion(docId);
    if (latest?.kind === "purge") throw new Error(await purgedRefusal(caller, docId, latest));
    throw new Error(
      latest
        ? `document ${docId} has no version ${version}: its versions run to ${latest.version} — doc_history lists them`
        : `document ${docId} has no versions — a document keeps them from its first write after AFK-1969 landed`,
    );
  }
  const current = await getDoc(docId);
  if (!(await versionReach(caller, docId, current, `Read version ${version} of document "${v.title}"`)(v))) {
    throw new Error(reachRefusal(`Version ${version} of document "${v.title}"`));
  }
  const { text, redacted: count } = await redacted(v.content);
  return { ...v, content: text, redacted: count };
}

/**
 * A purged document's refusal (AFK-6802): who purged it and when, to a
 * caller who reaches the owner it last had, and the plain reach refusal to
 * anyone else, so a title isn't told past its reach.
 */
async function purgedRefusal(caller: Caller, docId: string, tombstone: DocVersionMeta): Promise<string> {
  const place = await placeOfRow(tombstone);
  if (!(await mayRead(caller, place, { what: `Read the purged document ${docId}` }))) return reachRefusal(`Document ${docId}'s history`);
  return purgedLine(docId, tombstone);
}

/**
 * The versions written to a product's own documents in a window (AFK-10238).
 * Every one is written under the product, so the caller reads them all where
 * it reaches the product, and none where it doesn't: the product's refusal
 * names nothing of what it holds.
 */
async function productWindow(caller: Caller, productId: string | undefined, since: string, until: string | undefined, before: string | number | undefined) {
  if (!productId) throw new Error("this session has no product of its own: name one with product_id");
  const from = windowIso(since, "since");
  const end = until === undefined ? undefined : windowIso(until, "until");
  if (end !== undefined && end <= from) throw new Error("until comes after since: the window is empty");
  const target = await getProduct(productId);
  if (!target) throw new Error(`no product ${productId} — call list_products for the valid ids`);
  if (!(await mayRead(caller, await placeOf({ productId: target.id }), { what: `Listed the document versions written on ${target.name}` }))) {
    throw new Error(reachRefusal(`Product ${productId}'s documents`));
  }
  const page = await listProductVersions(target.id, { since: from, until: end, before: before === undefined ? undefined : String(before), limit: PAGE });
  const who = await writers(page.versions);
  return {
    product: target.name,
    since: from,
    ...(end ? { until: end } : {}),
    versions: page.versions.map((v) => ({ ...row(v, who, true), ...(v.trustTodo ? { trustTodo: v.trustTodo } : {}) })),
    ...(page.next ? { next: page.next } : {}),
  };
}

export function docHistoryTool(writer: string | null, product?: string): HarnessTool {
  return defTool(
    "doc_history",
    "A document's history: every write a document took since AFK-1969 landed (created, edited, moved, accepted, deleted, and `found`, the text a write found where no version held it), newest first, 20 at a time. Name doc_id for one document's versions, a deleted one's included; todo_id for the versions that todo's sessions wrote, whatever document each is of, which is how a change's documents are read back; or since, with until for an end, for every version written in that window to this product's own documents, its role documents such as the Architecture, the Ops policy and the standards included, and product_id for another product you reach. A window lists no document a todo or a session owns, such as an attachment or an exploration's draft, plan or record. Each listed version names who wrote it, the session by ref and job or the person whose Accept it carries, and the characters it added and removed, and one an amendment's Accept wrote names that amendment's trust todo. Versions of two documents written in the same millisecond are listed by document id, not by which came first. With doc_id, `from` and `to` give the diff between any two versions (`to` alone compares it with the version before), cut at 40,000 characters; read_doc with `version` reads one whole. Each version is read under the reach of the owner it was written under, so one written before a document moved to you from another client's place isn't listed, and its text goes through the same redaction rules as a transcript.",
    {
      doc_id: z.string().min(1).optional().describe("The document whose versions to list, or to diff"),
      todo_id: z
        .string()
        .min(1)
        .optional()
        .describe("Instead: list the versions this todo's sessions wrote, by ref (AFK-71) or id"),
      before: z
        .union([z.number().int(), z.string().min(1)])
        .optional()
        .describe("The page before: the `next` a previous page gave"),
      from: z.number().int().min(0).optional().describe("With doc_id: the version to diff from; the one before `to` where absent"),
      to: z.number().int().min(0).optional().describe("With doc_id: the version to diff to"),
      since: z
        .string()
        .min(1)
        .optional()
        .describe(`Instead: the start of a window, an ISO date or time (${WINDOW_TIME}), listing every version written to the product's own documents at or after it`),
      until: z.string().min(1).optional().describe(`With since: the window's end, an ISO date or time (${WINDOW_TIME}), before which each listed version was written`),
      product_id: z.string().min(1).optional().describe("With since: the product whose documents to read, one you reach; this session's own where left out"),
    },
    async ({ doc_id, todo_id, before, from, to, since, until, product_id }) => {
      if ([doc_id, todo_id, since].filter((x) => x !== undefined).length !== 1) throw new Error("name one of doc_id, todo_id or since");
      if (since === undefined && (until !== undefined || product_id !== undefined)) throw new Error("until and product_id read a window: pass since");
      const caller = await callerFor(writer, product);
      if (since !== undefined) {
        if (from !== undefined || to !== undefined) throw new Error("from and to diff one document's versions: pass doc_id");
        return JSON.stringify(await productWindow(caller, product_id ?? product, since, until, before), null, 2);
      }
      if (todo_id !== undefined) {
        if (from !== undefined || to !== undefined) throw new Error("from and to diff one document's versions: pass doc_id");
        const todo = await getTodo(todo_id);
        if (!todo) throw new Error(`no todo ${todo_id} — pass a ref (AFK-71) or an id`);
        const page = await listTodoVersions(todo.id, { before: before === undefined ? undefined : String(before), limit: PAGE });
        const docs = new Map<string, DocMeta | null>();
        for (const v of page.versions) if (!docs.has(v.documentId)) docs.set(v.documentId, await getDoc(v.documentId));
        const reach = new Map<string, ReturnType<typeof versionReach>>();
        const kept: DocVersionMeta[] = [];
        for (const v of page.versions) {
          let r = reach.get(v.documentId);
          if (!r) reach.set(v.documentId, (r = versionReach(caller, v.documentId, docs.get(v.documentId) ?? null, `Listed the document versions ${todo.ref} wrote`)));
          if (await r(v)) kept.push(v);
        }
        const who = await writers(kept);
        return JSON.stringify(
          {
            todo: todo.ref,
            versions: kept.map((v) => ({ ...row(v, who, true), ...(docs.get(v.documentId) ? {} : { deleted: true }) })),
            ...(page.next ? { next: page.next } : {}),
          },
          null,
          2,
        );
      }
      const docId = doc_id!;
      const current = await getDoc(docId);
      const latest = await latestDocVersion(docId);
      if (!latest) {
        throw new Error(
          current
            ? `"${current.title}" has no versions yet: a document keeps them from its first write after AFK-1969 landed`
            : `no document with id ${docId}, and no versions of one`,
        );
      }
      if (!current && latest.kind === "purge") throw new Error(await purgedRefusal(caller, docId, latest));
      const reach = versionReach(caller, docId, current, `Read the history of document "${current?.title ?? latest.title}"`);
      if (to !== undefined || from !== undefined) {
        const target = to ?? latest.version;
        const base = from ?? target - 1;
        const [a, b] = await Promise.all([getDocVersion(docId, base), getDocVersion(docId, target)]);
        if (!a || !b) throw new Error(`document ${docId} has versions up to ${latest.version}: no version ${!b ? target : base}`);
        if (!(await reach(a)) || !(await reach(b))) {
          throw new Error(reachRefusal(`A version of document "${b.title}"`));
        }
        // Each side is redacted whole before the diff is taken and cut, never
        // the diff or a delta alone: a secret a later write completed reads
        // whole only in the text it rebuilds to.
        const [ra, rb] = await Promise.all([redacted(a.content), redacted(b.content)]);
        const diff = diffText(ra.text, rb.text);
        const text = diff.text;
        const count = ra.redacted + rb.redacted;
        const who = await writers([a, b]);
        return JSON.stringify(
          {
            documentId: docId,
            from: row(a, who, false),
            to: row(b, who, false),
            ...(a.title !== b.title ? { titleWas: a.title } : {}),
            ...(a.description !== b.description ? { descriptionWas: a.description } : {}),
            ...(a.folder !== b.folder ? { folderWas: a.folder } : {}),
            diff: text,
            ...(count > 0 ? { redacted: count } : {}),
            ...(diff.cut ? { note: `The diff is cut at ${DIFF_CAP} characters: read_doc with version reads either whole.` } : {}),
          },
          null,
          2,
        );
      }
      const page = await listDocVersions(docId, { before: before === undefined ? undefined : Number(before), limit: PAGE });
      const kept: DocVersionMeta[] = [];
      for (const v of page.versions) if (await reach(v)) kept.push(v);
      // Nothing on the page is reachable: where the document as it stands
      // isn't either (or is gone), refuse as read_doc does, rather than name
      // its title and count. A reader of the document now still pages on, since
      // its own versions may be older than this page.
      if (kept.length === 0 && page.versions.length > 0) {
        const readsNow = current !== null && (await mayRead(caller, await placeOfRow(current), { what: `Read the history of document "${current.title}"` }, docId));
        if (!readsNow) throw new Error(reachRefusal(`Document ${docId}'s history`));
      }
      const who = await writers(kept);
      const last = page.versions[page.versions.length - 1];
      return JSON.stringify(
        {
          documentId: docId,
          title: current?.title ?? latest.title,
          ...(current ? { version: latest.version } : { deleted: true }),
          versions: kept.map((v) => row(v, who, false)),
          ...(page.more && last ? { next: last.version } : {}),
        },
        null,
        2,
      );
    },
  );
}
