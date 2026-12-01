"use client";

import { useLayoutEffect } from "react";
import { Minus, Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { useAppStatus, useStatusRefresh } from "./StatusProvider";
import PressRefusal from "./PressRefusal";
import { useRecordedPress } from "./useRecordedPress";
import { useWrite } from "./useWrite";

/**
 * The local cell's ceiling on concurrent Do sessions, as − n + (AFK-243, ADR
 * 0028; a cell's since AFK-1188). One component with two homes — the status
 * bar's queue pill menu and Settings › Cells — so the two editors of the one
 * value cannot drift.
 *
 * Buttons only: the ceiling is a small whole number with a floor of 0, so
 * there is no input to validate. It reads the value off the chrome's status
 * poll and writes it straight to `api/cells/local`; a press afk only records
 * (`useRecordedPress`, AFK-11245), it shows its own number at once and holds
 * it until afk has answered and the poll agrees, so a click never appears to
 * bounce back. Neither end locks while a write is out: a second press is
 * drawn and sent once the first returns, and a refusal puts the number back
 * and reads under the stepper.
 *
 * `onShown` hears the number it draws, so a caption beside it, such as the
 * Cells card's running line, reads the ceiling as drawn (AFK-11746).
 *
 * `menu` is the bar's size (the bar is `lg` only); `row` is Settings', which a
 * phone also reaches, so its buttons keep the primitive's 44px target below
 * `lg`.
 */
/** The ceiling's floor: at 0 the cell starts nothing. */
const FLOOR = 0;

export default function CapStepper({ size, onShown }: { size: "menu" | "row"; onShown?: (cap: number | null) => void }) {
  const status = useAppStatus();
  const refresh = useStatusRefresh();
  // An Admin's at All clients, as the route's need says; anyone else reads the number with nothing to press.
  const send = useWrite("PATCH", "/api/cells/local", { kind: "all" });
  const stored = status?.queue.cells.find((c) => c.kind === "local")?.ceiling ?? null;
  const ceiling = useRecordedPress(stored, send && ((next: number | null) => send({ body: { ceiling: next } })), "Couldn't change the ceiling", refresh);
  const cap = ceiling.shown;
  // A caption beside the stepper reads the ceiling as drawn, a press included, before it paints (AFK-11746).
  useLayoutEffect(() => onShown?.(cap), [cap]);

  // Square ends inside the group's own border; the ring is inset so the
  // group's clipping does not cut it.
  const button = "rounded-none text-muted-foreground focus-visible:ring-inset";
  const buttonSize = size === "menu" ? "icon-sm" : "icon";
  const icon = size === "menu" ? "size-3" : "size-3.5";

  const stepper = (
    <div
      role="group"
      aria-label="Do sessions at once"
      className="flex shrink-0 items-center overflow-hidden rounded-md border border-border"
    >
      <Button
        variant="ghost"
        size={buttonSize}
        aria-label="One fewer Do session at once"
        className={button}
        disabled={!send || cap === null || cap <= FLOOR}
        onClick={() => cap !== null && ceiling.press(cap - 1)}
      >
        <Minus className={icon} strokeWidth={2.5} />
      </Button>
      <span
        aria-live="polite"
        className={cn(
          "self-stretch flex items-center justify-center border-x border-border font-mono font-semibold tabular-nums",
          size === "menu" ? "min-w-7 text-xs" : "min-w-10 text-sm",
        )}
      >
        {cap ?? "–"}
      </span>
      <Button
        variant="ghost"
        size={buttonSize}
        aria-label="One more Do session at once"
        className={button}
        disabled={!send || cap === null}
        onClick={() => cap !== null && ceiling.press(cap + 1)}
      >
        <Plus className={icon} strokeWidth={2.5} />
      </Button>
    </div>
  );
  if (!ceiling.failure) return stepper;
  // A refusal reads under the stepper, which is back at what afk holds.
  return (
    <span className="flex min-w-0 flex-col items-end gap-1">
      {stepper}
      <PressRefusal line={ceiling.failure} className="max-w-full text-right text-2xs" />
    </span>
  );
}
