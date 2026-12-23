"use client";

import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import Link from "next/link";
import { format } from "date-fns/format";
import { ChevronsUpDown, Eye, Printer } from "lucide-react";
import type { DiffLine, DiffPart, DocHistoryPage, DocHistoryRow, DocVersionView, DocWithWriter } from "@/lib/domain/documents";
import { ROLE_LABEL } from "@/lib/domain/jobs";
import { useDetail, useUrlState } from "@/lib/client-data";
import { momentWords } from "@/lib/moment-words";
import { InPlaceBack, useHrefWithout } from "./BackControl";
import DocByline from "./DocByline";
import { FilerMark, filerRef } from "./FilerMark";
import { PersonAvatar } from "./PersonAvatar";
import Loading from "./Loading";
import Markdown from "./Markdown";
import { useSplitter } from "./Splitter";
import { Button } from "./ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";

/**
 * A document's History on screen (AFK-1974, [the design](design:d4054173-a132-4ce6-9e0f-85bf8b2b13fa@4)):
 * Document and History tabs under the byline, wherever a document opens.
 * History lists the versions AFK-1969 keeps, newest first, 20 at a time;
 * the version picked shows its diff against the one before, or any earlier
 * one, and Read this version opens the Document tab as the document stood
 * then, under a muted *As of version n* line.
 *
 * The URL holds where the reader is, so a reload or a shared link lands
 * there: `?history=all` is the History tab, `?history=<n>` version n in it,
 * `?vs=<m>` the version it is compared with, and `?as=<n>` the Document tab
 * at version n. On a phone the History tab and a version are pages of their
 * own, each a push Back undoes, and `useDocBack` gives the page's back row.
 *
 * At desk the versions sit beside the version picked, split by the shared
 * divider (AFK-8092). Where the pane a document opens in is narrower than
 * the list at its smallest beside the version picked at its floor, History
 * shows one at a time there too, by a container query on its own width, so
 * the docs tree's width and a hidden sidebar count, not the window's.
 */

/** The query keys a document's view keeps, cleared when another document opens. */
export const DOC_VIEW_KEYS = ["history", "vs", "as"] as const;

/** Where the reader is in a document: its tab, the version picked and the one it is compared with, and the version being read. */
export function useDocView() {
  const [history, setHistory] = useUrlState("history", null);
  const [vs, setVs] = useUrlState("vs", null);
  const [as, setAs] = useUrlState("as", null);
  const num = (s: string | null) => (s !== null && /^\d+$/.test(s) ? Number(s) : null);
  return {
    /** The History tab is open. */
    onHistory: history !== null,
    /** The version picked on it, where one is; on a phone, the version's own page. */
    picked: num(history),
    vs: num(vs),
    as: num(as),
    setHistory,
    setVs,
    setAs,
  };
}

/** The document as it stood after another document's view: nothing of it kept. */
export function clearDocView() {
  const params = new URLSearchParams(window.location.search);
  let changed = false;
  for (const k of DOC_VIEW_KEYS) if (params.has(k)) (params.delete(k), (changed = true));
  if (!changed) return;
  const query = params.toString();
  window.history.replaceState(null, "", query ? `${window.location.pathname}?${query}` : window.location.pathname);
}

/**
 * The back row's way out of a document's History on a phone, where History
 * and a version are pages of their own: from a version to History, and from
 * History to the document, named. Null on the Document tab, where the
 * caller's own back stands.
 */
export function useDocBack(title: string | null): { label: string; href: string; onUp: () => void } | null {
  const { onHistory, picked } = useDocView();
  const toHistory = useHrefWithout("vs", "history");
  const toDoc = useHrefWithout("history", "vs");
  if (!onHistory) return null;
  const historyHref = `${toHistory}${toHistory.includes("?") ? "&" : "?"}history=all`;
  const go = (href: string) => () => window.history.pushState(null, "", href);
  if (picked !== null) return { label: "History", href: historyHref, onUp: go(historyHref) };
  return { label: title ?? "Document", href: toDoc, onUp: go(toDoc) };
}

const KIND_WORD: Record<string, string> = {
  create: "Created",
  edit: "Edited",
  move: "Moved",
  accept: "Accepted",
  unaccept: "Acceptance withdrawn",
  delete: "Deleted",
  found: "Found",
  // A Security standard change afk's judge found only narrows, and a person's Undo of one (AFK-7227).
  notice: "Written as a notice",
  undo: "Undone",
};

/** A write's kind in words; one afk doesn't know yet reads as it comes. */
export function kindWord(kind: string): string {
  return KIND_WORD[kind] ?? kind.charAt(0).toUpperCase() + kind.slice(1);
}

const short = (at: string) => format(new Date(at), "d MMM, HH:mm");
const full = (at: string) => format(new Date(at), "d MMM yyyy, HH:mm:ss");

/**
 * Print or save as PDF (AFK-13840, [the design](design:5ae22dbb-fee8-4505-b7f2-eb48c57f9493@4)):
 * the browser's print, at the end of the byline's row on the Document tab
 * and on a version being read. Below `lg` it is an icon with that name.
 */
function PrintPress() {
  return (
    <Button variant="outline" className="shrink-0 max-lg:size-11 max-lg:px-0 print:hidden" aria-label="Print or save as PDF" title="Print or save as PDF" onClick={() => window.print()}>
      <Printer aria-hidden data-icon="inline-start" />
      <span className="max-lg:hidden">Print or save as PDF</span>
    </Button>
  );
}

/**
 * The byline on paper, under the head in place of the screen's (AFK-13840):
 * the version printed and the day it was written, ruled off from the body.
 */
function PrintByline({ doc, version, at }: { doc: DocWithWriter; version: number | null; at: string }) {
  return (
    <p className="mb-4 hidden border-b border-border pb-3 text-xs text-muted-foreground print:block">
      <DocByline doc={doc} printed={{ version, at }} />
    </p>
  );
}

/**
 * A document's page from its head down: the head (title, description) and
 * the byline it is handed, Print or save as PDF at the end of the byline's
 * row with any presses after it, the facts it is handed (an artefact's,
 * AFK-14485, AFK-14486), the tabs, and
 * whichever tab is open. On a phone the History tab is a
 * page of its own, so the head and the tabs give way to it.
 *
 * Printed, only this survives (`data-print-doc`, the print media in
 * `globals.css`): the head, the byline on paper and the document, with the
 * tabs and the press left out.
 */
export function DocTabs({
  doc,
  head,
  byline,
  presses,
  facts,
  onNavigateDoc,
}: {
  doc: DocWithWriter;
  head: ReactNode;
  byline?: ReactNode;
  /** Presses after Print or save as PDF, such as an artefact's Send for review… (AFK-14486). */
  presses?: ReactNode;
  /** What sits between the byline's row and the tabs, such as an artefact's facts (AFK-14486). */
  facts?: ReactNode;
  onNavigateDoc?: (id: string) => void;
}) {
  const view = useDocView();
  const id = encodeURIComponent(doc.id);
  const { data: first, failure: firstFailure } = useDetail<DocHistoryPage>(`/api/docs/history?id=${id}`);
  // A phone's tab push is a page Back undoes; at desk the tab is a selection.
  const switchTab = (tab: string) => {
    const desk = window.matchMedia("(min-width: 64rem)").matches;
    if (tab === "history") {
      view.setAs(null);
      view.setHistory("all", desk ? "replace" : "push");
    } else {
      view.setVs(null);
      view.setHistory(null);
    }
  };
  return (
    <div data-print-doc>
      <div className={view.onHistory ? "max-lg:hidden" : ""}>
      {head}
      {/* The screen's byline stays off paper, where PrintByline names the version and day. */}
      {/* The presses move under the byline, and onto further lines, only where they can't fit beside it (AFK-14985). */}
      <div className="mt-1 mb-4 flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1 basis-32 print:hidden">{byline}</div>
        {!view.onHistory && (
          <div className="ml-auto flex flex-wrap justify-end gap-3 print:hidden">
            <PrintPress />
            {presses}
          </div>
        )}
      </div>
      {facts}
      <Tabs value={view.onHistory ? "history" : "document"} onValueChange={(v) => switchTab(v as string)} className="mb-4 border-b border-border print:hidden">
        <TabsList variant="line" aria-label="Document or its history">
          <TabsTrigger value="document" className="text-sm max-lg:min-h-11">
            Document
          </TabsTrigger>
          <TabsTrigger value="history" className="gap-1.5 text-sm max-lg:min-h-11">
            History
            {first && first.count > 0 && <span className="text-2xs text-muted-foreground tabular-nums">{first.count}</span>}
          </TabsTrigger>
        </TabsList>
      </Tabs>
      </div>
      {view.onHistory ? (
        <HistoryTab doc={doc} first={first} firstFailure={firstFailure} />
      ) : view.as !== null ? (
        <VersionRead doc={doc} version={view.as} onLatest={() => view.setAs(null)} />
      ) : (
        <LatestRead doc={doc} first={first} onNavigateDoc={onNavigateDoc} />
      )}
    </div>
  );
}

/**
 * The Document tab at the newest version, under the byline on paper: that
 * version and the day it was written, or the document's own day before its
 * first write since versions, or while History's first page is on its way.
 */
function LatestRead({ doc, first, onNavigateDoc }: { doc: DocWithWriter; first: DocHistoryPage | null; onNavigateDoc?: (id: string) => void }) {
  const newest = first?.versions?.[0];
  return (
    <>
      <PrintByline doc={doc} version={newest?.version ?? null} at={newest?.at ?? doc.updatedAt} />
      <Markdown onNavigateDoc={onNavigateDoc}>{doc.content}</Markdown>
    </>
  );
}

/** Read this version: the Document tab as the document stood then, under a muted line saying so. */
function VersionRead({ doc, version, onLatest }: { doc: DocWithWriter; version: number; onLatest: () => void }) {
  const { data, missing, failure } = useDetail<DocVersionView>(`/api/docs/version?id=${encodeURIComponent(doc.id)}&version=${version}&read`, { pollMs: null });
  if (missing || data?.hidden) return <p className="text-sm text-muted-foreground">There is no version {version} you can read.</p>;
  if (!data || data.version.version !== version) return <Loading failure={failure} />;
  return (
    <>
      <PrintByline doc={doc} version={version} at={data.version.at} />
      <p className="mb-4 flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground print:hidden">
        <span>
          As of version {version} · {momentWords(data.version.at)}
        </span>
        <Button variant="link" size="xs" className="px-0 lg:h-auto" onClick={onLatest}>
          Show the latest
        </Button>
      </p>
      <Markdown>{data.content ?? ""}</Markdown>
    </>
  );
}

/** The narrowest the version picked goes beside the list, so a diff keeps a readable line. */
const VERSION_FLOOR = 320;

/**
 * The seam between the versions and the version picked. Its far side's
 * floor counts the 1px the divider's hairline takes, so the version picked
 * itself never goes below `VERSION_FLOOR`.
 */
const SPLITTER = {
  axis: "x",
  side: "start",
  min: 200,
  max: 400,
  initial: 272,
  storageKey: "afk.docHistoryListWidth",
  otherMin: VERSION_FLOOR + 1,
  label: "Resize the version list",
} as const;

/**
 * History's own width below which it shows one at a time at desk: the list
 * at its smallest, the divider, and the version picked at its floor. The
 * container queries below spell it `521px`, and the list's cap
 * `calc(100%-321px)`, since Tailwind reads classes as written.
 */
export const HISTORY_SPLIT = SPLITTER.min + SPLITTER.otherMin;

/** Below `lg`, or in a pane too narrow to hold both: History shows one at a time. */
function oneAtATime(box: HTMLElement | null): boolean {
  if (!window.matchMedia("(min-width: 64rem)").matches) return true;
  return box !== null && box.getBoundingClientRect().width < HISTORY_SPLIT;
}

/** Whether History shows one at a time, kept as the pane and the window change size. */
function useOneAtATime(box: HTMLElement | null): boolean {
  const [alone, setAlone] = useState(false);
  useEffect(() => {
    if (!box) return;
    const read = () => setAlone(oneAtATime(box));
    read();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(read);
    watch.observe(box);
    return () => watch.disconnect();
  }, [box]);
  return alone;
}

/**
 * History: the list, and the version picked beside it; on a phone, or in a
 * pane too narrow for both, one or the other.
 */
function HistoryTab({ doc, first, firstFailure }: { doc: DocWithWriter; first: DocHistoryPage | null; firstFailure: string | null }) {
  const view = useDocView();
  // History's own box, held as state so the watch starts once the list first renders.
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const alone = useOneAtATime(box);
  const { size: listWidth, panelRef, separator } = useSplitter(SPLITTER);
  const docBack = useDocBack(doc.title);
  // The earlier pages Show earlier has read, and the one it is reading.
  const [earlier, setEarlier] = useState<DocHistoryPage[]>([]);
  const [wanted, setWanted] = useState<number | null>(null);
  // Another document starts its list again.
  useEffect(() => {
    setEarlier([]);
    setWanted(null);
  }, [doc.id]);
  if (!first) return <Loading failure={firstFailure} />;
  if (first.count === 0) {
    return <p className="text-sm text-muted-foreground">No versions yet. The next write adds the first one.</p>;
  }
  const loaded = [first, ...earlier].flatMap((p) => p.versions);
  const newest = first.versions[0]?.version ?? null;
  const picked = view.picked ?? newest;
  // The list shown alone marks no row open, since nothing shows beside it.
  const listAlone = alone && view.picked === null;
  const next = earlier.length > 0 ? earlier[earlier.length - 1].next : first.next;
  // One at a time, a version is a view of its own Back undoes; beside the list it is only a selection.
  const pick = (n: number) => {
    view.setVs(null);
    view.setHistory(String(n), oneAtATime(box) ? "push" : "replace");
  };
  // Below `lg` both rules hide one side; from `lg` the container query does, on History's own width.
  const listHidden = view.picked !== null ? "max-lg:hidden lg:@max-[521px]/history:hidden" : "";
  const versionHidden = view.picked === null ? "max-lg:hidden lg:@max-[521px]/history:hidden" : "";
  return (
    <div ref={setBox} className="@container/history">
      <div className="lg:@min-[521px]/history:flex">
        <section
          ref={panelRef}
          aria-label="Versions"
          style={{ "--history-list-w": `${listWidth}px` } as CSSProperties}
          className={`lg:@min-[521px]/history:w-[var(--history-list-w)] lg:@min-[521px]/history:max-w-[calc(100%-321px)] lg:@min-[521px]/history:flex-none lg:@min-[521px]/history:pr-2 ${listHidden}`}
        >
          <h2 className="mb-3 flex items-baseline gap-2 lg:hidden">
            <span className="text-xl font-semibold">History</span>
            <span className="text-sm text-muted-foreground">
              {first.count} version{first.count === 1 ? "" : "s"}
            </span>
          </h2>
          <ul className="flex flex-col max-lg:divide-y max-lg:divide-border max-lg:overflow-hidden max-lg:rounded-lg max-lg:border max-lg:border-border">
            {loaded.map((row) => (
              <li key={row.version}>
                <VersionRow row={row} doc={doc} on={!listAlone && row.version === picked} onPick={() => pick(row.version)} />
              </li>
            ))}
          </ul>
          {wanted !== null ? (
            <EarlierPage
              docId={doc.id}
              before={wanted}
              onRows={(page) => {
                setEarlier((ps) => [...ps, page]);
                setWanted(null);
              }}
            />
          ) : (
            next !== null &&
            next > 1 && (
              <Button variant="ghost" size="sm" className="mt-1 self-start text-muted-foreground max-lg:min-h-11" onClick={() => setWanted(next)}>
                Show {next - 1} earlier
              </Button>
            )
          )}
        </section>
        <div className="contents lg:@max-[521px]/history:hidden">{separator}</div>
        {picked !== null && (
          <section
            aria-label={`Version ${picked}`}
            className={`min-w-0 lg:@min-[521px]/history:flex-1 lg:@min-[521px]/history:pl-6 ${versionHidden}`}
          >
            {/* A version shown alone at desk names the list it sits in, as the page's back row does on a phone. */}
            {docBack && view.picked !== null && (
              <div data-back-row className="mb-2 hidden lg:@max-[521px]/history:flex">
                <InPlaceBack label={docBack.label} href={docBack.href} onUp={docBack.onUp} className="min-w-0" />
              </div>
            )}
            <VersionPane doc={doc} version={picked} vs={view.vs} earlier={loaded.filter((r) => r.version < picked)} />
          </section>
        )}
      </div>
    </div>
  );
}

/** A page of earlier versions, read once Show earlier asks for it, its rows handed up to the list. */
function EarlierPage({ docId, before, onRows }: { docId: string; before: number; onRows: (page: DocHistoryPage) => void }) {
  const { data, failure } = useDetail<DocHistoryPage>(`/api/docs/history?id=${encodeURIComponent(docId)}&before=${before}`, { pollMs: null });
  useEffect(() => {
    if (data) onRows(data);
    // onRows is a fresh closure each render; the page is handed up once per answer.
  }, [data]);
  return data ? null : <Loading className="py-2" failure={failure} />;
}

/** Who wrote a version, by their session's mark, ref and title. */
function Writer({ row }: { row: DocHistoryRow }) {
  const w = row.writtenBy;
  if (!w) return null;
  if (w.hidden) return <span className="truncate">a session on a product you can&apos;t see</span>;
  return (
    <span className="inline-flex min-w-0 items-baseline gap-1">
      <span className="shrink-0 whitespace-nowrap">
        <FilerMark session={w} />
      </span>
      <span className="min-w-0 truncate">{w.title}</span>
    </span>
  );
}

/** Characters a version put in and took out. */
function Sizes({ row }: { row: DocHistoryRow }) {
  return (
    <>
      <span className="text-success tabular-nums">+{row.added}</span>
      <span className="text-destructive tabular-nums">−{row.removed}</span>
    </>
  );
}

/** The role session that drafted an accepted version, as "Drafted by the Ops manager AFK-1901". */
function Drafted({ row, doc }: { row: DocHistoryRow; doc: DocWithWriter }) {
  const w = row.writtenBy;
  if (!w || w.hidden) return null;
  const ref = filerRef(w);
  const role = doc.roleJob ? ROLE_LABEL[doc.roleJob] : null;
  return (
    <span className="min-w-0 truncate">
      Drafted by {role ? `the ${role}` : w.title}
      {ref && <span className="ml-1 font-mono text-[0.9em]">{ref}</span>}
    </span>
  );
}

/** One row of the list: the version, when, who, and what the write did. */
function VersionRow({ row, doc, on, onPick }: { row: DocHistoryRow; doc: DocWithWriter; on: boolean; onPick: () => void }) {
  const accepted = row.kind === "accept" && row.acceptedBy;
  return (
    <button
      type="button"
      onClick={onPick}
      aria-current={on ? "true" : undefined}
      className={`flex w-full min-w-0 flex-col gap-1 rounded-md px-2.5 py-2 text-left text-xs max-lg:rounded-none max-lg:px-4 max-lg:py-3 max-lg:text-sm hover:bg-muted/50 ${on ? "lg:bg-muted" : ""}`}
    >
      <span className="flex items-baseline justify-between gap-2">
        <span className="font-medium text-foreground">Version {row.version}</span>
        <time dateTime={row.at} className="shrink-0 font-mono text-2xs text-muted-foreground max-lg:text-xs">
          {short(row.at)}
        </time>
      </span>
      {accepted ? (
        <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
          <span className="rounded-sm bg-success-soft px-1.5 py-px text-2xs text-success">Accepted</span>
          <PersonAvatar name={row.acceptedBy!.name} id={row.acceptedBy!.id} size="xs" />
          <span className="truncate text-foreground">{row.acceptedBy!.name}</span>
        </span>
      ) : row.writtenBy ? (
        <span className="flex min-w-0 text-muted-foreground">
          <Writer row={row} />
        </span>
      ) : null}
      <span className="flex min-w-0 items-baseline gap-1.5 text-muted-foreground">
        {accepted ? <Drafted row={row} doc={doc} /> : <span>{kindWord(row.kind)}</span>}
        {/* The found text is where the history starts, so it put nothing in and took nothing out. */}
        {row.kind !== "found" && <Sizes row={row} />}
      </span>
    </button>
  );
}

/** The sentence under a version's number: what the write was, who did it, and when. */
function VersionLine({ row, doc }: { row: DocHistoryRow; doc: DocWithWriter }) {
  const at = full(row.at);
  if (row.kind === "found") return <>Found · {at} · the text this document held before versions were kept</>;
  const w = row.writtenBy;
  const href = w && !w.hidden ? w.href : null;
  const session = w ? (
    href ? (
      <Link href={href} className="decoration-dotted underline-offset-2 hover:text-foreground hover:underline">
        <Writer row={row} />
      </Link>
    ) : (
      <Writer row={row} />
    )
  ) : null;
  if (row.acceptedBy && (row.kind === "accept" || row.kind === "unaccept" || row.kind === "undo")) {
    const role = doc.roleJob ? ROLE_LABEL[doc.roleJob] : null;
    return (
      <>
        {kindWord(row.kind)} by {row.acceptedBy.name} · {at}
        {session && row.kind === "accept" && (
          <>
            {" "}
            · drafted by {role ? `the ${role}` : "a session"} in {session}
          </>
        )}
      </>
    );
  }
  return (
    <>
      {kindWord(row.kind)}
      {session && <> by {session}</>} · {at}
    </>
  );
}

/** The version picked: who wrote it, the picker, Read this version, and its diff. */
function VersionPane({ doc, version, vs, earlier }: { doc: DocWithWriter; version: number; vs: number | null; earlier: DocHistoryRow[] }) {
  const view = useDocView();
  const base = vs !== null && vs < version ? vs : version - 1;
  const { data, missing, failure } = useDetail<DocVersionView>(
    `/api/docs/version?id=${encodeURIComponent(doc.id)}&version=${version}${base !== version - 1 ? `&from=${base}` : ""}`,
    { pollMs: null },
  );
  const read = () => {
    view.setVs(null);
    view.setHistory(null);
    view.setAs(String(version), "push");
  };
  const readButton = (
    <Button variant="outline" size="sm" onClick={read} className="max-lg:min-h-11">
      <Eye aria-hidden />
      Read this version
    </Button>
  );
  if (missing || data?.hidden) return <p className="text-sm text-muted-foreground">There is no version {version} you can read.</p>;
  if (!data || data.version.version !== version) return <Loading failure={failure} />;
  // The versions loaded below this one, and the one compared with where a link named one further back.
  const choices = [...new Set([...earlier.filter((r) => r.version < version).map((r) => r.version), ...(base >= 1 ? [base] : [])])].sort((x, y) => y - x);
  return (
    <div className="flex flex-col gap-3">
      <div>
        <h2 className="text-sm font-semibold max-lg:text-xl">Version {version}</h2>
        <p className="mt-0.5 text-xs text-muted-foreground max-lg:text-sm">
          <VersionLine row={data.version} doc={doc} />
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {version > 1 && choices.length > 0 && (
          <Select
            items={Object.fromEntries(choices.map((n) => [String(n), `Compared with version ${n}`]))}
            value={String(base)}
            onValueChange={(v) => view.setVs(Number(v) === version - 1 ? null : String(v))}
          >
            <SelectTrigger size="sm" aria-label="Compare with an earlier version" className="max-lg:min-h-11">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {choices.map((n) => (
                <SelectItem key={n} value={String(n)}>
                  Compared with version {n}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        {version === 1 && <span className="text-xs text-muted-foreground">The first version, in full</span>}
        <span className="max-lg:hidden">{readButton}</span>
      </div>
      {(data.titleWas !== undefined || data.folderWas !== undefined) && (
        <ul className="text-xs text-muted-foreground">
          {data.titleWas !== undefined && <li>Titled “{data.titleWas}” before</li>}
          {data.folderWas !== undefined && <li>In {data.folderWas ? data.folderWas.replaceAll("/", " / ") : "the top level"} before</li>}
        </ul>
      )}
      <Diff parts={data.parts ?? []} />
      {data.cut && <p className="text-xs text-muted-foreground">The diff is cut here, after the first 60,000 characters. Read this version shows the whole text.</p>}
      <span className="flex flex-col lg:hidden">{readButton}</span>
    </div>
  );
}

/** A diff: hunks under their headings, folded stretches a press unfolds. */
export function Diff({ parts }: { parts: DiffPart[] }) {
  if (parts.length === 0) return <p className="text-sm text-muted-foreground">The text didn&apos;t change.</p>;
  return (
    <div className="overflow-hidden rounded-lg border border-border text-sm">
      {parts.map((part, i) =>
        part.kind === "fold" ? <Fold key={i} count={part.count} lines={part.lines} /> : <Hunk key={i} heading={part.heading} lines={part.lines} />,
      )}
    </div>
  );
}

function Hunk({ heading, lines }: { heading: string | null; lines: DiffLine[] }) {
  return (
    <div className="border-b border-border last:border-b-0">
      {heading && <div className="border-b border-border bg-muted/40 px-3 py-1.5 text-2xs text-muted-foreground max-lg:text-xs">{heading}</div>}
      {lines.map((l, i) => (
        <Line key={i} line={l} />
      ))}
    </div>
  );
}

const SIGN = { same: "", del: "−", add: "+" } as const;
const ROW = { same: "", del: "bg-destructive-soft", add: "bg-success-soft" } as const;
const MARK = { same: "", del: "bg-destructive/35", add: "bg-success/35" } as const;
const SAID = { same: "", del: "Removed: ", add: "Added: " } as const;

function Line({ line }: { line: DiffLine }) {
  const { kind, text, mark } = line;
  return (
    <div className={`grid grid-cols-[1.5rem_minmax(0,1fr)] py-1 pr-3 ${ROW[kind]}`}>
      <span aria-hidden className={`text-center ${kind === "del" ? "text-destructive" : kind === "add" ? "text-success" : ""}`}>
        {SIGN[kind]}
      </span>
      <span className="whitespace-pre-wrap break-words">
        {SAID[kind] && <span className="sr-only">{SAID[kind]}</span>}
        {mark ? (
          <>
            {text.slice(0, mark[0])}
            <mark className={`rounded-sm text-foreground ${MARK[kind]}`}>{text.slice(mark[0], mark[1])}</mark>
            {text.slice(mark[1])}
          </>
        ) : (
          text || " "
        )}
      </span>
    </div>
  );
}

function Fold({ count, lines }: { count: number; lines?: string[] }) {
  const [open, setOpen] = useState(false);
  const words = `${count} unchanged line${count === 1 ? "" : "s"}`;
  // Too long to send: counted, and read whole through Read this version.
  if (!lines) {
    return (
      <div className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-2xs text-muted-foreground last:border-b-0 max-lg:text-xs">
        <ChevronsUpDown aria-hidden className="size-3.5 opacity-50" />
        {words}
      </div>
    );
  }
  if (open) {
    return (
      <div className="border-b border-border last:border-b-0">
        {lines.map((text, i) => (
          <Line key={i} line={{ kind: "same", text }} />
        ))}
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={() => setOpen(true)}
      className="flex w-full items-center gap-2 border-b border-border px-3 py-1.5 text-left text-2xs text-muted-foreground last:border-b-0 hover:bg-muted/50 max-lg:min-h-11 max-lg:text-xs"
    >
      <ChevronsUpDown aria-hidden className="size-3.5" />
      {words}
    </button>
  );
}
