"use client";

import type { TodoFiledBySession } from "@/lib/domain/todos";
import { CreatorGlyph } from "./CreatorAvatar";
import { UnlinkedRefPill } from "./UnlinkedRefPill";

/**
 * A filing session's mark, below `FiledBy.tsx` and `RefPreview.tsx`, so a
 * ref's hover card wears it without loading the byline, which loads the
 * pill and its preview back (AFK-5217).
 */

/** The ref a filing session is named by: its own, or for a Do or a Chat its todo's. */
export function filerRef(session: TodoFiledBySession): string | null {
  return session.ref ?? session.todoRef ?? null;
}

/**
 * The filer's mark in a byline or a Drawn by: the ref's pill, unlinked since
 * the whole name is the link into the session, or the Claude asterisk where
 * the session has no ref to wear.
 */
export function FilerMark({ session }: { session: TodoFiledBySession }) {
  const ref = filerRef(session);
  if (!ref) return <CreatorGlyph creator="agent" className="size-3 shrink-0 self-center text-primary" />;
  return <UnlinkedRefPill todoRef={ref} />;
}
