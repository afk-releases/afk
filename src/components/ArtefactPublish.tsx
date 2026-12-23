"use client";

import { useEffect, useRef, useState } from "react";
import { CircleAlert, CloudUpload, ExternalLink } from "lucide-react";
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
import { EditDiff } from "./EditDiff";
import type { DiffPart } from "@/lib/domain/documents";
import { ASK_AGAIN_MS, askedWhileChecking, CHECKING, useClosed } from "./asked-while-checking";
import Loading, { ReadFailed } from "./Loading";
import { sentence, whoseEdit } from "./artefact-words";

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
  /** The newest Merge first on the page someone made by hand that the version takes over, while afk hasn't written it (AFK-14937). */
  pageRead: { pageId: string; pageVersion: number; title: string; by: string | null; at: string } | null;
  /** With `?merge=1`: the page that Merge first read, set beside the newest version (AFK-14937). */
  pageReadDiff?: { version: number; parts: DiffPart[]; cut: boolean };
  /** With `?parent=1`, for an Admin, where the version takes over such a page: the page as afk read it, or why it wasn't read (AFK-14937). */
  takeover?: TakeoverView;
  takeoverUnread?: string;
}

/** A page someone made by hand, as the Publish dialog reads it before Replace or Merge first (AFK-14937). */
export interface TakeoverView {
  /** The page, null where it is gone. */
  page: { id: string; title: string; version: number; createdBy: string | null; editedBy: string | null; editedAt: string | null; url: string } | null;
  /** Why afk can't take it over: another space, or another parent. */
  refusal: string | null;
  /** Why afk couldn't read its text, where it couldn't. */
  unread: string | null;
  /** Whether it already reads as the version, null where its text wasn't read. */
  same: boolean | null;
  /** The change Replace makes, from the page to the version, as History draws one. */
  parts: DiffPart[] | null;
  cut: boolean;
}

/** The endpoint of an artefact's publishing. */
export const publishOf = (docId: string) => `/api/docs/${encodeURIComponent(docId)}/publish`;

/** How long the dialog asks again while afk checks the version or writes the page. */
const WAIT_MS = 3 * 60_000;

/** The Confluence row before a publish: where the artefact goes, or the page it takes over (AFK-14937), or that no place is set. */
function notYetWords(data: ArtefactPublishView): string {
  const place = data.place;
  if (!place) return "Not published yet, and no place in Confluence is set for it.";
  if (!place.page) return `Not published yet. It goes ${placeLine(place)}.`;
  const title = data.pageRead?.pageId === place.page ? data.pageRead.title : `page ${place.page}`;
  return `Not published yet. It takes over ${title} in space ${place.space}.`;
}

/** Where a page goes: under its parent by title where afk has read it, by id otherwise (AFK-14528). */
const placeLine = (p: ArtefactPlace, title?: string | null) => `under ${title ?? `page ${p.parent}`}, in space ${p.space}`;

/** The publish dialog's read: the view with the parent page's title read in Confluence (AFK-14528). */
const withParentOf = (docId: string) => `${publishOf(docId)}?parent=1`;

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

/** The press's body: the version and the place the dialog shows, with a takeover's page and press (AFK-14937), and the version's diagrams where afk holds no pictures of them, drawn in the print colours. */
async function pressBody(target: NonNullable<ArtefactPublishView["target"]>, place: ArtefactPlace, takeover?: Takeover): Promise<Uint8Array> {
  const draw = drawnFor(target, takeover);
  const pngs = await fencePngs(draw, UNDRAWN);
  const diagrams = draw.map((f, i) => ({ hash: f.hash, bytes: pngs[i].length }));
  return frameSend({ version: target.version, space: place.space, parent: place.parent, ...(place.page ? { page: place.page } : {}), ...takeover, diagrams }, pngs);
}

/** The diagrams a press draws: none for Merge first, which publishes nothing (AFK-14937). */
const drawnFor = (target: NonNullable<ArtefactPublishView["target"]>, takeover?: Takeover) => (takeover && "merge" in takeover ? [] : target.draw);

/** How a press reads while it runs: `doing`, its own word, set through `stage`; and whether its dialog has closed. */
type PressWords = { stage: (s: string) => void; doing: string; closed: () => boolean };

/** What a press answers: the publish once it ended, that afk is still checking or writing, or why not. */
type PressAnswer = { publish?: PressView; checking?: boolean; publishing?: boolean; error?: string };

/** Waits for the next ask. */
const pause = () => new Promise((done) => setTimeout(done, ASK_AGAIN_MS));

/**
 * The press, reading its own word (*Publishing…*, *Replacing…*) until afk
 * first answers that gitleaks is still reading the version and *Checking for
 * secrets…* from then on, asked again up to `until` (AFK-14964): true where
 * afk is writing the page, when it reads its own word again, false once it is
 * published. Throws its refusal.
 */
async function pressedUntilChecked(press: () => Promise<Sent<PressAnswer>>, until: number, { stage, doing, closed }: PressWords): Promise<boolean> {
  stage(doing);
  const answer = await askedWhileChecking(press, {
    until,
    stale: "afk was still checking the version for secrets after three minutes. Publish again.",
    onChecking: () => stage(CHECKING),
    closed,
  });
  if (answer.publish) return false;
  stage(doing);
  return true;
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
async function published(press: () => Promise<Sent<PressAnswer>>, read: () => Promise<ArtefactPublishView | null>, words: PressWords): Promise<void> {
  const until = Date.now() + WAIT_MS;
  if (await pressedUntilChecked(press, until, words)) await writtenBy(read, until);
}

/** Why the dialog holds its press: the version names no place, or the product has no connection to publish through. */
function heldWords(view: ArtefactPublishView, place: ArtefactPlace | null): string | null {
  if (!place) return "This version names no place in Confluence yet. The session writing the artefact sets one.";
  if (!view.use) return "This product has no connection to publish through yet. An Admin of the client sets one in the product's Settings › Connections.";
  return null;
}

/** What a takeover's presses send beside the place: the page's version Replace writes over, or Merge first. */
type Takeover = { replaces: number } | { merge: true };

/**
 * The publish dialog (AFK-14487, the plan's *Written screens*): the space,
 * the parent page, the page title and the version, then *Publish*, which
 * carries that place, so afk refuses it where the artefact records another.
 * Where the version takes over a page someone made by hand (AFK-14937), it
 * reads that page and offers *Replace* and *Merge first* in its place. A
 * refusal shows in afk's words or Confluence's as `role="alert"`.
 */
function PublishDialog({ docId, productId, view, onClose, onDone }: { docId: string; productId: string; view: ArtefactPublishView; onClose: () => void; onDone: () => Promise<unknown> }) {
  const target = view.target!;
  const press = usePublishPress(docId, productId, target, onDone);
  const { data, failure } = useDetail<ArtefactPublishView>(withParentOf(docId), { pollMs: null });
  const read = data ?? null;
  const takes = takesOver(view);
  const why = heldWords(view, target.place);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className={takes ? "sm:max-w-3xl" : undefined}>
        <DialogHeader>
          <DialogTitle>Publish version {target.version} to Confluence</DialogTitle>
          <DialogDescription className="text-xs">{takes ? takeoverWords(target.version) : PUBLISH_WORDS}</DialogDescription>
        </DialogHeader>
        <PublishFacts target={target} parent={read} failure={failure} takeover={takes ? (read?.takeover ?? null) : undefined} />
        <DialogState view={view} takes={takes} why={why} read={read} failure={failure} />
        <PressRefusal line={press.error} />
        <DialogFooter>
          {/* Live while a write is out, as ✕ and Escape are (AFK-14973). */}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <DialogPresses takes={takes} takeover={read?.takeover ?? null} busy={press.busy} held={!press.may || why !== null} go={press.go} />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** What the dialog says it does: writes a page under the parent, or, on a takeover (AFK-14937), over a page someone made by hand. */
const PUBLISH_WORDS =
  "afk writes this version and the diagrams in it as a page under the parent page, through the client\u2019s Confluence connection. afk writes over a page someone has edited in Confluence only once a person has taken that edit in or turned it down, and deletes nothing there.";
const takeoverWords = (version: number) =>
  `This artefact takes over a page someone made in Confluence. Replace writes version ${version} over it, under the artefact\u2019s title, and Confluence keeps the page\u2019s earlier versions. Merge first keeps the page as afk read it, for a session to write a version with both, and publishes nothing.`;

/** Whether the version Publish would publish takes over a page someone made by hand that afk hasn't written yet (AFK-14937). */
const takesOver = (view: ArtefactPublishView) => !!view.target?.place?.page && !view.published;

/**
 * The dialog's press (AFK-14487): its stage while it runs and its refusal;
 * Publish or Replace posted and asked again until afk has written the page,
 * Merge first posted once (AFK-14937).
 */
function usePublishPress(docId: string, productId: string, target: NonNullable<ArtefactPublishView["target"]>, onDone: () => Promise<unknown>) {
  const endpoint = publishOf(docId);
  const post = useWrite("POST", `/api/docs/${encodeURIComponent(docId)}/publish`, productId);
  const { refresh } = useDetail<ArtefactPublishView>(endpoint, { pollMs: null });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const closed = useClosed();
  async function go(takeover?: Takeover, doing = "Publishing…") {
    const place = target.place;
    if (!post || !place) return;
    setError(null);
    setBusy(drawnFor(target, takeover).length > 0 ? "Drawing the diagrams…" : doing);
    try {
      const body = await pressBody(target, place, takeover);
      const send = () => post<PressAnswer>({ body });
      await (takeover && "merge" in takeover ? mergedFirst(send) : published(send, () => readPublishing(endpoint), { stage: setBusy, doing, closed }));
      await onDone();
    } catch (e) {
      setError(sentence(e instanceof Error ? e.message : String(e)));
      void refresh();
    } finally {
      setBusy(null);
    }
  }
  return { may: !!post, busy, error, go };
}

/** The artefact's publishing as it stands, read again while afk writes the page. */
async function readPublishing(endpoint: string): Promise<ArtefactPublishView | null> {
  const res = await fetch(endpoint, { cache: "no-store" });
  return res.ok ? ((await res.json()) as ArtefactPublishView) : null;
}

/** Under the facts: an edit made in Confluence that this writes over, or, on a takeover, the page as read; and why the press is held. */
function DialogState({ view, takes, why, read, failure }: { view: ArtefactPublishView; takes: boolean; why: string | null; read: ArtefactPublishView | null; failure: string | null }) {
  const version = view.target!.version;
  const shown = takes ? why === null && <TakeoverState read={read} failure={failure} version={version} /> : <WritesOver edit={view.edit} version={version} />;
  return (
    <>
      {shown}
      {why && <p className="text-xs text-muted-foreground">{why}</p>}
    </>
  );
}

/** The dialog's presses: *Publish*, or on a takeover its own (AFK-14937). */
function DialogPresses({ takes, takeover, busy, held, go }: { takes: boolean; takeover: TakeoverView | null; busy: string | null; held: boolean; go: (t?: Takeover, doing?: string) => Promise<void> }) {
  if (takes) return <TakeoverPresses takeover={takeover} busy={busy} held={held} go={go} />;
  return (
    <Button onClick={() => void go()} disabled={busy !== null || held} focusableWhenDisabled>
      {busy ?? "Publish"}
    </Button>
  );
}

/** Merge first's press, refused in its words. */
async function mergedFirst(press: () => Promise<Sent<PressAnswer>>): Promise<void> {
  const res = await press();
  if (!res.ok) throw new Error(res.line);
}

/**
 * The page someone made by hand, as the dialog read it (AFK-14937): while
 * it reads, why afk can't read it or take it over, that it already reads as
 * this version, or the change Replace makes, drawn as History draws one.
 */
function TakeoverState({ read, failure, version }: { read: ArtefactPublishView | null; failure: string | null; version: number }) {
  // A read that fails is muted, in afk's failure words, never a red refusal (AFK-14973).
  if (failure !== null) return <ReadFailed className="text-xs" failure={failure} name="The page in Confluence" then="Close this and open Publish to Confluence… again." />;
  if (!read) return <p role="status" className="text-xs text-muted-foreground">Reading the page in Confluence…</p>;
  if (read.takeoverUnread !== undefined) return <ReadFailed className="text-xs" failure={sentence(read.takeoverUnread)} name="The page in Confluence" />;
  return read.takeover ? <TakeoverRead takeover={read.takeover} version={version} /> : null;
}

/** The page as read: why afk can't take it over, that its text wasn't read, that it already reads as this version, or the change Replace makes. */
function TakeoverRead({ takeover: t, version }: { takeover: TakeoverView; version: number }) {
  if (t.refusal) return <PressRefusal line={sentence(t.refusal)} />;
  if (t.unread !== null) return <p className="text-xs text-warning">afk couldn&rsquo;t read the page in Confluence: {sentence(t.unread)} Replace writes over it unseen, and Confluence keeps the page&rsquo;s earlier versions.</p>;
  if (t.same) return <p className="text-xs text-muted-foreground">The page in Confluence already reads as version {version}.</p>;
  return <EditDiff shown={t} failure={null} what={besideWords(version)} />;
}

/** What the difference between a page someone made by hand and a version is named. */
const besideWords = (version: number) => `The page in Confluence, set beside version ${version}`;

/** What one of the takeover's presses reads: the stage while its own press runs, else its name. Merge first is the only press that reads *Reading for a merge…*, and the others read every other stage, as the plain *Publish* does (AFK-14973). */
const MERGING = "Reading for a merge…";
const pressWords = (busy: string | null, mine: "merge" | "write", name: string) => (busy !== null && (busy === MERGING) === (mine === "merge") ? busy : name);

/**
 * The takeover's presses (AFK-14937): *Replace* as outline and *Merge first*
 * as primary, as *Turn it down* and *Take it in* sit, so a press from habit
 * where *Publish* sat doesn't write over a client's page; *Publish* alone
 * where the page already reads as this version; *Replace* alone where afk
 * couldn't read its text; nothing while afk can't take it over.
 */
function TakeoverPresses({ takeover: t, busy, held, go }: { takeover: TakeoverView | null; busy: string | null; held: boolean; go: (t: Takeover, doing: string) => Promise<void> }) {
  if (!t?.page || t.refusal) return null;
  const replaces = t.page.version;
  const off = busy !== null || held;
  if (t.same) {
    return (
      <Button onClick={() => void go({ replaces }, "Publishing…")} disabled={off} focusableWhenDisabled>
        {pressWords(busy, "write", "Publish")}
      </Button>
    );
  }
  return (
    <>
      <Button variant="outline" onClick={() => void go({ replaces }, "Replacing…")} disabled={off} focusableWhenDisabled>
        {pressWords(busy, "write", "Replace")}
      </Button>
      {t.parts !== null && (
        <Button onClick={() => void go({ merge: true }, MERGING)} disabled={off} focusableWhenDisabled>
          {pressWords(busy, "merge", "Merge first")}
        </Button>
      )}
    </>
  );
}

/**
 * The parent page as the dialog names it: by title once read, by id while
 * reading, and by id with why where Confluence refused the title or afk's
 * own read failed, muted as a read that failed is (AFK-14973).
 */
function ParentWords({ place, read, failure }: { place: ArtefactPlace; read: ArtefactPublishView | null; failure: string | null }) {
  const same = read?.target?.place?.space === place.space && read.target.place.parent === place.parent;
  if (same && read.parentTitle) return <>{read.parentTitle}</>;
  const why = failure ?? (same && read.parentUnread ? sentence(read.parentUnread) : null);
  if (why === null) return <>Page {place.parent}</>;
  return (
    <>
      Page {place.parent}. <ReadFailed inline failure={why} name="Its title" />
    </>
  );
}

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

/**
 * What the dialog says is published: the space, the parent page, the page
 * title and the version; and where the version takes over a page someone
 * made by hand (AFK-14937), that page by its title, who made it, and who
 * last edited it and when.
 */
function PublishFacts({ target, parent, failure, takeover }: { target: NonNullable<ArtefactPublishView["target"]>; parent: ArtefactPublishView | null; failure: string | null; takeover?: TakeoverView | null }) {
  const place = target.place;
  const page = takeover?.page;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
      <dt className="text-muted-foreground">Space</dt>
      <dd>{place?.space ?? "None set"}</dd>
      <dt className="text-muted-foreground">Parent page</dt>
      <dd className="min-w-0 break-words">{place ? <ParentWords place={place} read={parent} failure={failure} /> : "None set"}</dd>
      {takeover !== undefined && (
        <>
          <dt className="text-muted-foreground">Page</dt>
          <dd className="min-w-0 break-words">{page ? page.title : `Page ${place?.page}`}</dd>
          {page && (
            <>
              <dt className="text-muted-foreground">Made by</dt>
              <dd>{page.createdBy ?? "Unknown"}</dd>
              <dt className="text-muted-foreground">Last edited</dt>
              <dd>{lastEdited(page)}</dd>
            </>
          )}
        </>
      )}
      <dt className="text-muted-foreground">Page title</dt>
      <dd className="min-w-0 break-words">{target.title}</dd>
      <dt className="text-muted-foreground">Version</dt>
      <dd>{target.version}</dd>
    </dl>
  );
}

/** Who last edited a page someone made by hand, and on which day: "Priya Shah, on 2 Nov 2026". */
function lastEdited(page: NonNullable<TakeoverView["page"]>): string {
  const who = page.editedBy ?? "Someone";
  return page.editedAt ? `${who}, on ${momentDayWords(page.editedAt)}` : who;
}

/**
 * The Confluence row of an artefact's facts (AFK-14487): before a publish,
 * where it goes, or that no place is set; after one, the version, when, by
 * whom, where, and *Open in Confluence*; and a publish under way.
 */
export function ConfluenceFact({ docId }: { docId: string }) {
  const { data, failure } = useDetail<ArtefactPublishView>(publishOf(docId), { pollMs: null });
  if (data === null) return <Loading inline className="text-xs" failure={failure} name="Publishing to Confluence" />;
  const pub = data.published;
  const doing = data.publishing ? " Publishing a newer version…" : "";
  if (!pub) return <>{notYetWords(data)}{doing}</>;
  return (
    <>
      Version {pub.version}, published on {momentDayWords(pub.at)}
      {pub.by ? ` by ${pub.by}` : ""}, {placeLine(pub.place, pub.parentTitle)}.{doing}{" "}
      <OpenInConfluence url={pub.url} />
    </>
  );
}

/** A link to the page in Confluence, drawn as afk's other links to an outside page: underlined, with the new-tab glyph, 44pt tall below `lg` (AFK-14973). */
function OpenInConfluence({ url }: { url: string }) {
  return (
    <a href={url} target="_blank" rel="noreferrer" className="-my-2.5 inline-flex min-h-11 w-fit items-center gap-1 text-primary underline underline-offset-2 lg:my-0 lg:min-h-0">
      Open in Confluence<ExternalLink className="size-3" aria-hidden />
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

/**
 * The *Merge* row of an artefact's facts (AFK-14937): whose Merge first and
 * when, until afk writes the page, with *Show the page*, which opens the page
 * as afk read it set beside the newest version, as *Show the edit* opens an
 * edit made in Confluence.
 */
export function PageReadFact({ docId, read }: { docId: string; read: NonNullable<ArtefactPublishView["pageRead"]> }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      The page in Confluence was read for merging{read.by ? ` by ${read.by}` : ""} on {momentDayWords(read.at)}.{" "}
      <Button variant="link" size="xs" className="px-0 align-baseline lg:h-auto" onClick={() => setOpen(true)}>
        Show the page
      </Button>
      {open && <PageReadDialog docId={docId} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Where the read of a Merge first's page lands with none: afk has since written the page, or holds no version to set it beside. */
const PAGE_GONE = "No page read for merging waits on this artefact now.";

/**
 * *Show the page*: the page a Merge first read, set beside the newest
 * version, drawn as History draws one. Its title stays from first draw, and
 * the version reads in the description once the read lands (AFK-14973).
 */
function PageReadDialog({ docId, onClose }: { docId: string; onClose: () => void }) {
  const { data, failure } = useDetail<ArtefactPublishView>(`${publishOf(docId)}?merge=1`, { pollMs: null });
  const shown = data?.pageReadDiff ?? null;
  const beside = shown ? `version ${shown.version}` : "the newest version";
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>The page in Confluence</DialogTitle>
          <DialogDescription className="text-xs">The page as afk read it for merging, set beside {beside}: the client&rsquo;s words, which the session writing the artefact reads only as data.</DialogDescription>
        </DialogHeader>
        <EditDiff shown={shown} failure={failure} absent={data !== null && !shown ? PAGE_GONE : null} what="The page in Confluence" />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
