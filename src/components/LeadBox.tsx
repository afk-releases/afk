"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

/**
 * A page header's lead and title, in the box that hides the lead whole below
 * `lg` (AFK-9279): one line shows, laid out from the right with the title
 * placed first, so a lead that can't sit beside the title at its floor wraps
 * onto a line the box clips, and the title takes its room. The screen's
 * order, and the reading order, stay lead, title. At `lg` the box is
 * `contents`, and the row is as it was.
 *
 * A clip only hides, and a clipped control still takes focus, so while the
 * lead sits on the clipped line it is `inert` too (AFK-9314): out of the tab
 * order and the accessibility tree as well as out of sight. That is read
 * before paint and again whenever the header, the lead or the title changes
 * size, as the back's label, the gauge and the ref's icon arrive after the
 * first paint.
 *
 * The box is 48px high, 28px of it in the row (the negative margin takes the
 * rest from the header's padding), so a lead that is a link keeps its 44pt
 * box and its focus ring whole; the wrapped line starts well below it.
 * While focus is inside, the box clips nothing: the lead can only hold it
 * on the line that shows, so nothing sits on the clipped one.
 */
export default function LeadBox({ lead, children }: { lead: ReactNode; children: ReactNode }) {
  const leadRef = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const el = leadRef.current;
    const heading = el?.nextElementSibling;
    if (!el || !heading) return;
    // On the clipped line the lead's top is at or below the title's foot; at
    // `lg`, beside it, never.
    const read = () => setClipped(el.getBoundingClientRect().top >= heading.getBoundingClientRect().bottom);
    read();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(read);
    watch.observe(heading);
    watch.observe(el);
    const header = el.closest("header");
    if (header) watch.observe(header);
    return () => watch.disconnect();
  }, []);
  return (
    <div className="-mx-1 -my-2.5 flex h-12 min-w-0 shrink-[5] flex-row-reverse flex-wrap items-center justify-end gap-x-2 gap-y-10 overflow-hidden has-[:focus-visible]:overflow-visible px-1 py-2.5 max-lg:min-w-22 lg:contents">
      <span ref={leadRef} inert={clipped} className="flex shrink-0 items-center">
        {lead}
      </span>
      {children}
    </div>
  );
}
