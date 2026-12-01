import type { ReferenceRow } from "./domain/references";

/**
 * How work a reader can't see is said in its place (AFK-1131): a count, and
 * nothing that names it. The server cuts it (`ref-sight.ts`); this is the
 * one spelling every list draws.
 */
export function hiddenLine(n: number, noun: [string, string] = ["item", "items"]): string {
  return `${n} ${n === 1 ? noun[0] : noun[1]} on ${n === 1 ? "a product" : "products"} you can't see`;
}

/** The row a section draws in place of `n` items the reader can't see: the count, and nothing to open. */
export function hiddenRow(id: string, n: number, noun?: [string, string]): ReferenceRow {
  return { kind: "todo", id: `hidden:${id}`, token: "", title: hiddenLine(n, noun), meta: "", href: null, external: false, at: null, hidden: n };
}
