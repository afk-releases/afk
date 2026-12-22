"use client";

import Link from "next/link";
import { ArrowRight, ChevronRight, CircleX, TriangleAlert } from "lucide-react";
import { format } from "date-fns/format";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { type InboxKind, type LookItem, type OverviewNow, type OverviewRead, type OverviewWeek, type ReadyHold } from "@/lib/domain/delivery-chains";
import { ROLE_LABEL } from "@/lib/domain/jobs";
import { useDetail } from "@/lib/client-data";
import { pageHref, scopeParams, type Scope } from "@/lib/scope";
import { formatSpendUsd } from "@/lib/spend-figures";
import { aheadWords, fullWords, noRoomWords, pausedWords, queueWords } from "@/lib/hold-words";
import type { TargetQuality } from "@/lib/quality-target-types";
import { targetWords } from "@/lib/target-words";
import { durationDelta, Sparkline, speedShort, tileDuration } from "./MetricsView";
import RefText from "./RefText";
import { refList } from "./status-words";

/**
 * Overview's dashboard (AFK-981, part P4 of AFK-977's plan): three bands at
 * every scope — Now, This week and Worth a look — read from `/api/overview`
 * (AFK-979), with what the scope is made of below them on each page.
 *
 * Overview never acts: every tile and row links into the page that owns its
 * figure, at the scope. Needs you holds two links, its heading and figure to
 * the Inbox and its line's waiting explorations to Explorations, so it is
 * not one anchor.
 *
 * The column is 1040 px rather than the 768 px page shell, to fit four
 * tiles, and the figures are 20 px, the chrome's ceiling, rather than
 * Metrics' 30 px: both departures from DESIGN.md, noted there.
 */
export function useOverview(scope: Scope) {
  return useDetail<OverviewRead>(`/api/overview?${scopeParams(scope)}`);
}

/** The page's column: wider than the page shell, to fit four tiles. */
export const OVERVIEW_COLUMN = "mx-auto flex w-full max-w-[1040px] flex-col gap-5 px-4 py-5 lg:px-6";

/** A band's or a section's heading, with what sits on its right. */
export function SectionHead({ id, title, aside }: { id: string; title: string; aside?: React.ReactNode }) {
  return (
    <div className="mb-2 flex min-h-5 items-baseline gap-3">
      <h2 id={id} className="text-2xs font-medium tracking-wide text-muted-foreground uppercase max-lg:text-xs">
        {title}
      </h2>
      {aside && <span className="ml-auto flex items-baseline gap-3 text-xs text-muted-foreground">{aside}</span>}
    </div>
  );
}

/** A text link with an arrow, as a band's aside or a row's way out. */
function ArrowLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Link href={href} className="-my-2.5 inline-flex min-h-11 items-center gap-1 text-xs text-primary hover:underline lg:my-0 lg:min-h-6">
      {children}
      <ArrowRight className="size-3" aria-hidden />
    </Link>
  );
}

/**
 * The three bands. On a product's own Overview a condition's row goes down
 * the page, to the Releases or Repos card that deals with it, rather
 * than back to the page it is on.
 */
export function OverviewBands({ scope, read }: { scope: Scope; read: OverviewRead }) {
  return (
    <>
      <NowBand scope={scope} now={read.now} />
      <WeekBand scope={scope} week={read.week} />
      <LookBand scope={scope} items={read.worthALook} />
    </>
  );
}

/* ---------------------------------------------------------------------------
 * Now.
 * ------------------------------------------------------------------------- */

const panel = "rounded-lg border border-border bg-card";
const tileHead = "text-2xs font-medium tracking-wide text-muted-foreground uppercase max-lg:text-xs";
const figure = "text-xl leading-tight font-semibold tabular-nums";

const KIND_WORD: Record<InboxKind | "click_op", [string, string]> = {
  question: ["question", "questions"],
  ask: ["ask", "asks"],
  click_op: ["click op", "click ops"],
  amendment: ["amendment", "amendments"],
  stuck: ["stuck", "stuck"],
  demo: ["kick-off", "kick-offs"],
  by_eye: ["device check", "device checks"],
  alert: ["alert", "alerts"],
  held: ["held setting", "held settings"],
  guardrail: ["guardrail change", "guardrail changes"],
  limit: ["account out of usage", "accounts out of usage"],
  reset: ["reset to use", "resets to use"],
  proposal: ["proposal", "proposals"],
  place_next: ["to place in your Plan", "to place in your Plan"],
  journey: ["journey to accept", "journeys to accept"],
  still: ["still to accept", "stills to accept"],
  let_through: ["failure to let through", "failures to let through"],
  team: ["team waiting on you", "teams waiting on you"],
  new_team: ["new team to add", "new teams to add"],
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const ago = (iso: string) => formatDistanceToNowStrict(new Date(iso));

function NowBand({ scope, now }: { scope: Scope; now: OverviewNow }) {
  return (
    <section aria-labelledby="h-now">
      <SectionHead id="h-now" title="Now" />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <NeedsYouTile scope={scope} needs={now.needsYou} />
        <Tile label="Working" href={pageHref("activity", scope)} value={String(now.working.sessions)}>
          {workingLine(now.working)}
        </Tile>
        <Tile label="Up next" href={pageHref("activity", scope)} value={String(now.ready.upNext ?? now.ready.count)}>
          <RefText text={readyLine(now.ready)} />
        </Tile>
        <Tile label="Landed today" href={pageHref("activity", scope)} value={String(now.landedToday.landings)}>
          <RefText text={landedLine(now.landedToday)} />
        </Tile>
      </div>
    </section>
  );
}

/**
 * One of Now's tiles: its heading and figure are one link, its line says
 * what the figure is made of. Without `href` they are plain text, for a
 * figure no page lists (an unmanaged product's, AFK-2658).
 */
export function Tile({
  label,
  href,
  value,
  warn = false,
  children,
}: {
  label: string;
  href?: string;
  value: string;
  warn?: boolean;
  children: React.ReactNode;
}) {
  const figureLine = <span className={`${figure} ${warn ? "text-warning" : ""}`}>{value}</span>;
  return (
    <section aria-label={label} className={`${panel} flex min-w-0 flex-col gap-1 px-3.5 py-3`}>
      {href ? (
        <Link href={href} className="group flex flex-col gap-1">
          <span className="flex items-center gap-2">
            <h3 className={tileHead}>{label}</h3>
            <ArrowRight className="ml-auto size-3.5 text-muted-foreground group-hover:text-foreground" aria-hidden />
          </span>
          {figureLine}
        </Link>
      ) : (
        <div className="flex flex-col gap-1">
          <h3 className={tileHead}>{label}</h3>
          {figureLine}
        </div>
      )}
      <span className="text-xs text-muted-foreground">{children}</span>
    </section>
  );
}

export function NeedsYouTile({ scope, needs }: { scope: Scope; needs: OverviewNow["needsYou"] }) {
  // A kind a later release sends reads as items (2.5), never as a throw.
  const parts = needs.kinds.map((k) => plural(k.count, ...((KIND_WORD as Partial<Record<string, [string, string]>>)[k.kind] ?? ["item", "items"])));
  const explorations = needs.explorations > 0 && (
    <Link
      href={pageHref("explorations", scope)}
      // Its line by itself where no Inbox kind comes before it, so a control,
      // 44pt below lg (AFK-2089); after one it is a link inline in words.
      className={`underline underline-offset-2 hover:text-foreground ${parts.length > 0 ? "" : "inline-flex min-h-11 items-center lg:inline lg:min-h-0"}`}
    >
      {needs.explorations === 1 ? "1 exploration waits" : `${needs.explorations} explorations wait`} on your turn
    </Link>
  );
  return (
    <Tile label="Needs you" href={pageHref("inbox", scope)} value={String(needs.count)} warn={needs.count > 0}>
      {needs.count === 0 && !explorations ? (
        "Nothing waits on you."
      ) : (
        <>
          {parts.join(" · ")}
          {explorations ? (
            <>
              {parts.length > 0 && ", and "}
              {explorations}.
            </>
          ) : (
            <>
              .{needs.oldestAt && ` The oldest has waited ${ago(needs.oldestAt)}.`}
            </>
          )}
        </>
      )}
    </Tile>
  );
}

/**
 * Beneath Working's figure (AFK-1274): its Do slots — `4 of 4 Do slots` at
 * All clients on a Mac, where the one cell has a ceiling, and `3 Do
 * sessions` at a client or a product, or on a hub; and `3 running, 2
 * waiting in Local cell` where the scope's cell is placed by Kubernetes.
 */
export function workingLine(working: OverviewNow["working"]): string {
  if (working.cap !== null) return `${working.live} of ${working.cap} Do slots`;
  // A cell placed by Kubernetes (AFK-2627): its pods, running and waiting.
  if (working.queue) return `${queueWords(working.queue)} in ${working.queue.cell}`;
  return plural(working.live, "Do session");
}

function names(products: { name: string }[]): string {
  if (products.length <= 2) return products.map((p) => p.name).join(" and ");
  return `${products[0].name} and ${products.length - 1} more`;
}

/** What one hold says, as a sentence. */
export function holdLine(h: ReadyHold): string {
  switch (h.kind) {
    // A hold a queued card or the Held pill also names is said in their words (AFK-1111).
    case "cap":
      return `${h.count} held while ${fullWords(h.cell, h.cap)}.`;
    case "no-room":
      return `${noRoomWords(h.cell)}.`;
    case "room":
      return `${h.count} held: ${aheadWords(h.cell, h.ahead)}.`;
    case "room-kept":
      return `${h.count} held: ${h.line}. Smaller work still starts.`;
    case "paused":
      return `${h.count} held while ${pausedWords(h.cell)}.`;
    case "account":
      // A paid account names its budget or its provider's stop (AFK-840).
      if (h.stop) return `${h.count} held: ${h.stop}.`;
      return `${h.count} held until ${h.accountName}'s week resets.`;
    case "ceiling":
      return `${h.count} held by ${names(h.products)}'s spend ceiling.`;
    case "holder":
      return `${h.count} ${h.count === 1 ? "needs an account its owner may use" : "need an account their owner may use"}.`;
    case "pace":
      // One product says why, as its pace says it; several are named.
      if (h.products.length === 1) return `${h.count} held by ${h.products[0].name}'s pace: ${h.products[0].line}.`;
      return `${h.count} held by the paces of ${names(h.products)}.`;
    case "meter": {
      // Tier-1 upkeep the guard let past is named beside it (AFK-3084), with nothing else held or some.
      const anyway = h.started?.length ? ` ${refList(h.started)} started anyway, as tier-1 upkeep.` : "";
      if (h.count === 0) return `${h.line[0].toUpperCase()}${h.line.slice(1)}.${anyway}`;
      return `${h.count} held: ${h.line}.${anyway}`;
    }
    case "stalled": {
      // The read names what they wait on at All only; below it, their needs.
      if (h.on.length === 0) return `${h.count} stalled on ${h.count === 1 ? "the todos it needs" : "the todos they need"}.`;
      const on = h.on.slice(0, 2).join(", ") + (h.on.length > 2 ? ` and ${h.on.length - 2} more` : "");
      return `${h.count} stalled on ${on}.`;
    }
  }
}

/**
 * The Up next tile's line (AFK-1184, AFK-3593): what holds the order, or
 * what's next. The run-out went with Plan's run-out line (AFK-3553's
 * decided 4).
 */
function readyLine(ready: OverviewNow["ready"]): string {
  const held = ready.held.map(holdLine).join(" ");
  if (ready.held.some((h) => h.count > 0)) return held;
  // Only what started past the meter guard is said (AFK-3084): what's next follows it.
  const said = held ? `${held} ` : "";
  // As drawn, "next AFK-1862"; capitalised where it follows a sentence.
  if (ready.next) return `${said}${said ? "Next" : "next"} ${ready.next}`;
  return ready.count === 0 ? `${said}Nothing in your Plan can start.` : said.trim();
}

function landedLine(landed: OverviewNow["landedToday"]): string {
  const deliveries =
    landed.deliveries > 0 ? `And ${plural(landed.deliveries, "delivery", "deliveries")}. ` : "";
  const last = landed.last;
  if (!last) return "Nothing yet today.";
  const when = ago(last.at);
  if (last.kind === "landing") return `${deliveries}The last, ${last.ref}, landed ${when} ago.`;
  return `${deliveries}The last, a delivery to ${last.target}, went ${when} ago.`;
}

/* ---------------------------------------------------------------------------
 * This week.
 * ------------------------------------------------------------------------- */

interface Yardstick {
  label: string;
  value: string;
  spark: (number | null)[];
  /** The move on last week, long and short, and whether it went the good way. */
  move: { long: string; short: string; better: boolean | null } | null;
  detail: string;
  /** The section of Metrics it opens at, where it has one of its own. */
  section?: string;
}

/** The move between two figures, worded by `say`; null where either week has none. */
function moveOf(
  now: number | null,
  before: number | null,
  say: (d: number) => string,
  lowerIsBetter: boolean,
): Yardstick["move"] {
  if (now === null || before === null) return null;
  const d = now - before;
  if (Math.abs(d) < 1e-9) return { long: "Level with last week", short: "Level", better: null };
  const short = `${d > 0 ? "Up" : "Down"} ${say(Math.abs(d))}`;
  return { long: `${short} on last week`, short, better: lowerIsBetter ? d < 0 : d > 0 };
}

/** A duration's move on last week, worded as Speed's tiles word it (AFK-3734): "Up from 40 min last week". */
function durationMove(now: number | null, before: number | null): Yardstick["move"] {
  const moved = durationDelta(now, before, tileDuration, tileDuration);
  return moved.delta && { long: moved.delta.long, short: speedShort(moved), better: moved.better };
}

const pct = (n: number, of: number) => (of > 0 ? Math.round((n / of) * 100) : null);

/** The goals' own yardstick: hands-off, lead time, Start to close and cost per done todo, each over six weeks. */
export function yardsticks(week: OverviewWeek): Yardstick[] {
  const last = week.handsOff.length - 1;
  const rates = week.handsOff.map((w) => pct(w.handsOff, w.ended));
  const hands = week.handsOff[last];
  const lead = week.leadTime[last];
  const leads = week.leadTime.map((w) => w.ms);
  const span = week.startToClose[last];
  const spans = week.startToClose.map((w) => w.ms);
  const cost = week.costPerDone[last];
  const costs = week.costPerDone.map((w) => w.usd);
  return [
    {
      label: "Hands-off",
      value: rates[last] === null ? "—" : `${rates[last]}%`,
      spark: rates,
      move: moveOf(rates[last], rates[last - 1] ?? null, (d) => plural(d, "point"), false),
      detail:
        hands.ended === 0
          ? "No Do session has finished this week."
          : `${hands.handsOff} of ${plural(hands.ended, "Do session")} finished without anyone.`,
    },
    {
      label: "Lead time",
      value: lead.ms === null ? "—" : tileDuration(lead.ms),
      spark: leads,
      move: durationMove(lead.ms, leads[last - 1] ?? null),
      detail: lead.count === 0 ? "No todo with a Do was done this week." : `Median from filed to done, over ${plural(lead.count, "todo")}.`,
    },
    {
      // Line speed's figure (AFK-2374), worded as Speed's own tile words it.
      label: "Start to close",
      value: span.ms === null ? "—" : tileDuration(span.ms),
      spark: spans,
      move: durationMove(span.ms, spans[last - 1] ?? null),
      detail: span.count === 0 ? "No todo with a Do was done this week." : `Median from the first Do to done, over ${plural(span.count, "todo")}.`,
      section: "speed",
    },
    {
      label: "Cost per done todo",
      value: cost.usd === null ? "—" : formatSpendUsd(cost.usd),
      spark: costs,
      move: moveOf(cost.usd, costs[last - 1] ?? null, (d) => formatSpendUsd(d), true),
      detail: cost.count === 0 ? "No todo with spend of its own was done this week." : `Median of ${plural(cost.count, "todo")} done, at API list price.`,
    },
  ];
}

const tone = (better: boolean | null) =>
  better === null ? "text-muted-foreground" : better ? "text-success" : "text-warning";

/**
 * At a product, the spend in its account's running window beside its ceiling,
 * each its own reading. The window isn't the band's Monday week, so the figure
 * says when it started, by its date as Spend names it (AFK-3212).
 */
function spendAside(week: OverviewWeek): string | null {
  if (!week.spend) return null;
  const now = week.spend.windows[week.spend.windows.length - 1];
  const spent = now
    ? `${formatSpendUsd(now.usd)} spent since ${format(new Date(now.startsAt), "EEE d MMM, HH:mm")}`
    : "Nothing spent yet";
  const c = week.spend.ceiling;
  if (!c) return `${spent} · no ceiling set`;
  return `${spent} · ${formatSpendUsd(c.readingUsd ?? 0)} of a ${formatSpendUsd(c.capUsd, "whole")} ceiling, last 7 days`;
}

function WeekBand({ scope, week }: { scope: Scope; week: OverviewWeek }) {
  const metrics = pageHref("metrics", scope);
  const spend = spendAside(week);
  const sticks = yardsticks(week);
  return (
    <section aria-labelledby="h-this-week">
      <SectionHead
        id="h-this-week"
        title="This week"
        aside={
          spend !== null ? (
            <>
              <span className="max-lg:hidden">{spend}</span>
              <ArrowLink href={pageHref("spend", scope)}>Spend</ArrowLink>
            </>
          ) : (
            <ArrowLink href={metrics}>Metrics</ArrowLink>
          )
        }
      />
      {spend !== null && <p className="-mt-1 mb-2 text-xs text-muted-foreground lg:hidden">{spend}</p>}
      {/* Desk: four tiles. Phone: rows. */}
      <div className="grid grid-cols-4 gap-3 max-lg:hidden">
        {sticks.map((s) => (
          <Link key={s.label} href={s.section ? `${metrics}#${s.section}` : metrics} className={`${panel} flex min-w-0 flex-col gap-1 px-3.5 py-3 hover:border-muted-foreground`}>
            <h3 className={tileHead}>{s.label}</h3>
            <span className="flex items-end justify-between gap-2">
              <span className={figure}>{s.value}</span>
              <Sparkline values={s.spark} />
            </span>
            {s.move && <span className={`text-xs ${tone(s.move.better)}`}>{s.move.long}</span>}
            <span className="text-xs text-muted-foreground">{s.detail}</span>
          </Link>
        ))}
      </div>
      <ul className={`${panel} divide-y divide-border lg:hidden`}>
        {sticks.map((s) => (
          <li key={s.label}>
            <Link href={s.section ? `${metrics}#${s.section}` : metrics} className="flex min-h-14 items-center gap-3 px-3.5 py-2.5">
              <span className="min-w-0 flex-1">
                <span className="block text-base">{s.label}</span>
                {s.move && <span className={`block text-sm ${tone(s.move.better)}`}>{s.move.short}</span>}
              </span>
              <span className="text-lg font-semibold tabular-nums">{s.value}</span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ---------------------------------------------------------------------------
 * Worth a look.
 * ------------------------------------------------------------------------- */

/**
 * What a condition says, and where it is dealt with from this scope. A
 * told-once finding is worded by the server (`finding-words.ts`, AFK-2562),
 * whatever its reading, and so is one of a kind a later release added, where
 * it carries a `row`; one that carries none is drawn by nothing.
 */
export function lookRow(item: LookItem, scope: Scope): { text: string; when: string | null; href: string; label: string } | null {
  const here = scope.kind === "product";
  const whose = (name: string) => (here ? "The" : `${name}'s`);
  const since = item.since ? `${ago(item.since)} ago` : null;
  switch (item.kind) {
    case "account": {
      const resets = item.resetsAt ? new Date(item.resetsAt) : null;
      const back = item.pool?.backAt ? new Date(item.pool.backAt) : null;
      const held = item.pool
        ? item.held > 0
          ? ` ${plural(item.held, "queued todo")} can't start while every account in ${item.pool.name}'s pool is out of room${back ? `, until ${format(back, "EEE d MMM 'at' HH:mm")}` : ""}.`
          : ""
        : item.held > 0 && resets
          ? ` ${plural(item.held, "queued todo")} can't start until it resets on ${format(resets, "EEE d MMM 'at' HH:mm")}.`
          : "";
      return {
        text: item.credits
          ? `${item.accountName}'s Kiro seat has used ${Math.round(item.percent)}% of the month's credits.${held}`
          : `${item.accountName}'s Claude subscription has used ${Math.round(item.percent)}% of the week.${held}`,
        when: resets ? `${formatDistanceToNowStrict(resets)} left` : null,
        href: item.href,
        label: "Model accounts",
      };
    }
    case "landing":
      return {
        text: `${whose(item.productName)} last landing on ${item.repo} failed ${item.failed} of ${plural(item.checks, "check")}.`,
        when: since,
        href: here ? "#repos" : item.href,
        label: here ? "Repos" : item.productName,
      };
    case "delivery":
      return {
        text: here
          ? `The last delivery to ${item.target} ${item.interrupted ? "was interrupted before it finished" : "failed"}.`
          : `${item.productName}'s last delivery to ${item.target} ${item.interrupted ? "was interrupted before it finished" : "failed"}.`,
        when: since,
        href: here ? pageHref("releases", scope) : item.href,
        label: here ? "Releases" : item.productName,
      };
    case "finding":
      return { text: item.row.text, when: since, href: item.href, label: item.row.label };
    case "checkout":
      return {
        text: `${item.productName} has no checkout yet.`,
        when: since,
        href: here ? "#repos" : item.href,
        label: here ? "Repos" : item.productName,
      };
  }
  // A kind a later release added: drawn by its `row` where it carries one.
  return laterRow(item, since);
}

/** A condition of a kind this release doesn't know, by the `row` and `href` it carries, or null. */
function laterRow(item: unknown, when: string | null): { text: string; when: string | null; href: string; label: string } | null {
  const later = item as { row?: { text?: unknown; label?: unknown }; href?: unknown };
  const text = later.row?.text;
  const label = later.row?.label;
  const href = later.href;
  if (typeof text !== "string" || typeof label !== "string" || typeof href !== "string") return null;
  return { text, when, href, label };
}

function LookBand({ scope, items }: { scope: Scope; items: LookItem[] }) {
  const rows = items.flatMap((item) => {
    const row = lookRow(item, scope);
    return row ? [{ item, row }] : [];
  });
  return (
    <section aria-labelledby="h-worth-a-look">
      <SectionHead id="h-worth-a-look" title="Worth a look" />
      {rows.length === 0 ? (
        <p className={`${panel} px-3.5 py-3 text-sm text-muted-foreground`}>All quiet.</p>
      ) : (
        <ul className={`${panel} divide-y divide-border`}>
          {rows.map(({ item, row }) => {
            const failed = item.kind === "landing";
            const Icon = failed ? CircleX : TriangleAlert;
            return (
              <li key={item.key}>
                <Link href={row.href} className="group flex min-h-11 items-start gap-3 px-3.5 py-2.5">
                  <Icon className={`mt-0.5 size-4 shrink-0 ${failed ? "text-destructive" : "text-warning"}`} aria-hidden />
                  <span className="min-w-0 flex-1 text-sm">
                    {row.text}
                    {row.when && <span className="block text-xs text-muted-foreground lg:hidden">{row.when}</span>}
                  </span>
                  {row.when && <span className="shrink-0 text-xs text-muted-foreground max-lg:hidden">{row.when}</span>}
                  <span className="inline-flex shrink-0 items-center gap-1 text-xs text-primary group-hover:underline max-lg:hidden">
                    {row.label}
                    <ArrowRight className="size-3" aria-hidden />
                  </span>
                  <ChevronRight className="mt-0.5 size-4 shrink-0 text-muted-foreground lg:hidden" aria-hidden />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/* ---------------------------------------------------------------------------
 * Below the bands: the rows each scope is made of.
 * ------------------------------------------------------------------------- */

/** A figure in a row, a dash for none, peach where something waits on you. */
export function Count({ n, warn = false }: { n: number; warn?: boolean }) {
  if (n === 0) return <span className="text-muted-foreground">—</span>;
  return <span className={warn ? "text-warning" : ""}>{n}</span>;
}

/**
 * A row's spend in its account's running window, and the date that window
 * started on a line beneath, so every row breaks in one place (AFK-3212).
 */
export function weekUsd(usd: number | null, since: string | null) {
  if (usd === null) return <span className="text-muted-foreground">—</span>;
  return (
    <>
      {formatSpendUsd(usd)}
      {since && <span className="block text-xs text-muted-foreground">since {format(new Date(since), "d MMM")}</span>}
    </>
  );
}
