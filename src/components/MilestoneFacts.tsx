"use client";

import type { ReactNode } from "react";
import { Sparkline } from "./MetricsView";
import RefPreview from "./RefPreview";
import { ChipIcon, INLINE_ICON } from "./RefChip";
import { useRefPrefixes } from "./RefPrefixProvider";
import type { MilestoneLine } from "@/lib/milestones";
import { dateHead, dayWords, moreWords, needName } from "@/lib/milestone-words";
import { refHref } from "@/lib/refs";

/**
 * A milestone's figures as its strip line and its page both draw them
 * (AFK-2905): what's left beside the sparkline of what was left at each of
 * the last seven board days' ends, and its date from the schedule (AFK-3146).
 */
export function LeftFigure({ line, big = false }: { line: Pick<MilestoneLine, "left" | "spark">; big?: boolean }) {
  const said = line.spark.map((s) => `${dayWords(s.day)} ${s.left ?? "not yet a milestone"}`).join(", ");
  return (
    <span className="flex items-center gap-2">
      <span role="img" aria-label={`Left at the end of each day: ${said}`}>
        <Sparkline values={line.spark.map((s) => s.left)} small={!big} />
      </span>
      <span className={`font-mono whitespace-nowrap ${big ? "text-xl font-medium" : "text-sm"}`}>{line.left} left</span>
    </span>
  );
}

/**
 * The date and what qualifies it (AFK-3146): "Thu 29 Oct, 15:00" and, in
 * peach, "Counts on you for AFK-1939" where a need of yours is under it; or
 * *No date yet* and the need that keeps the schedule from it.
 */
export function DateFigure({ date, big = false }: { date: MilestoneLine["date"]; big?: boolean }) {
  const head = <span className={`whitespace-nowrap ${big ? "text-lg font-medium" : "text-sm"} ${date.kind === "at" ? "" : "text-muted-foreground"}`}>{dateHead(date)}</span>;
  let foot: ReactNode = null;
  if (date.kind === "at" && date.yours) {
    foot = (
      <span className="truncate text-2xs text-warning">
        Counts on you for <NeedRef refId={date.yours.ref} />
        {moreWords(date.yours.more)}
      </span>
    );
  } else if (date.kind === "none") {
    const why = date.why;
    foot = (
      <span className="truncate text-2xs text-muted-foreground">
        {!why ? "no pace yet" : why.itself ? `it ${why.words}` : (
          <>
            <NeedRef refId={why.ref} /> {why.words}
            {moreWords(why.more, true)}
          </>
        )}
      </span>
    );
  }
  return (
    <span className="flex min-w-0 flex-col leading-tight">
      {head}
      {foot}
    </span>
  );
}

/** A need a date names: its ref as a link with its hover card, led by its kind's icon, or that it is on a product you can't see. */
export function NeedRef({ refId, className = "" }: { refId: string | null; className?: string }) {
  const prefixes = useRefPrefixes();
  if (refId === null) return <>{needName(null)}</>;
  const href = refHref(refId, prefixes) ?? `/todos/${encodeURIComponent(refId)}`;
  return (
    <RefPreview href={href} todoRef={refId} className={`font-mono hover:text-foreground ${className}`}>
      <ChipIcon refId={refId} className={INLINE_ICON} />
      <span className="whitespace-nowrap underline decoration-dotted underline-offset-2">{refId}</span>
    </RefPreview>
  );
}
