"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { ChevronLeft } from "lucide-react";
import { useEffect, type MouseEvent } from "react";
import { backFrom, goBack, goingUp, goTo, namePlace, stepFrom, useEntryId } from "@/lib/back";

/** Where a page arrived at cold goes up to (the plan's table on AFK-983). */
export type BackParent = { href: string; label: string };

// 44pt below `lg`, where it is a thumb's target; desktop-sized above. The
// label truncates and never wraps. The floor keeps the chevron and a letter
// or two on a 320pt row, where the title stops at its own.
const CLASS =
  "-ml-2 flex h-11 min-w-13 max-w-[40%] shrink items-center gap-0.5 rounded-lg pr-2 pl-1 text-sm text-muted-foreground hover:bg-muted hover:text-foreground lg:h-8 lg:max-w-60";

// In the page header's row below `lg` the label gives way before the title
// (AFK-1057): `meta` goes first, then this, then the title (`shrink-[5]`),
// last. Shrinking is shared out by factor times width, and a title short by
// a fraction of a pixel already shows its ellipsis, so the factors are far
// apart: this one is 200,000 times the title's, which leaves the title whole
// to the pixel until this is at its floor. It used to be the other way
// round, a fifth as readily as the title, which on a 320pt manager page read
// "‹ A…  Produc…".
const HEADER_CLASS = `${CLASS} max-lg:shrink-[1000000]`;

const plain = (e: MouseEvent) => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;

/**
 * The one way back (AFK-984): `‹ <name>`, in the page header's leading slot
 * at every width. Arrived at from inside afk in this tab, it is a step back
 * in the browser's history to the exact state you left, selection included,
 * named as that page's header names it (`lib/back.ts` keeps the record).
 * Arrived at cold, it is a link up to `parent`, a push marked going up, so
 * the parent offers no way back down here. On a sidebar destination
 * arrived at cold or by place there is no `parent`, so nothing renders.
 *
 * It also names the current page, `name`, for a page arrived at from here.
 */
export default function BackControl({ parent, name }: { parent?: BackParent; name: string | null }) {
  const id = useEntryId();
  useEffect(() => {
    if (id && name) namePlace(name);
  }, [id, name]);

  const from = backFrom(id);
  if (from) {
    const go = (e: MouseEvent) => {
      // A ⌘-click opens where you came from in a tab of its own.
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      goBack(from);
    };
    return (
      <a href={from.href} onClick={go} data-back="from" aria-label={`Back to ${from.label}`} title={from.label} className={HEADER_CLASS}>
        <ChevronLeft aria-hidden className="size-5 shrink-0" />
        <span className="min-w-0 truncate">{from.label}</span>
      </a>
    );
  }
  if (!parent) return null;
  // Going up never offers a way back down (AFK-1019): the parent reads as if
  // arrived at cold. A ⌘-click opens a tab of its own, cold anyway.
  const up = (e: MouseEvent) => {
    if (plain(e)) goingUp();
  };
  return (
    <Link href={parent.href} onClick={up} data-back="parent" aria-label={`Back to ${parent.label}`} title={parent.label} className={HEADER_CLASS}>
      <ChevronLeft aria-hidden className="size-5 shrink-0" />
      <span className="min-w-0 truncate">{parent.label}</span>
    </Link>
  );
}

/**
 * The one way back from a view that opens inside a page (AFK-985): a
 * manager's session open in place, an exploration's kept document. It reads
 * `‹ <label>`, the place the view sits in ("Product manager", "Transcript"),
 * however the view was reached, since the page header's back already says
 * where the page came from. Opened from that place in this tab (a push within
 * the page, `stepFrom`), it is a step back in the browser's history to it.
 * Otherwise (a deep link, or a page arrived at straight onto the view) it
 * goes up to it with `onUp`, a push, so the view stays behind it in history.
 *
 * `href` is the place's URL, for a ⌘-click and for the link's own target.
 */
export function InPlaceBack({
  label,
  href,
  onUp,
  className = "",
}: {
  label: string;
  href: string;
  onUp: () => void;
  className?: string;
}) {
  const id = useEntryId();
  const step = stepFrom(id);
  const go = (e: MouseEvent) => {
    if (!plain(e)) return;
    e.preventDefault();
    if (step) goTo(step);
    else {
      goingUp();
      onUp();
    }
  };
  return (
    <a
      href={href}
      onClick={go}
      data-back={step ? "step" : "up"}
      aria-label={`Back to ${label}`}
      title={label}
      className={`${CLASS} ${className}`}
    >
      <ChevronLeft aria-hidden className="size-5 shrink-0" />
      <span className="min-w-0 truncate">{label}</span>
    </a>
  );
}

/**
 * A phone drill-in's top row (AFK-986): below `lg`, a list that drills into
 * an item (Docs, Todos, Activity, Backlog) shows this above the item, and
 * the page header steps aside rather than stacking a second title. Its back
 * names the list, whichever way the item was reached, as `InPlaceBack`
 * does: a history step when the item was opened from the list in this tab,
 * otherwise `onUp`, a push to the list, whose own header then says where
 * the page came from.
 */
export function DrillInRow({ label, href, onUp }: { label: string; href: string; onUp: () => void }) {
  return (
    <div className="flex shrink-0 items-center border-b border-border px-4 lg:hidden">
      <InPlaceBack label={label} href={href} onUp={onUp} />
    </div>
  );
}

/** The current URL without the given query keys: a drill-in's list, for its back's `href`. */
export function useHrefWithout(...keys: string[]): string {
  const pathname = usePathname() ?? "";
  const params = new URLSearchParams(useSearchParams()?.toString() ?? "");
  for (const k of keys) params.delete(k);
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}
