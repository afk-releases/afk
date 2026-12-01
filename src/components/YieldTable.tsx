"use client";

import Link from "next/link";
import type { ActivityCardState, ExplorationYield } from "@/lib/domain/todos";
import { outstandingNeeds } from "@/lib/needs";
import { useSteers } from "./SightProvider";
import NeedsMark from "./NeedsMark";
import { ChipIcon } from "./RefChip";
import PlaceButton from "./PlaceButton";
import type { TodoActions } from "./useTodoActions";
import { useTodoFailure } from "./todo-press";
import PressRefusal from "./PressRefusal";
import { sinceCompact } from "./ActivityCard";
import { ACTIVITY_COLUMN_LABEL, ACTIVITY_WORD } from "./activity-words";

/**
 * The two states a row spells that the card does not: a table row has no
 * ground to carry them (AFK-266). Every other word is the card's own
 * (AFK-563), and takes precedence — a compacting session reads `compacting`
 * rather than `working`, which is the finer truth.
 */
const GROUND_WORD: Partial<Record<ActivityCardState, { text: string; className: string }>> = {
  working: { text: "working", className: "text-primary" },
  needs_you: { text: "needs you", className: "text-warning" },
};

/**
 * Todos as a table of yield rows, with the header a wide region draws: an
 * epic's members in its pane (AFK-208). It was an exploration's yield on
 * Activity until AFK-216 took explorations off the board.
 *
 * Every row's press is the quiet Ready glyph (AFK-254), so the pane's own
 * header button is the one filled button beside them.
 */
export function YieldTable({
  rows,
  showProduct,
  actions,
  placing = true,
  className = "",
}: {
  rows: ExplorationYield[];
  /** Whether a row names its product — wherever that is not the one the host already names. */
  showProduct: (row: ExplorationYield) => boolean;
  actions: TodoActions;
  /** Offer each member's Place. Backlog is read only, so its epic pane passes false (AFK-1186). */
  placing?: boolean;
  className?: string;
}) {
  return (
    // Its own container: the grid wants ~42rem, which Activity's detail
    // region has and the Todos pane beside a list does not, whatever the
    // viewport says.
    <div role="table" className={`@container ${className}`}>
      <div
        role="row"
        className="hidden grid-cols-[5.5rem_minmax(0,1fr)_4.5rem_11rem_8.5rem] gap-3 py-1 text-2xs uppercase tracking-wide text-muted-foreground @2xl:grid"
      >
        <span role="columnheader">Ref</span>
        <span role="columnheader">Todo</span>
        <span role="columnheader">State</span>
        <span role="columnheader">On Activity</span>
        <span role="columnheader" />
      </div>
      {rows.map((row) => (
        <YieldRow
          key={row.todo.id}
          row={row}
          showProduct={showProduct(row)}
          actions={actions}
          placing={placing}
        />
      ))}
    </div>
  );
}

/**
 * One member of an epic. A grid row where
 * its table is wide enough; narrower, as on a phone or in the Todos pane, the
 * same facts wrap — title, then a band, then
 * the presses — because four columns do not fit 326px. Either way each
 * fact is a `cell` of its row, so a screen reader reads the members as the
 * table they are (AFK-2805).
 *
 * The Ready button (AFK-254) where the todo pane would offer it: open, not
 * on Activity, and with no session live on it. Everywhere else the row says
 * where the todo is instead, which is the answer to why there is nothing to
 * press. An unmet need is not a reason to grey it: the press names the needs
 * that come along (`+N`), and the needs mark at the end of the Todo cell says
 * what it waits on (AFK-172). Start now stays in the pane's `⋯`, a press on
 * the ref away.
 *
 * A row off Activity says `not on Activity`, Ready or not (AFK-256): the
 * pressed glyph says Ready, and a peach needs mark says it is stalled.
 */
function YieldRow({
  row,
  showProduct,
  actions,
  placing,
}: {
  row: ExplorationYield;
  showProduct: boolean;
  actions: TodoActions;
  placing: boolean;
}) {
  const { todo } = row;
  const startable = todo.state === "open" && todo.onActivityAt === null && !row.live;
  // Place is its own product's Member's (AFK-1267): a Viewer reads the row.
  const steers = useSteers(todo.productId);
  const unmet = outstandingNeeds(todo, row.needs);
  // A row in the order has its mark peach while it is stalled (AFK-254),
  // naming first its own needs in the stall (AFK-1773).
  const stalled = row.placing.queued && row.placing.stalled;
  const stalledOn = stalled ? (row.placing.stalledOn ?? []) : undefined;

  // Its ref leads with the icon for what it is (AFK-1838), on the ref's own
  // line, so the icon sits on its capitals (AFK-2571).
  const ref = row.href ? (
    <Link
      href={row.href}
      title={`Open ${todo.ref} where it is shown`}
      // 44pt below `lg` (AFK-2089), its words on a line of their own so the icon sits on their capitals.
      className="-my-3.5 inline-flex min-h-11 min-w-11 items-center whitespace-nowrap font-mono text-xs tracking-tight hover:text-primary lg:my-0 lg:inline lg:min-h-0 lg:min-w-0"
    >
      <span>
        <ChipIcon refId={todo.ref} />
        {todo.ref}
      </span>
    </Link>
  ) : (
    <span className="whitespace-nowrap font-mono text-xs tracking-tight">
      <ChipIcon refId={todo.ref} />
      {todo.ref}
    </span>
  );
  const product = showProduct && row.product && (
    <span className="text-2xs text-muted-foreground">{row.product.name}</span>
  );
  const state = (
    <span className={todo.state === "open" ? "" : "text-muted-foreground"}>
      {todo.state === "open" ? "open" : todo.outcome === "wont_do" ? "won't do" : "done"}
    </span>
  );
  const presses = placing && steers && startable && <RowPresses todo={todo} reading={row.placing} actions={actions} />;

  return (
    <div role="row" className="border-b border-border/50 last:border-b-0">
      <div className="hidden min-h-10 grid-cols-[5.5rem_minmax(0,1fr)_4.5rem_11rem_8.5rem] items-center gap-3 py-1 text-xs @2xl:grid">
        <span role="cell">{ref}</span>
        <span role="cell" className="flex min-w-0 items-baseline gap-1.5">
          {product}
          <span
            className={`truncate text-sm ${todo.state === "closed" ? "text-muted-foreground line-through" : ""}`}
            title={todo.title}
          >
            {todo.title}
          </span>
          <NeedsMark unmet={unmet} stalledOn={stalledOn} stalled={stalled} className="ml-auto self-center" />
        </span>
        <span role="cell">{state}</span>
        <span role="cell">
          <LinePosition line={row.line} closedAt={todo.closedAt} />
        </span>
        <span role="cell" className="flex justify-end gap-1.5">
          {presses}
        </span>
      </div>
      <div className="py-2.5 @2xl:hidden">
        <p
          role="cell"
          className={`line-clamp-2 text-sm ${todo.state === "closed" ? "text-muted-foreground line-through" : ""}`}
        >
          {todo.title}
        </p>
        <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-2xs text-muted-foreground">
          <span role="cell">{ref}</span>
          {product && (
            <span role="cell">
              <span aria-hidden>· </span>
              {product}
            </span>
          )}
          <span aria-hidden>·</span>
          <span role="cell">{state}</span>
          <span aria-hidden>·</span>
          <span role="cell">
            <LinePosition line={row.line} closedAt={todo.closedAt} />
          </span>
          <span role="cell" className="ml-auto">
            <NeedsMark unmet={unmet} stalledOn={stalledOn} stalled={stalled} />
          </span>
        </div>
        {presses && (
          <div role="cell" className="mt-2 flex justify-end gap-2">
            {presses}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * A row's Place, with the last press's failure on its todo under it, where
 * the act's word stood (AFK-11246): a Place, a Thaw, or the epic's Place
 * reaching this member, read from the page's store, so every row drawing the
 * todo says it until the next press on it.
 */
function RowPresses({ todo, reading, actions }: { todo: ExplorationYield["todo"]; reading: ExplorationYield["placing"]; actions: TodoActions }) {
  const failure = useTodoFailure(todo.ref);
  return (
    <span className="flex min-w-0 flex-col items-end gap-1">
      <PlaceButton
        todo={todo}
        reading={reading}
        onThaw={() => actions.thawRow(todo)}
        look="row"
        onReady={(on, withRefs) => actions.ready(todo, on, withRefs)}
      />
      <PressRefusal line={failure} as="span" className="text-right" />
    </span>
  );
}

/** Where a filed todo is on Activity: its column and what its card says, or not there at all. */
function LinePosition({
  line,
  closedAt,
}: {
  line: ExplorationYield["line"];
  closedAt: string | null;
}) {
  if (!line) return <span className="text-muted-foreground">not on Activity</span>;
  if (line.column === "done") {
    return (
      <span className="text-foreground">
        Done
        {closedAt && <span className="text-muted-foreground"> · {sinceCompact(closedAt)} ago</span>}
      </span>
    );
  }
  const word = line.word ? ACTIVITY_WORD[line.word] : GROUND_WORD[line.state];
  return (
    <span className="text-foreground">
      {ACTIVITY_COLUMN_LABEL[line.column]}
      {word && <span className={word.className}> · {word.text}</span>}
    </span>
  );
}
