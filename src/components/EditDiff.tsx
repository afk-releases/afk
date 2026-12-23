"use client";

import type { DiffPart } from "@/lib/domain/documents";
import { Diff } from "./DocHistory";
import { ScrollRegion } from "./ScrollRegion";
import Loading from "./Loading";

/**
 * A change drawn as History draws a version's, or why it isn't, in a region
 * of its own name: an edit made in Confluence (AFK-14492), the change
 * Replace makes in the Publish dialog and the page a Merge first read
 * (AFK-14937). `failure` is why the read failed, in `failureLine`'s words;
 * `absent`, words of the caller's own where the read landed with nothing to
 * draw, so the region never reads `Loading` for good (AFK-14973).
 */
export function EditDiff({ shown, failure, absent = null, what = "The edit" }: { shown: { parts: DiffPart[] | null; cut: boolean } | null; failure: string | null; absent?: string | null; what?: string }) {
  return (
    <ScrollRegion label={what} className="max-h-[60vh] overflow-y-auto">
      <DiffBody shown={shown} failure={failure} absent={absent} what={what} />
    </ScrollRegion>
  );
}

/** The change itself, said where it is cut; the caller's words where there is none to draw; or the read still under way or failed. */
function DiffBody({ shown, failure, absent, what }: { shown: { parts: DiffPart[] | null; cut: boolean } | null; failure: string | null; absent: string | null; what: string }) {
  if (shown?.parts) {
    return (
      <>
        <Diff parts={shown.parts} />
        {shown.cut && <p className="mt-2 text-xs text-muted-foreground">{what} is longer than afk shows here.</p>}
      </>
    );
  }
  if (absent) return <p className="text-sm text-muted-foreground">{absent}</p>;
  return <Loading failure={failure} name={what} />;
}
