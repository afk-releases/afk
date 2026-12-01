"use client";

import { BrushCleaning, Bug, CircleDashed, Microscope, SearchCheck, Sparkles, type LucideIcon } from "lucide-react";
import { toTodoKind, type TodoKind } from "@/lib/domain/todos";
import { cn } from "@/lib/utils";

/**
 * A todo's kind as its bare glyph, in its kind's hue (AFK-186): below both
 * `KindGlyph.tsx`, which draws it on a todo's row, and `RefIcon.tsx`, which
 * draws it on a ref, so neither loads the other to draw it (AFK-5217).
 */
const KIND_ICON: Record<TodoKind, LucideIcon> = {
  feature: Sparkles,
  defect: Bug,
  debt: BrushCleaning,
  proof: SearchCheck,
  research: Microscope,
};

const KIND_HUE: Record<TodoKind, string> = {
  feature: "text-kind-feature",
  defect: "text-kind-defect",
  debt: "text-kind-debt",
  proof: "text-kind-proof",
  research: "text-kind-research",
};

/**
 * The glyph alone, for beside its word: the filter's rows and chips, the
 * todo page's kind pill. Absence is a dashed circle in grey rather than a sixth hue, so a
 * row with no answer reads as *no answer*; it pulses while afk is reading the
 * todo, the one motion here, because the answer is coming.
 */
export function KindGlyph({
  kind,
  classifying = false,
  muted = false,
  className,
}: {
  kind: TodoKind | null;
  /** afk is reading the todo right now — only drawn where there is no kind yet. */
  classifying?: boolean;
  /** Beside an epic's pill: grey, so the row carries one colour. */
  muted?: boolean;
  className?: string;
}) {
  // A kind a later release wrote is drawn as no kind, never looked up blind:
  // a tab open across an install reads the new release's answers.
  kind = toTodoKind(kind);
  const Icon = kind ? KIND_ICON[kind] : CircleDashed;
  return (
    <Icon
      aria-hidden
      className={cn(
        "size-3.5 shrink-0",
        kind && !muted ? KIND_HUE[kind] : "text-muted-foreground",
        classifying && !kind && "animate-pulse",
        className,
      )}
    />
  );
}
