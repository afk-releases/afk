"use client";

import { useEffect, useRef, useState } from "react";
import { CircleAlert, CloudUpload } from "lucide-react";
import { useDetail } from "@/lib/client-data";
import { mayWrite } from "@/lib/write-gate";
import { momentDayWords } from "@/lib/moment-words";
import { frameSend } from "@/lib/review-send";
import type { ArtefactPlace } from "@/lib/domain/documents";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { useSight } from "./SightProvider";
import { useWrite, type Sent } from "./useWrite";
import PressRefusal from "./PressRefusal";
import { fencePngs } from "./diagram-png";

/** A press of Publish as the row and the refusal read it. */
interface PressView {
  version: number;
  at: string;
  by: string | null;
  words: string | null;
}

/** An artefact's publishing, as `GET /api/docs/[id]/publish` answers. */
export interface ArtefactPublishView {
  /** Where its newest version goes, or null where none is set. */
  place: ArtefactPlace | null;
  /**
   * What Publish would publish: the artefact's newest version, sent for
   * review or not, while it is newer than the one published (AFK-14935),
   * with `draw`, its diagrams the press draws and carries where afk holds no
   * pictures of them yet.
   */
  target: { version: number; title: string; place: ArtefactPlace | null; draw: { hash: string; source: string; alt: string }[] } | null;
  /** `parentTitle` is the parent page's title as the publish read it, null where it hasn't. */
  published: (PressView & { place: ArtefactPlace; parentTitle: string | null; url: string }) | null;
  /** The newest press, where it was refused. */
  refusal: PressView | null;
  publishing: boolean;
  /** Whether the product has a connection to publish through. */
  use: boolean;
  /** With `?parent=1`, for an Admin: the title of the parent page the target goes under, read in Confluence, or why it wasn't. */
  parentTitle?: string;
  parentUnread?: string;
  /** The edit someone made in Confluence that a refusal since the last publish read (AFK-14492), and how a person decided it. */
  edit: {
    pageVersion: number;
    by: string | null;
    at: string | null;
    read: boolean;
    decision: { kind: "taken" | "turned_down"; by: string; at: string; version: number | null } | null;
  } | null;
}

/** The endpoint of an artefact's publishing. */
export const publishOf = (docId: string) => `/api/docs/${encodeURIComponent(docId)}/publish`;

/** How long the dialog asks again while afk checks the version or writes the page, and how often. */
const WAIT_MS = 3 * 60_000;
const ASK_AGAIN_MS = 3_000;

/** Where a page goes: under its parent by title where afk has read it, by id otherwise (AFK-14528). */
const placeLine = (p: ArtefactPlace, title?: string | null) => `under ${title ?? `page ${p.parent}`}, in space ${p.space}`;

/** The publish dialog's read: the view with the parent page's title read in Confluence (AFK-14528). */
const withParentOf = (docId: string) => `${publishOf(docId)}?parent=1`;

/** A refusal's words as a sentence: a capital first, a stop last. */
const sentence = (words: string) => `${words.charAt(0).toUpperCase()}${words.slice(1)}${/[.!?…]$/.test(words) ? "" : "."}`;

/**
 * *Publish to Confluence…* on an artefact's page (AFK-14487, the design
 * 7e6981a1@3's `artefact-in-review.html`), after *Send for review…*, for an
 * Admin of the product alone, and only while the artefact's newest version
 * is newer than the one published, sent for review or not (AFK-14935):
 * below `lg` a 44px icon named *Publish to Confluence*. It opens the publish
 * dialog. `at`, the artefact's last write, reads the view again once a new
 * version is written, so the press appears without a reload.
 */
export function PublishPress({ docId, productId, at }: { docId: string; productId: string; at?: string }) {
  const may = mayWrite(useSight(), "POST", publishOf(docId), { kind: "product", id: productId });
  const { data, refresh } = useDetail<ArtefactPublishView>(publishOf(docId), { pollMs: null });
  const [open, setOpen] = useState(false);
  const readAt = useRef(at);
  useEffect(() => {
    if (readAt.current === at) return;
    readAt.current = at;
    void refresh();
  }, [at, refresh]);
  if (!may || !data?.target) return null;
  return (
    <>
      <Button
        variant="outline"
        className="shrink-0 max-lg:size-11 max-lg:px-0 print:hidden"
        aria-label="Publish to Confluence"
        title="Publish to Confluence"
        onClick={() => setOpen(true)}
      >
        <CloudUpload aria-hidden data-icon="inline-start" />
        <span className="max-lg:hidden">Publish to Confluence…</span>
      </Button>
      {open && <PublishDialog docId={docId} productId={productId} view={data} onClose={() => setOpen(false)} onDone={() => refresh().then(() => setOpen(false))} />}
    </>
  );
}

/** A diagram that won't draw at the press, as the plan's *Written screens for R1 and R2* word it. */
const UNDRAWN = (n: number) => `Diagram ${n} wouldn't draw in this browser, so nothing was published. Check the diagram's mermaid in the artefact.`;

/** The press's body: the version and the place the dialog shows, and the version's diagrams where afk holds no pictures of them, drawn in the print colours. */
async function pressBody(target: NonNullable<ArtefactPublishView["target"]>, place: ArtefactPlace, stage: (s: string) => void): Promise<Uint8Array> {
  if (target.draw.length > 0) stage("Drawing the diagrams…");
  const pngs = await fencePngs(target.draw, UNDRAWN);
  const diagrams = target.draw.map((f, i) => ({ hash: f.hash, bytes: pngs[i].length }));
  return frameSend({ version: target.version, space: place.space, parent: place.parent, diagrams }, pngs);
}

/** What a press answers: the publish once it ended, that afk is still checking or writing, or why not. */
type PressAnswer = { publish?: PressView; checking?: boolean; publishing?: boolean; error?: string };

/** Waits for the next ask. */
const pause = () => new Promise((done) => setTimeout(done, ASK_AGAIN_MS));

/**
 * The press posted, and posted again while afk answers that gitleaks is
 * still reading the version, up to `until`: true where the page is still
 * being written, false once it is published. Throws its refusal.
 */
async function pressedUntilChecked(press: () => Promise<Sent<PressAnswer>>, until: number, stage: (s: string) => void): Promise<boolean> {
  for (;;) {
    stage("Publishing…");
    const res = await press();
    if (!res.ok) throw new Error(res.line);
    if (res.data.publish) return false;
    if (res.data.publishing) return true;
    if (Date.now() >= until) throw new Error("afk was still checking the version for secrets after three minutes. Publish again.");
    stage("Checking for secrets…");
    await pause();
  }
}

/** The artefact's publishing read until the press under way ends, up to `until`. Throws its refusal. */
async function writtenBy(read: () => Promise<ArtefactPublishView | null>, until: number): Promise<void> {
  while (Date.now() < until) {
    await pause();
    const now = await read();
    if (now?.publishing !== false) continue;
    if (now.refusal) throw new Error(now.refusal.words ?? "Confluence refused it.");
    return;
  }
  throw new Error("afk was still writing the page after three minutes. Close this, and the Confluence row says how it ended.");
}

/** The press, then, where afk is still writing the page, its publishing read until it ends. Throws its refusal. */
async function published(press: () => Promise<Sent<PressAnswer>>, read: () => Promise<ArtefactPublishView | null>, stage: (s: string) => void): Promise<void> {
  const until = Date.now() + WAIT_MS;
  if (await pressedUntilChecked(press, until, stage)) await writtenBy(read, until);
}

/** Why the dialog holds its press: the version names no place, or the product has no connection to publish through. */
function heldWords(view: ArtefactPublishView, place: ArtefactPlace | null): string | null {
  if (!place) return "This version names no place in Confluence yet. The session writing the artefact sets one.";
  if (!view.use) return "This product has no connection to publish through yet. An Admin of the client sets one in the product's Settings › Connections.";
  return null;
}

/**
 * The publish dialog (AFK-14487, the plan's *Written screens*): the space,
 * the parent page, the page title and the version, then *Publish*, which
 * carries that place, so afk refuses it where the artefact records another.
 * A refusal shows in afk's words or Confluence's as `role="alert"`.
 */
function PublishDialog({ docId, productId, view, onClose, onDone }: { docId: string; productId: string; view: ArtefactPublishView; onClose: () => void; onDone: () => Promise<unknown> }) {
  const endpoint = `/api/docs/${encodeURIComponent(docId)}/publish`;
  const post = useWrite("POST", endpoint, productId);
  const { refresh } = useDetail<ArtefactPublishView>(publishOf(docId), { pollMs: null });
  const { data: read } = useDetail<ArtefactPublishView>(withParentOf(docId), { pollMs: null });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const target = view.target!;
  const place = target.place;
  async function go() {
    if (!post || !place) return;
    setError(null);
    setBusy("Publishing…");
    try {
      const read = async () => {
        const res = await fetch(endpoint, { cache: "no-store" });
        return res.ok ? ((await res.json()) as ArtefactPublishView) : null;
      };
      const body = await pressBody(target, place, setBusy);
      await published(() => post<PressAnswer>({ body }), read, setBusy);
      await onDone();
    } catch (e) {
      setError(sentence(e instanceof Error ? e.message : String(e)));
      void refresh();
    } finally {
      setBusy(null);
    }
  }
  const why = heldWords(view, place);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Publish version {target.version} to Confluence</DialogTitle>
          <DialogDescription className="text-xs">
            afk writes this version and the diagrams in it as a page under the parent page, through the client&rsquo;s Confluence connection. afk writes over a page someone has edited in Confluence only once a person has taken that edit in or turned it down, and deletes nothing there.
          </DialogDescription>
        </DialogHeader>
        <PublishFacts target={target} parent={read ?? null} />
        <WritesOver edit={view.edit} version={target.version} />
        {why && <p className="text-xs text-muted-foreground">{why}</p>}
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={busy !== null}>
            Cancel
          </Button>
          <Button onClick={() => void go()} disabled={busy !== null || !post || why !== null} focusableWhenDisabled>
            {busy ?? "Publish"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The parent page as the dialog names it: by title once read, by id while reading or where the read failed, saying why. */
function parentWords(place: ArtefactPlace, read: ArtefactPublishView | null): string {
  const same = read?.target?.place?.space === place.space && read.target.place.parent === place.parent;
  if (same && read.parentTitle) return read.parentTitle;
  if (same && read.parentUnread) return `Page ${place.parent}. afk couldn't read the title: ${sentence(read.parentUnread)}`;
  return `Page ${place.parent}`;
}

/** Whose edit, and of which day: "Priya Shah’s edit of 20 Dec 2026". */
const whoseEdit = (edit: NonNullable<ArtefactPublishView["edit"]>) => `${edit.by ?? "someone"}\u2019s edit${edit.at ? ` of ${momentDayWords(edit.at)}` : ""}`;

/**
 * Where the page holds an edit someone made in Confluence that a person
 * decided (AFK-14492, the Security standard's *Routes*, an artefact's
 * publishing): that this publish writes over it, whose it was, and who
 * decided it and how; or, where it was taken into a version newer than this
 * one, that this one doesn't hold it and is refused.
 */
function WritesOver({ edit, version }: { edit: ArtefactPublishView["edit"]; version: number }) {
  const d = edit?.decision;
  if (!edit || !d) return null;
  const whose = whoseEdit(edit);
  const newer = d.kind === "taken" ? d.version : null;
  if (newer !== null && newer > version) {
    return (
      <p className="text-xs text-warning">
        Version {version} doesn&rsquo;t hold {whose} in Confluence, which {d.by} took in as version {newer}, so afk refuses to write over it. Close this and open Publish to Confluence… again to publish version {newer}.
      </p>
    );
  }
  return (
    <p className="text-xs text-warning">
      This writes over {whose} in Confluence, which {d.by} {newer === null ? "turned down" : `took in as version ${newer}`}.
    </p>
  );
}

/** What the dialog says is published: the space, the parent page, the page title and the version. */
function PublishFacts({ target, parent }: { target: NonNullable<ArtefactPublishView["target"]>; parent: ArtefactPublishView | null }) {
  const place = target.place;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
      <dt className="text-muted-foreground">Space</dt>
      <dd>{place?.space ?? "None set"}</dd>
      <dt className="text-muted-foreground">Parent page</dt>
      <dd className="min-w-0 break-words">{place ? parentWords(place, parent) : "None set"}</dd>
      <dt className="text-muted-foreground">Page title</dt>
      <dd className="min-w-0 break-words">{target.title}</dd>
      <dt className="text-muted-foreground">Version</dt>
      <dd>{target.version}</dd>
    </dl>
  );
}

/**
 * The Confluence row of an artefact's facts (AFK-14487): before a publish,
 * where it goes, or that no place is set; after one, the version, when, by
 * whom, where, and *Open in Confluence*; and a publish under way.
 */
export function ConfluenceFact({ docId }: { docId: string }) {
  const { data, failure } = useDetail<ArtefactPublishView>(publishOf(docId), { pollMs: null });
  if (data === null) return <span className="text-muted-foreground">{failure ? "Couldn't read where it is published." : "Loading…"}</span>;
  const pub = data.published;
  const doing = data.publishing ? " Publishing a newer version…" : "";
  if (!pub) return <>{data.place ? `Not published yet. It goes ${placeLine(data.place)}.` : "Not published yet, and no place in Confluence is set for it."}{doing}</>;
  return (
    <>
      Version {pub.version}, published on {momentDayWords(pub.at)}
      {pub.by ? ` by ${pub.by}` : ""}, {placeLine(pub.place, pub.parentTitle)}.{doing}{" "}
      <OpenInConfluence url={pub.url} />
    </>
  );
}

function OpenInConfluence({ url }: { url: string }) {
  return (
    <a href={url} target="_blank" rel="noreferrer" className="text-primary underline-offset-2 hover:underline">
      Open in Confluence
    </a>
  );
}

/**
 * The refusal of an artefact's newest publish (AFK-14487, `artefact-refused.html`),
 * above its facts as `role="alert"`, until a later press: which version
 * wasn't published and why, in afk's words or Confluence's.
 */
export function PublishRefusal({ docId }: { docId: string }) {
  const { data } = useDetail<ArtefactPublishView>(publishOf(docId), { pollMs: null });
  const refusal = data?.refusal;
  if (!refusal) return null;
  return (
    <div role="alert" className="mb-4 flex gap-2 rounded-md border border-destructive/40 bg-destructive-soft px-3 py-2 text-xs print:hidden">
      <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div className="min-w-0 break-words">
        <b>Version {refusal.version} wasn&rsquo;t published.</b> {refusal.words ? sentence(refusal.words) : ""}
        {data.published && (
          <>
            {" "}
            <OpenInConfluence url={data.published.url} />
          </>
        )}
      </div>
    </div>
  );
}
