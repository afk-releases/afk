"use client";

import { useState } from "react";
import { ChevronDown } from "lucide-react";
import FiledBy from "./FiledBy";
import RefPreview from "./RefPreview";
import { ChipIcon, INLINE_ICON } from "./RefChip";
import { useRefPrefixes } from "./RefPrefixProvider";
import { DateFigure, LeftFigure } from "./MilestoneFacts";
import type { MilestoneStanding, NeedRow } from "@/lib/milestones";
import { dateWhy, movementLead } from "@/lib/milestone-words";
import { sinceWords } from "@/lib/moment-words";
import { refHref } from "@/lib/refs";

/** How many joined needs show before *Show N more*. */
const FIRST = 5;

/**
 * *Where it stands* on a milestone's page (AFK-2905), under its milestone
 * line and above its body: what's left with its sparkline, its date from the
 * schedule at the product's pace and what that date is (AFK-3146), the needs that joined since the movement line's moment,
 * newest first, each with who added it, and the Ops policy amendments and
 * asks counted apart.
 */
export default function WhereItStands({
  standing,
  part,
}: {
  standing: MilestoneStanding;
  /**
   * One half of it, on a milestone's page (AFK-3452): its figures and what
   * stands apart, leading the main column, or what joined, in the side
   * column. Both where absent, as a pane draws it.
   */
  part?: "stands" | "joined";
}) {
  const [more, setMore] = useState(false);
  const [apart, setApart] = useState(false);
  const s = standing;
  const shown = more ? s.joined : s.joined.slice(0, FIRST);
  const waits = s.questions + s.asks + s.iced;
  const joinedLabel = s.movement.became ? "Joined since it became a milestone" : "Joined in the last 7 days";
  const rows = (
    <>
      {shown.length > 0 && (
        <ul>
          {shown.map((row, i) => (
            <NeedLine key={`${row.ref ?? "hidden"}-${i}`} row={row} side={part === "joined"} />
          ))}
        </ul>
      )}
      {s.joined.length > FIRST && (
        <button
          type="button"
          aria-expanded={more}
          onClick={() => setMore(!more)}
          className="flex min-h-11 items-center gap-1.5 px-3 text-xs text-muted-foreground hover:text-foreground lg:min-h-6 lg:pb-1.5"
        >
          <ChevronDown aria-hidden className={`size-3.5 transition-transform ${more ? "rotate-180" : ""}`} />
          {more ? "Show fewer" : `Show ${s.joined.length - FIRST} more`}
        </button>
      )}
    </>
  );
  if (part === "joined") {
    // The side column's section, in its heading's shape (`Section`).
    return (
      <section aria-label={joinedLabel} className="mt-3 border-t border-border pt-2">
        <p className="flex items-baseline gap-1.5 text-2xs uppercase tracking-wide text-muted-foreground">
          {joinedLabel}
          <span>{s.joined.length}</span>
        </p>
        <div className="mt-1.5">{rows}</div>
      </section>
    );
  }
  return (
    <section aria-label="Where it stands" className="mt-2 rounded-md border border-border">
      <h3 className="border-b border-border px-3 py-2 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">Where it stands</h3>
      <div className="grid items-center gap-x-5 gap-y-2 p-3 lg:grid-cols-[auto_auto_1fr]">
        <LeftFigure line={s} big />
        <DateFigure date={s.date} big />
        <p className="text-xs text-muted-foreground">
          <span className="font-medium text-foreground">{movementLead(s.left, s.movement)}.</span> {dateWhy(s.date, s.pace)}{" "}
          {s.inFlight === 1 ? "1 is in flight" : `${s.inFlight > 0 ? s.inFlight : "None"} are in flight`}, and{" "}
          {waits === 0 ? "nothing needs you" : `${waits} ${waits === 1 ? "thing needs" : "things need"} you`}.
        </p>
      </div>
      {part !== "stands" && (
        <>
          <div className="flex items-center justify-between gap-2 border-t border-border px-3 py-1.5">
        <h4 className="text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
          {joinedLabel} · {s.joined.length}
        </h4>
        {s.joined.length > 0 && <span className="text-2xs text-muted-foreground max-sm:hidden">Who added each, newest first</span>}
      </div>
          {rows}
        </>
      )}
      {s.apart.length > 0 && (
        <div className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
          <p>
            {s.apart.length} Ops policy {s.apart.length === 1 ? "amendment or ask is" : "amendments and asks are"} under it,{" "}
            {s.apart.filter((r) => r.state !== "done" && r.state !== "won't do").length} still open. They&apos;re left out of every count here.{" "}
            <button
              type="button"
              aria-expanded={apart}
              onClick={() => setApart(!apart)}
              className="inline-flex min-h-11 items-center text-primary underline-offset-2 hover:underline lg:min-h-6"
            >
              {apart ? "Hide them" : "Show them"}
            </button>
          </p>
          {apart && (
            <ul className="-mx-3 mt-1">
              {s.apart.map((row, i) => (
                <NeedLine key={`${row.ref ?? "hidden"}-${i}`} row={row} />
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}


/** One need: its ref and title, or that it is on a product you can't see, its state, and who added it when. */
function NeedLine({ row, side = false }: { row: NeedRow; side?: boolean }) {
  const prefixes = useRefPrefixes();
  const href = row.ref ? (refHref(row.ref, prefixes) ?? `/todos/${encodeURIComponent(row.ref)}`) : null;
  return (
    // In the side column (AFK-3452) it keeps the phone's stacked shape at every width: 340px holds no four columns.
    <li
      className={`grid items-center gap-x-2 py-1 text-sm ${
        side ? "grid-cols-[minmax(0,1fr)_auto] px-1.5" : "px-3 max-lg:grid-cols-[minmax(0,1fr)_auto] lg:grid-cols-[6.5rem_minmax(0,1fr)_5.5rem_minmax(0,14rem)]"
      }`}
    >
      {row.ref && href ? (
        <RefPreview href={href} todoRef={row.ref} className="inline-flex min-h-11 items-center gap-1 font-mono text-xs lg:min-h-6">
          <ChipIcon refId={row.ref} className={INLINE_ICON} />
          <span className="whitespace-nowrap underline decoration-dotted underline-offset-2">{row.ref}</span>
        </RefPreview>
      ) : (
        <span className={`text-xs text-muted-foreground ${side ? "" : "max-lg:hidden"}`} />
      )}
      <span className={`min-w-0 truncate ${side ? "col-span-2 text-xs" : "max-lg:order-first max-lg:col-span-2"} ${row.title ? "" : "text-muted-foreground"}`}>
        {row.title ?? "a todo on another product"}
      </span>
      <span className={`text-2xs whitespace-nowrap ${side ? "order-first col-start-2 row-start-1 text-right" : "lg:text-right"} ${row.state === "on Activity" ? "text-primary" : "text-muted-foreground"}`}>{row.state}</span>
      <span className={`flex min-w-0 items-baseline gap-1 truncate text-xs text-muted-foreground ${side ? "col-span-2" : "max-lg:col-span-2"}`}>
        {row.adder ? (
          "session" in row.adder ? (
            <FiledBy creator="agent" filedBy={row.adder.session} verb="added" />
          ) : (
            <FiledBy creator="human" filedBy={null} filer={row.adder.person} verb="added" />
          )
        ) : (
          "added"
        )}{" "}
        · {sinceWords(row.at)}
      </span>
    </li>
  );
}
