"use client";

import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Check, ChevronRight, CircleDashed, CircleX, Info, LoaderCircle, Package, RotateCcw, Tag } from "lucide-react";
import PageHeader from "./PageHeader";
import Loading, { ReadFailed } from "./Loading";
import ReadingWords, { useReadAgainAt } from "./ReadingWords";
import FilterChip from "./FilterChip";
import RefChip from "./RefChip";
import { inboxHref } from "./InboxProvider";
import { GateOverride } from "./PlaceControls";
import MoveSheet, { type OpenMove } from "./MoveSheet";
import GateMark, { gateTone } from "./GateMark";
import { Button } from "@/components/ui/button";
import { useDetail } from "@/lib/client-data";
import { aheadWords, localMoments, sinceWords } from "@/lib/moment-words";
import { refreshingWords } from "@/lib/release-progress";
import { sameCommit, short, waitsWords } from "@/lib/versions";
import {
  isReading,
  isUnread,
  isWaiting,
  SAYS_READING,
  showsUnder,
  VERSIONS_PAGE,
  type AlsoTaken,
  type HoldingItem,
  type NextHold,
  type NextRelease,
  type OpenedRelease,
  type PlaceRung,
  type ReleaseGate,
  type ReleaseMove,
  type ReleasesPayload,
  type ReleasesWaiting,
  type ReleaseTodo,
  type ReleaseTodos,
  type VersionGroup,
  type VersionRow,
  type VersionRung,
  type VersionRungName,
  type VersionRungState,
  type VersionsPayload,
  type VersionsShow,
} from "@/lib/domain/releases";

/* ---------------------------------------------------------------------------
 * Releases at product scope (AFK-5513; each release opened in place since
 * AFK-12340, drawn as AFK-11921's design ef4ec0e8, version 7). Releases
 * answers "what happened to this release?": each release a row with the
 * todos it carries and, for each rung the product has a place on, when that
 * place took it, or why it refused, rolled back or waits. The chips narrow
 * it. Under All, each group leads with its next release: what has landed
 * since its newest release, and in the train's group its newest build and
 * what keeps staging from taking it.
 *
 * A row opens in place, as Plan's epics fold: its todos, 8 then Show all
 * (5 on a phone), what a place takes with it, and, where a place waits to
 * take it, the gates for that place with Override and the move sheet. With
 * no `?v=` only each group's newest release still moving opens; a `?v=`
 * link opens the release the read resolves its commit to, and from then on
 * the address names the release last opened.
 *
 * Each group lists its newest releases under the chip, a page more with
 * each Show older releases (AFK-9410), and the chips count and narrow the
 * whole window, read by the route. On a phone each release is a card with
 * its places as a strip. Read from `versions-read.ts` through
 * `/api/products/<id>/releases?versions=1` (with `todos=<key>` for a
 * release's todos), the gates from the same route's places read. It writes
 * only through Override.
 * ------------------------------------------------------------------------- */

type Chip = VersionsShow;

const CHIPS: { key: Chip; label: string }[] = [
  { key: "all", label: "All" },
  { key: "moving", label: "Moving" },
  { key: "refused", label: "Refused or rolled back" },
  { key: "released", label: "Released" },
];

const PLACE_RUNGS: PlaceRung[] = ["staging", "production", "released"];

const RUNG_HEAD: Record<VersionRungName, string> = { built: "Built", staging: "Staging", production: "Production", released: "Released" };

/** A rung in a sentence: "production also takes". */
const RUNG_WORD: Record<PlaceRung, string> = { staging: "staging", production: "production", released: "the release channel" };

/** The words a screen reader hears after a place's cell, since no column head is read inside a button. */
const RUNG_AFTER: Record<PlaceRung, string> = { staging: "on staging,", production: "in production,", released: "on the release channel," };

/** How many of a release's todos show before Show all: at the desk, and on a phone. */
const TODOS_DESK = 8;
const TODOS_PHONE = 5;

/** A version as the page names it: its repo and short hash. */
export const versionName = (v: Pick<VersionRow, "repo" | "sha">) => `${v.repo} ${short(v.sha)}`;

/** Whether a version runs on a rung now: what reads green. */
const runsSomewhere = (v: VersionRow) => (["staging", "production", "released"] as const).some((r) => v.rungs[r].state === "done" && !v.rungs[r].until);

/** The colour of a version's line. */
export function toneClass(v: VersionRow): string {
  if (v.tone === "moving") return "text-primary";
  if (v.tone === "refused") return "text-destructive";
  if (v.tone === "rolled-back") return "text-warning";
  if (v.tone === "released" || runsSomewhere(v)) return "text-success";
  return "text-muted-foreground";
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The element a release's row is, for a link to scroll to. */
const rowId = (key: string) => `release-${key.replace(/[^A-Za-z0-9_-]/g, "-")}`;

/** What the page holds open: the release a link opened, else each group's newest release still moving (Laurence, 30 Nov 2026). */
function defaultsOf(data: VersionsPayload | null, linkedKey: string | null): Set<string> {
  if (linkedKey) return new Set([linkedKey]);
  const moving = (data?.groups ?? []).map((g) => g.versions.find((v) => v.tone === "moving")?.key);
  return new Set(moving.filter((k): k is string => !!k));
}

const BUILD_MOVES = new Set(["building", "failed", "interrupted"]);

/** Whether a group's next release earns its row: a todo landed since its newest release, a count that can't be read, or a train build building or failed. */
const showsNext = (n: NextRelease | null | undefined): n is NextRelease => !!n && (n.carries !== 0 || BUILD_MOVES.has(n.build?.state ?? ""));

/** The list's answer where it is one, not a word that it is still being read. */
const listOf = (answer: VersionsPayload | ReleasesWaiting | null) => (answer && !isWaiting(answer) ? answer : null);

/** The release a link's commit names in the list: the one the read resolved it to, else the row that is that commit. */
function linkedKeyOf(data: VersionsPayload | null, linked: string | null): string | null {
  if (!data || !linked) return null;
  return data.opened?.key ?? data.groups.flatMap((g) => g.versions).find((v) => sameCommit(v.sha, linked))?.key ?? null;
}

/** The list's read: the chip, how many pages, and the commit a link named. */
function versionsUrl(productId: string, chip: Chip, shown: number, linked: string | null): string {
  const show = chip !== "all" ? `&show=${chip}` : "";
  const pages = shown > VERSIONS_PAGE ? `&shown=${shown}` : "";
  const v = linked ? `&v=${encodeURIComponent(linked)}` : "";
  return `/api/products/${encodeURIComponent(productId)}/releases?versions=1&${SAYS_READING}${show}${pages}${v}`;
}

/**
 * The commit a link opened the page at (`?v=`), read once: from then on the
 * address follows the rows, and the list's read doesn't. A commit the list
 * can't place is dropped from the address once the list loads, and kept as
 * `unplaced` for the line above the list.
 */
function useLink(missing: () => boolean) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [linked, setLinked] = useState<string | null>(() => params.get("v")?.trim().toLowerCase() || null);
  const [unplaced, setUnplaced] = useState<string | null>(null);
  const drop = () => {
    setUnplaced(linked);
    setLinked(null);
    router.replace(pathname, { scroll: false });
  };
  // Put a release's commit in the address as it opens, and drop it as the release it names closes, with no step in the history.
  const follow = (sha: string | null, opening: boolean) => {
    if (opening && sha) return router.replace(`${pathname}?v=${sha}`, { scroll: false });
    if (!opening && sameCommit(params.get("v"), sha)) router.replace(pathname, { scroll: false });
  };
  // Read once the render that read the list has set what `missing` reads.
  useEffect(() => {
    if (linked && missing()) drop();
  });
  return { linked, unplaced, follow };
}

/** The rows open: the page's defaults until a person presses one, then theirs. */
function useOpenRows(defaults: Set<string>, follow: (sha: string | null, opening: boolean) => void) {
  const [touched, setTouched] = useState<Set<string> | null>(null);
  const open = touched ?? defaults;
  const toggle = (key: string, sha: string | null) => {
    const next = new Set(open);
    const opening = !next.has(key);
    if (opening) next.add(key);
    else next.delete(key);
    follow(sha, opening);
    setTouched(next);
  };
  return { open, toggle };
}

/** Scroll a link's release into view once it is drawn. */
function useScrollTo(key: string | null) {
  const scrolled = useRef(false);
  useEffect(() => {
    if (!key || scrolled.current) return;
    scrolled.current = true;
    document.getElementById(rowId(key))?.scrollIntoView?.({ block: "start" });
  }, [key]);
}

/** Each chip's count in the whole window, as the route counts it; a list it didn't cut counts what it holds. */
const countOf = (data: VersionsPayload, c: Chip) => data.groups.reduce((n, g) => n + (g.counts?.[c] ?? g.versions.filter((v) => showsUnder(c, v)).length), 0);

/** The header's line: the product, how many releases, and the list's refreshing word, so no row moves while a reading refreshes. */
function headerWords(data: VersionsPayload | null, answer: VersionsPayload | ReleasesWaiting | null): string | null {
  if (!data) return answer?.productName ?? null;
  const total = countOf(data, "all");
  const refreshing = data.refreshing ? ` · ${refreshingWords(data.refreshing)}` : "";
  return `${data.productName} · ${total.toLocaleString("en-GB")} ${total === 1 ? "release" : "releases"}${refreshing}`;
}

export default function ReleasesView({ productId }: { productId: string }) {
  const [chip, setChip] = useState<Chip>("all");
  // How many releases of each group the list asks for: a page more each Show older (AFK-9410).
  const [shown, setShown] = useState(VERSIONS_PAGE);
  const lost = useRef(false);
  const link = useLink(() => lost.current);
  const read = useDetail<VersionsPayload | ReleasesWaiting>(versionsUrl(productId, chip, shown, link.linked));
  const data = listOf(read.data);
  useReadAgainAt(retryOf(read.data), read.refresh);
  const linkedKey = linkedKeyOf(data, link.linked);
  lost.current = read.missing || (!!data && !linkedKey);
  const rows = useOpenRows(defaultsOf(data, linkedKey), link.follow);
  useScrollTo(linkedKey);
  const pick = (c: Chip) => {
    setChip(c);
    setShown(VERSIONS_PAGE);
  };
  const words = headerWords(data, read.data);
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader title="Releases" meta={words && <span className="hidden truncate text-xs text-muted-foreground md:inline">{words}</span>} />
      <div className="@container min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <Waiting answer={read.data} failure={read.failure}>
          {data && (
            <>
              <p className="mb-3 text-sm text-muted-foreground md:hidden">{words}</p>
              <Placed productId={productId} data={data} chip={chip} onPick={pick} shown={shown} onShown={setShown} read={read} open={rows.open} onToggle={rows.toggle}>
                <LinkLine unplaced={link.unplaced} linked={linkedKey ? link.linked : null} open={rows.open} data={data} />
              </Placed>
            </>
          )}
        </Waiting>
      </div>
    </div>
  );
}

/** The list while it is still being read, couldn't be read, or hasn't answered; the list itself once it has. */
function Waiting({ answer, failure, children }: { answer: VersionsPayload | ReleasesWaiting | null; failure: string | null; children: ReactNode }) {
  if (answer && isReading(answer)) return <ReadingWords>{answer.productName}&apos;s releases are still being read. They show here once they&apos;re in.</ReadingWords>;
  if (answer && isUnread(answer)) {
    return (
      <ReadingWords>
        {answer.productName}&apos;s releases couldn&apos;t be read. afk reads them again at {aheadWords(answer.retryAt)}, and they show here once they&apos;re in.
      </ReadingWords>
    );
  }
  if (!answer) return <Loading failure={failure} name="Releases" />;
  return <>{children}</>;
}

/** A product whose places took releases: the chips, the line a link puts above the list, and each group's releases. */
function Placed({
  productId,
  data,
  chip,
  onPick,
  shown,
  onShown,
  read,
  open,
  onToggle,
  children,
}: {
  productId: string;
  data: VersionsPayload;
  chip: Chip;
  onPick: (c: Chip) => void;
  shown: number;
  onShown: (n: number) => void;
  read: { failure: string | null; refresh: () => Promise<void> };
  open: Set<string>;
  onToggle: (key: string, sha: string | null) => void;
  children: ReactNode;
}) {
  const older = useOlder(data, shown, onShown, read.refresh);
  if (!data.placed) return <p className="text-sm text-muted-foreground">None of {data.productName}&apos;s delivery targets declares a place, so it has no releases to follow. Deployments shows what runs where.</p>;
  if (countOf(data, "all") === 0 && !data.groups.some((g) => showsNext(g.next))) return <p className="text-sm text-muted-foreground">No release has gone to {data.productName}&apos;s places in the last 14 days.</p>;
  // A rung shows, as a column and as the Released chip, only where the product has a place on it.
  const rungs = PLACE_RUNGS.filter((r) => data.groups.some((g) => g.versions.some((v) => v.rungs[r].state !== "absent")));
  const chips = CHIPS.filter((c) => c.key !== "released" || rungs.includes("released"));
  return (
    <>
      <div className="mb-3 flex flex-wrap gap-1.5" role="group" aria-label="Show">
        {chips.map((c) => (
          <FilterChip key={c.key} label={c.label} n={countOf(data, c.key)} on={chip === c.key} onClick={() => onPick(c.key)} />
        ))}
      </div>
      {children}
      <div className="flex flex-col gap-4">
        {data.groups.map((g) => (
          <GroupSection key={g.name} productId={productId} data={data} group={g} chip={chip} rungs={rungs} open={open} onToggle={onToggle}>
            {(g.more ?? 0) > 0 && <Older group={g} asked={older.asked} failure={older.retrying ? null : read.failure} onOlder={older.press} />}
          </GroupSection>
        ))}
      </div>
    </>
  );
}

/** Show older releases: a page more, or, where the page asked for failed, that page asked for again (AFK-9410). */
function useOlder(data: VersionsPayload, shown: number, onShown: (n: number) => void, readAgain: () => Promise<void>) {
  // Show older pressed again after its read failed: the read under way, until it settles.
  const [retrying, setRetrying] = useState(false);
  const asked = (data.shown ?? shown) < shown && data.groups.some((g) => (g.more ?? 0) > 0);
  const press = () => {
    if (!asked) return onShown(shown + VERSIONS_PAGE);
    setRetrying(true);
    void readAgain().finally(() => setRetrying(false));
  };
  return { asked, retrying, press };
}

/** One group's releases under the chip, its next release leading under All. */
function GroupSection({
  productId,
  data,
  group,
  chip,
  rungs,
  open,
  onToggle,
  children,
}: {
  productId: string;
  data: VersionsPayload;
  group: VersionGroup;
  chip: Chip;
  rungs: PlaceRung[];
  open: Set<string>;
  onToggle: (key: string, sha: string | null) => void;
  children: ReactNode;
}) {
  // The rows under the chip: an answer to the chip before stays on screen until the new one is in.
  const rows = group.versions.filter((v) => showsUnder(chip, v));
  const next = chip === "all" && showsNext(group.next) ? group.next : null;
  const many = data.groups.length > 1;
  const opened = data.opened?.group === group.name ? data.opened : null;
  const label = CHIPS.find((c) => c.key === chip)!.label.toLowerCase();
  return (
    <section aria-label={many ? `Releases of ${group.name}` : "Releases"}>
      {many && <h2 className="mb-1.5 text-2xs font-medium tracking-wide text-muted-foreground uppercase">{group.name}</h2>}
      {rows.length === 0 && !next ? (
        <p className="text-sm text-muted-foreground">
          None of {group.name}&apos;s releases is {label}.
        </p>
      ) : (
        <ReleaseList productId={productId} group={group} rows={rows} next={next} rungs={rungs} open={open} opened={opened} onToggle={onToggle} />
      )}
      {children}
    </section>
  );
}

/** What the line above the list says of a link's commit: that the list couldn't place it, or which release it went out with. */
function linkWords(data: VersionsPayload, linked: string): string | null {
  const opened = data.opened;
  if (!opened) return null;
  const rows = data.groups.flatMap((g) => g.versions);
  const repo = (rows.find((v) => v.key === opened.key) ?? rows[0])?.repo ?? "";
  const commit = `${repo} ${short(opened.marked?.sha ?? linked)}`.trim();
  if (opened.key.startsWith("next:")) return `${commit} isn't in a release yet: it waits in the next release, opened below.`;
  const row = rows.find((v) => v.key === opened.key);
  return opened.marked && row ? `${commit} isn't a release of its own: it went out with ${versionName(row)}, opened below.` : null;
}

/** Above the list: where a link's commit went out, while its release stays open, or that the list couldn't place it. */
function LinkLine({ unplaced, linked, open, data }: { unplaced: string | null; linked: string | null; open: Set<string>; data: VersionsPayload }) {
  const shown = !!linked && !!data.opened && open.has(data.opened.key);
  const line = unplaced ? `${short(unplaced)} isn't one of ${data.productName}'s releases in the last 14 days, or a commit one of them carried, so none is opened for it.` : shown ? linkWords(data, linked!) : null;
  if (!line) return null;
  return (
    <p role="status" className="mb-3 flex items-start gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs">
      <Info className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      {line}
    </p>
  );
}

/** Under a group cut to a page: how many of its releases show, and Show older releases, which asks for a page more (AFK-9410). */
function Older({ group, asked, failure, onOlder }: { group: VersionGroup; asked: boolean; failure: string | null; onOlder: () => void }) {
  const reading = asked && failure === null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-3">
      <p className="text-xs text-muted-foreground">{`These are the newest ${group.versions.length.toLocaleString("en-GB")} releases, and older ones follow.`}</p>
      {asked && failure !== null && <ReadFailed inline className="text-xs" failure={failure} name="Older releases" />}
      <Button variant="outline" size="sm" disabled={reading} focusableWhenDisabled onClick={onOlder}>
        {reading && <LoaderCircle className="animate-spin" aria-hidden="true" />}
        {reading ? "Reading older releases…" : "Show older releases"}
      </Button>
    </div>
  );
}

/* ---------- the list: a table at desk, cards on a phone ---------- */

/** The desk's tracks: the chevron, the release, its todos, then a column for each rung the product has a place on. */
const tracksOf = (rungs: PlaceRung[]) => ({ gridTemplateColumns: `1rem minmax(9rem,15rem) 6rem repeat(${Math.max(1, rungs.length)}, minmax(10rem,1fr))` });

/** The todos the list already holds for a release: those a link's read gave, or the newest moving release's first. */
function listedOf(group: VersionGroup, opened: OpenedRelease | null, key: string): ReleaseTodo[] | null {
  if (opened?.key === key) return opened.todos;
  return group.todos?.key === key ? group.todos.todos : null;
}

function ReleaseList({
  productId,
  group,
  rows,
  next,
  rungs,
  open,
  opened,
  onToggle,
}: {
  productId: string;
  /** The group as the read gave it, every chip's rows: what a release is counted since, and what a place took next. */
  group: VersionGroup;
  rows: VersionRow[];
  next: NextRelease | null;
  rungs: PlaceRung[];
  open: Set<string>;
  opened: OpenedRelease | null;
  onToggle: (key: string, sha: string | null) => void;
}) {
  return (
    // The table shows where its column holds every track's floor (AFK-4289); below, the cards do.
    <div className="mx-auto max-w-3xl overflow-hidden rounded-xl border border-border bg-card @min-[960px]:mx-0 @min-[960px]:max-w-none @min-[960px]:rounded-lg">
      <div style={tracksOf(rungs)} className="hidden gap-x-3 border-b border-border px-3 py-2 text-2xs font-medium tracking-wide text-muted-foreground uppercase @min-[960px]:grid">
        <span />
        <span>Release</span>
        <span>Todos</span>
        {rungs.map((r) => (
          <span key={r}>{RUNG_HEAD[r]}</span>
        ))}
      </div>
      <ul>
        {next && <NextRow productId={productId} next={next} newest={group.versions[0] ?? null} rungs={rungs} open={open.has(next.key)} opened={opened?.key === next.key ? opened : null} onToggle={onToggle} />}
        {rows.map((v) => (
          <ReleaseRow key={v.key} productId={productId} row={v} group={group} rungs={rungs} open={open.has(v.key)} listed={listedOf(group, opened, v.key)} marked={opened?.key === v.key ? opened.marked : null} onToggle={onToggle} />
        ))}
      </ul>
    </div>
  );
}

const carriesWords = (n: number | null) => (n === null ? "—" : `${n} ${n === 1 ? "todo" : "todos"}`);

/** The chevron that leads a row, turned while it is open. */
const Chevron = ({ open, className = "" }: { open: boolean; className?: string }) => (
  <ChevronRight className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-90" : ""} ${className}`} aria-hidden="true" />
);

/**
 * A row of the list: a button for the desk's table and one for a phone's
 * card, each with `aria-expanded` and no label, so each is named by what it
 * shows, and the region they open in place.
 */
function RowShell({ id, rungs, open, onToggle, desk, card, children, className = "" }: { id: string; rungs: PlaceRung[]; open: boolean; onToggle: () => void; desk: ReactNode; card: ReactNode; children: ReactNode; className?: string }) {
  const region = `${id}-open`;
  const controls = open ? region : undefined;
  return (
    <li id={id} className={`scroll-mt-4 border-t border-border first:border-t-0 ${className}`}>
      <button type="button" onClick={onToggle} aria-expanded={open} aria-controls={controls} style={tracksOf(rungs)} className="hidden w-full items-start gap-x-3 px-3 py-2.5 text-left text-sm hover:bg-muted/40 @min-[960px]:grid">
        <Chevron open={open} className="mt-0.5" />
        {desk}
      </button>
      <button type="button" onClick={onToggle} aria-expanded={open} aria-controls={controls} className="flex min-h-11 w-full flex-col gap-1 px-4 py-3 text-left @min-[960px]:hidden">
        {card}
      </button>
      {open && (
        <div id={region} className="flex flex-col gap-4 px-4 pb-4 @min-[960px]:pr-3 @min-[960px]:pl-10">
          {children}
        </div>
      )}
    </li>
  );
}

/** A card's first line: the chevron, the release's name, and its todo count. */
function CardHead({ open, name, carries }: { open: boolean; name: ReactNode; carries: number | null }) {
  return (
    <span className="flex items-baseline justify-between gap-2">
      <span className="flex items-baseline gap-2">
        <Chevron open={open} className="self-center" />
        {name}
      </span>{" "}
      <span className="shrink-0 text-xs text-muted-foreground">{carriesWords(carries)}</span>
    </span>
  );
}

type PlaceLine = { rung: PlaceRung; text: string; why: string | null; tone: string };

/** A rung's sentence where its place waits, refused it or rolled it back: the phone's line and the open row's lead (AFK-11921's answer, 30 Nov 2026). */
function rungLine(r: PlaceRung, g: VersionRung): PlaceLine | null {
  const place = cap(RUNG_WORD[r]);
  const why = g.line ? localMoments(g.line) : null;
  if (g.state === "waiting") return { rung: r, text: `${place} w${localMoments(waitsWords(g)).slice(1)}`, why: null, tone: "text-primary" };
  if (g.state === "refused") return { rung: r, text: `${place} refused it${g.at ? `, ${sinceWords(g.at)}` : ""}`, why, tone: "text-destructive" };
  if (g.state === "rolled-back") return { rung: r, text: `${place} rolled it back${g.until ? ` ${sinceWords(g.until)}` : ""}`, why, tone: "text-warning" };
  return null;
}

/** The first rung, by order, where a place waits, refused it or rolled it back. */
const placeLine = (v: VersionRow, rungs: PlaceRung[]): PlaceLine | null => rungs.map((r) => rungLine(r, v.rungs[r])).find((l) => l !== null) ?? null;

/** The release before this one in the group, which its todos are counted since. */
function beforeOf(v: VersionRow, group: VersionGroup): VersionRow | null {
  const i = group.versions.findIndex((x) => x.key === v.key);
  if (i < 0) return null;
  return group.versions.slice(i + 1).find((x) => x.repo === v.repo) ?? null;
}

function ReleaseRow({
  productId,
  row: v,
  group,
  rungs,
  open,
  listed,
  marked,
  onToggle,
}: {
  productId: string;
  row: VersionRow;
  group: VersionGroup;
  rungs: PlaceRung[];
  open: boolean;
  listed: ReleaseTodo[] | null;
  marked: OpenedRelease["marked"];
  onToggle: (key: string, sha: string | null) => void;
}) {
  const line = placeLine(v, rungs);
  return (
    <RowShell id={rowId(v.key)} rungs={rungs} open={open} onToggle={() => onToggle(v.key, v.sha)} desk={<DeskCells row={v} rungs={rungs} />} card={<ReleaseCard row={v} rungs={rungs} open={open} line={line} />}>
      <OpenRelease productId={productId} row={v} group={group} rungs={rungs} line={line} listed={listed} marked={marked} />
    </RowShell>
  );
}

/** A release's cells at the desk: its name with its build time under it, its todo count, and a cell for each place. */
function DeskCells({ row: v, rungs }: { row: VersionRow; rungs: PlaceRung[] }) {
  return (
    <>
      <span className="flex min-w-0 flex-col">
        <span className="font-mono text-xs" title={v.sha}>
          {versionName(v)}
        </span>{" "}
        {v.builtAt && <small className="text-2xs text-muted-foreground">built {sinceWords(v.builtAt)}</small>}
      </span>{" "}
      <span className="text-xs">{carriesWords(v.carries)}</span>{" "}
      {rungs.map((r) => (
        <Fragment key={r}>
          <RungCell name={r} rung={v.rungs[r]} />{" "}
        </Fragment>
      ))}
    </>
  );
}

const QUIET = new Set<VersionRungState>(["none", "absent"]);

/** A release's card on a phone: its name and todo count, its places as a strip, and a line only where a place waits, refused it or rolled it back. */
function ReleaseCard({ row: v, rungs, open, line }: { row: VersionRow; rungs: PlaceRung[]; open: boolean; line: PlaceLine | null }) {
  const name = (
    <span className="font-mono text-sm" title={v.sha}>
      {versionName(v)}
    </span>
  );
  return (
    <>
      <CardHead open={open} name={name} carries={v.carries} />{" "}
      <span className="pl-5.5">
        <span className="flex flex-wrap gap-x-3 gap-y-1">
          {rungs.map((r) => (
            <Fragment key={r}>
              <CardRung name={r} rung={v.rungs[r]} head={RUNG_HEAD[r]} className={QUIET.has(v.rungs[r].state) ? "text-muted-foreground" : ""} />{" "}
            </Fragment>
          ))}
        </span>
      </span>
      {line && (
        <>
          {" "}
          <span className={`line-clamp-2 pl-5.5 text-xs ${line.tone}`}>{line.why ? `${line.text}: ${line.why}` : line.text}</span>
        </>
      )}
    </>
  );
}

/** The lead an open refused or rolled-back release opens with: why, and the release that place took next. */
function RefusedLead({ row: v, group, line }: { row: VersionRow; group: VersionGroup; line: PlaceLine }) {
  const why = line.why ? ` ${cap(line.why)}${/[.!?]$/.test(line.why) ? "" : "."}` : "";
  return (
    <Lead className="@min-[960px]:col-span-2" tone={line.tone} head={`${line.text}.`}>
      {why}
      {tookNext(v, group, line.rung)}
    </Lead>
  );
}

/** An open release: why a place refused it, its todos and what a place takes with it, and its gates or the places that never ran it. */
function OpenRelease({ productId, row: v, group, rungs, line, listed, marked }: { productId: string; row: VersionRow; group: VersionGroup; rungs: PlaceRung[]; line: PlaceLine | null; listed: ReleaseTodo[] | null; marked: OpenedRelease["marked"] }) {
  const before = beforeOf(v, group);
  return (
    <div className="flex flex-col gap-4 @min-[960px]:grid @min-[960px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] @min-[960px]:gap-x-8">
      {line && line.tone !== "text-primary" && <RefusedLead row={v} group={group} line={line} />}
      <div className="flex min-w-0 flex-col gap-3">
        <Part head="Todos" count={v.carries === null ? null : `${v.carries}${before ? ` since ${versionName(before)}` : ""}`}>
          <ReleaseTodosOf productId={productId} row={v} listed={listed} marked={marked} />
        </Part>
        <AlsoTakes row={v} group={group} rungs={rungs} />
      </div>
      <RightOf productId={productId} row={v} group={group} rungs={rungs} />
    </div>
  );
}

/** An open release's todos, or why it lists none. */
function ReleaseTodosOf({ productId, row: v, listed, marked }: { productId: string; row: VersionRow; listed: ReleaseTodo[] | null; marked: OpenedRelease["marked"] }) {
  if (v.carries === 0) return <p className="text-sm text-muted-foreground">No todo landed between it and the release before.</p>;
  if (v.carries === null && !listed) return <p className="text-sm text-muted-foreground">What it carries can&apos;t be read: the release before it isn&apos;t on main as walked.</p>;
  return <TodoList productId={productId} k={v.key} listed={listed} count={v.carries} marked={marked} />;
}

/**
 * The right of an open release: the gates for the place that waits to take
 * it; else each place that never ran it, and the gates for a place that
 * refused it where its next move still names it, a failed delivery waiting to
 * be tried again (AFK-11921's answer, 30 Nov 2026).
 */
function RightOf({ productId, row: v, group, rungs }: { productId: string; row: VersionRow; group: VersionGroup; rungs: PlaceRung[] }) {
  const waits = rungs.find((r) => v.rungs[r].state === "waiting");
  if (waits) return <Gates productId={productId} row={v} rung={waits} />;
  const refused = rungs.find((r) => v.rungs[r].state === "refused");
  return (
    <div className="flex min-w-0 flex-col gap-3 empty:hidden">
      <NeverRan row={v} group={group} rungs={rungs} />
      {refused && <Gates productId={productId} row={v} rung={refused} quiet />}
    </div>
  );
}

const TOOK = new Set<VersionRungState>(["done", "doing", "waiting", "rolled-back"]);

/** The releases newer than this one in its group, nearest first. */
function newerThan(v: VersionRow, group: VersionGroup): VersionRow[] {
  const i = group.versions.findIndex((x) => x.key === v.key);
  return group.versions.slice(0, Math.max(0, i)).reverse();
}

/** The newer release whose `alsoTakes` on a rung names this one: what carries it to that place. */
const carrierOf = (v: VersionRow, group: VersionGroup, rung: PlaceRung) => newerThan(v, group).find((x) => x.alsoTakes?.[rung]?.some((a) => a.key === v.key)) ?? null;

/** Where a place refused a release: the release it took next, with these todos where that one's `alsoTakes` names this. */
function tookNext(v: VersionRow, group: VersionGroup, rung: PlaceRung): string {
  if (v.rungs[rung].state !== "refused") return "";
  const place = cap(RUNG_WORD[rung]);
  const carrier = carrierOf(v, group, rung);
  if (carrier) return ` ${place} took ${versionName(carrier)} next, with these todos.`;
  const took = newerThan(v, group).find((x) => TOOK.has(x.rungs[rung].state));
  return took ? ` ${place} took ${versionName(took)} next.` : "";
}

/** "afk 0726c42 and afk 6cf7c48": the releases a place takes with another, by name. */
function namesOf(repo: string, also: AlsoTaken[]): string {
  const names = also.map((a) => versionName({ repo, sha: a.sha }));
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** "the 6 todos", or "the todos" where a count can't be read. */
function todosWords(also: AlsoTaken[]): string {
  if (also.some((a) => a.carries === null)) return "the todos";
  const sum = also.reduce((n, a) => n + (a.carries ?? 0), 0);
  return `the ${sum} ${sum === 1 ? "todo" : "todos"}`;
}

/** What became of the releases a place takes with another, where every one the list holds went the same way: refused there, or run on the rung before. */
function fateOf(also: AlsoTaken[], group: VersionGroup, r: PlaceRung): string {
  const rows = also.map((a) => group.versions.find((x) => x.key === a.key)).filter((x): x is VersionRow => !!x);
  if (rows.length !== also.length) return "";
  if (rows.every((x) => x.rungs[r].state === "refused")) return ", which it refused";
  const before = PLACE_RUNGS[PLACE_RUNGS.indexOf(r) - 1];
  return before && rows.every((x) => x.rungs[before].state === "done") ? `, which ${RUNG_WORD[before]} ran before it` : "";
}

/** One place's sentence on what it takes with a release, where it took it or waits to. */
function alsoLine(v: VersionRow, group: VersionGroup, r: PlaceRung): string | null {
  const also = v.alsoTakes?.[r] ?? [];
  const state = v.rungs[r].state;
  if (also.length === 0 || !TOOK.has(state)) return null;
  const verb = state === "waiting" || state === "doing" ? "takes" : "took";
  return `With it, ${RUNG_WORD[r]} also ${verb} ${todosWords(also)} of ${namesOf(v.repo, also)}${fateOf(also, group, r)}.`;
}

/** What a place that took or waits to take a release takes with it, never having run them (AFK-12339's `alsoTakes`). */
function AlsoTakes({ row: v, group, rungs }: { row: VersionRow; group: VersionGroup; rungs: PlaceRung[] }) {
  const lines = rungs.map((r) => alsoLine(v, group, r)).filter((l): l is string => !!l);
  return (
    <>
      {lines.map((l) => (
        <p key={l} className="text-xs text-muted-foreground">
          {l}
        </p>
      ))}
    </>
  );
}

/** Whether a newer release reached a rung this one never ran on. */
const skipped = (v: VersionRow, group: VersionGroup, r: PlaceRung) => v.rungs[r].state === "none" && newerThan(v, group).some((x) => !QUIET.has(x.rungs[r].state));

/** On the right of an open release no place waits to take: each rung it skipped while a newer release ran there (AFK-11921's answer, 30 Nov 2026). */
function NeverRan({ row: v, group, rungs }: { row: VersionRow; group: VersionGroup; rungs: PlaceRung[] }) {
  return (
    <>
      {rungs
        .filter((r) => skipped(v, group, r))
        .map((r) => {
          const carrier = carrierOf(v, group, r);
          return (
            <Part key={r} head={RUNG_HEAD[r]}>
              <p className="text-xs text-muted-foreground">{`${cap(RUNG_WORD[r])} never ran it${carrier ? `: it goes with ${versionName(carrier)}` : ""}.`}</p>
            </Part>
          );
        })}
    </>
  );
}

/** A lead above an open row's todos: why a place refused it or rolled it back, or why its build failed. */
function Lead({ tone, head, children, className = "" }: { tone: string; head: string; children: ReactNode; className?: string }) {
  const edge = tone === "text-warning" ? "border-l-warning" : "border-l-destructive";
  return (
    <p className={`rounded-md border border-l-2 border-border ${edge} bg-background px-3 py-2 text-xs [overflow-wrap:anywhere] ${className}`}>
      <span className={`font-medium ${tone}`}>{head}</span>
      {children}
    </p>
  );
}

/** One part of an open row, under its heading. */
function Part({ head, count, action, children, className = "" }: { head: string; count?: string | null; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section aria-label={head} className={`flex min-w-0 flex-col gap-2 ${className}`}>
      <h3 className="flex flex-wrap items-baseline gap-x-2 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
        {head}
        {count && <span className="font-normal normal-case">{count}</span>}
        {action}
      </h3>
      {children}
    </section>
  );
}

/* ---------- a release's todos ---------- */

type TodosProps = { productId: string; k: string; listed: ReleaseTodo[] | null; count: number | null; marked: OpenedRelease["marked"] };

/** An open release's todos: those the list carries, else read by the todos parameter, the rest on Show all. */
function TodoList({ productId, k, listed, count, marked }: TodosProps) {
  const [all, setAll] = useState(false);
  // The list holds them all, or Show all isn't pressed: nothing to read.
  const enough = !all || count === null || (listed?.length ?? 0) >= count;
  if (listed && enough) return <TodoLines todos={listed} count={count ?? listed.length} all={all} reading={false} marked={marked} onAll={() => setAll(true)} />;
  return <TodosRead productId={productId} k={k} listed={listed} count={count} all={all} marked={marked} onAll={() => setAll(true)} />;
}

function TodosRead({ productId, k, listed, count, all, marked, onAll }: TodosProps & { all: boolean; onAll: () => void }) {
  const { data, missing, failure, refresh } = useDetail<ReleaseTodos | ReleasesWaiting>(`/api/products/${encodeURIComponent(productId)}/releases?versions=1&todos=${encodeURIComponent(k)}&${SAYS_READING}`);
  useReadAgainAt(retryOf(data), refresh);
  const todos = data && !isWaiting(data) ? data.todos : null;
  if (todos) return <TodoLines todos={todos} count={todos.length} all={all} reading={false} marked={marked} onAll={onAll} />;
  // Show all pressed on a release the list carried the first of: those stay while the rest come.
  const reading = !(failure || missing);
  if (listed) return <TodoLines todos={listed} count={count ?? listed.length} all={false} reading={reading} failure={failure} marked={marked} onAll={onAll} />;
  return <TodosWaiting data={data} missing={missing} failure={failure} />;
}

/** When afk reads a failed first reading again, where a read answered with one. */
const retryOf = (answer: object | null) => (answer && isUnread(answer) ? answer.retryAt : null);

/** A release opened by a press, until its todos land: reading, or why they couldn't be read. */
function TodosWaiting({ data, missing, failure }: { data: ReleaseTodos | ReleasesWaiting | null; missing: boolean; failure: string | null }) {
  if (failure) return <ReadFailed className="text-xs" failure={failure} name="Its todos" />;
  if (missing) return <p className="text-xs text-muted-foreground">The list no longer holds this release, so afk can&apos;t read what it carries.</p>;
  if (data && isUnread(data)) return <ReadingWords className="text-xs">The todos it carries couldn&apos;t be read. afk reads them again at {aheadWords(data.retryAt)}, and they show here once they&apos;re in.</ReadingWords>;
  return <ReadingWords className="text-xs">Reading its todos…</ReadingWords>;
}

/** One todo of an open release: its ref chip, its title, and when it landed, or the commit a link named where it is that todo's. */
function TodoLine({ todo: t, phoneHidden, marked }: { todo: ReleaseTodo; phoneHidden: boolean; marked: OpenedRelease["marked"] }) {
  const mark = marked?.ref === t.ref ? marked : null;
  return (
    <li className={`min-w-0 items-baseline gap-2 text-sm ${phoneHidden ? "hidden @min-[960px]:flex" : "flex"} ${mark ? "-mx-1.5 rounded bg-primary-soft px-1.5" : ""}`}>
      <RefChip refId={t.ref} href={`/todos/${t.ref}`} className="w-24" />
      <span className="line-clamp-2 min-w-0 flex-1 @min-[960px]:line-clamp-1" title={t.title}>
        {t.title}
      </span>
      {mark ? (
        <span className="shrink-0 font-mono text-2xs text-primary" title={mark.sha}>
          {short(mark.sha)}
        </span>
      ) : (
        t.landedAt && <span className="shrink-0 text-2xs text-muted-foreground">{sinceWords(t.landedAt)}</span>
      )}
    </li>
  );
}

function TodoLines({
  todos,
  count,
  all,
  reading,
  failure = null,
  marked,
  onAll,
}: {
  todos: ReleaseTodo[];
  count: number;
  all: boolean;
  reading: boolean;
  failure?: string | null;
  marked: OpenedRelease["marked"];
  onAll: () => void;
}) {
  const shown = all ? todos : todos.slice(0, TODOS_DESK);
  return (
    <>
      <ul className="flex flex-col gap-1">
        {shown.map((t, i) => (
          <TodoLine key={t.ref} todo={t} phoneHidden={!all && i >= TODOS_PHONE} marked={marked} />
        ))}
      </ul>
      {!all && count > TODOS_PHONE && (
        <div className={`flex flex-wrap items-center gap-3 ${count <= TODOS_DESK ? "@min-[960px]:hidden" : ""}`}>
          <Button variant="link" size="sm" className="h-auto min-h-11 px-0 text-xs lg:min-h-0" disabled={reading} focusableWhenDisabled onClick={onAll}>
            {reading ? `Reading all ${count}…` : `Show all ${count}`}
          </Button>
          {failure && <ReadFailed inline className="text-xs" failure={failure} name="Its todos" />}
        </div>
      )}
    </>
  );
}

/* ---------- the next release ---------- */

type BuildWords = { text: string; failed: boolean; word: string };

const BUILD_WORDS: Record<NonNullable<NextRelease["build"]>["state"], (name: string, at: string) => BuildWords> = {
  building: (name, at) => ({ text: `building ${name}, ${Math.max(0, Math.round((Date.now() - Date.parse(at)) / 60_000))} min in`, failed: false, word: "Building" }),
  built: (name, at) => ({ text: `${name} built ${sinceWords(at)}`, failed: false, word: "Built" }),
  failed: (name) => ({ text: `${name}'s build failed`, failed: true, word: "Build failed" }),
  interrupted: (name) => ({ text: `${name}'s build was interrupted`, failed: true, word: "Build interrupted" }),
};

/** The newest build, as the next release's name line and a phone's strip say it. */
const buildWords = (n: NextRelease, repo: string): BuildWords | null => (n.build ? BUILD_WORDS[n.build.state](`${repo} ${short(n.build.sha)}`, n.build.at) : null);

/** What keeps staging from taking the newest build, from part 1's `next.hold` (AFK-11921's plan, part 2 item 6a). */
function holdWords(hold: NextHold | null | undefined, after: PlaceRung | null, repo: string, failed: boolean): string | null {
  const build = failed ? "the newest build that built" : "the newest build";
  if (!hold) return hold === null ? `takes ${build} next` : null;
  if (!holdsRelease(hold)) return ownWords(hold, build);
  const once = `takes ${build} once ${after ? RUNG_WORD[after] : "the next place"} takes ${repo} ${short(hold.sha)}`;
  const soak = hold.kind === "soaking-again" ? `, which afk soaks again from ${sinceWords(hold.from)} after a spell crossed its targets` : "";
  return `${once}${soak}${promotionWords(hold.items, !!soak)}, or staging refuses it`;
}

/** Delivery items holding afk's promotion of staging's held release (AFK-15253), after the release, or after the soak clause where one stands; nothing where none does. */
function promotionWords(items: HoldingItem[] | undefined, afterSoak: boolean): string {
  if (!items?.length) return "";
  return `${afterSoak ? " and which" : ", which"} ${itemWords(items)}`;
}

type ReleaseHeld = Extract<NextHold, { kind: "holds" | "soaking-again" }>;

/** Whether staging holds a release the next place hasn't taken. */
const holdsRelease = (hold: NextHold): hold is ReleaseHeld => hold.kind === "holds" || hold.kind === "soaking-again";

/** Any other hold, on its own terms: a delivery under way, the ops manager's release hold in its why, Delivery items as `itemWords` says them (AFK-14846). */
function ownWords(hold: Exclude<NextHold, ReleaseHeld>, build: string): string {
  if (hold.kind === "running") return `a delivery to staging is under way; staging takes ${build} once it ends`;
  return hold.kind === "release-hold" ? localMoments(hold.why) : itemWords(hold.items);
}

/** Delivery items holding afk's own prepare (AFK-14846), or its promotion of staging's held release (AFK-15253): the one holding longest, and how many more. */
function itemWords(items: HoldingItem[]): string {
  const [first] = items;
  const more = items.length > 1 ? ` and ${items.length - 1} more` : "";
  return `has waited since ${sinceWords(first.since)} on approval of ${first.target} ${short(first.version)}${more}`;
}

/** The hold line on a phone's card: staging's own holds as "Staging …", a release hold as written, and items' line capitalised (AFK-14846). */
function cardHoldWords(hold: NextHold | null | undefined, words: string): string {
  if (hold?.kind === "release-hold") return words;
  if (hold?.kind === "item") return words.charAt(0).toUpperCase() + words.slice(1);
  return `Staging ${words}`;
}

function NextRow({
  productId,
  next,
  newest,
  rungs,
  open,
  opened,
  onToggle,
}: {
  productId: string;
  next: NextRelease;
  newest: VersionRow | null;
  rungs: PlaceRung[];
  open: boolean;
  opened: OpenedRelease | null;
  onToggle: (key: string, sha: string | null) => void;
}) {
  const repo = newest?.repo ?? "afk";
  const build = buildWords(next, repo);
  const hold = rungs[0] === "staging" ? holdWords(next.hold, rungs[1] ?? null, repo, !!build?.failed) : null;
  return (
    <RowShell
      id={rowId(next.key)}
      rungs={rungs}
      open={open}
      onToggle={() => onToggle(next.key, next.build?.sha ?? null)}
      className="bg-secondary"
      desk={<NextDesk next={next} build={build} hold={hold} rungs={rungs} />}
      card={<NextCard next={next} build={build} hold={hold} rungs={rungs} open={open} />}
    >
      <NextOpen productId={productId} next={next} newest={newest} repo={repo} build={build} opened={opened} />
    </RowShell>
  );
}

/** The next release, open: why its newest build failed, where it did, and the todos landed since the newest release. */
function NextOpen({ productId, next, newest, repo, build, opened }: { productId: string; next: NextRelease; newest: VersionRow | null; repo: string; build: BuildWords | null; opened: OpenedRelease | null }) {
  const since = newest ? ` since ${versionName(newest)}` : "";
  return (
    <>
      {build?.failed && next.build && <BuildLead build={build} line={next.build} repo={repo} />}
      <Part head="Todos" count={next.carries === null ? null : `${next.carries}${since}, newest first`}>
        {next.carries === 0 ? (
          <p className="text-sm text-muted-foreground">No todo has landed since the newest release.</p>
        ) : (
          <TodoList productId={productId} k={next.key} listed={opened?.todos ?? null} count={next.carries} marked={opened?.marked ?? null} />
        )}
      </Part>
    </>
  );
}

/** The lead of an open next release whose newest build failed: when, and why. */
function BuildLead({ build, line, repo }: { build: BuildWords; line: NonNullable<NextRelease["build"]>; repo: string }) {
  return (
    <Lead tone="text-destructive" head={`${build.text}, ${sinceWords(line.at)}.`}>
      {line.why ? ` ${line.why}` : ""}
      {` ${cap(repo)} builds main again at the next landing; staging only takes a build that built.`}
    </Lead>
  );
}

/** The next release's cells at the desk: its newest build under its name, its todo count, Not yet with what holds staging, and a dash for each place after. */
function NextDesk({ next, build, hold, rungs }: { next: NextRelease; build: BuildWords | null; hold: string | null; rungs: PlaceRung[] }) {
  return (
    <>
      <span className="flex min-w-0 flex-col">
        <span className="font-medium">Next release</span> {build && <small className={`text-2xs ${build.failed ? "text-destructive" : "text-muted-foreground"}`}>{build.text}</small>}
      </span>{" "}
      <span className="text-xs">{carriesWords(next.carries)}</span>{" "}
      {rungs.map((r, i) => (
        <Fragment key={r}>
          {i === 0 ? (
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="flex items-center gap-1 text-xs">
                <CircleDashed className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                Not yet
              </span>{" "}
              {hold && <small className="text-2xs text-muted-foreground [overflow-wrap:anywhere]">{hold}</small>}{" "}
              <span className="sr-only">{RUNG_AFTER[r]}</span>
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">
              —{" "}
              <span className="sr-only">{RUNG_AFTER[r]}</span>
            </span>
          )}{" "}
        </Fragment>
      ))}
    </>
  );
}

/** The mark of the next release's newest build on a phone's strip. */
function BuildMark({ build, state }: { build: BuildWords; state: NonNullable<NextRelease["build"]>["state"] }) {
  if (state === "building") return <LoaderCircle className="size-3 text-primary" aria-hidden="true" />;
  return build.failed ? <CircleX className="size-3" aria-hidden="true" /> : <Package className="size-3 text-success" aria-hidden="true" />;
}

/** The next release's card on a phone: its build and staging as a strip, and what holds staging. */
function NextCard({ next, build, hold, rungs, open }: { next: NextRelease; build: BuildWords | null; hold: string | null; rungs: PlaceRung[]; open: boolean }) {
  const first = rungs[0] ?? null;
  return (
    <>
      <CardHead open={open} name={<span className="font-medium">Next release</span>} carries={next.carries} />{" "}
      <span className="flex flex-wrap gap-x-3 gap-y-1 pl-5.5 text-xs">
        {build && next.build && (
          <span className={`flex items-center gap-1 ${build.failed ? "text-destructive" : ""}`}>
            <BuildMark build={build} state={next.build.state} />
            {build.word}
          </span>
        )}{" "}
        {first && (
          <span className="flex items-center gap-1 text-muted-foreground">
            <CircleDashed className="size-3" aria-hidden="true" />
            {RUNG_HEAD[first]}
            <span className="sr-only">: not yet,</span>
          </span>
        )}
      </span>
      {hold && (
        <>
          {" "}
          <span className="line-clamp-2 pl-5.5 text-xs text-muted-foreground">{cardHoldWords(next.hold, hold)}</span>
        </>
      )}
    </>
  );
}

/* ---------- a place's cell ---------- */

/** A rung's mark: its glyph and colour. */
export function RungMark({ name, rung, className = "size-3" }: { name: VersionRungName; rung: VersionRung; className?: string }) {
  const s = rung.state;
  if (s === "done") return name === "released" ? <Tag className={`${className} shrink-0 text-success`} aria-hidden="true" /> : <Check className={`${className} shrink-0 text-success`} aria-hidden="true" />;
  if (s === "doing") return name === "built" ? <Package className={`${className} shrink-0 text-primary`} aria-hidden="true" /> : <LoaderCircle className={`${className} shrink-0 text-primary`} aria-hidden="true" />;
  if (s === "refused") return <CircleX className={`${className} shrink-0 text-destructive`} aria-hidden="true" />;
  if (s === "rolled-back") return <RotateCcw className={`${className} shrink-0 text-warning`} aria-hidden="true" />;
  return <CircleDashed className={`${className} shrink-0 text-muted-foreground`} aria-hidden="true" />;
}

/** A rung's state as a screen reader hears it on a card, after its name, where no words beside its mark say it (AFK-8861). */
export const RUNG_STATE_WORDS: Record<Exclude<VersionRungState, "absent">, string> = {
  done: "done",
  doing: "under way",
  waiting: "waits on the gates",
  refused: "refused",
  "rolled-back": "rolled back",
  none: "not yet",
};

/** A rung on a card: its mark and name, then its state in hidden words. Wrapped so Safari before 26.4 parts it from its neighbour (AFK-8861). */
export function CardRung({ name, rung, head, className = "" }: { name: VersionRungName; rung: VersionRung; head: string; className?: string }) {
  return (
    <span>
      <span className={`flex items-center gap-1 text-xs ${className}`}>
        <RungMark name={name} rung={rung} />
        {head}
        {rung.state !== "absent" && <span className="sr-only">: {RUNG_STATE_WORDS[rung.state]},</span>}
      </span>
    </span>
  );
}

type CellWords = { head: string; line: string | null };

const at = (t: string | null, now: Date) => (t ? sinceWords(t, now) : "");

/** What a rung's cell says in each state: when, and a line beneath. A refused, declined or failed delivery reads Refused, its line saying why. */
const CELL_WORDS: Record<Exclude<VersionRungState, "absent" | "none">, (name: VersionRungName, r: VersionRung, now: Date) => CellWords> = {
  doing: (name, r, now) => ({ head: name === "built" ? "Building" : "Delivering", line: r.at ? `${Math.max(0, Math.round((now.getTime() - Date.parse(r.at)) / 60_000))} min in` : null }),
  waiting: (_, r, now) => ({ head: waitsWords(r), line: r.at ? `since ${at(r.at, now)}` : null }),
  refused: (_, r, now) => ({ head: `Refused ${at(r.at, now)}`.trim(), line: r.line }),
  "rolled-back": (_, r, now) => ({ head: `Rolled back ${at(r.until, now)}`.trim(), line: r.line }),
  done: (_, r, now) => ({ head: r.until ? `${at(r.at, now)} to ${at(r.until, now)}` : `since ${at(r.at, now)}`, line: r.line }),
};

function rungWords(name: VersionRungName, r: VersionRung, now = new Date()): CellWords | null {
  if (r.state === "absent" || r.state === "none") return null;
  const w = CELL_WORDS[r.state](name, r, now);
  // A rung's line is a gate's or a judgement's words, whose moments are drawn in the reader's zone (AFK-12231).
  return { head: localMoments(w.head, now), line: w.line && localMoments(w.line, now) };
}

/** A place's cell at the desk, ending with hidden words naming its place. */
function RungCell({ name, rung }: { name: PlaceRung; rung: VersionRung }) {
  const w = rungWords(name, rung);
  if (!w) {
    return (
      <span className="text-xs text-muted-foreground">
        —{" "}
        <span className="sr-only">{RUNG_AFTER[name]}</span>
      </span>
    );
  }
  const now = rung.state === "done" && !rung.until;
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className={`flex items-center gap-1 text-xs ${now ? "text-success" : ""}`}>
        <RungMark name={name} rung={rung} />
        <span className="min-w-0 [overflow-wrap:anywhere]">{w.head}</span>
      </span>{" "}
      {w.line && <small className="text-2xs text-muted-foreground [overflow-wrap:anywhere]">{w.line}</small>}{" "}
      <span className="sr-only">{RUNG_AFTER[name]}</span>
    </span>
  );
}

/* ---------- the gates of a release a place waits to take ---------- */

/** The move in the places read whose version is this one, where one waits to move. */
function moveOf(releases: ReleasesPayload | null | undefined, sha: string): { open: OpenMove; move: ReleaseMove; to: string } | null {
  for (const g of releases?.groups ?? []) {
    for (const row of g.rows) {
      // A move names its version, or the release of afk a registry target's or a pinned step's version runs (AFK-12419, AFK-12799).
      const i = row.moves.findIndex((m) => sameCommit(m.version, sha) || sameCommit(m.runs, sha));
      if (i >= 0) return { open: { row: row.key, index: i }, move: row.moves[i], to: row.places[i + 1]?.name ?? "the next place" };
    }
  }
  return null;
}

/**
 * Gates for the place that waits to take an open release: asked of the places
 * read only while such a release is open. `quiet`, for a place that refused
 * it, draws them only once the read finds a move of it, and nothing else.
 */
function Gates({ productId, row, rung, quiet = false }: { productId: string; row: VersionRow; rung: PlaceRung; quiet?: boolean }) {
  const { data: answer, refresh, failure } = useDetail<ReleasesPayload | ReleasesWaiting>(`/api/products/${encodeURIComponent(productId)}/releases?${SAYS_READING}`);
  const places = answer && !isWaiting(answer) ? answer : null;
  useReadAgainAt(retryOf(answer), refresh);
  const move = moveOf(places, row.sha);
  // The move's gates whose judgement couldn't be read (AFK-9207): asked again once afk reads it again.
  useReadAgainAt(move?.move.gatesUnread?.retryAt, refresh);
  const [sheetOf, setSheetOf] = useState<OpenMove | null>(null);
  if (quiet && !move?.move.version) return null;
  return (
    <Part head={`Gates for ${RUNG_WORD[rung]}`} action={<GatesRefreshing move={move} />}>
      {places ? (
        <MoveGates productId={productId} rung={rung} move={move} onChanged={refresh} onSheet={setSheetOf} />
      ) : (
        <GatesWaiting answer={answer} failure={failure} retry={refresh} />
      )}
      <MoveSheet productId={productId} open={sheetOf} onClose={() => setSheetOf(null)} onChanged={refresh} />
    </Part>
  );
}

/** Beside the gates' heading while their reading refreshes, so no row moves. */
function GatesRefreshing({ move }: { move: ReturnType<typeof moveOf> }) {
  const refreshing = move?.move.gatesUnread ? null : move?.move.refreshing;
  return refreshing ? <span className="font-normal normal-case">{refreshingWords(refreshing)}</span> : null;
}

/** The gates' place until the places read answers: reading, still being read after a boot, or why it couldn't be read. */
function GatesWaiting({ answer, failure, retry }: { answer: ReleasesPayload | ReleasesWaiting | null; failure: string | null; retry: () => Promise<void> }) {
  if (failure) return <GatesUnread failure={failure} retry={retry} />;
  if (answer && isReading(answer)) return <ReadingWords className="text-xs">The gates are still being read. They show here once they&apos;re in.</ReadingWords>;
  if (answer && isUnread(answer)) return <ReadingWords className="text-xs">The gates couldn&apos;t be read. afk reads them again at {aheadWords(answer.retryAt)}, and they show here once they&apos;re in.</ReadingWords>;
  return <ReadingWords className="text-xs">Reading the gates…</ReadingWords>;
}

/** The gates of the move that waits on an open release, each with Override where it may be overridden, and the link to the move sheet. */
function MoveGates({ productId, rung, move, onChanged, onSheet }: { productId: string; rung: PlaceRung; move: ReturnType<typeof moveOf>; onChanged: () => void; onSheet: (m: OpenMove) => void }) {
  if (!move?.move.version) return <p className="text-xs text-muted-foreground">No move onto {RUNG_WORD[rung]} waits on it now.</p>;
  const { gates, gatesUnread, deliveryId } = move.move;
  return (
    <>
      <ul className="flex flex-col gap-1.5">
        {gates.map((g) => (
          <li key={g.key}>
            <GateLine productId={productId} gate={g} deliveryId={deliveryId} onChanged={onChanged} />
          </li>
        ))}
      </ul>
      {gatesUnread && (
        <ReadingWords className="text-2xs">
          The gates for {move.to} couldn&apos;t be read. afk reads them again at {aheadWords(gatesUnread.retryAt)}, and they show here once they&apos;re in.
        </ReadingWords>
      )}
      <button type="button" onClick={() => onSheet(move.open)} className="flex min-h-11 items-center gap-0.5 self-start text-xs text-primary hover:underline lg:min-h-0">
        Each gate, what it carries and what waits on it <ChevronRight className="size-3" aria-hidden="true" />
      </button>
    </>
  );
}

/** A first read of places that failed, in afk's words, with Try again; a later read swaps the gates in. */
function GatesUnread({ failure, retry }: { failure: string; retry: () => Promise<void> }) {
  const [trying, setTrying] = useState(false);
  const again = async () => {
    setTrying(true);
    try {
      await retry();
    } finally {
      setTrying(false);
    }
  };
  return (
    <div className="flex flex-col items-start gap-2">
      <ReadFailed className="text-xs" failure={failure} name="The gates" />
      <Button variant="outline" size="sm" disabled={trying} focusableWhenDisabled onClick={() => void again()}>
        {trying ? "Trying again…" : "Try again"}
      </Button>
    </div>
  );
}

/** One gate of the move this release waits on, with Override for a Production approver; Install now stays in the version pop-out (AFK-5520). */
function GateLine({ productId, gate, deliveryId, onChanged }: { productId: string; gate: ReleaseGate; deliveryId: string | null; onChanged: () => void }) {
  const tone = gateTone(gate.mark);
  const body = (
    <>
      <GateMark mark={gate.mark} className="mt-0.5 size-3 shrink-0" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{localMoments(gate.label)}</span>
    </>
  );
  return (
    <div className="flex flex-col gap-1">
      {gate.card || gate.href ? (
        <Link href={gate.card ? inboxHref(gate.card) : gate.href!} title={gate.detail ? localMoments(gate.detail) : undefined} className={`flex min-h-11 items-center text-xs hover:underline lg:min-h-0 ${tone}`}>
          <span className="flex min-w-0 items-start gap-1">{body}</span>
        </Link>
      ) : (
        <p title={gate.detail ? localMoments(gate.detail) : undefined} className={`flex items-start gap-1 text-xs ${gate.mark === "not-yet" ? "text-muted-foreground" : tone}`}>
          {body}
        </p>
      )}
      {gate.overridable && deliveryId && <GateOverride productId={productId} deliveryId={deliveryId} gate={gate} onChanged={onChanged} thing="release" />}
    </div>
  );
}
