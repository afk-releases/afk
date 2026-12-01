import type Sharp from "sharp";
import { composeClip as compose, fitLabel as fit, sharpLabelsOf, type ClipLabels, type ComposeInput, type ComposeResult } from "./clip-core";

export * from "./clip-core";

/** sharp, loaded at the call so a file that never draws a label never loads it (AFK-2346). */
async function sharpOf(): Promise<typeof Sharp> {
  return (await import("sharp")).default;
}

/**
 * A journey's clip composed on this machine (AFK-518), its label strips
 * drawn by `sharp`. The composing itself is `clip-core.ts`, which the runner
 * in a pod uses with labels of its browser's (AFK-962).
 */
export const sharpLabels: ClipLabels = sharpLabelsOf(sharpOf);

/** Compose a clip at `out`, its labels drawn by `sharp`. */
export function composeClip(input: ComposeInput): Promise<ComposeResult> {
  return compose(input, sharpLabels);
}

/** The size `text` fits `width` at, measured by `sharp`. */
export function fitLabel(text: string, width: number): Promise<{ text: string; font: number }> {
  return fit(text, width, sharpLabels);
}
