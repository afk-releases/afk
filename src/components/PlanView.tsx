"use client";

import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { DndContext, PointerSensor, useDraggable, useSensor, useSensors, type DragEndEvent, type DragStartEvent } from "@dnd-kit/core";
import { Check, ChevronDown, ChevronRight, CirclePause, GripVertical, History, Server, X } from "lucide-react";
import { ReadFailed } from "./Loading";
import PageHeader from "./PageHeader";
import PacePopover from "./PacePopover";
import { useRefPrefixes } from "./RefPrefixProvider";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import { CONTEXT_PARTS } from "./TodoMenu";
import { mayStillGo, useCompactViewport, useDetail, useMediaMatch } from "@/lib/client-data";
import { planFloor } from "@/lib/title-cut";
import { backFrom, useEntryId } from "@/lib/back";
import { adminAll } from "@/lib/sight";
import { useSight } from "./SightProvider";
import { sinceCompact } from "./ActivityCard";
import { useMinuteTick } from "./windowed";
import { projectMove, type PendingMove, type PlanKeys as Keys, type PlanMove as Move } from "@/lib/plan-move";
import { ROLE_LABEL } from "@/lib/domain/jobs";
import { AXIS, chartAxis, doneByWords, lastDatedEnd, holdWords, PLAN_KEPT_MAX_MS, spanOf, waitMark, type PlanHold, type FoldedPlanPayload, type FoldedRow, roomHoldRead, isPlanWaiting, type PlanWaiting } from "@/lib/plan-rows";
import RefText from "./RefText";
import { ItemMarker, PlanRoom, PlanWaitingWords, RowLead, RowRereads, TodosBar, usePlanAnswer, type RowsReading } from "./PlanParts";
import { useAppStatus } from "./StatusProvider";
import { useStatusWaitWords } from "./useStatusFailure";
import { useWrite } from "./useWrite";
import { type Chart, ChartFrame, EndDrop, FoldHead, GRID, HeldDrop, PlanCaughtUp, PlanReading, SectionHead, TICK, TodoList, UNFOLD, WAIT_MARK, hasStatus, rowHref, spanAt, stretch, underPointer, useRowDrop } from "./PlanPieces";
import { RowMenu, RowMenuItems } from "./PlanRowMenu";
import { UpkeepRow, useUpkeepStops } from "./PlanUpkeep";
import { IncidentsBand } from "./PlanIncidents";
import { PhonePlan } from "./PlanPhone";

/**
 * Plan (AFK-3592, design 95ab0ce2 v7, in place of the Roadmap of AFK-1185):
 * one product's items in your order — milestones, epics, journeys and a
 * person's lone todos — with upkeep standing first on its share. Each row is
 * its kind's mark, its ref or label and title, its todos by status (done,
 * running, ready, waiting, and proofs apart), a done-by date and its bar on
 * a chart that faces forward from now: solid while work runs, its landings
 * among it, a dashed line where nothing in it runs, a stub into the left
 * strip for work begun before today, and outlined marks for waiting work.
 * There is no run-out line, no position number and no sentence a template
 * builds; a row where anything needs you keeps the peach Needs you pill
 * (AFK-3123), and the product manager's moved-back words stay under it.
 * While an incident is open, the Incidents band heads the page, above
 * upkeep (AFK-4027): each open incident, oldest mark first, where it stands
 * and Start now on one that waits; it is in no item while it is marked.
 * An item where only proofs are left drops to Proving at the foot, keeping
 * its place in the order. One that waits on anything else stays at its place
 * (AFK-4029, design a65a906f v2): its bar outlined, its date muted, and its
 * Todos led by what it waits on. Not placed yet and Iced are folded below.
 * While a hold delays the first new start, a line under the toolbar says
 * until when and why.
 *
 * Drag moves rows between the order and Not placed yet, and a ⋯ menu on
 * each row is the keyboard route and Ice's home; upkeep's share is a picker
 * behind its percent; the chevron unfolds a row into the todos left, each
 * with its state words, its size and a bar of its own, the done ones one
 * press away; the title opens the item. The pace is P7's popover
 * (AFK-1187), whose what-if redraws the bars at a tried pace. There is no
 * Add todo here: a person starts an exploration.
 *
 * Every move is a POST to `/api/products/[id]/plan`, whose answer is the
 * page afresh. Until it comes (AFK-1597) the moved rows stand where the move
 * sends them (`projectMove`), reading *Moving…*, over anything a refetch
 * brings meanwhile; the chart and the figures fade, since every row after
 * them gets new dates; and nothing else moves. A refusal or a failed fetch
 * puts the page back and says so in a line under the toolbar.
 *
 * Menus and selection (AFK-1510): a row's right-click and its ⋯ show one
 * item list, moving it, sending it back, icing it or opening its epic; a
 * todo of an unfolded row has its own todo's menu on a right-click. At the
 * desk, cmd/ctrl-click toggles a row and shift-click extends, within one
 * section; a bar offers the section's moves for the selection, a drag of a
 * selected row carries it as a block, and Esc clears it. A Viewer gets Open
 * the epic and nothing else.
 */

/**
 * The chart cell's width, as the head's cell measures it (AFK-6113): the
 * grid gives every row's chart the same width, so one cell stands for all.
 * Before it is measured, the narrowest the grid allows.
 */
function useChartWidth(): [(el: HTMLElement | null) => void, number] {
  const [width, setWidth] = useState<number>(AXIS.min);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: HTMLElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el) return;
    const read = () => setWidth(Math.round(el.getBoundingClientRect().width));
    read();
    if (typeof ResizeObserver === "undefined") return;
    observer.current = new ResizeObserver(read);
    observer.current.observe(el);
  }, []);
  return [ref, width];
}

/**
 * Whether Plan draws the phone's list: below `lg` (AFK-3148), and at desk
 * too wherever its column can't hold the desk's grid at its floors
 * (AFK-14029). The column is read as the width inside the scroller, after
 * any classic scrollbar, against `planFloor`, before the first paint as
 * `useChartWidth` reads, and again as it resizes. Until there is a reading
 * (no ResizeObserver, as in jsdom, or a column not laid out yet), the
 * window decides. Returns the column's ref, that choice, and the window's.
 */
function usePlanStacked(): [(el: HTMLElement | null) => void, boolean, boolean] {
  const compact = useCompactViewport();
  const [fits, setFits] = useState<boolean | null>(null);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: HTMLElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el || typeof ResizeObserver === "undefined") return;
    const read = () => setFits(el.clientWidth > 0 ? el.clientWidth >= planFloor() : null);
    read();
    observer.current = new ResizeObserver(read);
    observer.current.observe(el);
  }, []);
  return [ref, compact || fits === false, compact];
}

/** The desk's toolbar: the key to the chart, where the chart is drawn, then the cell and the pace. */
function DeskBar({ stacked, cell, productId, onTrying }: { stacked: boolean; cell: FoldedPlanPayload["cell"]; productId: string; onTrying: (perDay: number | null) => void }) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2">
      {!stacked && <Key />}
      <span className="ml-auto flex shrink-0 items-center gap-1.5">
        {cell && cell.slots !== null && <CellLink cell={{ name: cell.name, slots: cell.slots }} />}
        <PacePopover productId={productId} onTrying={onTrying} />
      </span>
    </div>
  );
}

type Section = "placed" | "held" | "iced";
/** The desk's selection (AFK-1510): rows of one section, and the row a shift-click extends from. */
type Selection = { section: Section; keys: string[]; anchor: string };

export default function PlanView({ productId }: { productId: string }) {
  // Folded rows (AFK-4525): each row's figures, its open todos fetched as it unfolds, and each fold's count (AFK-3814).
  // With nothing kept, as after a boot, `waiting` says the plan is still being read (AFK-8781).
  const url = `/api/products/${encodeURIComponent(productId)}/plan?rows=folded`;
  const { readUrl, plan: own, waiting, setData, refresh, failure } = usePlanAnswer(productId);
  // The pace popover's what-if (AFK-1187): while a pace is tried, the bars are drawn at it.
  const [trying, setTrying] = useState<number | null>(null);
  const [asked, setAsked] = useState<number | null>(null);
  useEffect(() => {
    const t = setTimeout(() => setAsked(trying), 200);
    return () => clearTimeout(t);
  }, [trying]);
  const { data: triedAnswer } = useDetail<FoldedPlanPayload | PlanWaiting>(asked !== null ? `${url}&pace=${asked}` : readUrl);
  const tried = triedAnswer && !isPlanWaiting(triedAnswer) ? triedAnswer : null;
  const [chartCell, chartWidth] = useChartWidth();
  // A move in flight (AFK-1597): the page as the move will leave it, until the
  // answer; then the answer, `answered`, until a read begun after it lands.
  const [pending, setPending] = useState<(PendingMove<FoldedPlanPayload> & { answered?: true }) | null>(null);
  const moves = useRef(0);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    if (!failed) return;
    const t = setTimeout(() => setFailed(null), FAILED_MS);
    return () => clearTimeout(t);
  }, [failed]);
  const seen = asked !== null && tried && tried.perDay === asked ? tried : own;
  const data = pending?.data ?? seen;
  const locked = pending !== null && !pending.answered;
  // `?unfold=upkeep` opens on upkeep unfolded (AFK-3593): where the Delivery lead's card sends the rest of upkeep's order.
  const unfold = useSearchParams().get("unfold");
  const [open, setOpen] = useState<Set<string>>(() => new Set(unfold === "upkeep" ? ["upkeep"] : []));
  // Not placed yet and Iced, folded at the foot until opened (AFK-3592).
  const [shown, setShown] = useState<{ held: boolean; iced: boolean }>({ held: false, iced: false });
  // Every move here is a Member's (AFK-1267), as the route's need says: a
  // Viewer reads the order, with no handle to drag, no ⋯ and no share to change.
  const sendMove = useWrite("POST", url, productId);
  const steers = sendMove !== null;
  // Its next start held for room in a cell placed by Kubernetes (AFK-6585), off the chrome's status: its queued todos say so in place of a start time,
  // and say Loading… until the status first answers (AFK-4708).
  const queue = useAppStatus()?.queue;
  const room = useMemo(() => roomHoldRead(queue, productId), [queue, productId]);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const [selection, setSelection] = useState<Selection | null>(null);
  const [column, stacked, compact] = usePlanStacked();
  // On a phone the pace sits in the header (AFK-3148) unless the header is
  // too full to hold it beside the title at its floor (AFK-9831): the
  // terminal, an Admin at All's, and the back, where Plan was reached from
  // another page, each take a 44pt control beside the gauge, so the pace
  // takes a row of its own beneath the header below 24rem (384pt) with one
  // of them and below 27rem with both, in rems as the row's widths are. Fixed
  // widths rather than a measure, which would move the pace, remounting it
  // and closing its popover, as a tried figure grows.
  const crowding = (adminAll(useSight()) ? 1 : 0) + (backFrom(useEntryId()) !== null ? 1 : 0);
  const under24 = useMediaMatch("(max-width: 23.99rem)");
  const under27 = useMediaMatch("(max-width: 26.99rem)");
  const paceBelow = compact && (crowding === 2 ? under27 : crowding === 1 && under24);
  // The row a drag carries, so the rest of a selection reads as carried with it.
  const [carrying, setCarrying] = useState<string | null>(null);
  useEffect(() => {
    if (!selection) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSelection(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selection]);

  /** One move at a time: the rows go at once, and the answer replaces the page or puts it back. */
  async function move(body: Move) {
    if (locked || !data || !sendMove) return;
    const n = ++moves.current;
    setFailed(null);
    setPending(projectMove(data, body));
    const res = await sendMove<FoldedPlanPayload & { error?: string }>({ body });
    if (res.ok) {
      setData(res.data);
      // A read already on its way began before the write, and the page's own
      // nudge starts one mid-write: either would put an older order back, so
      // the answer stands over them until a read begun after it lands.
      setPending({ data: res.data, moving: [], word: "Moving…", answered: true });
      await refresh();
    } else {
      // A door's 504 may still have moved it, so it says so and waits on the next read (AFK-4706).
      setFailed(mayStillGo(res) ? `${res.line} Plan shows it once a later read brings it.` : `The move didn't go through: ${res.line} Your order is as it was.`);
    }
    if (moves.current === n) setPending(null);
  }
  const moving = new Set(pending?.moving);
  // Every unfolded row's fetch, and what a press on a todo waits for before its word goes (AFK-5854).
  const rereads = useMemo(() => new Set<() => Promise<void>>(), []);
  const caughtUp = useCallback(async () => {
    // `?fresh` answers once the kept reading has read the press's write; its body is the page's own GET's next answer.
    await fetch(`${url}&fresh`, { cache: "no-store" }).then((res) => res.text()).catch(() => null);
    await refresh();
    await Promise.all([...rereads].map((reread) => reread()));
  }, [url, refresh, rereads]);
  // Upkeep's Lift N stops (AFK-5674): a Member's, and no move, so `locked` never holds it.
  const stops = useUpkeepStops(productId, data?.upkeep ?? null, caughtUp);
  const axis = useMemo(() => (data ? chartAxis(data.now, chartWidth, lastDatedEnd(data)) : null), [data, chartWidth]);
  const toggle = (key: string) =>
    setOpen((was) => {
      const next = new Set(was);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  if (!data || !axis) {
    return (
      <div className="flex h-full flex-col overflow-hidden">
        <PageHeader title="Plan" />
        {failure ? (
          // A first read that failed says so in afk's words, never Loading… for good (AFK-4090).
          <ReadFailed failure={failure} name="Plan" then="Plan shows it once a later read brings it." className="p-6" />
        ) : waiting ? (
          <PlanWaitingWords waiting={waiting} what="Plan" className="p-6" />
        ) : (
          <p className="p-6 text-sm text-muted-foreground">Loading…</p>
        )}
      </div>
    );
  }

  const placed = data.rows.filter((r) => r.state === "placed");
  // An item with only proofs left drops to Proving at the foot, keeping its place (decided 5); a waiting one stays where it is (AFK-4029).
  const going = placed.filter((r) => r.band !== "proving");
  const proving = placed.filter((r) => r.band === "proving");
  // The placed rows as the page draws them, which a shift-click's range reads (AFK-6124).
  const drawn = [...going, ...proving];
  const held = data.rows.filter((r) => r.state === "held");
  const iced = data.rows.filter((r) => r.state === "iced");
  const chart = { axis, now: data.now, stale: locked };
  const sections: Record<Section, FoldedRow[]> = { placed, held, iced };
  // What is still on the page of the selection, in the page's order.
  const chosen = selection ? sections[selection.section].filter((r) => selection.keys.includes(r.key)).map((r) => r.key) : [];
  const chosenSet = new Set(chosen);

  /** Cmd/ctrl-click toggles a row, shift-click extends over the rows drawn from the last one picked; another section starts afresh. */
  function pick(row: FoldedRow, extend: boolean) {
    const section = row.state as Section;
    const rows = section === "placed" ? drawn : sections[section];
    setSelection((was) => {
      if (!was || was.section !== section) return { section, keys: [row.key], anchor: row.key };
      if (extend) {
        const from = rows.findIndex((r) => r.key === was.anchor);
        const to = rows.findIndex((r) => r.key === row.key);
        if (from < 0) return { section, keys: [row.key], anchor: row.key };
        const span = rows.slice(Math.min(from, to), Math.max(from, to) + 1).map((r) => r.key);
        return { ...was, keys: [...new Set([...was.keys, ...span])] };
      }
      const keys = was.keys.includes(row.key) ? was.keys.filter((k) => k !== row.key) : [...was.keys, row.key];
      return keys.length === 0 ? null : { section, keys, anchor: row.key };
    });
  }
  /** A move of the selection: it clears once made. */
  function moveChosen(body: Move) {
    setSelection(null);
    void move(body);
  }

  function onDragStart(e: DragStartEvent) {
    setCarrying(String(e.active.id));
  }
  function onDragEnd(e: DragEndEvent) {
    setCarrying(null);
    const key = String(e.active.id);
    const over = e.over?.data.current as { to: "before"; key: string } | { to: "end" } | { to: "held" } | undefined;
    if (!over) return;
    const row = data!.rows.find((r) => r.key === key);
    if (!row) return;
    // A selected row carries the whole selection, as a block in its order.
    const block = chosenSet.has(key) && chosen.length > 1 ? chosen : null;
    const keys: Keys = block ?? key;
    if (over.to === "held") {
      if (row.state === "placed") (block ? moveChosen : move)({ unplace: keys });
      return;
    }
    if (over.to === "before") {
      if (over.key === key || block?.includes(over.key)) return;
      (block ? moveChosen : move)({ place: keys, before: over.key });
      return;
    }
    (block ? moveChosen : move)({ place: keys });
  }

  /** Each row's neighbours as drawn in its band, for Move up one and Move down one (AFK-6124). */
  const near = (r: FoldedRow) => {
    const band = r.band === "proving" ? proving : going;
    const i = band.indexOf(r);
    const below = band[i + 1];
    return {
      up: band[i - 1]?.key,
      // Down one is just after the row drawn below: ahead of its successor in your order, or the end where there is none.
      down: below ? (placed[placed.indexOf(below) + 1]?.key ?? "end") : undefined,
    };
  };
  const rowProps = (r: FoldedRow) => ({
    row: r,
    chart,
    open: open.has(r.key),
    onToggle: () => toggle(r.key),
    onMove: steers ? move : undefined,
    locked,
    pendingWord: moving.has(r.key) ? pending!.word : undefined,
    selected: chosenSet.has(r.key),
    selecting: chosen.length > 0,
    carried: carrying !== null && carrying !== r.key && chosenSet.has(carrying) && chosenSet.has(r.key),
    onPick: steers ? pick : undefined,
    steers,
    productId,
  });

  const placedRow = (r: FoldedRow) => <Row key={r.key} {...rowProps(r)} {...near(r)} />;
  const fold = (which: "held" | "iced") => () => setShown((was) => ({ ...was, [which]: !was[which] }));
  // What an unfolded row's todos are read at (AFK-4525): the pace its bars are drawn at, and the reading above them.
  const reading: RowsReading = { productId, pace: seen === tried && asked !== null ? asked : null, at: data.readAt ?? data.now };

  return (
    <PlanReading.Provider value={reading}>
      <RowRereads.Provider value={rereads}>
      <PlanCaughtUp.Provider value={caughtUp}>
      <PlanRoom.Provider value={room}>
      <div className="relative flex h-full flex-col overflow-hidden">
        <PageHeader
          title="Plan"
          // On a phone the pace stays in the header, where the header holds it.
          actions={compact && !paceBelow ? <PacePopover productId={productId} onTrying={setTrying} brief /> : undefined}
          meta={!compact && <span className="text-xs text-muted-foreground">{data.product.name}</span>}
        />
        {paceBelow && (
          // As `PageHeader`'s `controls` draw beneath it: a row of its own,
          // right-aligned, with room for the label the desk's toolbar shows.
          <div className="flex shrink-0 items-center justify-end border-b border-border px-4 py-2">
            <PacePopover productId={productId} onTrying={setTrying} />
          </div>
        )}
        {!compact && <DeskBar stacked={stacked} cell={data.cell} productId={productId} onTrying={setTrying} />}
        {data.readAt && <AgeLine readAt={data.readAt} />}
        {data.hold && <HoldLine hold={data.hold} now={data.now} />}
        {failed && (
          <p role="alert" className="shrink-0 border-b border-border px-4 py-1.5 text-xs text-destructive">
            {failed}
          </p>
        )}
        <div ref={column} className="@container min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]" aria-busy={locked}>
          {stacked ? (
            // Stacked at desk, the rows keep the single column's width, centred.
            <div className="lg:mx-auto lg:max-w-3xl">
              <PhonePlan
                data={data}
                steers={steers}
                onStarted={refresh}
                stops={steers ? stops : undefined}
                going={going}
                proving={proving}
                held={held}
                iced={iced}
                shown={shown}
                onFold={fold}
                sensors={sensors}
                onDragEnd={onDragEnd}
                onMove={steers ? move : undefined}
                upkeepOpen={open.has("upkeep")}
                onUpkeep={() => toggle("upkeep")}
                locked={locked}
                pending={(key) => (moving.has(key) ? pending!.word : undefined)}
                near={near}
              />
            </div>
          ) : (
            <section aria-label="Plan">
              <div
                className={`${GRID} sticky top-0 z-10 h-[30px] items-center border-b border-border bg-background text-2xs tracking-wide text-muted-foreground uppercase`}
              >
                {TICK}
                <span />
                <span className="pl-7">In your order</span>
                <span>Todos</span>
                <span>Done by</span>
                <span ref={chartCell} data-chart-head className="relative h-full">
                  {axis.labels.map((l) => (
                    <span key={l.text + l.left} className="absolute top-1/2 -translate-y-1/2 whitespace-nowrap" style={{ left: `${l.left}px` }}>
                      {l.text}
                    </span>
                  ))}
                </span>
                <span />
              </div>
              <IncidentsBand productId={data.product.id} incidents={data.incidents} chart={chart} steers={steers} onStarted={refresh} />
              <DndContext sensors={sensors} collisionDetection={underPointer} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={() => setCarrying(null)}>
                <ul aria-label="Your Plan">
                  <UpkeepRow
                    data={data}
                    chart={chart}
                    open={open.has("upkeep")}
                    onToggle={() => toggle("upkeep")}
                    onShare={steers ? (share) => move({ share }) : undefined}
                    locked={locked}
                    steers={steers}
                    stops={steers ? stops : undefined}
                  />
                  {going.map(placedRow)}
                  <EndDrop />
                </ul>
                {proving.length > 0 && (
                  <>
                    <SectionHead title="Proving" count={String(proving.length)} hint="Only proofs are left" />
                    <ul aria-label="Proving">{proving.map(placedRow)}</ul>
                  </>
                )}
                <HeldDrop>
                  <FoldHead
                    title="Not placed yet"
                    count={held.length}
                    open={shown.held}
                    onToggle={fold("held")}
                    hint={`Nothing here starts until ${steers ? "you drag it into your order" : "it's placed in the order"}`}
                  />
                  {shown.held && (
                    <ul aria-label="Not placed yet">
                      {held.length === 0 && <li className="px-4 py-3 text-xs text-muted-foreground">Nothing to place.</li>}
                      {held.map((r) => (
                        <Row key={r.key} {...rowProps(r)} />
                      ))}
                    </ul>
                  )}
                </HeldDrop>
              </DndContext>
              {iced.length > 0 && (
                <>
                  <FoldHead title="Iced" count={iced.length} open={shown.iced} onToggle={fold("iced")} />
                  {shown.iced && (
                    <ul aria-label="Iced">
                      {iced.map((r) => (
                        <Row key={r.key} {...rowProps(r)} />
                      ))}
                    </ul>
                  )}
                </>
              )}
            </section>
          )}
        </div>
        {!stacked && selection && chosen.length > 0 && (
          <SelectionBar
            section={selection.section}
            count={chosen.length}
            keys={chosen}
            locked={locked}
            onMove={moveChosen}
            onClear={() => setSelection(null)}
          />
        )}
      </div>
      </PlanRoom.Provider>
      </PlanCaughtUp.Provider>
      </RowRereads.Provider>
    </PlanReading.Provider>
  );
}


/** How long the line saying a move didn't go through stays, if no move clears it first. */
const FAILED_MS = 8000;

/**
 * The key, in the toolbar: every mark the chart draws (AFK-6113, design
 * 2bcd6571 v2): solid, dashed, outlined, and the stub left of Now. While
 * the product's next start waits for room, outlined says room too (AFK-8086).
 */
function Key() {
  const room = useContext(PlanRoom);
  const k = "inline-block h-2 w-4";
  // On the desk it wraps within itself (AFK-2472), so the cell and the pace keep the top right.
  return (
    <span aria-label="Key" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground lg:min-w-0 lg:flex-1">
      <span className="inline-flex items-center gap-1.5">
        <i className={`${k} bg-primary`} />
        Running
      </span>
      <span className="inline-flex items-center gap-1.5">
        <i className="inline-block w-4 border-t-2 border-dashed border-primary opacity-70" />
        Nothing running
      </span>
      <span className="inline-flex items-center gap-1.5">
        <i className={`${k} rounded-[2px] border border-muted-foreground`} />
        {/* Until the status answers, room may yet be what an outlined mark waits on (AFK-4708). */}
        {room !== null ? "Waiting on a date, a need or room" : "Waiting on a date or a need"}
      </span>
      <span className="inline-flex items-center gap-1.5">
        <i className="relative inline-block h-3 w-4">
          <i className="absolute inset-y-0.5 left-0 w-3 bg-primary" />
          <i className="absolute inset-y-0 right-0.5 w-px bg-foreground/40" />
        </i>
        Started before today
      </span>
    </span>
  );
}

/**
 * The hold line (AFK-3147): while a hold delays the product's first new
 * start, until when and why. A pool's hold links to the accounts that lift
 * it; a pace's is lifted by the pace beside it in the toolbar.
 */
/**
 * A reading older than `PLAN_KEPT_MAX_MS` is one kept past a refresh that
 * failed or hasn't come back (AFK-4090), so it says its age rather than
 * reading as now, naming no cause a page waking from sleep would make
 * untrue; nothing shows while the reading is fresh.
 */
function AgeLine({ readAt }: { readAt: string }) {
  useMinuteTick();
  if (Date.now() - Date.parse(readAt) < PLAN_KEPT_MAX_MS) return null;
  return (
    <p data-age className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-1.5 text-xs text-muted-foreground">
      <History aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0">Not read for {sinceCompact(readAt)}: Plan shows its last reading, since a fresh one hasn't come back.</span>
    </p>
  );
}

function HoldLine({ hold, now }: { hold: PlanHold; now: string }) {
  return (
    <p data-hold={hold.kind} className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-1.5 text-xs text-muted-foreground">
      <CirclePause aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0">{holdWords(hold, now)}</span>
      {hold.kind !== "pace" && (
        <Link
          href="/settings#model-accounts"
          className="-my-1.5 ml-auto inline-flex min-h-11 shrink-0 items-center underline lg:my-0 lg:min-h-6 decoration-muted-foreground underline-offset-3 hover:text-foreground"
        >
          Model accounts
        </Link>
      )}
    </p>
  );
}

/**
 * A row's bar, as v22 draws it: a Waiting row's stretches outlined, as its
 * waits are, with no stub (AFK-4029). While the product's next start waits
 * for room in its cell, a row whose work hasn't begun outlines its stretches
 * too, since the schedule counts no room queue (AFK-8086).
 */
function Bar({ row, chart }: { row: FoldedRow; chart: Chart }) {
  const room = useContext(PlanRoom);
  const b = row.bar;
  // Loading…, or why the status couldn't be read, as an unread stretch's name (AFK-8508).
  const waitWords = useStatusWaitWords();
  if (row.state === "iced") return <ChartFrame chart={chart} />;
  // A Waiting row waits on a need, which room freeing wouldn't meet, so it keeps no room words.
  const held = room && !b.beganBefore && row.band !== "waiting" ? `Waits for room in ${room.cell}` : undefined;
  // Until the status answers, a stretch room may yet hold is faint, neither scheduled nor a wait (AFK-4708).
  const unread = room === undefined && !b.beganBefore && row.band !== "waiting";
  const waits = row.band === "waiting" || !!held;
  const seg = "absolute top-1 h-3";
  const idle = "absolute top-[9px] h-0 border-t-2 border-dashed border-primary opacity-70";
  return (
    <ChartFrame chart={chart}>
      {row.state === "placed" && b.beganBefore && !waits && (
        <span
          data-bar="stub"
          className={b.runningNow ? `${seg} bg-primary` : idle}
          style={{ left: 0, width: `${AXIS.past}px` }}
        />
      )}
      {b.segments.map((s, i) => (
        <span
          key={i}
          data-bar={waits ? "wait" : s.kind}
          data-unread={unread || undefined}
          title={unread ? waitWords : held}
          aria-label={unread ? waitWords : undefined}
          className={waits ? WAIT_MARK : `${stretch(s.kind, seg, idle)}${unread ? " opacity-30" : ""}`}
          style={spanAt(spanOf(chart.axis, s.fromH, s.toH))}
        />
      ))}
      {row.state === "placed" && b.waits.map((w) => {
        const mark = spanAt(waitMark(chart.axis, w.until, chart.now));
        return (
          <span
            key={w.ref}
            data-bar="wait"
            title={`${w.ref} can't start${w.until ? ` until ${w.until}` : w.checking ? " before a readiness check" : ": it needs something not yet placed"}`}
            className={WAIT_MARK}
            style={mark}
          />
        );
      })}
      {b.ifPlacedLast && (
        <span
          data-bar="ghost"
          className="absolute top-1 h-3 border border-primary bg-primary-soft opacity-50"
          style={spanAt(spanOf(chart.axis, b.ifPlacedLast.fromH, b.ifPlacedLast.toH, 4), 4)}
        />
      )}
    </ChartFrame>
  );
}

const Row = memo(function Row({
  row,
  chart,
  open,
  onToggle,
  onMove,
  locked,
  pendingWord,
  selected,
  selecting,
  carried,
  onPick,
  steers,
  productId,
  up,
  down,
}: {
  row: FoldedRow;
  chart: Chart;
  open: boolean;
  onToggle: () => void;
  /** Absent for a reader who may not move it (AFK-1267): no handle, and a menu of Open the epic alone. */
  onMove?: (m: Move) => void;
  /** A move is out: no drag, and no move in the menus, until it lands. */
  locked: boolean;
  /** This row is the one moving: what it says in place of its figures. */
  pendingWord?: string;
  selected: boolean;
  /** Anything is selected: every row shows its tick box. */
  selecting: boolean;
  /** Another selected row is being dragged, and carries this one with it. */
  carried: boolean;
  /** A cmd/ctrl-click or a tick (toggle), or a shift-click (extend); absent for a Viewer, who selects nothing. */
  onPick?: (row: FoldedRow, extend: boolean) => void;
  steers: boolean;
  /** Whose Plan it is: the product its fold's GET names (AFK-3814). */
  productId: string;
  /** In your order: the row above, and where Move down one places it. */
  up?: string;
  down?: string;
}) {
  const movable = !!onMove && (row.state === "placed" || row.state === "held");
  const drag = useDraggable({ id: row.key, disabled: !movable || locked });
  const drop = useRowDrop(row);
  const dragging = drag.isDragging || carried;
  const menu = !!onMove || !!row.epic;
  const props = { row, onMove, locked, up, down };

  /** A modified click anywhere on the row selects it rather than doing what it lands on; a link keeps its own. */
  function onClickCapture(e: MouseEvent) {
    if (!onPick || !(e.metaKey || e.ctrlKey || e.shiftKey)) return;
    if ((e.target as HTMLElement).closest("a, [data-tick]")) return;
    e.preventDefault();
    e.stopPropagation();
    onPick(row, e.shiftKey);
  }

  const grid = (
    <div
      ref={drag.setNodeRef}
      onClickCapture={onClickCapture}
      // A shift-click extends the selection rather than the page's text selection.
      onMouseDown={onPick ? (e) => e.shiftKey && e.preventDefault() : undefined}
      className={`${GRID} group/row min-h-11 items-center py-1 data-popup-open:bg-muted/50 ${selected ? "bg-primary-soft/40" : ""}`}
      style={drag.transform ? { transform: `translate3d(${drag.transform.x}px, ${drag.transform.y}px, 0)`, position: "relative", zIndex: 20 } : undefined}
    >
      {onPick ? (
        <button
          type="button"
          role="checkbox"
          data-tick
          aria-checked={selected}
          aria-label={`Select ${row.title}`}
          onClick={(e) => onPick(row, e.shiftKey)}
          className={`flex size-3.5 cursor-pointer items-center justify-center rounded-[3px] border ${
            selected
              ? "border-primary bg-primary text-primary-foreground"
              : `border-muted-foreground/60 ${selecting ? "" : "opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100"}`
          }`}
        >
          {selected && <Check className="size-3" strokeWidth={3} />}
        </button>
      ) : (
        TICK
      )}
      {movable ? (
        <button
          type="button"
          aria-label={`Drag ${row.title}`}
          disabled={locked}
          className="flex size-[18px] cursor-grab touch-none items-center justify-center text-muted-foreground active:cursor-grabbing disabled:cursor-default disabled:opacity-40"
          {...drag.listeners}
          {...drag.attributes}
        >
          <GripVertical className="size-3.5" />
        </button>
      ) : (
        <span />
      )}
      {/* The chevron unfolds the row and the title opens the item, as drawn (AFK-3592). */}
      <div className="flex min-w-0 flex-col gap-px">
        <span className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={open}
            aria-label={`${open ? "Fold" : "Unfold"} ${row.title}`}
            className={UNFOLD}
          >
            {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          </button>
          <ItemMarker row={row} />
          <ItemTitle row={row} />
          {row.needsYou.length > 0 && (
            <span className="shrink-0 rounded-full bg-warning-soft px-1.5 py-px text-2xs leading-4 text-warning">Needs you</span>
          )}
        </span>
        {row.movedBack && (
          <span data-moved-back className="line-clamp-2 pl-[30px] text-xs text-warning has-[:focus-visible]:line-clamp-none" title={row.movedBack.why}>
            Moved back by the {ROLE_LABEL.product_manager.toLowerCase()}: <RefText text={row.movedBack.why} />
          </span>
        )}
      </div>
      {pendingWord ? (
        <span data-pending className="text-xs text-muted-foreground lg:col-span-2">
          {pendingWord}
        </span>
      ) : (
        <>
          <span className={`flex min-w-0 flex-col gap-0.5 text-xs transition-opacity ${chart.stale ? "opacity-35" : ""}`}>
            {hasStatus(row.status) && <TodosBar status={row.status} />}
            {row.lead && (
              <span data-wait className="min-w-0 truncate text-muted-foreground has-[:focus-visible]:whitespace-normal has-[:focus-visible]:overflow-visible">
                <RowLead lead={row.lead} now={chart.now} />
              </span>
            )}
          </span>
          <span className={`text-xs whitespace-nowrap transition-opacity ${row.band ? "text-muted-foreground" : ""} ${chart.stale ? "opacity-35" : ""}`}>
            {row.state === "placed" ? doneByWords(row.bar, chart.now) : null}
          </span>
        </>
      )}
      <span className="contents">
        <Bar row={row} chart={chart} />
      </span>
      <span className="contents">
        {menu && <RowMenu {...props} />}
      </span>
    </div>
  );

  return (
    <li
      ref={drop.setNodeRef}
      data-row={row.key}
      data-selected={selected || undefined}
      className={`border-b border-border ${drop.isOver && row.state === "placed" ? "shadow-[inset_0_2px_0_var(--primary)]" : ""} ${
        dragging ? "opacity-40" : ""
      } ${selected ? "shadow-[inset_2px_0_0_var(--primary)]" : ""}`}
    >
      {menu ? (
        <ContextMenu>
          <ContextMenuTrigger render={grid} />
          <ContextMenuContent className="w-48">
            <RowMenuItems {...props} parts={CONTEXT_PARTS} />
          </ContextMenuContent>
        </ContextMenu>
      ) : (
        grid
      )}
      {open && <TodoList fold={{ productId, row: row.key, count: row.doneCount }} chart={chart} steers={steers} />}
    </li>
  );
});

/** The selection's moves (AFK-1510): what its section offers, floating over the foot of the page. */
function SelectionBar({
  section,
  count,
  keys,
  locked,
  onMove,
  onClear,
}: {
  section: Section;
  count: number;
  keys: string[];
  locked: boolean;
  onMove: (m: Move) => void;
  onClear: () => void;
}) {
  const act = (label: string, m: Move) => (
    <Button key={label} variant="outline" size="sm" disabled={locked} onClick={() => onMove(m)}>
      {label}
    </Button>
  );
  const actions =
    section === "placed"
      ? [
          act("Move to top", { place: keys, before: "top" }),
          act("Move to bottom", { place: keys }),
          act("Back to Not placed yet", { unplace: keys }),
          act("Ice", { ice: keys, on: true }),
        ]
      : section === "held"
        ? [act("Place at end", { place: keys }), act("Place at top", { place: keys, before: "top" }), act("Ice", { ice: keys, on: true })]
        : [act("Thaw", { ice: keys, on: false })];
  const said = `${count} ${count === 1 ? "row" : "rows"} selected`;
  return (
    <div
      role="toolbar"
      aria-label={said}
      className="absolute bottom-4 left-1/2 z-30 flex -translate-x-1/2 items-center gap-1.5 rounded-lg border border-border bg-popover py-1.5 pr-1.5 pl-3 text-sm shadow-lg"
    >
      <span className="mr-1.5 font-medium whitespace-nowrap">{said}</span>
      {actions}
      <span className="ml-1.5 text-xs whitespace-nowrap text-muted-foreground">Esc to clear</span>
      <Button variant="ghost" size="icon-sm" aria-label="Clear the selection" title="Clear the selection" onClick={onClear}>
        <X />
      </Button>
    </div>
  );
}



/** The cell the bars run in and how many Dos it runs at once (AFK-1446): the bars move when that does. */
function CellLink({ cell }: { cell: { name: string; slots: number } }) {
  const dos = cell.slots === 1 ? "Do" : "Dos";
  return (
    <Button
      variant="ghost"
      size="sm"
      render={<Link href="/settings#cells" />}
      className="text-muted-foreground"
    >
      <Server />
      {cell.name} · {cell.slots} at once
      {/* Named by what it shows, then what it counts and where it goes (AFK-2455). */}
      <span className="sr-only">: {dos}, in Settings › Cells</span>
    </Button>
  );
}

/**
 * A row's ref, linked, with the card a ref in prose has (AFK-1508), and a
 * dotted underline so it reads as one.
 */


/**
 * Where an item's title goes: its epic, else its milestone, journey or todo by its ref; nowhere for a row with neither.
 * A title the column can't hold wraps to a second line, and is cut there (AFK-5951), as a todo's sub-row's is,
 * and shows whole while keyboard focus is on it (AFK-8097).
 */
function ItemTitle({ row }: { row: FoldedRow }) {
  const prefixes = useRefPrefixes();
  const href = rowHref(row, prefixes);
  const look = "line-clamp-2 min-w-0 wrap-anywhere text-sm";
  return href ? (
    <Link href={href} className={`${look} [-webkit-touch-callout:none] hover:underline focus-visible:line-clamp-none`}>
      {row.title}
    </Link>
  ) : (
    <span className={look}>{row.title}</span>
  );
}


/* ---- the Incidents band (AFK-4027, design 0dbcc285 v2's plan.html and plan-phone.html) ---- */
