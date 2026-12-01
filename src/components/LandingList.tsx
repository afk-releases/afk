"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { LandingGraphStep } from "@/lib/domain/chrome-status";
import { isGroup, listRows, type ListRow } from "@/lib/landing-layout";
import { groupStep, rowWords, shardWords } from "@/lib/landing-page-words";
import { cn } from "@/lib/utils";
import { StepBar, StepMark, StepTime, stepTone } from "./LandingStep";

/**
 * A landing's steps as a list (AFK-4953, Part 3 of AFK-4930's plan), where
 * the graph can't fit: Activity's 420px region, and the landing's page below
 * `lg`. A check that others need comes first, with what needs it indented
 * under it on a wire, and the rest follow in the file's order
 * (`listRows`). *Every landing*, and a check with several shards, fold to one
 * row each that opens on a press; `onGroup` takes that press instead, where a
 * phone opens the group's output screen. Each row is at least 44pt tall
 * below `lg`. The marks, times and bars are the page's (`LandingStep.tsx`).
 */
export default function LandingList({
  steps,
  now,
  selected,
  onSelect,
  onGroup,
  className,
}: {
  steps: LandingGraphStep[];
  now: number;
  selected: string | null;
  onSelect: (id: string) => void;
  /** A press on a group, where it opens something other than its members. */
  onGroup?: (row: ListRow) => void;
  className?: string;
}) {
  const rows = useMemo(() => listRows(steps), [steps]);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  // A selected member opens its group, once, so the selection shows; a press can fold it again.
  const opened = useRef<string | null>(null);
  const holder = rows.find((r) => isGroup(r) && r.steps.some((s) => s.id === selected))?.id ?? null;
  useEffect(() => {
    if (!holder || opened.current === selected) return;
    opened.current = selected;
    setOpen((o) => (o.has(holder) ? o : new Set([...o, holder])));
  }, [holder, selected]);
  const toggle = (id: string) =>
    setOpen((o) => {
      const next = new Set(o);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <ul aria-label="Steps" className={cn("flex flex-col", className)}>
      {rows.map((r, i) => {
        const group = isGroup(r);
        const step = group ? (r.head ?? groupStep(r.id, r.label, r.steps)) : r.steps[0];
        const expanded = group && !onGroup && open.has(r.id);
        return (
          <li key={r.id} className={r.gap ? "mt-3" : undefined}>
            <button
              type="button"
              data-row={r.id}
              aria-pressed={group ? undefined : selected === r.id}
              aria-expanded={group && !onGroup ? expanded : undefined}
              onClick={() => (!group ? onSelect(r.id) : onGroup ? onGroup(r) : toggle(r.id))}
              className={rowClass(group ? !expanded && r.steps.some((s) => s.id === selected) : selected === r.id)}
            >
              <Wires row={r} />
              <StepMark state={step.state} />
              <span className={cn("min-w-0 truncate", stepTone(step.state))}>{r.label}</span>
              <Words row={r} step={step} group={group} />
              {group && <ChevronRight aria-hidden className={cn("size-3 shrink-0 text-muted-foreground transition-transform", expanded && "rotate-90")} />}
              <End step={step} now={now} />
            </button>
            {expanded && (
              <MemberRows
                label={r.label}
                members={r.steps}
                now={now}
                selected={selected}
                onSelect={onSelect}
                // The wires that run on past the group's members: those above it, its own, and one down to a check hanging under it.
                wires={[...(r.depth > 0 ? [...r.through, !r.last] : []), (rows[i + 1]?.depth ?? 0) > r.depth]}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** A group's members, each a row of its own that selects it: under the group's row, or on a phone's output screen. */
export function MemberRows({
  label,
  members,
  now,
  selected,
  onSelect,
  wires = [],
  className,
}: {
  label: string;
  members: LandingGraphStep[];
  now: number;
  selected: string | null;
  onSelect: (id: string) => void;
  /** For each level it is indented by, whether a wire runs down through it: none on a phone's output screen. */
  wires?: boolean[];
  className?: string;
}) {
  return (
    <ul aria-label={label} className={className}>
      {members.map((s) => (
        <li key={s.id}>
          <button type="button" data-row={s.id} aria-pressed={selected === s.id} onClick={() => onSelect(s.id)} className={rowClass(selected === s.id)}>
            <Through wires={wires} />
            <StepMark state={s.state} />
            <span className={cn("min-w-0 truncate", stepTone(s.state))}>{memberLabel({ label }, s)}</span>
            <Words row={null} step={s} group={false} />
            <End step={s} now={now} />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** A shard's row by its place alone, "1 of 4", under the check it belongs to; any other member by its name. */
export function memberLabel(row: Pick<ListRow, "label">, step: Pick<LandingGraphStep, "label">): string {
  return step.label.startsWith(`${row.label} `) ? step.label.slice(row.label.length + 1) : step.label;
}

const rowClass = (selected: boolean) =>
  cn(
    "flex min-h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs max-lg:min-h-11 max-lg:text-sm",
    selected ? "bg-primary-soft outline-1 -outline-offset-1 outline-primary" : "hover:bg-primary-soft",
    "focus-visible:outline-3 focus-visible:outline-ring/50",
  );

/** Beside the name: a group's count, else the step's state in words. */
function Words({ row, step, group }: { row: ListRow | null; step: LandingGraphStep; group: boolean }) {
  const words = group && row && !row.head ? shardWords(row.steps) : rowWords(step);
  if (!words) return null;
  return <span className="min-w-0 shrink truncate text-2xs text-muted-foreground">{words}</span>;
}

/** A row's end: its bar while it runs against a usual time, then its time. */
function End({ step, now }: { step: LandingGraphStep; now: number }) {
  return (
    <span className="ml-auto flex shrink-0 items-center gap-2 pl-2">
      <StepBar step={step} now={now} className="w-10" />
      <StepTime step={step} now={now} />
    </span>
  );
}

/** A check's wires to the check it hangs from: a line down each level that runs on past it, then its own elbow. */
function Wires({ row }: { row: ListRow }) {
  if (row.depth === 0) return null;
  return (
    <span aria-hidden className="flex shrink-0 self-stretch">
      {row.through.map((on, i) => (
        <span key={i} className="relative w-4">
          {on && <span className="absolute inset-y-0 left-1.5 w-px bg-border" />}
        </span>
      ))}
      <span className="relative w-4">
        <span className={cn("absolute top-0 left-1.5 w-px bg-border", row.last ? "h-1/2" : "h-full")} />
        <span className="absolute top-1/2 left-1.5 h-px w-2.5 bg-border" />
      </span>
    </span>
  );
}

/** A member's indent: a wire down through each level that runs on past it. */
function Through({ wires }: { wires: boolean[] }) {
  if (wires.length === 0) return null;
  return (
    <span aria-hidden className="flex shrink-0 self-stretch">
      {wires.map((on, i) => (
        <span key={i} className="relative w-4">
          {on && <span className="absolute inset-y-0 left-1.5 w-px bg-border" />}
        </span>
      ))}
    </span>
  );
}
