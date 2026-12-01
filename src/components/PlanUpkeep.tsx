"use client";

import { useState } from "react";
import { ChevronDown, ChevronRight, Ellipsis, Minus, Plus } from "lucide-react";
import { UpkeepChip } from "./EpicPill";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { DROPDOWN_PARTS, type MenuParts } from "./TodoMenu";
import { liftStops } from "./useTodoActions";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { streamSpan, type FoldedPlanPayload } from "@/lib/plan-rows";
import { StatusLine } from "./PlanParts";
import { useWrite } from "./useWrite";
import { type Chart, ChartFrame, GRID, TICK, TodoList, UNFOLD, spanAt } from "./PlanPieces";

/**
 * Upkeep's row on Plan (AFK-3593, out of `PlanView.tsx` by AFK-5965): its
 * title, share and bar, its menu with Lift N stops, and the share picker.
 */

/** What upkeep's row says it is (AFK-3592): the design's words. */
const UPKEEP_TITLE = "Work nobody owns: loose ends, findings, debt and security";

/** Upkeep, standing first: no place, a share of the starts, its todos by status, and its stream on the chart. */
export function UpkeepRow({
  data,
  chart,
  open,
  onToggle,
  onShare,
  locked,
  steers,
  stops,
}: {
  data: FoldedPlanPayload;
  chart: Chart;
  open: boolean;
  onToggle: () => void;
  /** Absent for a reader who may not change it (AFK-1267): the share is said, not offered. */
  onShare?: (share: number) => void;
  /** A move is out: the share waits for it (AFK-1597). */
  locked: boolean;
  steers: boolean;
  /** Lift N stops, for a Member (AFK-5674). */
  stops?: UpkeepStops;
}) {
  const u = data.upkeep;
  const [sharing, setSharing] = useState(false);
  return (
    <li data-row="upkeep" className="border-b border-border bg-card">
      <div className={`${GRID} min-h-11 items-center py-1`}>
        {TICK}
        <span />
        {/* The share yields first (AFK-5740): wherever it can't sit beside the
            whole title it takes a line of its own under the title, so the
            title keeps its words, and the chevron and the chip stay on the
            title's line. */}
        <span className="flex min-w-0 items-start gap-1.5">
          <button type="button" onClick={onToggle} aria-expanded={open} aria-label={`${open ? "Fold" : "Unfold"} upkeep`} className={UNFOLD}>
            {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          </button>
          <span className="flex h-6 shrink-0 items-center">
            <UpkeepChip />
          </span>
          <span data-upkeep-title className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5">
            <span className="max-w-full min-w-0 truncate text-sm leading-6">{UPKEEP_TITLE}</span>
            {onShare ? (
              <SharePicker share={u.share} disabled={locked} onSave={onShare} open={sharing} onOpenChange={setSharing} />
            ) : (
              <span className="shrink-0 text-xs leading-6 whitespace-nowrap text-muted-foreground">{u.share}% of the starts</span>
            )}
          </span>
        </span>
        {/* Upkeep's words wrap onto a second line rather than lose a count (AFK-6113), each figure kept whole. */}
        <span data-upkeep-status className={`line-clamp-2 min-w-0 text-xs transition-opacity [&_[data-status]>span]:whitespace-nowrap ${chart.stale ? "opacity-35" : ""}`}>
          <StatusLine status={u.status} />
        </span>
        <span className="text-xs text-muted-foreground">Ongoing</span>
        <span className="contents">
          <ChartFrame chart={chart}>
            {u.untilH !== null && (
              <span
                data-bar="upkeep"
                className="absolute top-1.5 h-2 rounded-sm border border-primary bg-primary-soft"
                style={spanAt(streamSpan(chart.axis, u.untilH), 4)}
              />
            )}
          </ChartFrame>
        </span>
        {onShare ? <UpkeepMenu onShare={() => setSharing(true)} locked={locked} label="upkeep" stops={stops} /> : <span />}
      </div>
      {open && <TodoList fold={{ productId: data.product.id, row: "upkeep", count: u.doneCount }} chart={chart} weekly steers={steers} />}
    </li>
  );
}

/** Upkeep's Lift N stops (AFK-5674): how many of its todos it lifts, the figure while the press is out, and the press. */
export interface UpkeepStops {
  count: number;
  lifting: number | null;
  onLift: () => void;
}

/**
 * Upkeep's stopped todos, as its unfolded row lists them (AFK-5674), and the
 * press that lifts exactly those: it sends their refs, so the figure is what
 * it lifts. Each row reads *Lifting the stop…* until the Plan has read the
 * outcome.
 */
export function useUpkeepStops(productId: string, upkeep: FoldedPlanPayload["upkeep"] | null, refresh: () => Promise<unknown>): UpkeepStops {
  const [lifting, setLifting] = useState<number | null>(null);
  // A Member's of the product, as the route's need says at the product its body names.
  const send = useWrite("POST", "/api/todos/bulk", productId);
  // The folded answer names them (AFK-4525), so the figure needs no unfolding.
  const refs = upkeep?.stopped ?? [];
  return {
    count: refs.length,
    lifting,
    onLift: () => {
      if (lifting !== null || refs.length === 0 || !send) return;
      setLifting(refs.length);
      void liftStops(send, refs, refresh).finally(() => setLifting(null));
    },
  };
}

/** "Lift 13 stops", "Lift 1 stop". */
const stopsWord = (n: number) => `${n} ${n === 1 ? "stop" : "stops"}`;

/**
 * Upkeep's items: its share, and Lift N stops while it holds a stopped todo
 * (AFK-5674), which ignores `locked`, since a lift moves no row. Its todos
 * are its row unfolded (AFK-3593), where Open Backlog was.
 */
export function UpkeepItems({ parts: { Item }, onShare, locked, stops }: { parts: MenuParts; onShare: () => void; locked: boolean; stops?: UpkeepStops }) {
  return (
    <>
      <Item disabled={locked} onClick={onShare}>
        Change upkeep&apos;s share…
      </Item>
      {stops && stops.lifting !== null ? (
        <Item disabled>Lifting {stopsWord(stops.lifting)}…</Item>
      ) : (
        stops &&
        stops.count > 0 && (
          <Item
            onClick={stops.onLift}
            title="Lift the stop on each stopped todo upkeep lists: each stays in its place, and nothing starts at the press"
          >
            Lift {stopsWord(stops.count)}
          </Item>
        )
      )}
    </>
  );
}

/** Upkeep's ⋯, at the desk as drawn (AFK-3592) and on a phone: only for a reader who may change the share. */
export function UpkeepMenu({ onShare, locked, label, stops }: { onShare: () => void; locked: boolean; label: string; stops?: UpkeepStops }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            title={`More for ${label}`}
            aria-label={`More for ${label}`}
            className="shrink-0 text-muted-foreground data-popup-open:bg-muted data-popup-open:text-foreground"
          />
        }
      >
        <Ellipsis />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <UpkeepItems parts={DROPDOWN_PARTS} onShare={onShare} locked={locked} stops={stops} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Upkeep's share: its percent is the button, a stepper and Save behind it (settled with AFK-1123). */
export function SharePicker({
  share,
  disabled,
  onSave,
  open: shown,
  onOpenChange,
}: {
  share: number;
  disabled: boolean;
  onSave: (share: number) => void;
  /** Opened from outside too, as a phone's ⋯ does (AFK-3148). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [own, setOwn] = useState(false);
  const open = shown ?? own;
  const setOpen = onOpenChange ?? setOwn;
  const [draft, setDraft] = useState(share);
  // However it opens, it opens on the share as it stands.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setDraft(share);
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            title="Change upkeep's share of the starts"
            disabled={disabled}
            // One control, "20% of the starts ⌄", as drawn (AFK-3592): 44pt on a phone and 24px on the desk (Q8, AFK-2455).
            className="inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border px-2 text-xs whitespace-nowrap text-foreground hover:bg-muted disabled:cursor-default disabled:opacity-60 lg:h-6 lg:min-h-0"
          />
        }
      >
        {share}% of the starts
        <ChevronDown aria-hidden className="size-3 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64">
        <p className="text-xs text-muted-foreground">
          Upkeep&apos;s share of the starts: the part of each day&apos;s starts that go to upkeep. What it doesn&apos;t use is lent back to your order.
        </p>
        <div className="flex items-center justify-center gap-3">
          <Button variant="outline" size="icon-sm" aria-label="Less" disabled={draft <= 0} onClick={() => setDraft((d) => Math.max(0, d - 5))}>
            <Minus />
          </Button>
          <span className="w-12 text-center text-lg font-semibold tabular-nums" aria-live="polite">
            {draft}%
          </span>
          <Button variant="outline" size="icon-sm" aria-label="More" disabled={draft >= 100} onClick={() => setDraft((d) => Math.min(100, d + 5))}>
            <Plus />
          </Button>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={draft === share}
            onClick={() => {
              setOpen(false);
              onSave(draft);
            }}
          >
            Save
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
