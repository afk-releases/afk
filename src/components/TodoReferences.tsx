"use client";

import { type ReferenceGap, type ReferenceRow, type TodoReferences as Payload } from "@/lib/domain/references";
import { useDetail } from "@/lib/client-data";
import { Section } from "./ReferenceRow";
import { hiddenRow } from "@/lib/hidden-line";
import Loading, { ReadFailed } from "./Loading";

/**
 * What points at this todo, in two sections below its attachments.
 *
 * The foot of the todo pane is everything related to this todo, and it reads
 * down from what is in your way to what is only a record: Needs and Needed by
 * first (`TodoNeeds.tsx`), then the attachments, then these two. Kind is not
 * the cut between them — who speaks is. **Mentioned in** is todos and
 * documents: somebody wrote prose naming this todo. **Work** is sessions,
 * commits and pull requests: something happened because of this todo, read as
 * a trail — newest first, kinds interleaved, so a pull request sits where it
 * merged, between the commits it carried.
 *
 * The consequence of that cut is that every slow and every missing case
 * belongs to Work alone. Only Work waits on a scan, and only Work can come
 * back half-answered — **and that is an invariant to keep, not merely a
 * description**. The sections above these two are store-backed and render
 * with the board; nothing that holds up your work may be moved behind the
 * repo scan.
 *
 * A component of its own rather than a sixth job for TodoBoard.tsx, which is
 * 900 lines already and was the last architecture review's example of exactly
 * this. The row and the section frame are `ReferenceRow.tsx`, shared with the
 * needs sections above (AFK-189) — a module that fetches should not also own
 * the shape its props-driven peers draw in.
 */
export default function TodoReferences({ todoRef, only }: { todoRef: string; only?: "mentions" | "work" }) {
  const { refs, failure } = useReferencesRead(todoRef);
  if (!refs) {
    // A section's own page, a phone's (AFK-8506), reads Loading… until the
    // read answers and the shared line once it fails, never the page's
    // *Nothing here yet.*: the wrapper keeps the page's body from reading
    // empty through Loading's first hush. The foot draws nothing while the
    // read is out, since it is drawn only where something points here, and
    // the shared line once it fails, with no heading of its own (AFK-9161).
    if (!only) return failure === null ? null : <ReadFailed className="mt-4" failure={failure} name={REFERENCES_NAME} />;
    return (
      <div className="mt-4">
        <Loading failure={failure} name={only === "mentions" ? "Mentioned in" : "Work"} />
      </div>
    );
  }
  const { mentions, work, scan, gaps } = refs;
  // Nothing to say, nothing on its way, and nothing that could not be looked
  // at: no heading, no rule, no empty phrase. A fresh todo — the common case
  // — ends at its body as it always has.
  if (
    mentions.length === 0 &&
    work.length === 0 &&
    gaps.length === 0 &&
    scan === "settled"
  ) {
    return null;
  }

  return (
    <>
      {only !== "work" && <Section label="Mentioned in" rows={mentions} />}
      {only !== "mentions" && <Section label="Work" rows={work} scanning={scan === "running"} gaps={gaps} />}
    </>
  );
}

/** What the shared line calls both sections where their read fails (AFK-9161). */
export const REFERENCES_NAME = "Mentioned in and Work";

/**
 * Its two sections' rows, read once for the foot and for a phone's summary,
 * whose Mentioned in and Work rows count them (AFK-3454). Null until read,
 * with why a first read failed (AFK-9161).
 */
export function useTodoReferences(todoRef: string): { refs: References | null; failure: string | null } {
  return useReferencesRead(todoRef);
}

type References = { mentions: ReferenceRow[]; work: ReferenceRow[]; scan: Payload["scan"]; gaps: ReferenceGap[] };

/** The rows, null until read, with why a first read failed (AFK-8506). */
function useReferencesRead(todoRef: string): { refs: References | null; failure: string | null } {
  const { data, failure } = useDetail<Payload>(
    // `landings=1` asks for the todo's landings too, which the release before's rows can't draw (AFK-4952).
    `/api/todos/${encodeURIComponent(todoRef)}/references?landings=1`,
  );
  if (!data) return { refs: null, failure };
  // Defaulted rather than trusted: this hangs off the foot of the todo pane,
  // and a response that arrives in an unexpected shape must cost its own two
  // sections, never the whole card above them.
  const { scan = "settled", gaps = [], hidden } = data;
  // What names it on a product you can't see is one count in place (AFK-1131).
  const mentions = [...(data.mentions ?? []), ...(hidden?.mentions ? [hiddenRow("mentions", hidden.mentions)] : [])];
  const work = [...(data.work ?? []), ...(hidden?.work ? [hiddenRow("work", hidden.work)] : [])];
  return { refs: { mentions, work, scan, gaps }, failure: null };
}

/** A section's rows counted as its heading counts them: a count of hidden ones is that many. */
export function rowsCounted(rows: ReferenceRow[]): number {
  return rows.reduce((n, r) => n + (r.hidden ?? 1), 0);
}
