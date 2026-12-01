/**
 * How long the text a person types into a few of afk's boxes may be
 * (AFK-8984). Each is a bound on one input, met at the box in words before
 * it is sent and refused in the same words by its route, so nothing a
 * person wrote is cut without their knowing. Each holds a row's size, not a
 * reading of how much people write.
 */

/** A note a person sends on a redirect, a by-eye check, a proposal or What to place next: a row a role's session reads whole in its prompt. */
export const NOTE_MAX = 4000;
/** An override's reason: a line on the delivery's evidence and its Audit decision. */
export const REASON_MAX = 500;
/** An allow-list entry's why: one line on Settings beside the host. */
export const WHY_MAX = 300;

/** What a box says once its text runs past `most`, and its route refuses with; null within it. */
export function tooLongWords(length: number, most: number): string | null {
  if (length <= most) return null;
  return `This runs to ${length.toLocaleString("en-GB")} characters, and afk keeps at most ${most.toLocaleString("en-GB")}. Shorten it to send it.`;
}
