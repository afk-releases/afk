import type { TargetQuality } from "./quality-target-types";

/**
 * "1 s", "800 ms", "0.1%": a target as the register writes it. Apart from
 * `quality-targets.ts`, which reads the store, so a client component can word
 * a target too (AFK-2057).
 */
export function targetWords(q: TargetQuality, value: number): string {
  if (q === "Q5") return `${Math.round(value * 100_000) / 1000}%`;
  return value >= 1000 && value % 100 === 0 ? `${value / 1000} s` : `${value} ms`;
}

/**
 * Whether a figure, as its words round it (`shown`), reads on the side of
 * its target that the figure itself is on: `side` is -1 under, 0 at, 1 over
 * (UX standard, *A figure beside its threshold reads on its own side of it*,
 * AFK-2068). Each caller keeps its own words and falls back to exact ones
 * where this says no (AFK-5965).
 */
export function readsOnItsSide(shown: number, target: number, side: -1 | 0 | 1): boolean {
  return Math.sign(shown - target) === side;
}
