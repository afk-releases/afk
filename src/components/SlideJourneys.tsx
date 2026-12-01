"use client";

import { useId } from "react";
import { Route } from "lucide-react";
import { rolesWith } from "@/lib/domain/journeys";
import { slideJourneyMark, type SlideJourney } from "@/lib/domain/demo-deck";
import RefChip from "./RefChip";

/**
 * The journeys a milestone brings (AFK-12525, drawn once in the design
 * *The roadmap's milestones, on Plan and with their journeys*): under a
 * roadmap slide's points, the head *Journeys it brings* with the count, and
 * each journey's title, its ref as a linked chip where it has one, *New* or
 * *Changed* where it is either, then who does it and why. A milestone that
 * brings none says so, and where any it gains later comes from. What to
 * place next draws it under each milestone it adds or changes (AFK-12526),
 * a level down, as `heading` says.
 */
export default function SlideJourneys({ journeys, heading: Heading = "h3" }: { journeys: readonly SlideJourney[]; heading?: "h3" | "h4" }) {
  const head = useId();
  return (
    <section aria-labelledby={head} className="flex flex-col gap-1.5">
      <div className="flex items-baseline gap-2">
        <Heading id={head} className="text-2xs uppercase tracking-wide text-muted-foreground">
          Journeys it brings
        </Heading>
        {journeys.length > 0 && <span className="font-mono text-2xs text-muted-foreground">{journeys.length}</span>}
      </div>
      {journeys.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No journey comes with this milestone. Any it gains later come to you on What to place next, or at a
          kick-off you hold.
        </p>
      ) : (
        <ul className="flex flex-col rounded-md border border-border bg-card">
          {journeys.map((j, i) => (
            <JourneyLine key={j.ref ?? `new-${i}`} journey={j} />
          ))}
        </ul>
      )}
    </section>
  );
}

function JourneyLine({ journey: j }: { journey: SlideJourney }) {
  const mark = slideJourneyMark(j);
  const others = rolesWith(j.roles);
  return (
    <li className="grid grid-cols-[14px_1fr] gap-x-3 gap-y-0.5 border-b border-border px-3 py-2 last:border-b-0 sm:grid-cols-[14px_1fr_auto]">
      <Route aria-hidden className="mt-0.5 size-3.5 text-muted-foreground" />
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
        {j.title}
        {j.ref && <RefChip refId={j.ref} href={`/todos/${encodeURIComponent(j.ref)}`} icon={false} />}
      </span>
      {mark && (
        <span
          className={`col-start-2 w-fit rounded px-1.5 text-[11px] sm:col-start-3 sm:row-start-1 ${
            mark === "new" ? "bg-info-soft text-info" : "bg-warning-soft text-warning"
          }`}
        >
          {mark === "new" ? "New" : "Changed"}
        </span>
      )}
      <span className="col-start-2 text-xs text-muted-foreground">
        Who: <span className="text-foreground">{[j.roles[0], others].filter(Boolean).join(" ")}</span>. {j.why}
      </span>
    </li>
  );
}
