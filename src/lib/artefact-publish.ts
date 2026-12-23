import type { ArtefactPlace } from "./domain/documents";
import type { ArtefactPage, ArtefactPublish } from "./domain/artefact-publishes";
import type { ClientConnectionRow } from "./store/connections";
import { adapterFor } from "./connections/check";
import { readConnectionCredential } from "./connections/credential";
import { ConnectionRefused, type ConnectionContext, type PublishedPage, type PublishPort } from "./connections/types";
import { markdownStorage } from "./connections/confluence-markdown";
import { storageMarkdown } from "./connections/confluence-storage";
import { PAGE_READ_MAX } from "./artefact-edit";
import type { EditRead } from "./store/artefact-publishes";
import { reviewFences } from "./artefact-review";
import { getArtefactDiagram } from "./store/bound/artefact-reviews";
import { artefactPageOf, decidedEditAt, endPublish, putArtefactPage } from "./store/bound/artefact-publishes";
import { log } from "./log";

/**
 * Publishing an artefact's version to its client's Confluence (AFK-14487,
 * the Security standard's *Routes*, an artefact's publishing): the page and
 * its diagrams under the parent the artefact records, through the product's
 * publish use. It writes only a page it made, found by the artefact, and
 * only while that page stands at the version afk last wrote, so an edit
 * someone made in Confluence is never written over. It deletes nothing.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** An instant as a refusal names it, in UTC, as the server reads it: `20 Dec 2026 at 14:05 UTC`. */
export function whenWords(iso: string): string {
  const d = new Date(iso);
  const hm = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} at ${hm} UTC`;
}

/** A page's place as afk's wiki pages record it: `<site>/<space>`. */
export const pagePlace = (site: string, space: string) => `${site}/${space}`;

/** The space a recorded page's place names. */
export const spaceOfPage = (page: Pick<ArtefactPage, "place">) => page.place.split("/")[1] ?? "";

/**
 * Why a version may not go to `place` once afk has made the artefact's page
 * (AFK-14470's term d): a page stays where afk made it, since moving a
 * published page is no part of publishing. Null where it may.
 */
export function movedRefusal(page: ArtefactPage | null, place: ArtefactPlace): string | null {
  if (!page) return null;
  if (spaceOfPage(page) === place.space && page.parent === place.parent) return null;
  return `afk published this artefact as page ${page.pageId}, under page ${page.parent} in space ${spaceOfPage(page)}, and a published page stays where it is, so a version going under page ${place.parent} in space ${place.space} isn't published`;
}

/** What one publish writes: the version, where, through which connection, and the claim it ends. */
export interface PublishRun {
  claim: ArtefactPublish;
  doc: { id: string; productId: string; clientId: string };
  version: { version: number; title: string; content: string };
  place: ArtefactPlace;
  connection: Pick<ClientConnectionRow, "tool" | "reach" | "credentialRef">;
}

/** The connection a publish goes through, and the client that holds it. */
type Through = Pick<PublishRun, "connection"> & { clientId: string };

/** The context a call to the connection's site goes in, for one space there. */
async function contextOf(through: Through, space: string): Promise<{ port: PublishPort; ctx: ConnectionContext }> {
  const { connection } = through;
  const adapter = adapterFor(connection.tool);
  if (!adapter?.publish) throw new ConnectionRefused("afk has no adapter that publishes to Confluence here.");
  const credential = await readConnectionCredential(connection.credentialRef);
  return { port: adapter.publish, ctx: { tool: connection.tool, place: pagePlace(connection.reach, space), reach: connection.reach, credential, clientId: through.clientId } };
}

/**
 * The parent page's title, read as a publish checks the parent, through the
 * same connection and context (AFK-14528): what the Publish dialog names
 * the parent by. Never throws: a read that fails gives its words, in afk's
 * or Confluence's, logged where they aren't a refusal.
 */
export async function parentTitleOf(through: Through, place: ArtefactPlace): Promise<{ title: string } | { unread: string }> {
  try {
    const { port, ctx } = await contextOf(through, place.space);
    return { title: (await port.parent(ctx, place.space, place.parent)).title };
  } catch (e) {
    const words = (e as Error).message;
    if (!(e instanceof ConnectionRefused)) log.error("artefacts", `reading the title of page ${place.parent} in space ${place.space}: ${words}`);
    return { unread: words };
  }
}

/** The version's diagrams, as the PNGs a send for review or a Publish press kept (AFK-14935), each under the name its storage body gives it. */
async function diagramsOf(run: PublishRun): Promise<{ name: string; bytes: Uint8Array }[]> {
  const out: { name: string; bytes: Uint8Array }[] = [];
  for (const f of reviewFences(run.version.content)) {
    const bytes = await getArtefactDiagram(run.doc.id, run.version.version, f.hash);
    if (!bytes) throw new ConnectionRefused(`afk holds no picture of a diagram of version ${run.version.version}: open Publish to Confluence… again, and it draws them`);
    out.push({ name: `${f.hash}.png`, bytes: new Uint8Array(bytes) });
  }
  return out;
}

/**
 * Writes the version as the artefact's page and ends the claim: published
 * with the page and its version, or refused in afk's words or Confluence's.
 * Every file goes on the page before the body that names it (AFK-14755):
 * Confluence's editor reads a file the body named before it was attached as
 * `UNKNOWN_ATTACHMENT` for good. So a new page with diagrams is made with a
 * body naming none and recorded the moment Confluence hands back its id, so
 * a publish that stops after it writes that page next time; its files go,
 * and then the version's body at the page's next version.
 */
export async function runPublish(run: PublishRun): Promise<ArtefactPublish | null> {
  try {
    const page = await writePage(run);
    return await endPublish(run.claim.id, { state: "published", pageId: page.id, pageVersion: page.version });
  } catch (e) {
    const words = (e as Error).message;
    if (!(e instanceof ConnectionRefused)) log.error("artefacts", `publishing ${run.doc.id} version ${run.version.version}: ${words}`);
    return await endRefused(run, words, e instanceof EditedRefusal ? e.edit : undefined);
  }
}

/** A refusal for an edit someone made in Confluence, carrying what afk read of it (AFK-14492). */
class EditedRefusal extends ConnectionRefused {
  constructor(
    words: string,
    readonly edit: EditRead,
  ) {
    super(words);
  }
}

/** Ends the claim refused in `words`, with the edit that refused it; where the store fails that write too, says so in the log, and the claim stands until it lapses. */
async function endRefused(run: PublishRun, words: string, edit?: EditRead): Promise<ArtefactPublish | null> {
  try {
    return await endPublish(run.claim.id, { state: "refused", words, edit });
  } catch (e) {
    log.error("artefacts", `publishing ${run.doc.id} version ${run.version.version} was refused (${words}), and ending its claim failed: ${(e as Error).message}`);
    return null;
  }
}

/** What writing the page works with: the port and its context, the body and files, and how a write of the page is recorded. */
interface Writing {
  port: PublishPort;
  ctx: ConnectionContext;
  body: string;
  files: { name: string; bytes: Uint8Array }[];
  record: (pageId: string, url: string, pageVersion: number, documentVersion: number | null) => Promise<void>;
}

async function writePage(run: PublishRun): Promise<{ id: string; version: number }> {
  // Read again under the claim, before anything is sent: a press that read no page may have passed while another made one elsewhere (AFK-14470's term d).
  const made = await artefactPageOf(run.doc.id);
  const moved = movedRefusal(made, run.place);
  if (moved) throw new ConnectionRefused(`${moved}.`);
  const { space, parent } = run.place;
  const { port, ctx } = await contextOf({ connection: run.connection, clientId: run.doc.clientId }, space);
  const parentTitle = (await port.parent(ctx, space, parent)).title;
  const w: Writing = {
    port,
    ctx,
    body: markdownStorage(run.version.content),
    files: await diagramsOf(run),
    record: (pageId, url, pageVersion, documentVersion) =>
      putArtefactPage({ claimId: run.claim.id, documentId: run.doc.id, productId: run.doc.productId, place: pagePlace(run.connection.reach, space), pageId, url, parent, parentTitle, title: run.version.title, documentVersion, pageVersion }),
  };
  return made ? await updatePage(run, w, made) : await createPage(run, w);
}

/** What a new page with diagrams holds until its files are on it: a body that names none. */
export const HOLDING_BODY = "<p></p>";

/** A new page under the parent, recorded at once; where the version has diagrams, made with a body naming none, then its files, then the body. */
async function createPage(run: PublishRun, w: Writing): Promise<{ id: string; version: number }> {
  const holding = w.files.length > 0;
  const created = await w.port.create(w.ctx, { ...run.place, title: run.version.title, body: holding ? HOLDING_BODY : w.body });
  await w.record(created.id, created.url, created.version, holding ? null : run.version.version);
  if (!holding) return { id: created.id, version: created.version };
  return await filed(run, w, created.id, created.version);
}

/** The artefact's own page written again, refused where it has moved on from the version afk last wrote. */
async function updatePage(run: PublishRun, w: Writing, made: ArtefactPage): Promise<{ id: string; version: number }> {
  const stands = await w.port.page(w.ctx, made.pageId);
  if (!stands) throw new ConnectionRefused(`The page afk published this artefact as, page ${made.pageId}, is gone from Confluence, and afk makes no page in its place`);
  if (made.pageVersion !== null && stands.version !== made.pageVersion) await overEdit(run, w, made, stands);
  return await filed(run, w, made.pageId, stands.version);
}

/**
 * The page's files sent, then the body that names them written at the
 * version after `read`, the one afk read the page at before the files went,
 * so Confluence refuses the body where anyone changed the page meanwhile;
 * recorded with the artefact's version.
 */
async function filed(run: PublishRun, w: Writing, pageId: string, read: number): Promise<{ id: string; version: number }> {
  for (const f of w.files) await w.port.attach(w.ctx, pageId, f);
  const written = await w.port.update(w.ctx, { id: pageId, ...run.place, title: run.version.title, body: w.body, version: read + 1 });
  await w.record(pageId, written.url, written.version, run.version.version);
  return { id: pageId, version: written.version };
}

/**
 * A page edited since afk wrote it is written over only once a person has
 * decided that edit, at the version it stands at now (AFK-14492): turned
 * down, or taken in at the version being published or before it, so a
 * version older than the one holding the edit never writes it away. Else
 * refused; an undecided edit is read back as the refusal's.
 */
async function overEdit(run: PublishRun, w: Writing, made: ArtefactPage, stands: PublishedPage): Promise<void> {
  const decided = await decidedEditAt(run.doc.id, stands.version);
  if (decided && covers(decided, run.version.version)) return;
  if (decided?.kind === "taken") throw new ConnectionRefused(`${stands.by ?? "Someone"}'s edit of the page was taken in as version ${decided.version}, and version ${run.version.version} doesn't hold it, so afk left the page as it is. Publish version ${decided.version} or later`);
  throw new EditedRefusal(editedWords(stands, made), await readBack(w, made, stands));
}

/** Whether a decision lets `version` write over the edit: turned down, or taken in at that version or before it. */
const covers = (decided: { kind: "turned_down" } | { kind: "taken"; version: number }, version: number) => decided.kind === "turned_down" || decided.version <= version;

/**
 * The edited page as afk reads it back (AFK-14492): its body as markdown,
 * through the reader `read_wiki_page` uses, under `PAGE_READ_MAX`. A body
 * afk can't read is kept as null, and the refusal stands all the same.
 */
async function readBack(w: Writing, made: ArtefactPage, stands: PublishedPage): Promise<EditRead> {
  let body: string | null = null;
  try {
    const storage = await w.port.body(w.ctx, made.pageId, PAGE_READ_MAX);
    body = storage === null ? null : storageMarkdown(storage, { space: spaceOfPage(made) });
  } catch (e) {
    log.warn("artefacts", `reading page ${made.pageId} back: ${(e as Error).message}`);
  }
  return { pageVersion: stands.version, by: stands.by, at: stands.at, base: made.documentVersion, body };
}

/** Who edited the page in Confluence and when, after which version of afk's. */
function editedWords(stands: PublishedPage, made: ArtefactPage): string {
  const when = stands.at ? ` on ${whenWords(stands.at)}` : "";
  const after = made.documentVersion !== null ? `after afk published version ${made.documentVersion}` : "after afk made it";
  return `${stands.by ?? "Someone"} edited the page in Confluence${when}, ${after}, so afk left the page as it is`;
}
