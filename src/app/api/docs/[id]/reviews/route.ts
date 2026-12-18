import { NextResponse } from "next/server";
import { getDoc } from "@/lib/store/bound/docs";
import { getDocVersion, latestDocVersion } from "@/lib/store/bound/doc-versions";
import { getProduct } from "@/lib/store/bound/products";
import { latestArtefactReview, listLiveArtefactShares, sendForReview } from "@/lib/store/bound/artefact-reviews";
import { actorFrom } from "@/lib/actor";
import { notAPersonRefusal } from "@/lib/person-only";
import { readCappedBytes } from "@/lib/capped-body";
import { designOriginFor } from "@/lib/design-links";
import { designPort } from "@/lib/design-origin";
import { currentRules } from "@/lib/redaction-rules";
import { placeFor } from "@/lib/check-place";
import { diagramsRefusal, lastsMs, redactedPlaces, reviewFences, scanKey, scannedFiles } from "@/lib/artefact-review";
import { readSend, SEND_BODY_MAX } from "@/lib/review-send";
import { secretsVerdict } from "@/lib/artefact-secrets";
import { outsideRequest } from "@/lib/request-note";
import { outsideCount } from "@/lib/store/connection";
import type { ArtefactShare } from "@/lib/domain/artefact-reviews";
import type { DocMeta } from "@/lib/domain/documents";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** An artefact's link as the dialog and the Review row show it: on the design origin as this browser reaches it. */
function shareRow(req: Request, s: ArtefactShare) {
  const origin = designOriginFor(req.headers, designPort());
  return {
    id: s.id,
    version: s.version,
    purpose: s.purpose,
    url: origin ? `${origin}/r/${s.token}` : null,
    expiresAt: s.expiresAt,
    revokedAt: s.revokedAt,
    createdAt: s.createdAt,
    createdBy: s.createdBy,
  };
}

/** The route's answer short of a send, thrown by the checks below and given back once by each handler. */
class Answer {
  constructor(readonly res: NextResponse) {}
}

const refuse = (error: string, status = 422): never => {
  throw new Answer(NextResponse.json({ error }, { status }));
};

/** A handler whose checks throw their answer. */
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
async function artefactOf(id: string): Promise<DocMeta> {
  const doc = await getDoc(id);
  if (!doc) return refuse("no such document", 404);
  if (!doc.artefact || !doc.productId) refuse("only an artefact is sent for review", 400);
  return doc;
}

/** A version of the artefact as it was written, or null where it has none by that number that was an artefact's. */
async function versionOf(id: string, version: number) {
  const v = await getDocVersion(id, version);
  return v && v.artefact && v.kind !== "delete" && v.kind !== "purge" ? v : null;
}

/**
 * An artefact's review (AFK-14486): its newest version's diagrams, as the
 * dialog draws them and the send must match, by the hashes the server
 * takes (`reviewFences`); its live links; and its newest send, which the
 * Review row reads. A person's read alone, as the press is: no session
 * or machine reads a review's links. Not memoised: a link's URL depends on how the asking
 * browser reaches afk.
 */
export const GET = answering(async (req: Request, { params }: Params) => {
  const refused = notAPersonRefusal(req, "Reading an artefact's review links");
  if (refused) return refused;
  const { id } = await params;
  await artefactOf(id);
  const latest = await latestDocVersion(id);
  const version = latest ? await versionOf(id, latest.version) : null;
  const [shares, review] = await Promise.all([listLiveArtefactShares(id), latestArtefactReview(id)]);
  return NextResponse.json(
    {
      version: version?.version ?? null,
      fences: version ? reviewFences(version.content) : [],
      shares: shares.map((s) => shareRow(req, s)),
      review: review ? { version: review.version, how: review.how, at: review.at, share: shareRow(req, review.share) } : null,
    },
    { headers: { "cache-control": "no-store" } },
  );
});

/**
 * Send a version for review: a link, or Print for review's one-hour link
 * (the Security standard's *Routes*, an artefact's review link). A
 * person's press alone. The body is the frame `frameSend` writes, read
 * under its cap before anything is parsed. afk's current redaction rules
 * read the version first, then its diagrams are matched, then gitleaks'
 * verdict on it is read: while gitleaks runs the answer is 202, and the
 * dialog asks again. Only once every check has passed are the diagrams,
 * the link and the record of the send written, in one transaction.
 */
export const POST = answering(async (req: Request, { params }: Params) => {
  const refused = notAPersonRefusal(req, "Sending an artefact for review");
  if (refused) return refused;
  const { id } = await params;
  const doc = await artefactOf(id);
  const send = await sendOf(req);
  const version = (await versionOf(id, send.header.version)) ?? refuse(`this artefact has no version ${send.header.version}`, 400);
  const files = scannedFiles(version);
  const redacted = redactedPlaces(files, await currentRules());
  if (redacted.length > 0) refuse(`afk's redaction rules read a secret in ${redacted.join(", ")}, so version ${version.version} wasn't sent. Take it out and write a new version.`);
  const wrong = diagramsRefusal(reviewFences(version.content), send.diagrams);
  if (wrong) refuse(`${wrong}, so nothing was sent`);
  await secretsPassed(doc, version.version, files);
  const review = await sendForReview({
    documentId: id,
    version: version.version,
    how: send.header.how,
    lastsMs: lastsMs(send.header.how, send.header.days),
    diagrams: send.diagrams,
    by: await actorFrom(req),
  });
  return NextResponse.json({ review: { version: review.version, how: review.how, at: review.at, share: shareRow(req, review.share) } }, { status: 201 });
});

/** The send the body frames, read under its cap before anything of it is parsed. */
async function sendOf(req: Request) {
  const body = await readCappedBytes(req, SEND_BODY_MAX);
  if ("tooLarge" in body) return refuse(`a send is at most ${SEND_BODY_MAX} bytes`, 413);
  const send = readSend(body.bytes);
  return "refused" in send ? refuse(send.refused, 400) : send;
}

/** gitleaks' verdict on the version, at the product's check place: answered 202 while it runs, refused on anything but a pass. */
async function secretsPassed(doc: DocMeta, version: number, files: { path: string; text: string }[]): Promise<void> {
  const product = await getProduct(doc.productId!);
  const repo = product?.repos.find((r) => r.cloned) ?? product?.repos[0];
  const verdict = secretsVerdict(scanKey(doc.id, version, files), () => {
    // A product with no repo, or a board with no check place, can't run gitleaks, so the send fails closed (AFK-14470's answer).
    if (!product || !repo) return { refused: "this artefact's product has no repo for gitleaks to read it under" };
    if (placeFor(product).where === "none") return { refused: "this board has no check place to run gitleaks in" };
    // Outside the request: the press is answered before the scan's clone, pod and forks are done, and they are no part of its cost (AFK-1806).
    return outsideRequest(() => outsideCount(() => import("@/lib/lander").then((l) => l.secretsOfText(product, repo, files))));
  });
  if (verdict.state === "passed") return;
  if (verdict.state === "running") throw new Answer(NextResponse.json({ checking: true }, { status: 202 }));
  refuse(
    verdict.state === "found"
      ? `gitleaks found a secret in ${verdict.places.join(", ")}, so version ${version} wasn't sent. Take it out and write a new version.`
      : `${verdict.words}, so version ${version} wasn't sent.`,
  );
}
