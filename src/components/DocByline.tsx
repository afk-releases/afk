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
 *
 * An artefact (AFK-14482) reads *Artefact* where a document shows its folder,
 * and names no writer, on screen and on paper: it is written for readers
 * outside afk, who know no session.
 */
export default function DocByline({ doc, printed }: { doc: DocWithWriter; printed?: { version: number | null; at: string } }) {
  const { place, writer } = placeAndWriter(doc);
  return (
    <>
      {place}
      {writer && (
        <>
          <FiledBy creator="agent" filedBy={writer} verb="written" />
          {" · "}
        </>
      )}
      {printed
        ? `${printed.version !== null ? `version ${printed.version} · ` : ""}${format(new Date(printed.at), "d MMM yyyy")}`
        : `updated ${momentWords(doc.updatedAt)}`}
    </>
  );
}

/** Where the byline says the document sits, and the writer it names: an artefact sits in Artefact and names none. */
function placeAndWriter(doc: DocWithWriter): { place: string; writer: DocWithWriter["writtenBy"] } {
  if (doc.artefact) return { place: "Artefact · ", writer: null };
  return { place: doc.folder ? `${doc.folder.replaceAll("/", " / ")} · ` : "", writer: doc.writtenBy };
}

/**
 * A document's description in full under its title (AFK-1970), before the
 * byline, wherever the document opens. Nothing where it has none.
 */
export function DocDescription({ doc }: { doc: { description: string } }) {
  if (!doc.description) return null;
  return <p className="mt-1 text-sm text-muted-foreground">{doc.description}</p>;
}
