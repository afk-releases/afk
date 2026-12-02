"use client";

import { createContext, useContext, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { pointerWithin, rectIntersection, useDroppable, type CollisionDetection } from "@dnd-kit/core";
import { ChevronDown, ChevronRight } from "lucide-react";
import Loading from "./Loading";
import { ChipIcon } from "./RefChip";
import { useRefPrefixes } from "./RefPrefixProvider";
import { ContextMenu, ContextMenuContent, ContextMenuGroup, ContextMenuLabel, ContextMenuTrigger } from "@/components/ui/context-menu";
import { CONTEXT_PARTS, TodoMenuItems, TodoMenuPopovers, type MenuParts, type TodoMenuAsk } from "./TodoMenu";
import { useTodoActions } from "./useTodoActions";
import { useDetail } from "@/lib/client-data";
import { heldBy } from "@/lib/needs";
import type { Stretch } from "@/lib/projection";
import { useTodoPane } from "@/lib/todo-pane-client";
import type { TodoSessionMode } from "@/lib/domain/sessions";
import { refHref } from "@/lib/refs";
import { AXIS, spanOf, sinceDay, waitMark, type PlanDone, type FoldedRow, type PlanTodo, type ChartAxis, type PlanTodoBar, roomQueuedWords } from "@/lib/plan-rows";
import { KindMark } from "./KindGlyph";
import type { RowCounts } from "@/lib/order";
import RefText from "./RefText";
import { PlanRoom, RefLink, TodoState, todoHref, useRowTodos, type RowsReading } from "./PlanParts";
import { useStatusWaitWords } from "./useStatusFailure";
import { useTodoFailure, useTodoPress } from "./todo-press";
import PressRefusal from "./PressRefusal";
import { PLAN_GRID } from "@/lib/title-rows";

/**
 * The pieces Plan's desk rows, its phone rows, its Incidents band and its
 * upkeep row share (AFK-5965, out of `PlanView.tsx`): the table's grid and
 * chart frame, a row's todos and their bars, the done folds, the section
 * heads and drop zones, and the reading every row's todos come from.
 */

/**
 * The desk's table (`PLAN_GRID`, in `title-rows.ts` beside the echo of a
 * filed title that reads it, AFK-5950). The chart's geometry is laid out in
 * px from its cell's measured width (`chartAxis`, AFK-6113).
 */
export const GRID = PLAN_GRID;

/** The desk's tick-box column (AFK-1510), ahead of the handle: an empty cell on a row that has none. */
export const TICK = <span />;

/** A row's unfold button, its chevron alone: 24px square on the desk (Q8, AFK-2455). */
export const UNFOLD = "flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground";

/** A span on the chart, in px, never narrower than `min`. */
export function spanAt({ left, width }: { left: number; width: number }, min = 2): { left: string; width: string } {
  return { left: `${left}px`, width: `${Math.max(width, min)}px` };
}

/** What every unfolded row on the page reads its todos at (AFK-4525). */
export const PlanReading = createContext<RowsReading | null>(null);

/**
 * Plan read again once it can draw a write (AFK-5854): its kept reading
 * caught up (`?fresh`), the page and every unfolded row fetched from it. A
 * press on one of Plan's todos waits for this before its word goes, so the
 * row never draws its old state between the two.
 */
export const PlanCaughtUp = createContext<() => Promise<void>>(() => Promise.resolve());

/** Where a tap on a row goes: its epic, else its exploration or todo by its ref; nowhere for a row with neither. */
export function rowHref(row: FoldedRow, prefixes: ReturnType<typeof useRefPrefixes>): string | null {
  if (row.epic) return row.epic.href;
  return row.ref ? (refHref(row.ref, prefixes) ?? todoHref(row.ref)) : null;
}

/** A phone row's text: its title and the lines under it, all one link where the row has somewhere to go, so a tap anywhere on it opens the row. */
export function PhoneText({ href, title, children }: { href: string | null; title: ReactNode; children: ReactNode }) {
  const look = "flex min-h-11 min-w-0 flex-col justify-center gap-0.5 py-1";
  const text = (
    <>
      <span className="text-sm leading-snug break-words">{title}</span>
      {children}
    </>
  );
  return href ? (
    <Link href={href} className={`${look} [-webkit-touch-callout:none]`}>
      {text}
    </Link>
  ) : (
    <div className={look}>{text}</div>
  );
}

/**
 * What the pointer is over, the innermost first: a row before Not placed yet
 * as a whole, which a carried row's own rectangle would never pick, since
 * the section dwarfs it. Off every target, the nearest by rectangle.
 */
export const underPointer: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  if (hits.length === 0) return rectIntersection(args);
  return [...hits].sort((a, b) => area(args, a.id) - area(args, b.id));
};

function area(args: Parameters<CollisionDetection>[0], id: string | number): number {
  const r = args.droppableRects.get(id);
  return r ? r.width * r.height : Infinity;
}

/** `stale` while a move is out (AFK-1597): every date after the moved row is about to change. */
export type Chart = { axis: ChartAxis; now: string; stale?: boolean };

export function SectionHead({ title, count, hint, action }: { title: string; count: string; hint?: ReactNode; action?: ReactNode }) {
  return (
    <h2 className="flex min-h-[30px] items-center gap-1 border-b border-border bg-muted/40 px-4 text-2xs font-semibold tracking-wide text-muted-foreground uppercase max-lg:flex-wrap max-lg:py-1.5">
      {action}
      {title}
      <span className="font-normal tracking-normal normal-case">· {count}</span>
      {hint && <span className="ml-auto font-normal tracking-normal normal-case max-lg:basis-full max-lg:ml-0">{hint}</span>}
    </h2>
  );
}

/**
 * Not placed yet's and Iced's head (AFK-3592): folded at the foot, the head
 * a button that opens them, 44pt on a phone and 30px at the desk.
 */
export function FoldHead({ title, count, open, onToggle, hint }: { title: string; count: number; open: boolean; onToggle: () => void; hint?: string }) {
  return (
    <h2 className="border-b border-border bg-muted/40 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex min-h-11 w-full cursor-pointer items-center gap-1 px-4 text-left uppercase hover:text-foreground max-lg:flex-wrap max-lg:py-1.5 lg:min-h-[30px]"
      >
        {open ? <ChevronDown aria-hidden className="size-3.5 shrink-0" /> : <ChevronRight aria-hidden className="size-3.5 shrink-0" />}
        {title}
        <span className="font-normal tracking-normal normal-case">· {count}</span>
        {hint && <span className="ml-auto font-normal tracking-normal normal-case max-lg:ml-0 max-lg:basis-full">{hint}</span>}
      </button>
    </h2>
  );
}

/**
 * The chart cell's furniture: the left strip, the day lines (a Monday's
 * stronger), a brighter line and a faint fill where days give way to weeks
 * (AFK-6113), and now.
 */
export function ChartFrame({ chart, children }: { chart: Chart; children?: ReactNode }) {
  const { axis } = chart;
  const weeks = axis.ticks.find((t) => t.kind === "break");
  return (
    <span aria-hidden className={`relative block h-5 transition-opacity ${chart.stale ? "opacity-35" : ""}`}>
      <span className="absolute inset-y-0 left-0 bg-border opacity-60" style={{ width: `${AXIS.past}px` }} />
      {weeks && <span className="absolute -top-1.5 -bottom-1.5 bg-muted/40" style={{ left: `${weeks.left}px`, width: `${axis.later - weeks.left}px` }} />}
      {axis.ticks.map((t) => (
        <span
          key={t.left}
          data-tick={t.kind}
          className={`absolute -top-1.5 -bottom-1.5 w-px ${t.kind === "break" ? "bg-foreground/30" : t.kind === "monday" ? "bg-border" : "bg-border opacity-45"}`}
          style={{ left: `${t.left}px` }}
        />
      ))}
      <span className="absolute -top-1.5 -bottom-1.5 w-px bg-foreground/40" style={{ left: `${AXIS.past}px` }} />
      {children}
    </span>
  );
}

/** A stretch's look (AFK-3147): work solid, its landings among it; nothing running dashed. */
export function stretch(kind: Stretch["kind"], seg: string, idle: string): string {
  return kind === "work" ? `${seg} bg-primary` : idle;
}

/** The outlined mark the key calls *Waiting on a date or a need*. */
export const WAIT_MARK = "absolute top-1 h-3 rounded-[3px] border border-muted-foreground";

/** Where a carried row lands just ahead of this one, or at the end of the order. */
export function useRowDrop(row: FoldedRow) {
  return useDroppable({
    id: `row:${row.key}`,
    data: row.state === "placed" ? { to: "before", key: row.key } : { to: "held" },
    disabled: row.state !== "placed" && row.state !== "held",
  });
}

/**
 * A row unfolded (AFK-1509, AFK-3592): each open todo a row of the same
 * table — its mark, ref and title in the item's column, its size and state
 * across Todos and Done by, its own bar on the chart — in `orderTodos`'
 * order, then the done ones, one press away.
 */
export function TodoList({
  fold,
  chart,
  weekly,
  steers,
}: {
  fold: Fold;
  chart: Chart;
  weekly?: boolean;
  /** A Member's right-click is the todo's own menu; a Viewer's is Open alone. */
  steers: boolean;
}) {
  // Fetched as the row unfolds (AFK-4525): the folded answer carries no row's todos.
  const { todos, failure } = useRowTodos(useContext(PlanReading)!, fold.row);
  return (
    <ul aria-label="Todos" className="pb-1.5">
      {todos === null ? (
        <li>
          <div className={`${GRID} items-center lg:min-h-6`}>
            {TICK}
            <span />
            <Loading inline failure={failure} className="pl-[30px] text-xs" />
          </div>
        </li>
      ) : (
        todos.map((t) => <SubRow key={t.ref} todo={t} chart={chart} steers={steers} />)
      )}
      <DoneFold fold={fold} now={chart.now} weekly={weekly} />
    </ul>
  );
}

/**
 * An unfolded row's ref: a link of its own with its card, raised over
 * nothing, and 24px tall beside its title's link (Q8).
 */
export function RowRef({ refId, icon = true, className = "" }: { refId: string; icon?: boolean; className?: string }) {
  return (
    <span className={`relative z-[2] flex shrink-0 ${className}`}>
      <RefLink refId={refId} icon={icon} className="flex h-6 items-center" />
    </span>
  );
}

/**
 * Where a todo's row stands: Closing… or Reopening…, while its menu's press
 * is out (AFK-4707), or the last press's failure on it (AFK-11246).
 */
function SubRowState({ todo, now }: { todo: PlanTodo; now: string }) {
  const pressWord = useTodoPress(todo.ref);
  const pressFailed = useTodoFailure(todo.ref);
  if (pressWord) {
    return (
      <span role="status" data-pending className="text-xs text-muted-foreground">
        {pressWord}
      </span>
    );
  }
  if (pressFailed) return <PressRefusal line={pressFailed} className="min-w-0" />;
  return <TodoState todo={todo} now={now} />;
}

/**
 * One open todo of an unfolded row. Its right-click is its todo's menu
 * (AFK-1510), headed by its ref with Open first.
 */
function SubRow({ todo, chart, steers }: { todo: PlanTodo; chart: Chart; steers: boolean }) {
  const router = useRouter();
  // A queued todo whose start waits for room draws its stretches outlined (AFK-8086).
  const room = useContext(PlanRoom);
  const row = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState(false);
  const [asking, setAsking] = useState<TodoMenuAsk | null>(null);
  const grid = (
    <div ref={row} className={`${GRID} items-center lg:min-h-6 data-popup-open:bg-muted/50`}>
      {TICK}
      <span />
      <span className="flex min-w-0 items-baseline gap-2 pl-[30px] text-xs lg:items-center">
        <KindMark kind={todo.kind} hold={todo.hold ?? null} milestone={todo.milestone} clickOp={todo.clickOp} />
        {/* The mark says its kind, so the ref takes no icon of its own. */}
        <RowRef refId={todo.ref} icon={false} className="text-muted-foreground" />
        <Link
          href={todoHref(todo.ref)}
          className="min-w-0 wrap-anywhere [-webkit-touch-callout:none] hover:underline lg:line-clamp-2 lg:leading-5 lg:focus-visible:line-clamp-none"
        >
          {todo.title}
        </Link>
      </span>
      <SubRowState todo={todo} now={chart.now} />
      <span className="contents">
        <TodoBar
          bar={todo.bar}
          chart={chart}
          held={todo.state.kind === "queued" && room ? (roomQueuedWords(todo.ref, room) ?? undefined) : undefined}
          unread={todo.state.kind === "queued" && room === undefined}
        />
      </span>
      <span />
    </div>
  );
  return (
    <li data-todo={todo.ref} className="relative">
      <ContextMenu onOpenChange={setMenu}>
        <ContextMenuTrigger render={grid} />
        <ContextMenuContent className="w-[min(15rem,var(--available-width))]">
          <ContextMenuGroup>
            <ContextMenuLabel className="whitespace-nowrap font-mono">
              <ChipIcon refId={todo.ref} />
              {todo.ref}
            </ContextMenuLabel>
            <CONTEXT_PARTS.Item onClick={() => router.push(todoHref(todo.ref))}>Open</CONTEXT_PARTS.Item>
          </ContextMenuGroup>
          {steers && menu && <TodoItems refId={todo.ref} onAsk={setAsking} />}
        </ContextMenuContent>
      </ContextMenu>
      {steers && asking && <TodoAsk refId={todo.ref} asking={asking} anchor={row} onClose={() => setAsking(null)} />}
    </li>
  );
}

/** The todo's own items under Open, read from its pane when the menu opens: what starts it, when it is work, what ends it. */
export function TodoItems({ refId, onAsk, parts = CONTEXT_PARTS }: { refId: string; onAsk: (ask: TodoMenuAsk) => void; parts?: MenuParts }) {
  const { pane, refresh } = useTodoPane(refId);
  const caughtUp = useContext(PlanCaughtUp);
  // The press's word holds until Plan can draw what it did (AFK-5854).
  const actions = useTodoActions(() => Promise.all([refresh(), caughtUp()]).then(() => {}), undefined, { openStarted: false });
  const [starting, setStarting] = useState<TodoSessionMode | null>(null);
  const { Info, Separator } = parts;
  if (!pane) return <Info>Reading <RefText text={refId} />…</Info>;
  const todo = pane.todo;
  return (
    <>
      <Separator />
      <TodoMenuItems
        parts={parts}
        todo={todo}
        busy={pane.session !== null}
        unmet={heldBy(todo, pane.needs.needs)}
        starting={starting}
        withStart={todo.onActivityAt === null}
        onStart={async (mode, options) => {
          setStarting(mode);
          await actions.startSession(todo, mode, options);
          setStarting(null);
        }}
        onClose={(outcome) => void actions.setState(todo, "closed", outcome)}
        onLeaveActivity={() => void actions.leaveActivity(todo)}
        onIce={(on) => void actions.ice(todo, on)}
        liftStop={{ placed: pane.placing.queued, onLift: () => void actions.liftStop(todo) }}
        onAsk={onAsk}
        onSurface={() => void actions.schedule(todo, null)}
      />
    </>
  );
}

/** The popover an item asked for, once the menu has closed, anchored on the todo's row. */
export function TodoAsk({
  refId,
  asking,
  anchor,
  onClose,
}: {
  refId: string;
  asking: TodoMenuAsk;
  anchor: React.RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const { pane, refresh } = useTodoPane(refId);
  const caughtUp = useContext(PlanCaughtUp);
  // The press's word holds until Plan can draw what it did (AFK-5854).
  const actions = useTodoActions(() => Promise.all([refresh(), caughtUp()]).then(() => {}), undefined, { openStarted: false });
  if (!pane) return null;
  return (
    <TodoMenuPopovers
      asking={asking}
      anchor={anchor}
      todo={pane.todo}
      onClose={onClose}
      onSchedule={(day) => actions.schedule(pane.todo, day)}
    />
  );
}

/**
 * An unfolded todo's own bar, 8px high: a stub where it is under way, its
 * stretches from the schedule, and its wait mark. `held` is the words of a
 * start that waits for room in its cell (AFK-8086): its stretches are then
 * outlined as a wait, since the schedule counts no room queue. `unread`
 * while the status that says so hasn't answered: its stretches are faint
 * (AFK-4708).
 */
export function TodoBar({ bar, chart, held, unread = false }: { bar: PlanTodoBar | null; chart: Chart; held?: string; unread?: boolean }) {
  const waitWords = useStatusWaitWords();
  if (!bar) return <ChartFrame chart={chart} />;
  const seg = "absolute top-1.5 h-2";
  const idle = "absolute top-[9px] h-0 border-t-2 border-dashed border-primary opacity-70";
  return (
    <ChartFrame chart={chart}>
      {bar.underWay && (
        <span data-bar="stub" className={bar.running ? `${seg} bg-primary` : idle} style={{ left: 0, width: `${AXIS.past}px` }} />
      )}
      {bar.spans.map((s, i) => (
        <span
          key={i}
          data-bar={held ? "wait" : s.kind}
          data-from={s.fromH}
          data-to={s.toH}
          data-unread={unread || undefined}
          title={unread ? waitWords : held}
          aria-label={unread ? waitWords : undefined}
          className={held ? WAIT_MARK : `${stretch(s.kind, seg, idle)}${unread ? " opacity-30" : ""}`}
          style={spanAt(spanOf(chart.axis, s.fromH, s.toH))}
        />
      ))}
      {bar.wait && (
        <span
          data-bar="wait"
          className="absolute top-1 h-3 rounded-[3px] border border-muted-foreground"
          style={spanAt(waitMark(chart.axis, bar.wait.until, chart.now))}
        />
      )}
    </ChartFrame>
  );
}

/** A row's fold (AFK-3814): its product and key, which its GET takes, and how many done todos it lists. */
interface Fold {
  productId: string;
  row: string;
  count: number;
}

/**
 * The foot of an unfolded row: "Show N done", opening to the done todos
 * newest first (AFK-3592), which it fetches as it opens (AFK-3814).
 */
function DoneFold({ fold, now, weekly }: { fold: Fold; now: string; weekly?: boolean }) {
  const [open, setOpen] = useState(false);
  if (fold.count === 0) return null;
  return (
    <>
      <li>
        <div className={`${GRID} items-center lg:min-h-6`}>
          {TICK}
          <span />
          <span className="flex min-w-0 items-center pl-[30px] text-xs text-muted-foreground">
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen((o) => !o)}
              className="flex min-h-11 cursor-pointer items-center hover:text-foreground hover:underline lg:min-h-6"
            >
              {open ? "Hide" : "Show"} {fold.count} done{weekly ? " in the last 7 days" : ""}
            </button>
          </span>
        </div>
      </li>
      {open && <DoneRows fold={fold} now={now} />}
    </>
  );
}

/** An open fold's done todos, from its own GET; the fold's line until they come, or why they couldn't be read. */
function DoneRows({ fold, now }: { fold: Fold; now: string }) {
  const { data, failure } = useDetail<{ done: PlanDone[] }>(
    `/api/products/${encodeURIComponent(fold.productId)}/plan/done?row=${encodeURIComponent(fold.row)}`,
  );
  if (!data) {
    return (
      <li>
        <div className={`${GRID} items-center lg:min-h-6`}>
          {TICK}
          <span />
          <Loading inline failure={failure} className="pl-[30px] text-xs" />
        </div>
      </li>
    );
  }
  return data.done.map((d) => (
    <li key={d.ref} data-done={d.ref} className="relative">
      <div className={`${GRID} items-center lg:min-h-6`}>
        {TICK}
        <span />
        <span className="flex min-w-0 items-baseline gap-2 pl-[30px] text-xs text-muted-foreground lg:items-center">
          <RowRef refId={d.ref} />
          <Link href={todoHref(d.ref)} className="min-w-0 wrap-anywhere hover:underline lg:line-clamp-2 lg:leading-5 lg:focus-visible:line-clamp-none">
            {d.title}
          </Link>
        </span>
        <span className="text-xs text-muted-foreground lg:col-span-2">Done {sinceDay(d.closedAt, now)}</span>
        <span />
        <span />
      </div>
    </li>
  ));
}

/** The end of your order: a row dropped here goes last. */
export function EndDrop() {
  const { setNodeRef, isOver } = useDroppable({ id: "end:order", data: { to: "end" } });
  return <li ref={setNodeRef} aria-hidden className={`h-3 ${isOver ? "shadow-[inset_0_2px_0_var(--primary)]" : ""}`} />;
}

/** Not placed yet as a whole: a placed row dropped anywhere on it goes back there. */
export function HeldDrop({ children }: { children: ReactNode }) {
  const { setNodeRef, isOver } = useDroppable({ id: "held", data: { to: "held" } });
  return (
    <div ref={setNodeRef} className={isOver ? "bg-muted/40" : ""}>
      {children}
    </div>
  );
}

/** Whether a row has any todo to count. */
export function hasStatus(s: RowCounts): boolean {
  return s.done + s.running + s.ready + s.waiting + s.proof > 0;
}
