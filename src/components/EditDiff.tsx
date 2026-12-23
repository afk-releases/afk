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
export function EditDiff({ shown, failure, absent, what = "The edit" }: { shown: { parts: DiffPart[] | null; cut: boolean } | null; failure: string | null; absent?: string | null; what?: string }) {
  return (
    <ScrollRegion label={what} className="max-h-[60vh] overflow-y-auto">
      {shown?.parts ? <Diff parts={shown.parts} /> : absent ? <p className="text-sm text-muted-foreground">{absent}</p> : <Loading failure={failure} name={what} />}
      {shown?.parts && shown.cut && <p className="mt-2 text-xs text-muted-foreground">{what} is longer than afk shows here.</p>}
    </ScrollRegion>
  );
}
