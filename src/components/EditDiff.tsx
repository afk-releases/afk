"use client";

import type { DiffPart } from "@/lib/domain/documents";
import { Diff } from "./DocHistory";
import { ScrollRegion } from "./ScrollRegion";
import Loading from "./Loading";

/**
 * A change drawn as History draws a version's, or why it isn't, in a region
 * of its own name: an edit made in Confluence (AFK-14492), and the change
 * Replace makes in the Publish dialog (AFK-14937).
 */
export function EditDiff({ shown, failed, what = "The edit" }: { shown: { parts: DiffPart[] | null; cut: boolean } | null; failed: boolean; what?: string }) {
  return (
    <ScrollRegion label={what} className="max-h-[60vh] overflow-y-auto">
      <DiffBody parts={shown?.parts ?? null} failed={failed} what={what} />
      {shown?.cut && <p className="mt-2 text-xs text-muted-foreground">{what} is longer than afk shows here.</p>}
    </ScrollRegion>
  );
}

/** The change itself, or why it couldn't be read, or that it is still being read. */
function DiffBody({ parts, failed, what }: { parts: DiffPart[] | null; failed: boolean; what: string }) {
  if (parts) return <Diff parts={parts} />;
  if (!failed) return <Loading />;
  return (
    <p role="status" className="text-sm text-muted-foreground">
      {what} couldn&rsquo;t be read.
    </p>
  );
}
