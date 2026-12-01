"use client";

import { useEffect, useState } from "react";
import { Check, Circle, CircleDashed, CircleX, Hourglass, LoaderCircle, MessageSquare } from "lucide-react";
import type { LandingGraphStep } from "@/lib/domain/chrome-status";
import { barFill, compactTime, runMs, STATE_NAME, waitMs, waitTime } from "@/lib/landing-page-words";
import { cn } from "@/lib/utils";

/**
 * A landing's step as its page draws it (AFK-4952), in parts the list in
 * Activity's region and on a phone reuses (AFK-4953): its mark, in the
 * colours Activity's pane gave its steps; its time, ticking in the browser; and its
 * bar against its usual time.
 */

/** Now, once a second: what a landing's times tick by between the page's reads. */
export function useSecondTick(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** The colour a step's name and time take: mauve running, red failed, muted where it hasn't run. */
export function stepTone(state: LandingGraphStep["state"]): string {
  if (state === "running") return "text-primary";
  if (state === "failed") return "text-destructive";
  if (state === "pending" || state === "not_run" || state === "room" || state === "need") return "text-muted-foreground";
  return "";
}

/** A step's mark, with its state in words for a screen reader. */
export function StepMark({ state, className }: { state: LandingGraphStep["state"]; className?: string }) {
  const c = cn("size-3.5 shrink-0", className);
  const icon =
    state === "passed" || state === "reused" ? (
      <Check aria-hidden className={cn(c, state === "reused" ? "text-muted-foreground" : "text-success")} />
    ) : state === "running" ? (
      <LoaderCircle aria-hidden className={cn(c, "text-primary")} />
    ) : state === "failed" ? (
      <CircleX aria-hidden className={cn(c, "text-destructive")} />
    ) : state === "room" || state === "waiting" ? (
      <Hourglass aria-hidden className={cn(c, "text-muted-foreground")} />
    ) : state === "commented" ? (
      <MessageSquare aria-hidden className={cn(c, "text-warning")} />
    ) : state === "not_run" ? (
      <CircleDashed aria-hidden className={cn(c, "text-muted-foreground")} />
    ) : (
      <Circle aria-hidden className={cn(c, "text-muted-foreground")} />
    );
  return (
    <>
      {icon}
      <span className="sr-only">{STATE_NAME[state]}: </span>
    </>
  );
}

/** A step's time at `now`: its wait while it waits for room or on people on GitHub, else its run, ticking while it runs. Nothing where it has neither. */
export function StepTime({ step, now, className }: { step: LandingGraphStep; now: number; className?: string }) {
  const wait = step.state === "room" || step.state === "waiting" ? waitMs(step, now) : null;
  const ms = wait === null ? runMs(step, now) : null;
  if (wait === null && ms === null) return null;
  return (
    <span className={cn("shrink-0 whitespace-nowrap font-mono text-2xs", stepTone(step.state) || "text-muted-foreground", className)}>
      {wait !== null ? waitTime(wait) : compactTime(ms!)}
    </span>
  );
}

/** A running step's bar, filling towards its usual time and full past it; absent with no usual time. */
export function StepBar({ step, now, className }: { step: LandingGraphStep; now: number; className?: string }) {
  const fill = barFill(step, now);
  if (fill === null) return null;
  return (
    <span aria-hidden className={cn("block h-0.5 overflow-hidden rounded-full bg-border", className)}>
      <span className="block h-full rounded-full bg-primary" style={{ width: `${Math.round(fill * 100)}%` }} />
    </span>
  );
}
