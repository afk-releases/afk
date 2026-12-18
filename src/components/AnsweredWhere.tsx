"use client";

import Link from "next/link";
import type { AnswerSource, RequestAnswer } from "@/lib/domain/requests";
import { answeredLine, sourceWords } from "@/lib/requests/words";
import RefText from "./RefText";

/**
 * An answer's source line, with where a tidy found it linked where the
 * reader opens it (AFK-14298): "Answered in the document Refund policy",
 * the title a link; "Answered in ACME-9", the ref a link; any other answer
 * as `answeredLine` words it.
 */
export default function AnsweredWhere({ a }: { a: RequestAnswer }) {
  const s = a.how === "elsewhere" ? a.source : null;
  if (s?.kind === "doc") return <InDocument a={a} s={s} />;
  if (s?.kind === "todo") return <InRequest a={a} s={s} />;
  return <>{answeredLine(a)}</>;
}

const wordOf = (a: RequestAnswer): string => (a.fullness === "part" ? "Answered in part" : "Answered");

/** "Answered in the document Refund policy", the title a link where the reader opens it. */
function InDocument({ a, s }: { a: RequestAnswer; s: Extract<AnswerSource, { kind: "doc" }> }) {
  if (s.docId === null || s.title === null) return <>{answeredLine(a)}</>;
  return (
    <>
      {wordOf(a)} in the document{" "}
      <Link href={`/docs/${encodeURIComponent(s.docId)}`} className="underline decoration-dotted underline-offset-2 hover:decoration-solid">
        {s.title}
      </Link>
    </>
  );
}

/** "Answered in ACME-9", the ref a link where the reader opens it. */
function InRequest({ a, s }: { a: RequestAnswer; s: Extract<AnswerSource, { kind: "todo" }> }) {
  if (s.ref === null) return <>{answeredLine(a)}</>;
  return (
    <>
      {wordOf(a)} in <RefText text={sourceWords(s)} />
    </>
  );
}
