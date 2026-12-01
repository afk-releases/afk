import { createHash, randomBytes } from "node:crypto";

/**
 * The key a hidden item goes by (AFK-1131): `ref-sight.ts` cuts what a page
 * says of work a reader can't see, and `loop-sight.ts` the words of a loop
 * (`loopFor`). A leaf of its own, so the store reaches it without the page
 * cuts (AFK-5227).
 */

/** Per process, so a hidden item's key says nothing of its id and is stable while the server lives. */
const SALT = randomBytes(16);

/** An opaque key for a hidden item: distinct per item, so counts and React keys still hold. */
export function hiddenKey(id: string): string {
  return `hidden:${createHash("sha256").update(SALT).update(id).digest("base64url").slice(0, 16)}`;
}

/** Whether a key is one `hiddenKey` made: a row a reader can't see, which a route reads back to the row it stands for. */
export function isHiddenKey(key: string): boolean {
  return key.startsWith("hidden:");
}
