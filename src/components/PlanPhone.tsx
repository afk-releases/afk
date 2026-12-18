"use client";

import { memo, useContext, useState } from "react";
import Link from "next/link";
import { DndContext, useDraggable, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { GripVertical } from "lucide-react";
import Loading from "./Loading";
import { UpkeepChip } from "./EpicPill";
import { ChipIcon, INLINE_ICON } from "./RefChip";
import { useRefPrefixes } from "./RefPrefixProvider";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import { CONTEXT_PARTS } from "./TodoMenu";
import { type PlanMove as Move } from "@/lib/plan-move";
import { ROLE_LABEL } from "@/lib/domain/jobs";
import { doneByWords, todoStateWords, type PlanLead, type FoldedPlanPayload, type FoldedRow } from "@/lib/plan-rows";
import { KindMark } from "./KindGlyph";
import { ItemMarker, NeedsWords, StatusLine, TeamLead, TodoState, TodosBar, todoHref, useRowTodos } from "./PlanParts";
import { hiddenLine } from "@/lib/hidden-line";
import { EndDrop, FoldHead, HeldDrop, PhoneText, PlanReading, SectionHead, hasStatus, rowHref, underPointer, useRowDrop } from "./PlanPieces";
import { RowMenu, RowMenuItems } from "./PlanRowMenu";
import { SharePicker, UpkeepItems, UpkeepMenu, type UpkeepStops } from "./PlanUpkeep";
import { PhoneIncidents } from "./PlanIncidents";

/**
 * Plan on a phone (AFK-3592, out of `PlanView.tsx` by AFK-5965): each row
 * as its handle, marker, title and lines and its ⋯, upkeep's row and its
 * todos, the Incidents band above, with no chart.
 */

/**
 * Plan on a phone (AFK-3592, design 95ab0ce2 v7's phone board, after
 * AFK-3148's): a list you can drag. Upkeep first, then your order, Proving,
 * and Not placed yet and Iced folded, each row a `PhoneRow`. There is
 * no chart, key, cell or unfolding; a tap opens the item, the pace is in the
 * header and the hold line beneath it.
 */
export function PhonePlan({
  data,
  steers,
  onStarted,
  stops,
  going,
  proving,
  held,
  iced,
  shown,
  onFold,
  sensors,
  onDragEnd,
  onMove,
  upkeepOpen,
  onUpkeep,
  locked,
  pending,
  near,
}: {
  data: FoldedPlanPayload;
  /** A person who may steer here: Start now on a waiting incident (AFK-4027). */
  steers: boolean;
  onStarted: () => void;
  /** Upkeep's Lift N stops, for a Member (AFK-5674). */
  stops?: UpkeepStops;
  going: FoldedRow[];
  proving: FoldedRow[];
  held: FoldedRow[];
  iced: FoldedRow[];
  shown: { held: boolean; iced: boolean };
  onFold: (which: "held" | "iced") => () => void;
  sensors: ReturnType<typeof useSensors>;
  onDragEnd: (e: DragEndEvent) => void;
  onMove?: (m: Move) => void;
  /** Upkeep unfolded into its todos, as at the desk (AFK-3593). */
  upkeepOpen: boolean;
  onUpkeep: () => void;
  locked: boolean;
  /** What a moving row says in place of its line. */
  pending: (key: string) => string | undefined;
  near: (r: FoldedRow) => { up?: string; down?: string };
}) {
  const props = (r: FoldedRow) => ({ row: r, now: data.now, onMove, locked, stale: locked, pendingWord: pending(r.key) });
  const placedRow = (r: FoldedRow) => <PhoneRow key={r.key} {...props(r)} {...near(r)} />;
  return (
    <section aria-label="Plan">
      <PhoneIncidents productId={data.product.id} incidents={data.incidents} now={data.now} steers={steers} onStarted={onStarted} />
      <DndContext sensors={sensors} collisionDetection={underPointer} onDragEnd={onDragEnd}>
        <ul aria-label="Your Plan">
          <PhoneUpkeep data={data} open={upkeepOpen} onToggle={onUpkeep} onShare={onMove ? (share) => onMove({ share }) : undefined} locked={locked} stops={stops} />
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
          <FoldHead title="Not placed yet" count={held.length} open={shown.held} onToggle={onFold("held")} hint="Nothing here starts until it's placed" />
          {shown.held && (
            <ul aria-label="Not placed yet">
              {held.length === 0 && <li className="px-4 py-3 text-xs text-muted-foreground">Nothing to place.</li>}
              {held.map((r) => (
                <PhoneRow key={r.key} {...props(r)} />
              ))}
            </ul>
          )}
        </HeldDrop>
      </DndContext>
      {iced.length > 0 && (
        <>
          <FoldHead title="Iced" count={iced.length} open={shown.iced} onToggle={onFold("iced")} />
          {shown.iced && (
            <ul aria-label="Iced">
              {iced.map((r) => (
                <PhoneRow key={r.key} {...props(r)} />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

/** A phone row's three columns: the handle, the text, the ⋯, each control 44pt. */
const PHONE_ROW = "grid grid-cols-[44px_minmax(0,1fr)_44px] items-center py-1.5 data-popup-open:bg-muted/50";

/** A ref on a phone row's line: text inside the row's link, led by its kind's icon. */
function PhoneRef({ refId }: { refId: string }) {
  return (
    <span className="whitespace-nowrap font-mono">
      <ChipIcon refId={refId} className={INLINE_ICON} />
      {refId}
    </span>
  );
}

/**
 * One row on a phone (AFK-3148): the handle, its pill and title wrapped, then
 * its done-by day from the schedule, unbolded where it waits and then what
 * it waits on (AFK-4029), and its count left; a peach line where any of it needs you; and the ⋯, whose items a long
 * press opens too. A row of Not placed yet says how long it has waited, and
 * an Iced one says so.
 */
const PhoneRow = memo(function PhoneRow({
  row,
  now,
  onMove,
  locked,
  stale,
  pendingWord,
  up,
  down,
}: {
  row: FoldedRow;
  now: string;
  onMove?: (m: Move) => void;
  locked: boolean;
  /** A move is out, and every done-by day is about to change. */
  stale: boolean;
  pendingWord?: string;
  up?: string;
  down?: string;
}) {
  const prefixes = useRefPrefixes();
  const movable = !!onMove && (row.state === "placed" || row.state === "held");
  const drag = useDraggable({ id: row.key, disabled: !movable || locked });
  const drop = useRowDrop(row);
  const menu = !!onMove || !!row.epic;
  const props = { row, onMove, locked, up, down };
  const title = (
    <>
      <span className="mr-1.5 inline-flex items-center gap-1.5 align-[-2px]">
        <ItemMarker row={row} withRef={false} />
      </span>
      {row.title}
    </>
  );
  const grid = (
    <div
      ref={drag.setNodeRef}
      className={PHONE_ROW}
      style={drag.transform ? { transform: `translate3d(0, ${drag.transform.y}px, 0)`, position: "relative", zIndex: 20 } : undefined}
    >
      {movable ? (
        <button
          type="button"
          aria-label={`Drag ${row.title}`}
          disabled={locked}
          className="flex size-11 cursor-grab touch-none items-center justify-center text-muted-foreground disabled:opacity-40"
          {...drag.listeners}
          {...drag.attributes}
        >
          <GripVertical className="size-4" />
        </button>
      ) : (
        <span />
      )}
      <PhoneText href={rowHref(row, prefixes)} title={title}>
        {pendingWord ? (
          <span data-pending className="text-xs text-muted-foreground">
            {pendingWord}
          </span>
        ) : (
          <PhoneLine row={row} now={now} stale={stale} />
        )}
        {row.needsYou.length > 0 && (
          <span data-you className="text-xs text-warning">
            Needs you: <PhoneRef refId={row.needsYou[0]} />
            {row.needsYou.length > 1 && ` +${row.needsYou.length - 1}`}
          </span>
        )}
        {row.movedBack && (
          <span data-moved-back className="text-xs text-warning wrap-anywhere">
            Moved back by the {ROLE_LABEL.product_manager.toLowerCase()}: {row.movedBack.why}
          </span>
        )}
      </PhoneText>
      {menu ? <RowMenu {...props} /> : <span />}
    </div>
  );
  return (
    <li
      ref={drop.setNodeRef}
      data-row={row.key}
      className={`border-b border-border ${drop.isOver && row.state === "placed" ? "shadow-[inset_0_2px_0_var(--primary)]" : ""} ${drag.isDragging ? "opacity-40" : ""}`}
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
    </li>
  );
});

/**
 * A phone row's line (AFK-3592): a placed row's done-by date, then its todos
 * as the bar and "N of M" (AFK-6133), with a Waiting row's lead (AFK-4029)
 * on a line beneath.
 */
function PhoneLine({ row, now, stale }: { row: FoldedRow; now: string; stale: boolean }) {
  const by = row.state === "placed" ? doneByWords(row.bar, now) : null;
  return (
    <span data-line className={`flex flex-col gap-0.5 text-xs text-muted-foreground transition-opacity ${stale ? "opacity-35" : ""}`}>
      {(by || hasStatus(row.status)) && (
        <span className="flex min-w-0 items-center gap-2">
          {by && <span className={`whitespace-nowrap ${row.lead ? "" : `font-medium ${row.band ? "" : "text-foreground"}`}`}>{by}</span>}
          {hasStatus(row.status) && <TodosBar status={row.status} className="w-[72px]" />}
        </span>
      )}
      {row.lead && (
        <span data-wait className="wrap-anywhere">
          <PhoneLeadOf lead={row.lead} now={now} />
        </span>
      )}
    </span>
  );
}

/** A Waiting row's lead on a phone, its team's words where its soonest need is a request (AFK-14299), as the desk's. */
function PhoneLeadOf({ lead, now }: { lead: PlanLead; now: string }) {
  return lead.kind === "needs" && lead.team ? <TeamLead lead={lead} /> : <PhoneLead lead={lead} now={now} />;
}

/** A Waiting row's lead on a phone (AFK-4029): as the desk's, its refs text inside the row's link. */
function PhoneLead({ lead, now }: { lead: PlanLead; now: string }) {
  if (lead.kind === "needs") {
    return (
      <span data-lead="needs">
        Needs
        {lead.ref && (
          <>
            {" "}
            <PhoneRef refId={lead.ref} />
          </>
        )}
        {lead.more > 0 && ` ${lead.ref ? `+${lead.more}` : hiddenLine(lead.more)}`}
      </span>
    );
  }
  const s = lead.todo.state;
  if (s.kind === "needs") {
    return (
      <span data-lead="state">
        <NeedsWords state={s} drawRef={(r) => <PhoneRef refId={r} />} drawRest={(n) => `${n} more`} />
      </span>
    );
  }
  return (
    <span data-lead="state">
      {todoStateWords(s, now)}
      {s.kind === "waits_on" && (s.hidden ? ` ${s.ref}` : <> <PhoneRef refId={s.ref} /></>)}
    </span>
  );
}

/**
 * Upkeep on a phone: no handle, since it has no place, and under the title
 * the share of the starts, then its todos by status in words, as drawn
 * (AFK-3592, AFK-6133). The percent is the
 * share picker, a tap on the title unfolds its todos in place, as the desk's
 * chevron does (AFK-3593, where it opened Backlog), and its ⋯ and a long
 * press offer the share.
 */
function PhoneUpkeep({
  data,
  open,
  onToggle,
  onShare,
  locked,
  stops,
}: {
  data: FoldedPlanPayload;
  open: boolean;
  onToggle: () => void;
  onShare?: (share: number) => void;
  locked: boolean;
  stops?: UpkeepStops;
}) {
  const [sharing, setSharing] = useState(false);
  const u = data.upkeep;
  const title = "Work nobody owns";
  const grid = (
    <div className={PHONE_ROW}>
      <span />
      {/* Its line holds the share picker, so only the title unfolds it. */}
      <div className="flex min-w-0 flex-col gap-0.5 py-1">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          className="flex min-h-11 items-center text-left text-sm leading-snug break-words [-webkit-touch-callout:none]"
        >
          <span>
            <span className="mr-1.5 inline-block align-[1px]">
              <UpkeepChip />
            </span>{" "}
            {title}
          </span>
        </button>
        <span className="text-xs text-muted-foreground">
          {onShare ? (
            <span className="inline-flex align-middle">
              <SharePicker share={u.share} disabled={locked} onSave={onShare} open={sharing} onOpenChange={setSharing} />
            </span>
          ) : (
            `${u.share}% of the starts`
          )}
          {hasStatus(u.status) && (
            <>
              {" · "}
              <StatusLine status={u.status} />
            </>
          )}
        </span>
      </div>
      {onShare ? <UpkeepMenu onShare={() => setSharing(true)} locked={locked} label={title} stops={stops} /> : <span />}
    </div>
  );
  return (
    <li data-row="upkeep" className="border-b border-border bg-card">
      {onShare ? (
        <ContextMenu>
          <ContextMenuTrigger render={grid} />
          <ContextMenuContent className="w-52">
            <UpkeepItems parts={CONTEXT_PARTS} onShare={() => setSharing(true)} locked={locked} stops={stops} />
          </ContextMenuContent>
        </ContextMenu>
      ) : (
        grid
      )}
      {open && <PhoneUpkeepTodos now={data.now} />}
    </li>
  );
}

/** Upkeep's todos unfolded on a phone, fetched as it unfolds (AFK-4525); its line reads Loading…, or why they couldn't be read, until they come. */
function PhoneUpkeepTodos({ now }: { now: string }) {
  const { todos, failure } = useRowTodos(useContext(PlanReading)!, "upkeep");
  if (todos === null) return <Loading failure={failure} className="px-11 pb-2 text-xs" />;
  return (
    <ul aria-label="Upkeep's todos" className="pb-1.5">
      {todos.map((t) => (
        <li key={t.ref} data-todo={t.ref} className="grid grid-cols-[44px_minmax(0,1fr)_44px] py-1">
          <span />
          <span className="flex min-w-0 flex-col gap-0.5 text-xs">
            <span className="flex min-w-0 items-center gap-1.5">
              <KindMark kind={t.kind} hold={t.hold ?? null} milestone={t.milestone} clickOp={t.clickOp} />
              <span className="shrink-0 font-mono text-2xs text-muted-foreground">{t.ref}</span>
              <Link href={todoHref(t.ref)} className="flex min-h-11 min-w-0 items-center hover:underline">
                <span className="wrap-anywhere">{t.title}</span>
              </Link>
            </span>
            <TodoState todo={t} now={now} size={false} wrap />
          </span>
          <span />
        </li>
      ))}
    </ul>
  );
}
