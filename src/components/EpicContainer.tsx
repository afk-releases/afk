"use client";

import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { EpicSummary } from "@/lib/domain/route-contracts";
import { Button } from "@/components/ui/button";
import EpicPill from "./EpicPill";
import RefChip from "./RefChip";
import { epicProgressLine } from "./epic-progress";

/**
 * An epic in the Todos pane's Open half (AFK-208, ADR 0025): a card a step
 * darker than the rows (`bg-card`, the row's border and radius) that holds
 * the epic's open members here, newest filed first, and sits where the
 * newest filed of them would.
 *
 * Its head is three lines: the title, then a band of pill · ref with the
 * twisty at the far end, then the progress line — `1 of 5 done · 1 in
 * flight`, and `· on <product>` where the epic is homed elsewhere. A
 * press on the head selects the epic, whose pane takes the todo pane's
 * place; the twisty only folds. Selection is the border, as a row's is.
 *
 * The members are the board's own rows, drawn by the caller without their
 * pill line: the container says which epic they are in, so their kind glyphs
 * keep their hue.
 */
export default function EpicContainer({
  epic,
  here,
  selected,
  collapsed,
  onSelect,
  onToggle,
  children,
}: {
  epic: EpicSummary;
  /** The product whose pane this is — the home is named where it differs. */
  here: string;
  selected: boolean;
  /** Folded to its head. The caller forces it open while a member is selected. */
  collapsed: boolean;
  onSelect: () => void;
  onToggle: () => void;
  children: ReactNode;
}) {
  const line = epicProgressLine(epic.progress);
  const home = epic.productId !== here && epic.productName ? ` · on ${epic.productName}` : "";

  return (
    <div
      className={`rounded-lg border bg-card ${selected ? "border-primary" : "border-border"}`}
    >
      <div onClick={onSelect} className="cursor-pointer px-3 py-2">
        <p className="line-clamp-3 wrap-anywhere text-sm">{epic.title}</p>
        <div className="mt-1.5 flex min-h-[18px] flex-wrap items-center gap-1.5">
          <EpicPill refId={epic.ref} label={epic.label} colour={epic.colour} title={epic.title} />
          {/* Its own pill already marks the epic, so the chip wears no tile,
              and goes where the pill reads the ref for want of a label (AFK-1836). */}
          {epic.label && <RefChip refId={epic.ref} icon={false} />}
          {/* The twisty folds and does nothing else — the head's press is
              selection. 44pt below `lg` like every control, pulled back into
              the band so a phone's container is no taller for it. */}
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}
            aria-expanded={!collapsed}
            title={collapsed ? "Expand" : "Collapse"}
            className="-my-3 ml-auto text-muted-foreground lg:-my-1"
          >
            {collapsed ? <ChevronRight /> : <ChevronDown />}
          </Button>
        </div>
        <p className="mt-1 text-2xs text-muted-foreground">
          {line}
          {home}
        </p>
      </div>
      {!collapsed && <div className="flex flex-col gap-1 px-2 pb-2">{children}</div>}
    </div>
  );
}

/**
 * Which epics are folded, remembered across reloads by ref — the nav rail's
 * twisties' idiom (`afk:nav-collapsed`). Everything starts open: the
 * container is there to show its todos together, and the first paint agrees
 * with the stored state for anyone who has never folded one.
 *
 * Read after mount, not during render: `localStorage` does not exist on the
 * server, and seeding state from it would tear hydration.
 */
const COLLAPSED_KEY = "afk:epics-collapsed";

export function useCollapsedEpics() {
  const [collapsed, setCollapsed] = useState<string[]>([]);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(COLLAPSED_KEY);
      if (raw) setCollapsed(JSON.parse(raw) as string[]);
    } catch {
      // A corrupt or unavailable store just means every epic stays open.
    }
  }, []);

  function toggle(ref: string) {
    setCollapsed((prev) => {
      const next = prev.includes(ref) ? prev.filter((r) => r !== ref) : [...prev, ref];
      try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next));
      } catch {
        // The fold still works; it just forgets.
      }
      return next;
    });
  }

  return { collapsed, toggle };
}
