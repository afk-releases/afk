import { NextResponse } from "next/server";
import { z } from "zod";
import { getDoc, updateDoc } from "@/lib/store/bound/docs";
import { getDocVersion, latestDocVersion } from "@/lib/store/bound/doc-versions";
import { knownTodoPrefixes } from "@/lib/store/bound/identity";
import { confluenceEditOf, decideEdit, tookEdit, untakeEdit } from "@/lib/store/bound/artefact-publishes";
import { actorFrom } from "@/lib/actor";
import { notAPersonRefusal } from "@/lib/person-only";
import { readCappedJson } from "@/lib/capped-body";
import { may } from "@/lib/sight";
import { sightFrom } from "@/lib/sight-header";
import { scanVersion } from "@/lib/artefact-scan";
import { artefactFindings } from "@/lib/artefact-check";
import { editParts, takeIn } from "@/lib/artefact-edit";
import { whenWords } from "@/lib/artefact-publish";
import { log } from "@/lib/log";
import type { Actor } from "@/lib/domain/jobs";
import type { ConfluenceEdit, EditDecision } from "@/lib/domain/artefact-publishes";
import type { DocMeta } from "@/lib/domain/documents";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** The most a press's body holds: the page's version and the decision. */
const PRESS_MAX = 1024;

/** The route's answer short of a decision, thrown by the checks below and given back once by each handler. */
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

/** The edit as the artefact's page shows it: who and when, the decision, and the person's change drawn as History draws one. */
async function editView(id: string, edit: ConfluenceEdit) {
  const diff = await diffOf(id, edit);
  return {
    pageVersion: edit.pageVersion,
    by: edit.by,
    at: edit.at,
    base: edit.base,
    read: edit.body !== null,
    parts: diff?.parts ?? null,
    cut: diff?.cut ?? false,
    decision: decisionView(edit.decision),
  };
}

/** The person's change against the published version as Confluence was sent it, null where afk couldn't read the page back. */
async function diffOf(id: string, edit: ConfluenceEdit) {
  const published = edit.base === null ? null : await getDocVersion(id, edit.base);
  return published && edit.body !== null ? editParts(published.content, edit.body) : null;
}

/** A decision as the row reads it, null where nobody has decided. */
function decisionView(d: EditDecision | null) {
  if (!d) return null;
  return { kind: d.kind, by: d.by.name, at: d.at, ...(d.kind === "taken" ? { version: d.version } : {}) };
}

/** The edit as it stands once decided, as the press answers it. */
const decided = async (id: string) => NextResponse.json({ edit: await editView(id, (await confluenceEditOf(id))!) }, { status: 201 });

/**
 * The edit someone made in Confluence that refused the artefact's newest
 * publish holding one (AFK-14492): read by anyone who reads the artefact.
 * The page's words are the client's, shown as a diff and never followed.
 */
export const GET = answering(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  await artefactOf(id);
  const edit = await confluenceEditOf(id);
  return NextResponse.json({ edit: edit ? await editView(id, edit) : null }, { headers: { "cache-control": "no-store" } });
});

/** What a press carries: the page's version the row showed, and the decision. */
const PRESS = z.object({ pageVersion: z.number().int(), decision: z.enum(["take", "turn_down"]) });

/** A press's body, read under its cap. */
async function pressOf(req: Request): Promise<z.infer<typeof PRESS>> {
  const body = await readCappedJson(req, PRESS_MAX);
  if ("tooLarge" in body) return refuse(`a press is at most ${PRESS_MAX} bytes`, 413);
  const read = PRESS.safeParse(body.json);
  if (!read.success) return refuse("a press names the page's version the row showed, and take or turn_down", 400);
  return read.data;
}

/** Whose edit, as the refusals name it. */
const editWords = (edit: ConfluenceEdit) => `${edit.by ?? "Someone"}'s edit${edit.at ? ` of ${whenWords(edit.at)}` : ""}`;

/**
 * *Take it in* and *Turn it down* on an edit made in Confluence (AFK-14492,
 * the Security standard's *Routes*, an artefact's publishing): a person's
 * press alone, one who steers on the product. Either decides the edit the
 * row showed, at the page's version it read, while nobody has: once
 * decided, a later Publish may write over the page while it stands there.
 * Taking it in first writes the next version of the artefact, the edit
 * merged with the newest, through the artefact's write check and the
 * scans; turning it down writes nothing but the decision.
 */
export const POST = answering(async function decide(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Deciding an edit made in Confluence");
  if (refused) return refused;
  const { id } = await params;
  const doc = await artefactOf(id);
  if (!may(sightFrom(req), "steer", { kind: "product", id: doc.productId })) refuse("Only a Member or an Admin of the product decides an edit made in Confluence", 403);
  const press = await pressOf(req);
  const edit = await undecided(id, press.pageVersion);
  const by = (await actorFrom(req)) ?? refuse("afk couldn't tell who pressed", 403);
  if (press.decision === "take") return await taking(id, doc, edit, by);
  if (!(await decideEdit(edit.publishId, "turned_down", by))) refuse(`${editWords(edit)} was decided already, or is being taken in.`, 409);
  return await decided(id);
});

/** The edit the row showed, at the page's version the press carries, while nobody has decided it. */
async function undecided(id: string, pageVersion: number): Promise<ConfluenceEdit> {
  const edit = (await confluenceEditOf(id)) ?? refuse("no edit made in Confluence waits on this artefact", 409);
  if (edit.pageVersion !== pageVersion) refuse(`the page has moved on to Confluence's version ${edit.pageVersion} since the row showed it, so nothing was decided. Read the edit again.`, 409);
  if (edit.decision) refuse(`${editWords(edit)} was decided already, by ${edit.decision.by.name}.`, 409);
  return edit;
}

/**
 * Takes the edit in: the next version, merged and checked, written while
 * the artefact still holds the newest version it merged with, under the
 * edit's decision, which a take holds while it writes and puts back where
 * it writes nothing.
 */
async function taking(id: string, doc: DocMeta & { productId: string }, edit: ConfluenceEdit, by: Actor): Promise<NextResponse> {
  const { newest, text } = await mergedOf(id, edit);
  const scan = await scanVersion(doc, { version: newest.version + 1, title: newest.title, description: newest.description, content: text });
  if (scan.state === "running") return NextResponse.json({ checking: true }, { status: 202 });
  if (scan.state === "refused") refuse(`${scan.words}, so nothing was taken in.`);
  if (!(await decideEdit(edit.publishId, "taken", by))) refuse(`${editWords(edit)} was decided already, or is being taken in.`, 409);
  // A take that writes no version puts its decision back, so the edit stands undecided.
  const written = await updateDoc(id, { content: text }, null, { ifContent: newest.content, person: by }).catch((e: unknown) => {
    log.error("artefacts", `taking an edit into ${id}: ${(e as Error).message}`);
    return null;
  });
  if (!written) {
    await untakeEdit(edit.publishId);
    refuse(`the artefact moved on past version ${newest.version}, or couldn't be written, while the edit was being taken in, so nothing was taken in. Press Take it in again.`, 409);
  }
  // The version this write made: the compare-and-swap held the newest text, and a write that changes no text (a move, an accept) may have come since only in the moments between.
  await tookEdit(edit.publishId, (await latestDocVersion(id))!.version);
  return await decided(id);
}

/**
 * The next version's text with the edit taken in, against the newest
 * version, refused where afk couldn't read the page back, where both
 * changed the same lines, or where the artefact's write check finds what
 * its readers can't follow.
 */
async function mergedOf(id: string, edit: ConfluenceEdit) {
  const body = edit.body ?? refuse(`afk couldn't read the page back, so ${editWords(edit)} can't be taken in. A session writes the next version from Confluence's page, then turn the edit down.`);
  const latest = await latestDocVersion(id);
  const [published, newest] = await Promise.all([edit.base === null ? null : getDocVersion(id, edit.base), latest ? getDocVersion(id, latest.version) : null]);
  if (!published || !newest) return refuse(`afk holds no version ${edit.base ?? ""} of this artefact to read the edit against, so it can't be taken in. Turn it down instead.`);
  const merged = takeIn(published.content, body, newest.content);
  if ("clashes" in merged) {
    refuse(`${editWords(edit)} and version ${newest.version} both change ${merged.clashes.join("; ")} of version ${published.version}, so nothing was taken in. A session writes the next version holding both, then turn the edit down.`, 409);
  }
  const text = (merged as { text: string }).text;
  await refuseUnclean({ ...newest, content: text });
  return { newest, text };
}

/** Refuses a merged version the artefact's write check finds holding what its readers can't follow. */
async function refuseUnclean(version: { title: string; description: string; content: string }): Promise<void> {
  const findings = artefactFindings(version, await knownTodoPrefixes());
  if (findings.length === 0) return;
  refuse(`taken in, the artefact would hold what a reader outside afk can't follow: ${findings.map((f) => `${f.where}: ${f.what}`).join("; ")}. Nothing was taken in. A session writes the next version without it, then turn the edit down.`);
}
