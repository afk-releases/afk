"use client";

import type { ReactNode } from "react";
import { refHref } from "@/lib/refs";
import RefIcon from "./RefIcon";
import { useRefKind } from "./RefKindsProvider";
import { useRefPrefixes } from "./RefPrefixProvider";

/**
 * A ref's pill with no link and so no preview, below `RefText.tsx`'s linked
 * `RefPill` and the preview it opens, so the preview wears a pill without
 * loading itself back (AFK-5217). One with a prefix nobody has chosen stays
 * plain, as the linked pill does.
 */
export function UnlinkedRefPill({ todoRef, children }: { todoRef: string; children?: ReactNode }) {
  const prefixes = useRefPrefixes();
  const target = refHref(todoRef, prefixes);
  const label = children ?? todoRef;
  if (!target) return <span className="font-mono text-[0.9em]">{label}</span>;
  return (
    <span className="ref-pill">
      <RefPillIcon todoRef={todoRef} />
      <span>{label}</span>
    </span>
  );
}

/**
 * The pill's icon. Until the page knows what the ref names its slot is kept,
 * empty, so the text doesn't move when the answer arrives; once known, a ref
 * that names nothing, or nothing the reader can see, drops it.
 */
export function RefPillIcon({ todoRef }: { todoRef: string }) {
  const kind = useRefKind(todoRef);
  if (kind === undefined) return <span aria-hidden className="ref-icon" />;
  if (kind === null) return null;
  return <RefIcon kind={kind} />;
}
