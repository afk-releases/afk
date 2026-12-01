"use client";

import { useState } from "react";
import { ScrollRegion } from "./ScrollRegion";

/** How many of an item's detail lines a card shows before it folds the rest. */
export const FOLD_AT = 12;

/** A change set's text as its items: each head line with the indented detail lines under it (`change-set.ts`). */
export function changeSetItems(text: string): { head: string; detail: string[] }[] {
  const items: { head: string; detail: string[] }[] = [];
  for (const line of text.split("\n")) {
    if (line.startsWith("    ") && items.length) items[items.length - 1].detail.push(line);
    else items.push({ head: line, detail: [] });
  }
  return items;
}

/**
 * A change set as a card shows it (AFK-1207). The text is the one the safety
 * check judged and the confirming call carries, whole; only the display folds
 * an item past its first twelve detail lines, and says how many it isn't
 * showing, so nothing in the set is out of reach of the person judging it.
 */
export function ChangeSetText({ text, className }: { text: string; className: string }) {
  const [open, setOpen] = useState<Set<number>>(new Set());
  return (
    <ScrollRegion as="pre" label="Change set" className={className}>
      {changeSetItems(text).map((item, n) => {
        const folded = item.detail.length > FOLD_AT && !open.has(n);
        const shown = folded ? item.detail.slice(0, FOLD_AT) : item.detail;
        return (
          <span key={n}>
            {n > 0 ? "\n" : ""}
            {[item.head, ...shown].join("\n")}
            {item.detail.length > FOLD_AT && (
              <>
                {"\n    "}
                <button
                  type="button"
                  className="text-primary underline-offset-2 hover:underline"
                  onClick={() => setOpen((s) => { const next = new Set(s); if (next.has(n)) next.delete(n); else next.add(n); return next; })}
                >
                  {folded ? `${item.detail.length - FOLD_AT} more line${item.detail.length - FOLD_AT === 1 ? "" : "s"}` : "fewer lines"}
                </button>
              </>
            )}
          </span>
        );
      })}
    </ScrollRegion>
  );
}
