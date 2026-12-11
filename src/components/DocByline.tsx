"use client";

import type { DocWithWriter } from "@/lib/domain/documents";
import FiledBy from "./FiledBy";
import { format } from "date-fns/format";
import { momentWords } from "@/lib/moment-words";

/**
 * The line under a document's title on its page: where it is filed, who wrote
 * it, and when it last changed — `architecture · written by ✳ AFK-218 … ·
 * updated …`. The writer is the session the store recorded (AFK-233), and the
 * clause is absent where there is none — a human's document, or one from
 * before the platform recorded who — so the line reads as it always did.
 *
 * `printed` is the byline on paper (AFK-13840): the version printed and the
 * day it was written, in place of a relative time that means nothing there.
 * Its version is null before the document's first write since versions.
 */
export default function DocByline({ doc, printed }: { doc: DocWithWriter; printed?: { version: number | null; at: string } }) {
  return (
    <>
      {doc.folder && `${doc.folder.replaceAll("/", " / ")} · `}
      {doc.writtenBy && (
        <>
          <FiledBy creator="agent" filedBy={doc.writtenBy} verb="written" />
          {" · "}
        </>
      )}
      {printed
        ? `${printed.version !== null ? `version ${printed.version} · ` : ""}${format(new Date(printed.at), "d MMM yyyy")}`
        : `updated ${momentWords(doc.updatedAt)}`}
    </>
  );
}

/**
 * A document's description in full under its title (AFK-1970), before the
 * byline, wherever the document opens. Nothing where it has none.
 */
export function DocDescription({ doc }: { doc: { description: string } }) {
  if (!doc.description) return null;
  return <p className="mt-1 text-sm text-muted-foreground">{doc.description}</p>;
}
