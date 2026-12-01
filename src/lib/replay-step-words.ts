import type { ReplayStep, ReplayStepLine } from "./domain/journeys";
import { readsOnItsSide } from "./target-words";

/**
 * A replay's step times in words (AFK-4637), as Releases' `journeys-replayed`
 * line and a journey's page show them: each step's time beside the Q2
 * target, slowest first where one is over, else in the order they ran.
 */

/** A time as a step's is read: "0.8 s", "3.4 s", "12 s". */
export function seconds(ms: number): string {
  const s = ms / 1000;
  return `${s >= 10 ? Math.round(s) : Number(s.toFixed(1))} s`;
}

/** What `seconds` shows, back in ms. */
const shownMs = (ms: number) => Number(seconds(ms).slice(0, -2)) * 1000;

/** A time in ms, as the words say one that seconds would round onto its threshold: "2,049 ms". */
const millis = (ms: number) => `${Math.round(ms).toLocaleString("en-GB")} ms`;

/** The Q2 target as the words say it: in seconds where they show it exactly, else in ms. */
export function targetWords(targetMs: number): string {
  return shownMs(targetMs) === targetMs ? seconds(targetMs) : millis(targetMs);
}

/**
 * A step's time beside the target, on its own side of it (UX standard,
 * *A figure beside its threshold reads on its own side of it*): in seconds,
 * unless rounding lands it on the target or past it, then in ms.
 */
export function timeBeside(ms: number, targetMs: number, over: boolean): string {
  const shown = shownMs(ms);
  const target = shownMs(targetMs) === targetMs ? targetMs : null;
  const sideHolds = target !== null && readsOnItsSide(shown, target, over ? 1 : -1);
  return sideHolds ? seconds(ms) : millis(ms);
}

/**
 * Each step's line, `over` naming by number the steps the gate found over
 * the target (`overTarget` in `delivery/journeys-gates.ts`): where any is,
 * the judged steps slowest first and then those that wait on work, else all
 * in the order they ran.
 */
export function stepLines(steps: readonly ReplayStep[], targetMs: number | null, over: readonly number[]): ReplayStepLine[] {
  const numbered = steps.map((s, i) => ({ ...s, n: i + 1 }));
  const slow = new Set(over);
  // Slowest first among the steps judged, then those that wait on work, as they ran.
  const ordered = slow.size > 0 ? [...numbered].sort((a, b) => Number(a.waiting) - Number(b.waiting) || (a.waiting ? a.n - b.n : b.ms - a.ms || a.n - b.n)) : numbered;
  return ordered.map((s) => {
    const isOver = slow.has(s.n);
    const time = s.waiting
      ? `${seconds(s.ms)}, waits on work, so not judged`
      : targetMs === null
        ? `${seconds(s.ms)}, not judged: no Q2 target signed`
        : isOver
          ? `${timeBeside(s.ms, targetMs, true)}, over the ${targetWords(targetMs)} target`
          : `${timeBeside(s.ms, targetMs, false)} of ${targetWords(targetMs)}`;
    return { step: `${s.n}. ${s.title}`, time, over: isOver };
  });
}

/** The steps under a journey's `journeys-replayed` line, indented beneath it. */
export function stepDetail(steps: readonly ReplayStep[], targetMs: number | null, over: readonly number[]): string[] {
  return stepLines(steps, targetMs, over).map((l) => `  ${l.step}: ${l.time}`);
}

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** A journey's `journeys-replayed` line where a step was over the target: the slowest, its time and the target, and how many more. */
export function slowReplayLine(ref: string, slowest: { n: number; title: string; ms: number }, more: number, place: string, at: string, targetMs: number): string {
  return `${ref}'s step ${slowest.n}. ${slowest.title} took ${timeBeside(slowest.ms, targetMs, true)} on ${place} against ${at}, over the ${targetWords(targetMs)} Q2 target${more ? `, and ${plural(more, "more step")}` : ""}`;
}

/** The same, as Releases' grid draws it in a few words. */
export function slowReplayShort(ref: string, n: string | number, time: string, target: string): string {
  return `journeys replayed: ${ref} step ${n} took ${time}, over ${target}`;
}
