import { format } from "date-fns/format";
import { isToday } from "date-fns/isToday";
import { RefPill } from "./RefText";
import type { JourneyReplayFailed, JourneyStanding as Standing } from "@/lib/domain/journeys";

/* ---------------------------------------------------------------------------
 * Where a journey stands, in the words the Journeys pages share (AFK-1856,
 * drawn in AFK-1826's design 47b3a725, boards 1, 2 and 7): a badge where the
 * state asks something of its test, plain words where it is settled, and a
 * muted note after either.
 * ------------------------------------------------------------------------- */

/** A day as the rows read it: "today", else "21 Oct". */
export function journeyDay(at: string): string {
  const d = new Date(at);
  return isToday(d) ? "today" : format(d, "d MMM");
}

/** When a recording waiting for you was made: "14:20" today, else "21 Oct". */
function recordedAt(at: string): string {
  const d = new Date(at);
  return isToday(d) ? format(d, "HH:mm") : format(d, "d MMM");
}

/** Where a replay failed, as a row's badge says it: "Failed on stg at step 7". */
export function replayFailedWords(f: JourneyReplayFailed): string {
  return `Failed on ${f.place}${f.step !== null ? ` at step ${f.step}` : ""}`;
}

/** The filter's words for each standing, in the order the menu lists them. */
export const STANDING_FILTER: Record<Standing["kind"], string> = {
  waiting: "Waiting for you",
  accepted: "Accepted",
  changed: "Changed",
  complete: "Complete, not accepted yet",
  being_built: "Being built",
  retired: "Retired",
};

/**
 * Where it stands, how many todos naming it are in flight, and whether its
 * test passed on main only on a retry, with the open todo that fixes it
 * (AFK-3504). The fix's ref is the prose pill in that sentence, one run of
 * text (AFK-3575), raised above a row's link so it opens the todo rather than
 * the journey, and what follows the standing wraps to a second line where a
 * phone's row is too narrow for it. Where its newest
 * replay against a build being delivered failed (AFK-1867), that is what it
 * says first, in place of its standing, until a replay passes.
 */
export default function JourneyStanding({
  standing,
  inFlight,
  retried = false,
  fix = null,
  replayFailed = null,
}: {
  standing: Standing;
  inFlight: number;
  retried?: boolean;
  fix?: string | null;
  replayFailed?: JourneyReplayFailed | null;
}) {
  const flight =
    standing.kind !== "being_built" && standing.kind !== "retired" && (inFlight > 0 || retried) ? (
      <>
        {inFlight > 0 && (
          <span className="text-muted-foreground">
            · {inFlight} {standing.kind === "changed" ? "more " : ""}in flight
          </span>
        )}
        {retried && (
          <span className="whitespace-normal text-muted-foreground">
            · passed on a retry
            {fix && (
              <>
                , <span className="relative z-10"><RefPill todoRef={fix} /></span> fixes it
              </>
            )}
          </span>
        )}
      </>
    ) : null;
  if (replayFailed && standing.kind !== "being_built" && standing.kind !== "retired") {
    return (
      <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 whitespace-nowrap">
        <span className="rounded bg-destructive-badge px-1.5 py-px text-2xs text-destructive">{replayFailedWords(replayFailed)}</span>
        {flight}
      </span>
    );
  }
  switch (standing.kind) {
    case "waiting":
      return (
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 whitespace-nowrap">
          <span className="rounded bg-warning-badge px-1.5 py-px text-2xs text-warning">Waiting for you</span>
          <span className="text-muted-foreground">recorded {recordedAt(standing.at)}</span>
          {flight}
        </span>
      );
    case "being_built":
      return (
        <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
          <span className="rounded border border-border px-1.5 py-px text-2xs">Being built</span>
          <span className="truncate text-muted-foreground">test switched off</span>
        </span>
      );
    case "complete":
      return (
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 whitespace-nowrap">
          <span>Complete</span>
          <span className="truncate text-muted-foreground">not accepted yet</span>
          {flight}
        </span>
      );
    case "accepted":
      return (
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 whitespace-nowrap">
          <span>Accepted {journeyDay(standing.at)}</span>
          {flight}
        </span>
      );
    case "changed":
      return (
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 whitespace-nowrap">
          <span>Changed</span>
          {flight}
        </span>
      );
    case "retired":
      return <span className="whitespace-nowrap text-muted-foreground">Retired {journeyDay(standing.at)}</span>;
  }
}
