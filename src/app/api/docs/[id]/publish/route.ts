import { NextResponse } from "next/server";
import { z } from "zod";
import { getDoc } from "@/lib/store/bound/docs";
import { artefactPlaceOf, getDocVersion } from "@/lib/store/bound/doc-versions";
import { getProduct } from "@/lib/store/bound/products";
import { publishUseOf } from "@/lib/store/bound/connections";
import { artefactPageOf, artefactPublishes, claimPublish, confluenceEditOf, newestSentVersion } from "@/lib/store/bound/artefact-publishes";
import { actorFrom } from "@/lib/actor";
import { notAPersonRefusal } from "@/lib/person-only";
import { readCappedJson } from "@/lib/capped-body";
import { may } from "@/lib/sight";
import { sightFrom } from "@/lib/sight-header";
import { scanVersion } from "@/lib/artefact-scan";
import { movedRefusal, parentTitleOf, runPublish, spaceOfPage, type PublishRun } from "@/lib/artefact-publish";
import { outsideRequest } from "@/lib/request-note";
import { log } from "@/lib/log";
import type { ArtefactPlace, DocMeta } from "@/lib/domain/documents";
import type { ArtefactPage, ArtefactPublish, ConfluenceEdit } from "@/lib/domain/artefact-publishes";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** The most a press's body holds: a version's number and a place. */
const PRESS_MAX = 4 * 1024;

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

/** What Publish would publish: the newest version sent for review, while it is newer than the one published, with its place. */
async function targetOf(id: string, published: number | null) {
  const sent = await newestSentVersion(id);
  if (sent === null || sent <= (published ?? 0)) return null;
  const [version, place] = await Promise.all([getDocVersion(id, sent), artefactPlaceOf(id, sent)]);
  return version ? { version: sent, title: version.title, place } : null;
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

/** What a press carries: the version and the place its dialog showed. */
const PRESS = z.object({ version: z.number().int(), space: z.string(), parent: z.string() });

/** A press's body, read under its cap. */
async function pressOf(req: Request): Promise<{ version: number; place: ArtefactPlace }> {
  const body = await readCappedJson(req, PRESS_MAX);
  if ("tooLarge" in body) return refuse(`a press is at most ${PRESS_MAX} bytes`, 413);
  const read = PRESS.safeParse(body.json);
  if (!read.success) return refuse("a press names the version, the space and the parent page the dialog showed", 400);
  return { version: read.data.version, place: { space: read.data.space, parent: read.data.parent } };
}

const placeWords = (p: ArtefactPlace) => `page ${p.parent} in space ${p.space}`;

/**
 * *Publish to Confluence…* (AFK-14487, the Security standard's *Routes*, an
 * artefact's publishing): a person's press alone, an Admin of the product's.
 * It publishes the newest version sent for review, at the place that
 * version records, which must be the one the dialog showed and, once afk
 * has made the artefact's page, the page's own. The scans read the version
 * again, then the press takes the artefact's one claim and writes the page
 * outside the request: answered with the outcome where it ends within
 * {@link PRESS_WAIT_MS}, and 202 otherwise, and the dialog reads it again.
 */
export const POST = answering(async function publish(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Publishing an artefact to Confluence");
  if (refused) return refused;
  const { id } = await params;
  const doc = await artefactOf(id);
  if (!may(sightFrom(req), "admin", { kind: "product", id: doc.productId })) refuse("Only an Admin of the product publishes the product's artefacts", 403);
  const { target, place } = await pressedPlace(id, await pressOf(req));
  const { product, use } = await publishingThrough(doc.productId);
  const version = (await getDocVersion(id, target.version))!;
  const scan = await scanVersion(doc, version);
  if (scan.state === "running") return NextResponse.json({ checking: true }, { status: 202 });
  if (scan.state === "refused") refuse(`${scan.words}, so version ${target.version} wasn't published.`);
  const claim = (await claimPublish({ documentId: id, version: target.version, place, by: await actorFrom(req) })) ?? refuse("another publish of this artefact is under way: wait for it to end.", 409);
  const run = outsideRequest(() => runPublish({ claim, doc: { id, productId: doc.productId, clientId: product.clientId }, version, place, connection: use.connection })).catch((e: unknown) => {
    // Nothing awaits it once the press has answered 202: what ended it is logged, and its claim lapses.
    log.error("artefacts", `publishing ${id} version ${target.version} ended unrecorded: ${(e as Error).message}`);
    return null;
  });
  return await answerOf(run);
});

/**
 * The version a press publishes and the place it goes: the newest sent for
 * review, while newer than the one published, at the place it records,
 * which must be the one the press carries and, once afk has made the
 * artefact's page, the page's own (AFK-14470's term d).
 */
async function pressedPlace(id: string, press: { version: number; place: ArtefactPlace }) {
  const page = await artefactPageOf(id);
  const target = (await targetOf(id, page?.documentVersion ?? null)) ?? refuse(await nothingToPublish(id, page?.documentVersion ?? null));
  if (press.version !== target.version) refuse(`version ${target.version} is the newest sent for review, not version ${press.version}, so nothing was published. Open Publish to Confluence… again.`, 409);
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

/** Why there is nothing to publish: no version sent for review, or the newest sent is published already. */
async function nothingToPublish(id: string, published: number | null): Promise<string> {
  const sent = await newestSentVersion(id);
  if (sent === null) return "no version of this artefact has been sent for review, and only a version sent for review is published";
  return `version ${published} is published already, and no newer version has been sent for review`;
}
