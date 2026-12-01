"use client";

import { useEffect, useRef } from "react";
import { ChevronRight } from "lucide-react";
import type { DocMeta } from "@/lib/domain/documents";
import { useReadOnce, useUrlState } from "@/lib/client-data";
import { Button } from "@/components/ui/button";
import Loading from "./Loading";
import Markdown from "./Markdown";
import { DOC_GONE } from "@/lib/doc-words";
import TabTitle, { TAB_RANK } from "./TabTitle";

/**
 * Documents by title, each expanding in place under its own row, with the open
 * one in `?doc=` so a link can arrive with it already expanded.
 *
 * A todo's attachments and the plans of the sessions that drew an epic
 * (AFK-1318) are the same list under different headings, so it is written
 * once and each caller says what the list is.
 */
export default function AttachedDocs({ docs }: { docs: Pick<DocMeta, "id" | "title">[] }) {
  const [openId, setOpenId] = useUrlState("doc", null);

  return (
    <div className="flex flex-col gap-1">
      {docs.map((d) => (
        <div key={d.id}>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setOpenId(openId === d.id ? null : d.id)}
            className="h-auto min-h-11 w-full justify-start gap-1.5 px-2 py-1.5 text-left text-sm font-normal lg:min-h-0"
          >
            <ChevronRight
              className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${
                openId === d.id ? "rotate-90" : ""
              }`}
            />
            <span className="min-w-0 flex-1 truncate">{d.title}</span>
          </Button>
          {openId === d.id && (
            <>
              {/* An open attachment names the tab over its todo (AFK-867). */}
              <TabTitle selected={d.title} rank={TAB_RANK.doc} />
              <AttachedDoc docId={d.id} />
            </>
          )}
        </div>
      ))}
    </div>
  );
}

/**
 * One document's body, fetched when it is expanded and rendered in place.
 *
 * It brings itself into view once the fetch settles, which is the only moment
 * it can: the list sits under the todo body, and a long body leaves a reader
 * who arrived on `?doc=` looking at prose rather than at the document they
 * clicked for. Scrolling on expand instead would aim at the height of
 * "Loading…" and miss. `nearest` is what keeps this from being a nuisance
 * when you expanded it by clicking — the row is already under your cursor, so
 * the minimal scroll is no scroll at all.
 */
function AttachedDoc({ docId }: { docId: string }) {
  // A document that is gone, or one the fence refuses (a 403 as a 404),
  // reads as Docs words it (AFK-7208); any other failure says why, in
  // failureLine's words, and reads again, one try at a time and backing off
  // to the minute (AFK-8509, AFK-9351).
  const read = useReadOnce<{ doc: { content: string } }>(`/api/docs/doc?id=${encodeURIComponent(docId)}`, {
    none: (status) => status === 404 || status === 403,
  });
  const content = read.data?.doc.content ?? null;
  const settled = content !== null || read.missing || read.failure !== null;
  const article = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!settled) return;
    article.current?.scrollIntoView({ block: "nearest" });
  }, [settled]);

  return (
    <div ref={article} className="mb-1 rounded-lg border border-border bg-secondary px-3 py-2">
      {content !== null ? (
        <Markdown>{content}</Markdown>
      ) : read.missing ? (
        <p className="text-sm text-muted-foreground">{DOC_GONE}</p>
      ) : (
        <Loading failure={read.failure} name="This document" />
      )}
    </div>
  );
}
