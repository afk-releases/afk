import { createHash } from "node:crypto";
import type { ChangeItem } from "../domain/declared-tools";

/**
 * The change set's one format (AFK-636, ADR 0064): every adapter returns
 * lines of what changes, where, from what to what, and this is how they are
 * written for the session to carry back and the safety check to read. The
 * text is the contract: the confirming call carries it exactly, the store
 * keeps it, and drift is a re-evaluation whose text differs.
 */

const short = (v: string | null) => (v === null ? "∅" : /^sha256:[0-9a-f]{64}$/.test(v) ? `${v.slice(0, 19)}…` : v);

/** One item as a line: `[image] web in zot/fixture-stg: sha256:aa… → sha256:bb…`, with any detail indented under it. */
export function changeLine(item: ChangeItem): string {
  const verb = item.from === null ? `+ ${short(item.to)}` : item.to === null ? `- ${short(item.from)}` : `${short(item.from)} → ${short(item.to)}`;
  const head = `[${item.adapter}] ${item.what} in ${item.where}: ${verb}${item.destructive ? "  ⚠ destructive" : ""}`;
  return [head, ...(item.detail ?? []).map((d) => `    ${d}`)].join("\n");
}

/** The whole change set as text; a set that changes nothing says so. */
export function changeText(items: ChangeItem[]): string {
  if (items.length === 0) return "(no change: the target already runs this version)";
  return items.map(changeLine).join("\n");
}

const norm = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim().replace(/\s+/g, " "))
    .filter(Boolean)
    .join("\n");

/**
 * A change set's digest, `sha256:<hex>` of its text with whitespace as
 * sameChangeSet reads it. A confirming call may carry this in place of the
 * text (AFK-2146): a fresh cluster's first bundle runs to tens of thousands
 * of lines, more than a session can write back in one call.
 */
export function changeSetDigest(text: string): string {
  return `sha256:${createHash("sha256").update(norm(text)).digest("hex")}`;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** Whether two change sets' texts say the same, whitespace aside; `a` may be `b`'s digest. */
export function sameChangeSet(a: string, b: string): boolean {
  if (DIGEST.test(a.trim())) return a.trim() === changeSetDigest(b);
  return norm(a) === norm(b);
}
