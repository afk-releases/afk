"use client";

import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ChevronRight } from "lucide-react";
import { belowLgNow } from "@/hooks/use-below-lg";
import { useEntryId } from "@/lib/back";
import { bodyPreview } from "@/lib/ref-sections";
import { ScrollRegion } from "./ScrollRegion";

/**
 * A ref's page on a phone (AFK-3454, P4 of AFK-3411's plan, Decided 4): a
 * summary. The head, then what a person acts on (an ask's steps and
 * outcomes, a trust todo's amendment), then grouped rows, each opening a
 * section of its own page (`/todos/<ref>/<section>`). A todo's page and an
 * epic's hand it their parts, as `RefColumns` takes them at desk.
 *
 * It scrolls once, and keeps where it was scrolled to on its history entry,
 * so Back from a section lands on the row it was opened from.
 */
export default function RefSummary({ refId, head, lead, children }: { refId: string; head: ReactNode; lead?: ReactNode; children: ReactNode }) {
  return (
    <KeptScroll label={refId} className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-10">
      <article className="flex flex-col">
        {head}
        {lead}
        {children}
      </article>
    </KeptScroll>
  );
}

/** One group of the summary's rows, on its card. Nothing where none of its rows draws. */
export function SummaryGroup({ children }: { children: ReactNode }) {
  return <ul className="mt-4 divide-y divide-border overflow-hidden rounded-lg border border-border bg-card empty:hidden">{children}</ul>;
}

const ROW = "flex min-h-12 w-full items-center gap-3 px-3.5 py-2.5 text-base";

/**
 * A row of the summary, at least 48pt: its label and its value, or its label
 * over the first two lines of a body (`preview`). With `href` it opens that
 * section and wears a chevron; without, it is a fact, and opens nothing.
 * `below` stands under the row, inside its item and outside its link: a
 * read's failure line, which is never drawn inside a control (AFK-9161).
 */
export function SummaryRow({ label, value, preview, href, below }: { label: string; value?: ReactNode; preview?: string; href?: string; below?: ReactNode }) {
  const text = preview !== undefined ? bodyPreview(preview) : null;
  const inner = (
    <>
      {text !== null ? (
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span>{label}</span>
          {text && <span className="line-clamp-2 text-sm text-muted-foreground">{text}</span>}
        </span>
      ) : (
        <>
          <span className="shrink-0">{label}</span>
          <span className="ml-auto flex min-w-0 items-center justify-end gap-1.5 text-sm text-muted-foreground">{value}</span>
        </>
      )}
      {href && <ChevronRight aria-hidden className="size-5 shrink-0 text-muted-foreground" />}
    </>
  );
  return (
    <li>
      {href ? (
        <Link href={href} className={`${ROW} hover:bg-muted`}>
          {inner}
        </Link>
      ) : (
        <div className={ROW}>{inner}</div>
      )}
      {below && <div className="px-3.5 pb-2.5">{below}</div>}
    </li>
  );
}

/**
 * One section on a page of its own (AFK-3454): what the summary's row
 * opened, at the phone's width. Where the section holds nothing it says so,
 * rather than drawing an empty page. At `lg` and up the ref's page draws
 * every section, so the URL replaces itself with the ref's, without a
 * history step (*A URL names what its page draws*).
 */
export function RefSectionBody({ refId, name, children }: { refId: string; name: string; children: ReactNode }) {
  return (
    <ScrollRegion label={`${refId}, its ${name.toLowerCase()}`} className="min-h-0 flex-1 overflow-y-auto px-4 pt-1 pb-10 [&>*:first-child>*:first-child]:border-t-0">
      <div className="peer">{children}</div>
      <p className="mt-4 hidden text-sm text-muted-foreground peer-empty:block">Nothing here yet.</p>
    </ScrollRegion>
  );
}

/** A section's URL at `lg` and up: the ref's own page, in place of this entry, with any query riding along. */
export function DeskReplaces({ refId }: { refId: string }) {
  useDeskReplaces(refId);
  return null;
}

function useDeskReplaces(refId: string) {
  const router = useRouter();
  const query = useSearchParams()?.toString() ?? "";
  useEffect(() => {
    const go = () => {
      if (!belowLgNow()) router.replace(`/todos/${encodeURIComponent(refId)}${query ? `?${query}` : ""}`);
    };
    go();
    // A window widened past `lg` on the section draws the ref's page too.
    const mq = typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 1023.98px)") : null;
    mq?.addEventListener("change", go);
    return () => mq?.removeEventListener("change", go);
  }, [router, refId, query]);
}

const SCROLL_KEY = "afk.summary-scroll";
/** How long after it opens the summary puts its scroll back as rows arrive, until a person scrolls it. */
const RESTORE_MS = 2_000;

function scrolls(): Record<string, number> {
  try {
    return JSON.parse(sessionStorage.getItem(SCROLL_KEY) ?? "{}") as Record<string, number>;
  } catch {
    return {};
  }
}

/**
 * A scroller that keeps its place on its history entry (`useEntryId`), so a
 * step back to it lands where it was. Its rows arrive as their reads answer,
 * so for a moment after it opens it puts the place back each time what it
 * holds grows, until a person scrolls it.
 */
function KeptScroll({ label, className, children }: { label: string; className: string; children: ReactNode }) {
  const id = useEntryId();
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !id) return;
    const want = scrolls()[id];
    let moved = false;
    const restore = () => {
      if (!moved && want !== undefined && el.scrollTop !== want) el.scrollTop = want;
    };
    restore();
    const until = Date.now() + RESTORE_MS;
    const watch = typeof ResizeObserver === "function" ? new ResizeObserver(() => (Date.now() < until ? restore() : undefined)) : null;
    if (el.firstElementChild) watch?.observe(el.firstElementChild);
    const stop = () => {
      moved = true;
    };
    const save = () => {
      const all = scrolls();
      all[id] = el.scrollTop;
      // A tab rarely makes many; the oldest go first.
      const keys = Object.keys(all);
      for (const k of keys.slice(0, Math.max(0, keys.length - 100))) delete all[k];
      try {
        sessionStorage.setItem(SCROLL_KEY, JSON.stringify(all));
      } catch {
        // Storage full or off: the place just isn't kept.
      }
    };
    el.addEventListener("wheel", stop, { passive: true });
    el.addEventListener("touchstart", stop, { passive: true });
    el.addEventListener("keydown", stop);
    el.addEventListener("scroll", save, { passive: true });
    return () => {
      watch?.disconnect();
      el.removeEventListener("wheel", stop);
      el.removeEventListener("touchstart", stop);
      el.removeEventListener("keydown", stop);
      el.removeEventListener("scroll", save);
    };
  }, [id]);
  return (
    <ScrollRegion ref={ref} label={label} className={className}>
      {children}
    </ScrollRegion>
  );
}
