import type { PlatformText } from "./domain/platform-text";
export type { PlatformText } from "./domain/platform-text";

/**
 * Where a platform turn is minted (AFK-1635): a module of its own so
 * `preambles.ts` and `wakes.ts`, which each mint, need not import each other
 * for it.
 */

/** Marks words as the platform's own turn. Called only where `wakes.test.ts` allows it. */
export function platformText(text: string): PlatformText {
  return text as PlatformText;
}
