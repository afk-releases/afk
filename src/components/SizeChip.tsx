"use client";

import type { TodoSize } from "@/lib/domain/todos";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

/**
 * A todo's size as afk reads it (AFK-3406): afk's estimate for the schedule,
 * from the todo's text, never a budget or a time limit. Said the same way
 * wherever it shows.
 */
export function sizeSaid(size: TodoSize): string {
  return `Size ${size}: afk's estimate for the schedule, from the todo's text.`;
}

/**
 * The size's chip on a list row: a mark, not a control. Mono in muted text
 * with a border and no fill, so it reads as afk's reading rather than a
 * state. A screen reader hears "Size M"; the hover only repeats the line the
 * todo page says. It takes the pointer above a row's stretched link, so the
 * hover shows.
 */
export function SizeChip({ size }: { size: TodoSize }) {
  return (
    <span
      title={sizeSaid(size)}
      className="pointer-events-auto relative inline-flex h-4 shrink-0 items-center rounded border border-border px-1 font-mono text-2xs leading-none text-muted-foreground"
    >
      <span className="sr-only">Size </span>
      {size}
    </span>
  );
}

/**
 * The size's pill on a todo page, beside its kind's (drawn by AFK-3411): a
 * button whose popover says what the size is, so a keyboard and a phone
 * reach the line a row's chip only shows on hover.
 */
export function SizePill({ size }: { size: TodoSize }) {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={`Size ${size}. What afk's size means`}
            // Below `lg` the button's box is 44px tall and takes that height on its line, so the box stays inside the line, clear of the header row above and the title below (AFK-4470), and the pill drawn inside it keeps its look (Q8).
            className="group inline-flex items-center rounded-full max-lg:min-h-11"
          />
        }
      >
        <span className="inline-flex h-6 items-center gap-1 rounded-full border border-border px-2 text-xs font-medium text-muted-foreground group-hover:bg-muted group-data-popup-open:bg-muted">
          {/* The space is text, so the pill's words match its name: "Size M". */}
          <span>Size </span>
          <b className="font-mono font-medium text-foreground">{size}</b>
        </span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[min(20rem,var(--available-width))] gap-2 text-xs">
        <p className="text-muted-foreground">{sizeSaid(size)}</p>
      </PopoverContent>
    </Popover>
  );
}
