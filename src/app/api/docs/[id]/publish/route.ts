import { NextResponse } from "next/server";
import { getDoc } from "@/lib/store/bound/docs";
import { artefactPlaceOf } from "@/lib/store/bound/doc-versions";
import { getProduct } from "@/lib/store/bound/products";
import { publishUseOf } from "@/lib/store/bound/connections";
import { artefactPageOf, artefactPublishes, claimPublish, confluenceEditOf } from "@/lib/store/bound/artefact-publishes";
import { artefactDiagramHashes, keepArtefactDiagrams } from "@/lib/store/bound/artefact-reviews";
import { actorFrom } from "@/lib/actor";
import { notAPersonRefusal } from "@/lib/person-only";
import { readCappedBytes, readCappedJson } from "@/lib/capped-body";
import { may } from "@/lib/sight";
import { sightFrom } from "@/lib/sight-header";
import { scanVersion } from "@/lib/artefact-scan";
import { diagramsRefusal, reviewFences, type ReviewFence } from "@/lib/artefact-review";
import { artefactVersion, newestArtefactVersion } from "@/lib/artefact-versions";
import { readJsonPress, readPress, SEND_BODY_MAX } from "@/lib/review-send";
import { movedRefusal, parentTitleOf, runPublish, spaceOfPage, type PublishRun } from "@/lib/artefact-publish";
import { outsideRequest } from "@/lib/request-note";
import { log } from "@/lib/log";
import type { ArtefactPlace, DocMeta } from "@/lib/domain/documents";
import type { ArtefactPage, ArtefactPublish, ConfluenceEdit } from "@/lib/domain/artefact-publishes";
import type { ReviewDiagram } from "@/lib/domain/artefact-reviews";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** How long a press waits for its publish to end before answering 202, well inside the door's 15 s cut. */
const PRESS_WAIT_MS = 8_000;

/** The route's answer short of a publish, thrown by the checks below and given back once by each handler. */
class Answer {
  constructor(readonly res: NextResponse) {}
}

const refuse = (error: string, status = 422): never => {
  throw new Answer(NextResponse.json({ error }, { status }));
};

const answering =
  <A extends unknown[]>(handler: (...args: A) => Promise<NextResponse>) =>
  async (...args: A): Promise<NextResponse> => {
    try {
      return await handler(...args);
    } catch (e) {
      if (e instanceof Answer) return e.res;
      throw e;
    }
  };

/** The artefact the path names; a document that isn't one is refused. */
async function artefactOf(id: string): Promise<DocMeta & { productId: string }> {
  const doc = await getDoc(id);
  if (!doc) return refuse("no such document", 404);
  if (!doc.artefact || !doc.productId) refuse("only an artefact is published to Confluence", 400);
  return doc as DocMeta & { productId: string };
}

/**
 * What Publish would publish: the artefact's newest version, sent for
 * review or not, while it is newer than the one published (AFK-14935),
 * with its place, and `draw`, its diagrams the dialog draws and the press
 * carries where afk holds no pictures of them yet.
 */
async function targetOf(id: string, published: number | null) {
  const version = await newestArtefactVersion(id);
  if (!version || version.version <= (published ?? 0)) return null;
  const [place, held] = await Promise.all([artefactPlaceOf(id, version.version), artefactDiagramHashes(id, version.version)]);
  return { version: version.version, title: version.title, place, draw: undrawn(version.content, held) };
}

/**
 * The version's fences to draw: none where afk holds its pictures, since a
 * send or a press keeps a version's whole set in one write or nothing,
 * and none where its body names no mermaid; else each fence, parsed from
 * the body, which on a large artefact holds the server's thread for tens
 * of milliseconds, so a version whose pictures are kept never parses.
 */
function undrawn(content: string, held: string[]): ReviewFence[] {
  if (held.length > 0 || !content.includes("mermaid")) return [];
  return reviewFences(content);
}

const pressView = (p: ArtefactPublish) => ({ version: p.version, at: p.endedAt ?? p.at, by: p.by?.name ?? null, words: p.words });

/**
 * The edit someone made in Confluence that the newest refused press read
 * (AFK-14492), while nothing has been published since it: who and when, the
 * page's version, whether afk read it back, and how a person decided it.
 */
function editView(edit: ConfluenceEdit | null) {
  if (!edit) return null;
  const d = edit.decision;
  return {
    pageVersion: edit.pageVersion,
    by: edit.by,
    at: edit.at,
    read: edit.body !== null,
    decision: d ? { kind: d.kind, by: d.by.name, at: d.at, version: d.kind === "taken" ? d.version : null } : null,
  };
}

/**
 * An artefact's Confluence row and its Publish dialog (AFK-14487): where its
 * newest version goes, what Publish would publish, the version published
 * with when, by whom and its page, a refusal since, whether a publish is
 * under way, and an edit made in Confluence a refusal read (AFK-14492).
 * Read by anyone who reads the artefact, a machine included: it holds no
 * key and no host but the page's own address, and names a published page's
 * parent by the title its publish read.
 *
 * With `?parent=1`, as the Publish dialog asks when it opens, and for an
 * Admin of the product alone, it also reads in Confluence the title of the
 * parent page Publish would write under, through the product's publish use
 * as a publish reads it (AFK-14528): `parentTitle`, or `parentUnread` with
 * why where the read fails. Anyone else's ask, and a plain read, reach
 * nothing past the store.
 */
export const GET = answering(async (req: Request, { params }: Params) => {
  const { id } = await params;
  const doc = await artefactOf(id);
  const [page, presses, newest, use, edit] = await Promise.all([artefactPageOf(id), artefactPublishes(id), artefactPlaceOf(id), publishUseOf(doc.productId), confluenceEditOf(id)]);
  const target = await targetOf(id, page?.documentVersion ?? null);
  const latest = presses.latest;
  return NextResponse.json(
    {
      place: newest,
      target,
      published: publishedView(page, presses.published),
      refusal: latest?.state === "refused" ? pressView(latest) : null,
      publishing: latest?.state === "publishing",
      use: !!use,
      edit: editView(edit),
      ...(await parentRead(req, doc.productId, target, use)),
    },
    { headers: { "cache-control": "no-store" } },
  );
});

/**
 * The newest press that published, with the page it wrote and the parent's
 * title its publish read; a page made by a press that stopped before it
 * ended publishes nothing yet.
 */
function publishedView(page: ArtefactPage | null, published: ArtefactPublish | null) {
  if (!page || !published) return null;
  if (page.documentVersion === null) return null;
  return { ...pressView(published), version: page.documentVersion, place: { space: spaceOfPage(page), parent: page.parent }, parentTitle: page.parentTitle, url: page.url };
}

/** Whether the request is the Publish dialog's ask for the parent's title, by an Admin of the product. */
function askedForParent(req: Request, productId: string): boolean {
  if (new URL(req.url).searchParams.get("parent") !== "1") return false;
  return may(sightFrom(req), "admin", { kind: "product", id: productId });
}

/**
 * The dialog's read of the parent page's title, through the product's
 * publish use: the title, or why it wasn't read. Nothing where the request
 * doesn't ask, the reader isn't an Admin of the product, or there is no
 * place or use to read through.
 */
async function parentRead(req: Request, productId: string, target: { place: ArtefactPlace | null } | null, use: { connection: PublishRun["connection"] } | null) {
  const place = target?.place;
  if (!place || !use) return {};
  if (!askedForParent(req, productId)) return {};
  const product = await getProduct(productId);
  if (!product) return { parentUnread: "afk couldn't find the product" };
  const read = await parentTitleOf({ connection: use.connection, clientId: product.clientId }, place);
  return "title" in read ? { parentTitle: read.title } : { parentUnread: read.unread };
}

/**
 * What a press carries: the version and the place its dialog showed, and
 * the diagrams it drew where the version holds none; a press from a tab on
 * the release before carries none (AFK-14950).
 */
interface Press {
  version: number;
  place: ArtefactPlace;
  diagrams: ReviewDiagram[];
}

/**
 * The cap on a JSON press, a tab on the release before's (AFK-14950): its
 * body names a version's number, a space and a parent page alone, so it
 * bounds those three fields and nothing that big is parsed.
 */
const JSON_PRESS_MAX = 4 * 1024;

/**
 * A press's body, read under its cap before anything of it is parsed: the
 * frame a send travels in (`readPress`), under a send's cap, or, where it
 * comes as JSON from a tab on the release before (AFK-14950), the version
 * and the place alone, under {@link JSON_PRESS_MAX}, read as a frame's
 * header is (`readJsonPress`). Either goes through the same checks after.
 */
async function pressOf(req: Request): Promise<Press> {
  const read = (req.headers.get("content-type") ?? "").startsWith("application/json") ? await jsonPress(req) : await framedPress(req);
  if ("refused" in read) return refuse(read.refused, 400);
  const { version, space, parent } = read.header;
  return { version, place: { space, parent }, diagrams: read.diagrams };
}

async function framedPress(req: Request) {
  const body = await readCappedBytes(req, SEND_BODY_MAX);
  if ("tooLarge" in body) return refuse(`a press is at most ${SEND_BODY_MAX} bytes`, 413);
  return readPress(body.bytes);
}

async function jsonPress(req: Request) {
  const body = await readCappedJson(req, JSON_PRESS_MAX);
  if ("tooLarge" in body) return refuse(`a press is at most ${JSON_PRESS_MAX} bytes`, 413);
  return readJsonPress(body.json);
}

const placeWords = (p: ArtefactPlace) => `page ${p.parent} in space ${p.space}`;

/**
 * *Publish to Confluence…* (AFK-14487, the Security standard's *Routes*, an
 * artefact's publishing): a person's press alone, an Admin of the product's.
 * It publishes the artefact's newest version, sent for review or not
 * (AFK-14935), at the place that version records, which must be the one the
 * dialog showed and, once afk has made the artefact's page, the page's own.
 * Where the version holds no pictures of its diagrams, the press carries
 * them, held to a send's bounds; a JSON press from a tab on the release
 * before carries none, so it publishes only a version whose pictures afk
 * holds or which has no diagrams (AFK-14950). The scans read the version again; only
 * once they pass are those pictures kept, then the press takes the
 * artefact's one claim and writes the page outside the request: answered
 * with the outcome where it ends within {@link PRESS_WAIT_MS}, and 202
 * otherwise, and the dialog reads it again.
 */
export const POST = answering(async function publish(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Publishing an artefact to Confluence");
  if (refused) return refused;
  const { id } = await params;
  const doc = await artefactOf(id);
  if (!may(sightFrom(req), "admin", { kind: "product", id: doc.productId })) refuse("Only an Admin of the product publishes the product's artefacts", 403);
  const press = await pressOf(req);
  const { target, place } = await pressedPlace(id, press);
  const { product, use } = await publishingThrough(doc.productId);
  const version = (await artefactVersion(id, target.version))!;
  diagramsMatched(target, press.diagrams);
  const scan = await scanVersion(doc, version);
  if (scan.state === "running") return NextResponse.json({ checking: true }, { status: 202 });
  if (scan.state === "refused") refuse(`${scan.words}, so version ${target.version} wasn't published.`);
  await diagramsKept(id, target.version, press.diagrams);
  const claim = (await claimPublish({ documentId: id, version: target.version, place, by: await actorFrom(req) })) ?? refuse("another publish of this artefact is under way: wait for it to end.", 409);
  const run = outsideRequest(() => runPublish({ claim, doc: { id, productId: doc.productId, clientId: product.clientId }, version, place, connection: use.connection })).catch((e: unknown) => {
    // Nothing awaits it once the press has answered 202: what ended it is logged, and its claim lapses.
    log.error("artefacts", `publishing ${id} version ${target.version} ended unrecorded: ${(e as Error).message}`);
    return null;
  });
  return await answerOf(run);
});

/**
 * The version a press publishes and the place it goes: the newest, while
 * newer than the one published, at the place it records,
 * which must be the one the press carries and, once afk has made the
 * artefact's page, the page's own (AFK-14470's term d).
 */
async function pressedPlace(id: string, press: Press) {
  const page = await artefactPageOf(id);
  const target = (await targetOf(id, page?.documentVersion ?? null)) ?? refuse(await nothingToPublish(id, page?.documentVersion ?? null));
  if (press.version !== target.version) refuse(`version ${target.version} is the newest version, not version ${press.version}, so nothing was published. Open Publish to Confluence… again.`, 409);
  const place = target.place ?? refuse(`version ${target.version} names no place in Confluence, so nothing was published. The session writing the artefact sets one.`);
  if (placeWords(place) !== placeWords(press.place)) {
    refuse(`the dialog showed ${placeWords(press.place)}, and version ${target.version} records ${placeWords(place)}, so nothing was published. Open Publish to Confluence… again.`, 409);
  }
  const moved = movedRefusal(page, place);
  if (moved) refuse(`${moved}.`);
  return { target, place };
}

/** The product and the publish use its artefacts go through, refused where it has none. */
async function publishingThrough(productId: string) {
  const [product, use] = await Promise.all([getProduct(productId), publishUseOf(productId)]);
  if (!product || !use) return refuse(`${product?.name ?? "This product"} has no connection to publish through: an Admin of the client sets one in the product's Settings › Connections.`);
  return { product, use };
}

/** The publish's outcome where it ends within the press's wait: published, or refused in its words; else 202, and the dialog reads it again. */
async function answerOf(run: Promise<ArtefactPublish | null>): Promise<NextResponse> {
  const ended = await Promise.race([run, new Promise<null>((r) => setTimeout(() => r(null), PRESS_WAIT_MS).unref?.())]);
  if (!ended) return NextResponse.json({ publishing: true }, { status: 202 });
  if (ended.state === "refused") return NextResponse.json({ error: ended.words, publish: pressView(ended) }, { status: 422 });
  return NextResponse.json({ publish: pressView(ended) }, { status: 201 });
}

/** Why there is nothing to publish: the artefact's newest version is deleted, or published already. */
async function nothingToPublish(id: string, published: number | null): Promise<string> {
  const newest = await newestArtefactVersion(id);
  if (!newest) return "this artefact has no version to publish";
  return `version ${published} is published already, and the artefact has no newer version`;
}

/**
 * The press's diagrams held to the version (the Security standard's
 * *Routes*, an artefact's diagrams): none where afk holds the version's
 * pictures, which are never replaced; else one PNG for each of its fences,
 * as a send's are (`diagramsRefusal`).
 */
function diagramsMatched(target: { version: number; draw: ReviewFence[] }, sent: ReviewDiagram[]): void {
  const again = "so nothing was published. Open Publish to Confluence… again.";
  if (target.draw.length === 0) {
    if (sent.length > 0) refuse(`afk holds the pictures of version ${target.version}'s diagrams already, and never replaces them, ${again}`, 409);
    return;
  }
  if (sent.length === 0) refuse(`afk holds no pictures of version ${target.version}'s diagrams, and the press carried none, ${again}`, 409);
  const wrong = diagramsRefusal(target.draw, sent);
  if (wrong) refuse(`${wrong}, so nothing was published.`);
}

/** The press's diagrams kept with the version, where it carried any: refused where another press or send kept a set first. */
async function diagramsKept(id: string, version: number, sent: ReviewDiagram[]): Promise<void> {
  if (sent.length === 0) return;
  if (!(await keepArtefactDiagrams(id, version, sent))) refuse(`another press kept pictures of version ${version}'s diagrams first, so nothing was published. Open Publish to Confluence… again.`, 409);
}
