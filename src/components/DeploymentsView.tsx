"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { differenceInCalendarDays } from "date-fns/differenceInCalendarDays";
import { format } from "date-fns/format";
import { ArrowRight, Check, CircleDashed, CircleX, GitBranch, LoaderCircle, Package, RotateCcw, Users, X, type LucideIcon } from "lucide-react";
import PageHeader from "./PageHeader";
import Loading, { ReadFailed } from "./Loading";
import ReadingWords, { useReadAgainAt } from "./ReadingWords";
import FilterChip from "./FilterChip";
import GateMark, { gateTone } from "./GateMark";
import { inboxHref } from "./InboxProvider";
import { GateOverride } from "./PlaceControls";
import { ReleaseInstallButton } from "./ReleaseControl";
import { aheadWords, localMoments, sinceWords } from "@/lib/moment-words";
import { useScope } from "./ScopeProvider";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { useDetail } from "@/lib/client-data";
import { shownVersion } from "@/lib/release-progress";
import { pageHref } from "@/lib/scope";
import { HISTORY_MOVES, type DeploymentGroup, type DeploymentPlace, type DeploymentsPayload, type LandedPlace, type PlaceMove, type PlaceTone } from "@/lib/domain/deployments";
import { isReading, isUnread, isWaiting, SAYS_READING, type PlaceRung, type ReleaseGate, type ReleasesWaiting } from "@/lib/domain/releases";

/* ---------------------------------------------------------------------------
 * Deployments at product scope (AFK-5512), drawn as the boards *Deployments:
 * where each place stands now*, *a place opened* and *History, every move*
 * of design b6679056 version 7, with its phone boards. Now shows each group
 * of places that move together, a column per rung, each installation a box
 * on its rung, with Landed first and the places outside the ladder apart;
 * targets that declare no place sit under No place yet. A place opened is a
 * sheet: what it runs, its soak, what comes next with its gates, Install now
 * and Override where they apply, its recent moves, and the version in
 * Releases. History lists the newest moves, newest first by day, a page
 * more with each Show older moves (AFK-8984), and its chips
 * narrow it by rung. On a phone, Now is a list in ladder order whose
 * places that are only up to date fold into one row.
 *
 * Read from `deployments-read.ts`. What it writes, it writes through the
 * controls Releases' own grid uses: Install now, Override and an
 * environment's Open, Logs and Restart.
 * ------------------------------------------------------------------------- */

const RUNG_WORD: Record<PlaceRung, string> = { staging: "Staging", production: "Production", released: "Released" };

const TONE: Record<PlaceTone, { Icon: LucideIcon; text: string }> = {
  current: { Icon: Check, text: "text-success" },
  moving: { Icon: LoaderCircle, text: "text-primary" },
  failed: { Icon: CircleX, text: "text-destructive" },
  "rolled-back": { Icon: RotateCcw, text: "text-warning" },
  waiting: { Icon: CircleDashed, text: "text-muted-foreground" },
};

/** The gates that make up a soak: the place's own soak lines (`soak` and every `soak:` line, AFK-5515), and what counts time and readings on the place before. */
const SOAK_KEYS = new Set(["soak", "watch", "window", "targets", "journeys-replayed"]);
const isSoak = (key: string) => SOAK_KEYS.has(key) || key.startsWith("soak:");

function ToneMark({ tone, className = "size-3.5" }: { tone: PlaceTone; className?: string }) {
  // Hidden: the words beside it always say where the place stands, or what the move did.
  const { Icon, text } = TONE[tone];
  return <Icon className={`${className} shrink-0 ${text}`} aria-hidden="true" />;
}

function Version({ repo, version, commit }: { repo: string | null; version: string; commit: boolean }) {
  return (
    <span className="font-mono text-2xs text-muted-foreground" title={version}>
      {repo && commit ? `${repo} ` : ""}
      {shownVersion(version, commit)}
    </span>
  );
}

type View = "now" | "history";
/** History's chip: every place, a rung, outside the ladder, or a target with no place yet. */
type Chip = "all" | PlaceRung | "outside" | "unplaced";

export default function DeploymentsView({ productId }: { productId: string }) {
  // How many moves History asks for: a page more each Show older (AFK-8984).
  const [moves, setMoves] = useState(HISTORY_MOVES);
  const { data: answer, failure, refresh } = useDetail<DeploymentsPayload | ReleasesWaiting>(
    `/api/products/${encodeURIComponent(productId)}/deployments?${SAYS_READING}${moves > HISTORY_MOVES ? `&moves=${moves}` : ""}`,
  );
  const data = answer && !isWaiting(answer) ? answer : null;
  useReadAgainAt(answer && isUnread(answer) ? answer.retryAt : null, refresh);
  // Show older pressed again after its read failed: the read under way, until it settles (AFK-8984).
  const [retrying, setRetrying] = useState(false);
  const [view, setView] = useState<View>("now");
  const [open, setOpen] = useState<string | null>(null);
  const [chip, setChip] = useState<Chip>("all");
  const [only, setOnly] = useState<string | null>(null);
  const places = data ? allPlaces(data) : [];
  const meta = data ? metaLine(data) : (answer?.productName ?? null);
  const landed = open?.startsWith("landed:") ? (data?.landed.find((l) => `landed:${l.repo}` === open) ?? null) : null;
  const opened = open === null || landed ? null : (places.find((p) => p.key === open) ?? null);

  const historyOf = (target: string) => {
    setOpen(null);
    setOnly(target);
    setChip("all");
    setView("history");
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader title="Deployments" meta={meta && <span className="truncate text-xs text-muted-foreground">{meta}</span>} />
      <Tabs value={view} onValueChange={(v) => setView(v as View)} className="min-h-0 flex-1 flex-col gap-0">
        <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-2">
          <TabsList className="ml-auto w-full lg:w-auto">
            <TabsTrigger value="now" className="lg:px-3">Now</TabsTrigger>
            <TabsTrigger value="history" className="lg:px-3">History</TabsTrigger>
          </TabsList>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {answer && isReading(answer) ? (
            <ReadingWords>Where each of {answer.productName}&apos;s places stands is still being read. It shows here once it&apos;s in.</ReadingWords>
          ) : answer && isUnread(answer) ? (
            <ReadingWords>
              Where each of {answer.productName}&apos;s places stands couldn&apos;t be read. afk reads it again at {aheadWords(answer.retryAt)}, and it shows here once it&apos;s in.
            </ReadingWords>
          ) : !data ? (
            <Loading failure={failure} name="Deployments" />
          ) : view === "now" ? (
            <Now data={data} open={open} onOpen={setOpen} />
          ) : (
            <History
              data={data}
              chip={chip}
              onChip={setChip}
              only={only}
              onOnly={setOnly}
              asked={data.historyMore && data.history.length < moves}
              failure={retrying ? null : failure}
              onOlder={() => {
                if (data.history.length >= moves) return setMoves(data.history.length + HISTORY_MOVES);
                setRetrying(true);
                void refresh().finally(() => setRetrying(false));
              }}
            />
          )}
        </div>
      </Tabs>
      <Sheet open={!!opened || !!landed} onOpenChange={(next) => !next && setOpen(null)}>
        <SheetContent side="right" className="gap-0 overflow-y-auto p-0 data-[side=right]:w-full sm:max-w-md data-[side=right]:sm:max-w-md">
          {data && landed && <LandedPanel place={landed} />}
          {data && opened && <PlacePanel productId={productId} place={opened} history={data.history} onHistory={historyOf} onChanged={refresh} />}
        </SheetContent>
      </Sheet>
    </div>
  );
}

/** The header's figures: the places, and apart from them the targets that declare none yet. */
function metaLine(data: DeploymentsPayload): string {
  const placed = allPlaces(data).length - data.unplaced.length;
  const words = [data.productName, `${placed} ${placed === 1 ? "place" : "places"}`];
  if (data.unplaced.length) words.push(noPlaceYet(data.unplaced.length));
  return words.join(" · ");
}

/** A count of targets that declare no place, with its word (UX standard, Terms). */
function noPlaceYet(n: number): string {
  return `${n} ${n === 1 ? "target" : "targets"} with no place yet`;
}

function allPlaces(data: DeploymentsPayload): DeploymentPlace[] {
  return [...data.groups.flatMap((g) => [...g.rungs.flatMap((r) => r.boxes.flatMap((b) => b.places)), ...g.outside]), ...data.unplaced];
}

/* ---------- Now ---------- */

function Now({ data, open, onOpen }: { data: DeploymentsPayload; open: string | null; onOpen: (key: string) => void }) {
  const nothing = data.landed.length === 0 && data.groups.length === 0 && data.unplaced.length === 0;
  if (nothing) return <p className="text-sm text-muted-foreground">{data.productName} declares no delivery targets and has no repo with a main to show.</p>;
  return (
    <>
      <div className="hidden flex-col gap-6 lg:flex">
        {data.groups.length === 0 && <DeskGroup landed={data.landed} group={null} open={open} onOpen={onOpen} />}
        {data.groups.map((g, i) => (
          <DeskGroup key={g.name} landed={i === 0 ? data.landed : []} group={g} open={open} onOpen={onOpen} />
        ))}
        {data.unplaced.length > 0 && (
          <section aria-label="No place yet" className="rounded-lg border border-dashed border-border p-3">
            <BoxHead title="No place yet" line="These targets declare no place yet. A session proposes where each one stands, by installation, rung and group, and afk sets it once you accept the proposal in the Inbox." />
            <div className="grid grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-2">
              {data.unplaced.map((p) => (
                <PlaceCard key={p.key} place={p} on={open === p.key} onOpen={onOpen} />
              ))}
            </div>
          </section>
        )}
      </div>
      <div className="mx-auto flex max-w-3xl flex-col gap-4 lg:hidden">
        <PhoneNow data={data} onOpen={onOpen} />
      </div>
    </>
  );
}

function BoxHead({ title, line }: { title: string; line?: string | null }) {
  return (
    <p className="mb-2 flex flex-wrap items-baseline gap-x-2 text-2xs">
      <span className="font-medium tracking-wide text-muted-foreground uppercase">{title}</span>
      {line && <span className="text-muted-foreground">{line}</span>}
    </p>
  );
}

function DeskGroup({ landed, group, open, onOpen }: { landed: LandedPlace[]; group: DeploymentGroup | null; open: string | null; onOpen: (key: string) => void }) {
  const columns: { key: string; head: string; body: ReactNode }[] = [];
  if (landed.length) {
    columns.push({
      key: "landed",
      head: "Landed",
      body: landed.map((l) => <LandedCard key={l.repo} place={l} on={open === `landed:${l.repo}`} onOpen={onOpen} />),
    });
  }
  for (const r of group?.rungs ?? []) {
    columns.push({
      key: r.rung,
      head: RUNG_WORD[r.rung],
      body: r.boxes.map((b) => (
        <section key={b.installation} aria-label={`${RUNG_WORD[r.rung]}: ${b.installation}`} className="rounded-lg border border-border p-3">
          <BoxHead title={b.installation} />
          <div className="flex flex-col gap-2">
            {b.places.map((p) => (
              <PlaceCard key={p.key} place={p} on={open === p.key} onOpen={onOpen} />
            ))}
          </div>
        </section>
      )),
    });
  }
  const outside = group?.outside.length ? (
    <section aria-label="Outside the ladder" className="rounded-lg border border-dashed border-border p-3">
      <BoxHead title="Outside the ladder" line="takes versions apart from the ladder" />
      <div className="grid grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-2">
        {group.outside.map((p) => (
          <PlaceCard key={p.key} place={p} on={open === p.key} onOpen={onOpen} />
        ))}
      </div>
    </section>
  ) : null;
  return (
    <section aria-label={group ? group.name : "Landed"} className="flex flex-col gap-3">
      {group && (
        <p className="flex flex-wrap items-baseline gap-x-2 border-b border-border pb-2 text-sm">
          <b className="font-medium">{group.name}</b>
          {group.counts && <span className="text-xs text-muted-foreground">{group.counts}</span>}
        </p>
      )}
      {columns.length > 0 && (
        <div className="grid gap-4" style={{ gridTemplateColumns: `repeat(${Math.max(columns.length, 3)}, minmax(0, 1fr))` }}>
          {columns.map((c) => (
            <div key={c.key} className="flex min-w-0 flex-col gap-2">
              <p className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">{c.head}</p>
              {c.body}
            </div>
          ))}
        </div>
      )}
      {outside}
    </section>
  );
}

function LandedCard({ place, on, onOpen }: { place: LandedPlace; on: boolean; onOpen: (key: string) => void }) {
  return (
    <>
      <CardButton on={on} onClick={() => onOpen(`landed:${place.repo}`)}>
        <p className="flex items-center gap-2 text-sm font-medium">
          <GitBranch className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{place.repo} main</span>{" "}
          {place.since && <span className="shrink-0 text-2xs font-normal text-muted-foreground">{sinceWords(place.since)}</span>}
        </p>{" "}
        {place.version && <Version repo={null} version={place.version} commit={/^[0-9a-f]{7,40}$/.test(place.version)} />}{" "}
        <span className="text-2xs text-muted-foreground">{localMoments(place.line)}</span>
      </CardButton>
      {place.building && (
        <div className="flex flex-col gap-0.5 rounded-lg border border-border bg-card px-3 py-2.5">
          <p className="flex items-center gap-2 text-sm font-medium">
            <Package className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
            Release build
          </p>
          <Version repo={place.repo} version={place.building.sha} commit />
          <span className="text-2xs text-primary">Building since {sinceWords(place.building.startedAt)}</span>
        </div>
      )}
    </>
  );
}

/** A card that opens its place: named by the words it shows, and `aria-expanded` says it opens (AFK-6858). */
function CardButton({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={on}
      className={`flex w-full min-w-0 flex-col gap-0.5 rounded-lg border bg-card px-3 py-2.5 text-left outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 ${on ? "border-primary" : "border-border"}`}
    >
      {children}
    </button>
  );
}

function PlaceCard({ place, on, onOpen }: { place: DeploymentPlace; on: boolean; onOpen: (key: string) => void }) {
  return (
    <CardButton on={on} onClick={() => onOpen(place.key)}>
      <p className="flex items-center gap-2 text-sm font-medium">
        <ToneMark tone={place.tone} />
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{place.name}</span>{" "}
        {place.since && <span className="shrink-0 text-2xs font-normal text-muted-foreground">since {sinceWords(place.since)}</span>}
      </p>{" "}
      {place.version && <Version repo={place.repo} version={place.version} commit={place.commit} />}{" "}
      <span className={`text-2xs ${TONE[place.tone].text}`}>{localMoments(place.line)}</span>{" "}
      {place.more && <span className="text-2xs [overflow-wrap:anywhere] text-muted-foreground">{place.more}</span>}{" "}
      {place.serves && <ServesMark />}
    </CardButton>
  );
}

/** Where the accepted Ops policy names the place with `serves:` (AFK-2876), as Releases marked its cell. */
function ServesMark() {
  return (
    <span className="flex items-start gap-1 text-2xs text-muted-foreground">
      <Users className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
      <span className="min-w-0">Serves people</span>
    </span>
  );
}

/* ---------- Now on a phone ---------- */

function PhoneNow({ data, onOpen }: { data: DeploymentsPayload; onOpen: (key: string) => void }) {
  const sections: { key: string; head: string; line: string | null; places: DeploymentPlace[] }[] = [];
  for (const g of data.groups) {
    const many = data.groups.length > 1;
    for (const r of g.rungs) for (const b of r.boxes) sections.push({ key: `${g.name}:${r.rung}:${b.installation}`, head: RUNG_WORD[r.rung], line: many ? `${g.name} · ${b.installation}` : b.installation, places: b.places });
    if (g.outside.length) sections.push({ key: `${g.name}:outside`, head: "Outside the ladder", line: many ? g.name : null, places: g.outside });
  }
  if (data.unplaced.length) sections.push({ key: "unplaced", head: "No place yet", line: "A session proposes each target's place, and you accept it in the Inbox", places: data.unplaced });
  return (
    <>
      {data.landed.length > 0 && (
        <section aria-label="Landed">
          <BoxHead title="Landed" />
          <ul className="overflow-hidden rounded-lg border border-border bg-card">
            {data.landed.map((l) => (
              <li key={l.repo} className="border-b border-border last:border-b-0">
                <PhoneRow onClick={() => onOpen(`landed:${l.repo}`)} icon={<GitBranch className="size-4 text-muted-foreground" aria-hidden="true" />} name={`${l.repo} main`} since={l.since} sub={l.version ? shownVersion(l.version, /^[0-9a-f]{7,40}$/.test(l.version)) : null} line={l.building ? `Release build ${shownVersion(l.building.sha, true)}: building` : l.line} lineClass={l.building ? "text-primary" : "text-muted-foreground"} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {sections.map((s) => (
        <PhoneSection key={s.key} head={s.head} line={s.line} places={s.places} onOpen={onOpen} />
      ))}
    </>
  );
}

function PhoneSection({ head, line, places, onOpen }: { head: string; line: string | null; places: DeploymentPlace[]; onOpen: (key: string) => void }) {
  const [unfolded, setUnfolded] = useState(false);
  // The places only up to date fold into one row behind the first, unless that would fold one alone.
  const quiet = places.filter((p) => p.tone === "current");
  const fold = !unfolded && quiet.length > 2;
  const shown = fold ? places.filter((p) => p.tone !== "current") : places;
  return (
    <section aria-label={line ? `${head}: ${line}` : head}>
      <BoxHead title={head} line={line} />
      <ul className="overflow-hidden rounded-lg border border-border bg-card">
        {shown.map((p) => (
          <li key={p.key} className="border-b border-border last:border-b-0">
            <PhoneRow onClick={() => onOpen(p.key)} icon={<ToneMark tone={p.tone} className="size-4" />} name={p.name} since={p.since} sub={p.version ? `${p.repo && p.commit ? `${p.repo} ` : ""}${shownVersion(p.version, p.commit)}` : null} line={localMoments(p.line)} lineClass={TONE[p.tone].text} />
          </li>
        ))}
        {fold && (
          <li>
            <PhoneRow onClick={() => setUnfolded(true)} icon={<ToneMark tone="current" className="size-4" />} name={`${quiet[0].name} and ${quiet.length - 1} more`} since={null} sub={null} line="Up to date" lineClass="text-success" />
          </li>
        )}
      </ul>
    </section>
  );
}

function PhoneRow({ onClick, icon, name, since, sub, line, lineClass }: { onClick: () => void; icon: ReactNode; name: string; since: string | null; sub: string | null; line: string; lineClass: string }) {
  return (
    <button type="button" onClick={onClick} className="flex min-h-11 w-full items-start gap-3 px-3 py-2.5 text-left outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset">
      <span className="mt-0.5 shrink-0">{icon}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-baseline justify-between gap-2">
          <span className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">{name}</span>
          {since && <span className="shrink-0 text-2xs text-muted-foreground">since {sinceWords(since)}</span>}
        </span>
        {sub && <span className="font-mono text-2xs text-muted-foreground">{sub}</span>}
        <span className={`text-xs ${lineClass}`}>{line}</span>
      </span>
    </button>
  );
}

/* ---------- a place opened ---------- */

function PanelHead({ title, line }: { title: string; line: string }) {
  return (
    <div className="border-b border-border px-5 py-4 pr-12">
      <SheetTitle className="text-base font-medium">{title}</SheetTitle>
      <p className="mt-1 text-sm text-muted-foreground">{line}</p>
    </div>
  );
}

function SectionHead({ children }: { children: ReactNode }) {
  return <h3 className="flex items-baseline gap-2 text-2xs font-medium tracking-wide text-muted-foreground uppercase">{children}</h3>;
}

function GateRow({ productId, gate, deliveryId, onChanged }: { productId: string; gate: ReleaseGate; deliveryId: string | null; onChanged: () => void }) {
  return (
    <li className="flex flex-col gap-1">
      <span className="flex items-start gap-2 text-sm">
        <GateMark mark={gate.mark} className={`mt-0.5 size-3.5 shrink-0 ${gateTone(gate.mark)}`} label={undefined} />
        <span className="flex min-w-0 flex-col">
          {gate.card || gate.href ? (
            <Link href={gate.card ? inboxHref(gate.card) : gate.href!} className="[overflow-wrap:anywhere] text-primary hover:underline">
              {localMoments(gate.label)}
            </Link>
          ) : (
            <span className="[overflow-wrap:anywhere]">{localMoments(gate.label)}</span>
          )}
          {gate.detail && <span className="text-xs text-muted-foreground">{localMoments(gate.detail)}</span>}
        </span>
      </span>
      {gate.install && <ReleaseInstallButton />}
      {gate.overridable && deliveryId && <GateOverride productId={productId} deliveryId={deliveryId} gate={gate} onChanged={onChanged} />}
    </li>
  );
}

function PlacePanel({ productId, place, history, onHistory, onChanged }: { productId: string; place: DeploymentPlace; history: PlaceMove[]; onHistory: (target: string) => void; onChanged: () => void }) {
  const { scope } = useScope();
  const runs = place.version
    ? `Runs ${place.repo && place.commit ? `${place.repo} ` : ""}${shownVersion(place.version, place.commit)}${place.since ? ` since ${sinceWords(place.since)}` : ""}.`
    : "Nothing runs here yet.";
  const next = place.next;
  const soak = next?.gates.filter((g) => isSoak(g.key)) ?? [];
  const rest = next?.gates.filter((g) => !isSoak(g.key)) ?? [];
  const moves = place.target ? history.filter((m) => m.target === place.target).slice(0, 5) : [];
  const releases = pageHref("releases", scope);
  return (
    <>
      <PanelHead title={place.name} line={`${runs} ${localMoments(place.line)}.`} />
      <div className="flex flex-col gap-5 px-5 py-4">
        {soak.length > 0 && next && (
          <section aria-label="The soak" className="flex flex-col gap-2">
            <SectionHead>
              The soak <span className="font-normal normal-case">{soak.filter((g) => g.mark === "met").length} of {soak.length} met</span>
            </SectionHead>
            <ul className="flex flex-col gap-2">
              {soak.map((g) => (
                <GateRow key={g.key} productId={productId} gate={g} deliveryId={next.deliveryId} onChanged={onChanged} />
              ))}
            </ul>
          </section>
        )}
        <section aria-label="Next" className="flex flex-col gap-2">
          <SectionHead>Next</SectionHead>
          {next ? (
            <>
              <p className="text-sm">
                {place.name} takes {place.repo && next.commit ? `${place.repo} ` : ""}
                <span className="font-mono" title={next.version}>
                  {shownVersion(next.version, next.commit)}
                </span>{" "}
                once {rest.length + soak.length === 0 ? "it is delivered" : "every gate is met"}.{" "}
                <Link href={`${releases}?v=${encodeURIComponent(next.version)}`} className="inline-flex items-center gap-0.5 text-primary hover:underline">
                  Open it in Releases <ArrowRight className="size-3" aria-hidden="true" />
                </Link>
              </p>
              {rest.length > 0 && (
                <ul className="flex flex-col gap-2">
                  {rest.map((g) => (
                    <GateRow key={g.key} productId={productId} gate={g} deliveryId={next.deliveryId} onChanged={onChanged} />
                  ))}
                </ul>
              )}
            </>
          ) : (
            <p className="text-sm text-muted-foreground">{place.quiet ? `Nothing waits to move here: ${localMoments(place.quiet)}.` : "Nothing waits to move here."}</p>
          )}
          {place.version && !next && (
            <Link href={`${releases}?v=${encodeURIComponent(place.version)}`} className="inline-flex w-fit items-center gap-0.5 text-sm text-primary hover:underline">
              Open {shownVersion(place.version, place.commit)} in Releases <ArrowRight className="size-3" aria-hidden="true" />
            </Link>
          )}
        </section>
        {place.target && (
          <section aria-label="Recent moves" className="flex flex-col gap-2">
            <SectionHead>Recent moves</SectionHead>
            {moves.length ? (
              <ul className="flex flex-col gap-1.5">
                {moves.map((m) => (
                  <li key={m.id} className="flex gap-3 text-sm">
                    <span className="w-20 shrink-0 font-mono text-2xs leading-5 text-muted-foreground">{sinceWords(m.at)}</span>
                    <span className="min-w-0">
                      <span className={m.tone === "current" ? "" : TONE[m.tone].text}>{localMoments(m.what)}</span> <Version repo={null} version={m.version} commit={m.commit} />
                      <span className="text-muted-foreground"> · {m.by}</span>
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">No delivery has moved it yet.</p>
            )}
            <button type="button" onClick={() => onHistory(place.target!)} className="flex min-h-11 w-fit items-center text-sm text-primary hover:underline lg:min-h-0">
              This place&apos;s history
            </button>
          </section>
        )}
      </div>
    </>
  );
}

function LandedPanel({ place }: { place: LandedPlace }) {
  const runs = place.version ? `Main is at ${shownVersion(place.version, /^[0-9a-f]{7,40}$/.test(place.version))}${place.since ? ` since ${sinceWords(place.since)}` : ""}.` : "Main can't be read here.";
  return (
    <>
      <PanelHead title={`${place.repo} main`} line={`${runs} ${place.line}.`} />
      <div className="flex flex-col gap-5 px-5 py-4">
        {place.building && (
          <section aria-label="Release build" className="flex flex-col gap-1">
            <SectionHead>Release build</SectionHead>
            <p className="text-sm text-primary">
              Building <span className="font-mono">{shownVersion(place.building.sha, true)}</span> since {sinceWords(place.building.startedAt)}
            </p>
          </section>
        )}
        <p className="text-sm text-muted-foreground">Nothing here follows main.</p>
      </div>
    </>
  );
}

/* ---------- History ---------- */

const CHIP_WORD: Record<Exclude<Chip, PlaceRung>, string> = { all: "All", outside: "Outside the ladder", unplaced: "No place yet" };

function chipOf(m: PlaceMove): Chip {
  return !m.placed ? "unplaced" : (m.rung ?? "outside");
}

function dayWords(at: string, now = new Date()): string {
  const d = new Date(at);
  const days = differenceInCalendarDays(now, d);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  return format(d, "EEEE d MMMM");
}

function History({
  data,
  chip,
  onChip,
  only,
  onOnly,
  asked,
  failure,
  onOlder,
}: {
  data: DeploymentsPayload;
  chip: Chip;
  onChip: (c: Chip) => void;
  only: string | null;
  onOnly: (t: string | null) => void;
  /** Older moves are asked for and not in yet. */
  asked: boolean;
  /** Why the last read failed, in `failureLine`'s words: with older moves asked, Show older asks again. */
  failure: string | null;
  onOlder: () => void;
}) {
  const reading = asked && failure === null;
  const places = allPlaces(data).filter((p) => p.target);
  const placeChip = (p: DeploymentPlace): Chip => {
    for (const g of data.groups) {
      if (g.outside.includes(p)) return "outside";
      for (const r of g.rungs) if (r.boxes.some((b) => b.places.includes(p))) return r.rung;
    }
    return "unplaced";
  };
  const chips: Chip[] = ["all", "staging", "production", "released", "outside", "unplaced"];
  const count = (c: Chip) => (c === "all" ? places.length : places.filter((p) => placeChip(p) === c).length);
  const moves = data.history.filter((m) => (chip === "all" || chipOf(m) === chip) && (!only || m.target === only));
  const days: { day: string; moves: PlaceMove[] }[] = [];
  for (const m of moves) {
    const day = dayWords(m.at);
    if (days.at(-1)?.day === day) days.at(-1)!.moves.push(m);
    else days.push({ day, moves: [m] });
  }
  const rungWord = (m: PlaceMove) => (!m.placed ? "No place yet" : m.rung ? RUNG_WORD[m.rung] : "Outside the ladder");
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Narrow by rung">
        {chips
          .filter((c) => c === "all" || count(c) > 0)
          .map((c) => (
            <FilterChip key={c} label={c === "all" || c === "outside" || c === "unplaced" ? CHIP_WORD[c] : RUNG_WORD[c]} n={count(c)} on={chip === c} onClick={() => onChip(c)} />
          ))}
        {only && (
          <button type="button" onClick={() => onOnly(null)} className="flex min-h-11 items-center gap-1 rounded-4xl bg-primary-soft px-2.5 text-xs text-primary lg:min-h-6">
            {/* Named by the target it shows, then what a press does (AFK-6858). */}
            {only}
            <span className="sr-only">: show every place</span> <X className="size-3" aria-hidden="true" />
          </button>
        )}
      </div>
      {moves.length === 0 ? (
        <p className="text-sm text-muted-foreground">{data.history.length === 0 ? "No delivery has moved any place yet." : "No move here yet."}</p>
      ) : (
        <>
          <table className="hidden w-full table-fixed overflow-hidden rounded-lg border border-border bg-card text-sm lg:table">
            <thead>
              <tr className="border-b border-border text-left text-2xs tracking-wide text-muted-foreground uppercase">
                <th scope="col" className="w-20 px-3 py-2 font-medium">When</th>
                <th scope="col" className="w-36 px-3 py-2 font-medium">Rung</th>
                <th scope="col" className="w-[18%] px-3 py-2 font-medium">Place</th>
                <th scope="col" className="w-[16%] px-3 py-2 font-medium">Version</th>
                <th scope="col" className="px-3 py-2 font-medium">What happened</th>
                <th scope="col" className="w-40 px-3 py-2 font-medium">By</th>
              </tr>
            </thead>
            {days.map((d) => (
              <tbody key={d.day}>
                <tr className="border-b border-border bg-muted/40">
                  <th scope="rowgroup" colSpan={6} className="px-3 py-1.5 text-left text-2xs font-medium tracking-wide text-muted-foreground uppercase">
                    {d.day}
                  </th>
                </tr>
                {d.moves.map((m) => (
                  <tr key={m.id} className="border-b border-border last:border-b-0">
                    <td className="px-3 py-2 font-mono text-2xs text-muted-foreground">{format(new Date(m.at), "HH:mm")}</td>
                    <td className="px-3 py-2">{rungWord(m)}</td>
                    <td className="px-3 py-2 [overflow-wrap:anywhere]">{m.place}</td>
                    <td className="px-3 py-2 [overflow-wrap:anywhere]">
                      <Version repo={m.repo} version={m.version} commit={m.commit} />
                    </td>
                    <td className="px-3 py-2">
                      <span className="flex items-start gap-1.5">
                        <ToneMark tone={m.tone} className="mt-0.5 size-3.5" />
                        <span className="[overflow-wrap:anywhere]">{localMoments(m.what)}</span>
                      </span>
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">{m.by}</td>
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 lg:hidden">
            {days.map((d) => (
              <section key={d.day} aria-label={d.day}>
                <BoxHead title={d.day} />
                <ul className="overflow-hidden rounded-lg border border-border bg-card">
                  {d.moves.map((m) => (
                    <li key={m.id} className="flex min-h-11 flex-col gap-0.5 border-b border-border px-3 py-2.5 last:border-b-0">
                      <span className="flex items-baseline justify-between gap-2">
                        <span className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">{m.place}</span>
                        <span className="shrink-0 font-mono text-2xs text-muted-foreground">{format(new Date(m.at), "HH:mm")}</span>
                      </span>
                      <span className="flex items-start gap-1.5 text-xs">
                        <ToneMark tone={m.tone} className="mt-0.5 size-3.5" />
                        <span className="[overflow-wrap:anywhere]">{localMoments(m.what)}</span>
                      </span>
                      <span className="text-2xs text-muted-foreground">
                        {rungWord(m)} · <Version repo={m.repo} version={m.version} commit={m.commit} /> · {m.by}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </>
      )}
      {data.historyMore && (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-xs text-muted-foreground">{`These are the newest ${data.history.length.toLocaleString("en-GB")} moves, and older ones follow.`}</p>
          {asked && failure !== null && <ReadFailed inline className="text-xs" failure={failure} name="Older moves" />}
          <Button variant="outline" size="sm" disabled={reading} focusableWhenDisabled onClick={onOlder}>
            {reading && <LoaderCircle className="animate-spin" aria-hidden="true" />}
            {reading ? "Reading older moves…" : "Show older moves"}
          </Button>
        </div>
      )}
    </div>
  );
}
