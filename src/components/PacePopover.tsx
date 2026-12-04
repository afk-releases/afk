"use client";

import ScheduleAgeLine from "./ScheduleAgeLine";
import { useEffect, useRef, useState } from "react";
import { ChevronDown, Gauge, Info, Minus, Plus } from "lucide-react";
import { useDetail } from "@/lib/client-data";
import { cellLimit, dollars, HELD_AT_ZERO, holdsAtZero, keepWords, landerLimit, movedDates, paceFigure, paceOffer, paceStep, poolLimit, sevenDays, stepped } from "@/lib/pace-words";
import type { PaceHorizon, PaceView } from "@/lib/pace-view-types";
import { uncappedFigure } from "@/lib/spend-format";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useWrite } from "./useWrite";
import Loading, { ReadFailed } from "./Loading";
import { usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";

/** The gauge's three parts, as the legend names them. */
const TODOS = "bg-primary";
const OVERHEAD = "bg-primary/45";
const LEFT = "bg-border";

/** How many moved dates the popover lists before it counts the rest. */
const MOVES_SHOWN = 5;

/**
 * The pace popover (AFK-1187, redrawn by AFK-3595 to the Plan design's pace
 * board): a product's dollars a day, counted over any seven days. It shows
 * the last seven days against a week at the pace, split into Dos and
 * Verify, explorations and roles, and what is left; the account's week; and
 * a stepper whose dates move before you choose. Stepping is a what-if that
 * changes nothing: the page behind reads the tried pace through `onTrying`
 * and redraws at it, and only Use … a day stores it. Where the cell, a
 * lander or the subscription pool caps the pace, it says so.
 * Setting it is an Admin's of the product (AFK-1267): anyone else may try a
 * pace, and is told who sets it rather than offered a Use that is refused.
 */
export default function PacePopover({
  productId,
  onTrying,
  onTried,
  className,
  brief = false,
}: {
  productId: string;
  /** The pace being tried, or null when nothing is: the page redraws at it. */
  onTrying?: (perDay: number | null) => void;
  /** The order at the tried pace once it is read, or null: Backlog redraws its starts and horizons from it (AFK-1186). */
  onTried?: (tried: PaceHorizon | null) => void;
  className?: string;
  /** A phone's header (AFK-3148): the dollars alone on the button, its why said only to a screen reader. */
  brief?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [trying, setTrying] = useState<number | null>(null);
  // The what-if is read once the stepper settles, not on every press.
  const [asked, setAsked] = useState<number | null>(null);
  useEffect(() => {
    const t = setTimeout(() => setAsked(trying), 200);
    return () => clearTimeout(t);
  }, [trying]);
  // A try ends with the button that holds it (AFK-9831): the pace changes
  // place as a phone turns or a window crosses `lg`, and the page behind
  // never reads at a pace no button shows.
  const ends = useRef({ onTrying, onTried });
  ends.current = { onTrying, onTried };
  useEffect(
    () => () => {
      ends.current.onTrying?.(null);
      ends.current.onTried?.(null);
    },
    [],
  );
  const base = `/api/products/${encodeURIComponent(productId)}/pace`;
  const { data: view, failure, refresh } = useDetail<PaceView>(asked !== null ? `${base}?try=${asked}` : base);
  // The press whose write is out: it reads Running unpaced… or Using… and locks, keeping focus, until afk answers (AFK-10591).
  const [saving, setSaving] = useState<Saving>(null);
  // An Admin's of the product, as the route's need says: anyone else tries a pace and sets none.
  const send = useWrite("PUT", base, productId);
  const sets = send !== null;

  const tryPace = (n: number | null) => {
    setTrying(n);
    onTrying?.(n);
  };
  const close = () => {
    setOpen(false);
    tryPace(null);
  };
  // The presses' row says a refusal under itself, through the `saying` it hands in (AFK-11246).
  const choose = async (perDay: number | null, saying: Saying) => {
    if (!send) return;
    setSaving(perDay === null ? "unpaced" : "use");
    const res = await saying("Couldn't set the pace", send({ body: { usdPerDay: perDay } }));
    // Using… or Running unpaced… stands until the pace is read back, so the popover closes on the new pace, never the old.
    if (res.ok) await refresh();
    setSaving(null);
    if (res.ok) close();
  };

  const perDay = view?.perDay ?? 0;
  // The pace itself, never rounded, until one is tried (AFK-3282): a quiet product's $1.66 reads $1.66.
  const shown = trying ?? perDay;
  const step = paceStep(perDay > 0 ? perDay : (view?.lastWeek ?? 0));
  const tried = trying !== null && view?.tried && view.tried.perDay === trying ? view : null;
  const triedHorizon = tried?.tried ?? null;
  useEffect(() => onTried?.(triedHorizon), [triedHorizon, onTried]);
  // A $0 pace, tried or chosen, holds every new start (AFK-11299): no date of it to move, and no limit past it.
  const holds = view != null && holdsAtZero(shown, trying, view.chosen);
  // Where the cell, not the pace, is the limit (AFK-1445): at the pace shown, tried or its own.
  // A repo's lander, where it keeps up with less, takes its place (AFK-2472), and the subscription pool, where it holds the starts, both (AFK-3149).
  const limit = view && !holds ? (poolLimit(view, triedHorizon ?? view.now) ?? landerLimit(view, shown) ?? cellLimit(view, shown)) : null;
  // The last seven days against a week at the pace shown: a tried one's what's left is a what-if too.
  const week = view ? sevenDays(view, shown) : null;

  return (
    <Popover open={open} onOpenChange={(o) => (o ? setOpen(true) : close())}>
      <PopoverTrigger
        render={
          <Button variant="outline" size="sm" className={cn("gap-1.5 tabular-nums", open && "bg-muted", className)}>
            <Gauge className="size-3.5" aria-hidden />
            <span>
              <PaceLabel view={view} trying={trying} failure={failure} brief={brief} />
            </span>
            <ChevronDown className="size-3" aria-hidden />
          </Button>
        }
      />
      <PopoverContent align="end" className="w-[380px] gap-3 p-4" aria-labelledby="pace-title">
        <div>
          <h2 id="pace-title" className="text-sm font-medium">
            Pace
          </h2>
          <p className="text-xs text-muted-foreground">
            Counted over any seven days.{!sets && " Trying a pace changes nothing. An Admin of this product sets it."}
          </p>
        </div>
        <ScheduleAgeLine age={view?.age} shows="these dates are from the last reading" />

        {!view && failure && trying === null && <ReadFailed failure={failure} name="The pace" className="text-xs" />}

        {week && (
          <div className="text-xs">
            <div className="flex items-baseline justify-between gap-3">
              <span>Last 7 days</span>
              <span className="font-mono tabular-nums">{week.figure}</span>
            </div>
            <div className="relative mt-2 h-2 overflow-hidden rounded-full bg-border" role="img" aria-label={week.label}>
              <i className={cn("absolute inset-y-0 left-0", TODOS)} style={{ width: `${week.shares.todos * 100}%` }} />
              <i
                className={cn("absolute inset-y-0", OVERHEAD)}
                style={{ left: `${week.shares.todos * 100}%`, width: `${week.shares.overhead * 100}%` }}
              />
            </div>
            <dl className="mt-2.5 grid grid-cols-[10px_1fr_auto] items-center gap-x-2 gap-y-1.5">
              <i className={cn("size-2.5 rounded-sm", TODOS)} aria-hidden />
              <dt>Dos and Verify</dt>
              <dd className="font-mono tabular-nums">{dollars(week.todosUsd)}</dd>
              <i className={cn("size-2.5 rounded-sm", OVERHEAD)} aria-hidden />
              <dt>Explorations and roles</dt>
              <dd className="font-mono tabular-nums">{dollars(week.overheadUsd)}</dd>
              {shown > 0 && (
                <>
                  <i className={cn("size-2.5 rounded-sm", LEFT)} aria-hidden />
                  <dt>Left</dt>
                  <dd className="font-mono tabular-nums">{dollars(week.left)}</dd>
                </>
              )}
            </dl>
          </div>
        )}

        {view?.account && (
          <div className="flex items-baseline justify-between gap-3 text-xs">
            <span className="min-w-0">
              {view.account.kind === "credits"
                ? view.account.uncapped
                  ? `${view.account.name}'s Kiro seat: ${uncappedFigure(view.account.uncapped)} this month, with no cap`
                  : `${view.account.name}'s Kiro seat has used ${Math.round(view.account.usedPercent ?? 0)}% of the month's credits`
                : `${view.account.name}'s ${view.account.kind === "subscription" ? "subscription" : "budget"}`}
            </span>
            <span className="shrink-0 whitespace-nowrap tabular-nums">
              {view.account.kind === "credits"
                ? `${view.account.throughPercent}% of the month gone`
                : view.account.usedPercent !== null
                ? `${Math.round(view.account.usedPercent)}% used · ${view.account.throughPercent}% of the week gone`
                : `${view.account.throughPercent}% of the week gone`}
            </span>
          </div>
        )}

        <div className="-mx-4 border-t border-border" />

        <div role="group" aria-label="Spend a day" className="flex items-center gap-2">
          <Button
            variant="outline"
            size="icon"
            aria-label={`Lower by ${dollars(step)}`}
            disabled={!view || shown <= 0}
            onClick={() => tryPace(stepped(shown, step, false))}
          >
            <Minus className="size-3.5" />
          </Button>
          <output aria-live="polite" className="flex h-8 flex-1 items-center justify-center rounded-md border border-border font-mono text-sm tabular-nums">
            {/* Where the first read failed, the line above says so, and the value draws no figure (AFK-4652). */}
            {!view && trying === null ? (failure ? "—" : <Loading inline className="text-[length:inherit]" />) : paceFigure(shown, holds)}
          </output>
          <Button variant="outline" size="icon" aria-label={`Raise by ${dollars(step)}`} disabled={!view} onClick={() => tryPace(stepped(shown, step, true))}>
            <Plus className="size-3.5" />
          </Button>
        </div>

        {limit && (
          <div className="flex gap-2 rounded-md bg-muted p-3 text-xs leading-normal">
            <Info className="mt-0.5 size-3.5 flex-none text-muted-foreground" aria-hidden />
            <p>{limit}</p>
          </div>
        )}

        {holds && <p className="text-xs text-muted-foreground">{HELD_AT_ZERO}</p>}

        {trying !== null && trying > 0 && <TriedDates trying={trying} view={view} tried={tried} failure={failure} />}

        {sets && <PaceActions view={view} trying={trying} saving={saving} choose={choose} tryPace={tryPace} />}
      </PopoverContent>
    </Popover>
  );
}

/** What follows the figure on the button where a phone's header has no room for it: said to a screen reader alone (AFK-3148). */
function Aside({ brief, children }: { brief: boolean; children: string }) {
  return <span className={brief ? "sr-only" : undefined}>{children}</span>;
}

/**
 * The Pace button's words: the tried pace, the chosen one, Dos held at a
 * chosen $0 (AFK-11299, as Terms names what waits, never No pace, which is a
 * product nothing holds), else the last seven days' rate.
 */
function PaceLabel({ view, trying, failure, brief }: { view: PaceView | null | undefined; trying: number | null; failure: string | null | undefined; brief: boolean }) {
  if (trying !== null) {
    return (
      <>
        <b className="font-medium">{dollars(trying)}</b> a day<Aside brief={brief}> · trying</Aside>
      </>
    );
  }
  // Until the pace answers, nothing is known of it, so the button claims no pace (AFK-4708).
  // A first read that failed names the button plainly and says why inside the popover, never inside the trigger (AFK-4652).
  if (!view) return failure ? "Pace" : <Loading inline className="text-[length:inherit]" />;
  if (view.chosen === 0) {
    return (
      <>
        Dos held<Aside brief={brief}> · $0 a day</Aside>
      </>
    );
  }
  const figure = view.chosen ?? view.perDay;
  if (!(figure > 0)) return "No pace yet";
  return (
    <>
      <b className="font-medium">{dollars(figure)}</b> a day{view.chosen === null && <Aside brief={brief}> · last 7 days</Aside>}
    </>
  );
}

/** The dates a tried pace moves, once they are read (AFK-3595). */
function TriedDates({ trying, view, tried, failure }: { trying: number; view: PaceView | null | undefined; tried: PaceView | null; failure: string | null | undefined }) {
  if (!tried) {
    if (failure) return <ReadFailed failure={failure} name={`The dates at ${dollars(trying)} a day`} className="text-xs" />;
    return <p className="text-xs text-muted-foreground">{!view ? <Loading inline className="text-xs" /> : view.now ? "Working it out…" : "Nothing is placed to move."}</p>;
  }
  const moves = movedDates(tried);
  if (moves.length === 0) return <p className="text-xs text-muted-foreground">No dates move at {dollars(trying)} a day.</p>;
  const more = moves.length - MOVES_SHOWN;
  return (
    <ul className="flex flex-col gap-1.5 text-xs" aria-label={`Dates at ${dollars(trying)} a day`}>
      {moves.slice(0, MOVES_SHOWN).map((m) => (
        <li key={m.key} className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-3">
          <span className="truncate">{m.name}</span>
          <span className="text-muted-foreground line-through tabular-nums">{m.was}</span>
          <span className="tabular-nums">{m.is}</span>
        </li>
      ))}
      {more > 0 && (
        <li className="text-muted-foreground">
          {more} more {more === 1 ? "date moves" : "dates move"}
        </li>
      )}
    </ul>
  );
}

/** How a press is sent so that its refusal reads under the presses (AFK-11246). */
type Saying = ReturnType<typeof usePressFailure>["saying"];

/**
 * An Admin's presses: Run unpaced beside a chosen pace, and Keep and Use as
 * `paceOffer` has them, a refusal of either read under them (AFK-11246).
 */
function PaceActions({
  view,
  trying,
  saving,
  choose,
  tryPace,
}: {
  view: PaceView | null | undefined;
  trying: number | null;
  saving: Saving;
  choose: (perDay: number | null, saying: Saying) => void;
  tryPace: (n: number | null) => void;
}) {
  const { failure, saying } = usePressFailure();
  const say = (n: number | null) => choose(n, saying);
  const perDay = view?.perDay ?? 0;
  const chosen = view?.chosen ?? null;
  const offer = paceOffer(trying, perDay, chosen);
  return (
    <>
      <div className="flex items-center justify-end gap-2">
        {chosen !== null && trying === null && <RunUnpaced saving={saving} choose={say} />}
        {offer?.keep && (
          <Button variant="outline" size="sm" onClick={() => tryPace(null)}>
            {keepWords(perDay)}
          </Button>
        )}
        {offer && <UsePace usd={offer.usd} saving={saving} choose={say} />}
      </div>
      <PressRefusal line={failure} />
    </>
  );
}

/** The press whose write is out, as `saving` holds it (AFK-10591). */
type Saving = "unpaced" | "use" | null;

function RunUnpaced({ saving, choose }: { saving: Saving; choose: (perDay: number | null) => void }) {
  return (
    <Button variant="ghost" size="sm" className="mr-auto" disabled={saving !== null} focusableWhenDisabled onClick={() => choose(null)}>
      {saving === "unpaced" ? "Running unpaced…" : "Run unpaced"}
    </Button>
  );
}

function UsePace({ usd, saving, choose }: { usd: number; saving: Saving; choose: (perDay: number | null) => void }) {
  return (
    <Button size="sm" disabled={saving !== null} focusableWhenDisabled onClick={() => choose(usd)}>
      {saving === "use" ? "Using…" : `Use ${dollars(usd)} a day`}
    </Button>
  );
}
