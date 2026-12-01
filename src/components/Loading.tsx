"use client";

import { useDelayed } from "@/lib/client-data";
import { cn } from "@/lib/utils";

/**
 * What a region says before its first load: the muted "Loading…" line, and
 * only once the wait has lasted long enough to be worth saying (see
 * `useDelayed`). Until then it draws nothing — never the region's empty
 * state, which would be a claim about data that has not arrived.
 *
 * Handed the hook's `failure`, a first read that failed says so at once in
 * `ReadFailed`'s line, in place of a "Loading…" that would no longer be true
 * (AFK-4652).
 *
 * afk has no skeleton vocabulary; this is the one word it uses instead.
 */
export default function Loading({
  className,
  inline = false,
  failure = null,
  name,
  then,
}: {
  className?: string;
  /** A span rather than a paragraph, for inside a button or a line of text. */
  inline?: boolean;
  /** Why the first read failed, in `failureLine`'s words, as `useDetail` reports it. */
  failure?: string | null;
  /** The region's name, where it has one: "Plan" reads "Plan couldn't be read.". */
  name?: string;
  /** One sentence of the region's own on what it does next. */
  then?: string;
}) {
  const shown = useDelayed(failure === null);
  if (failure !== null) return <ReadFailed className={className} inline={inline} failure={failure} name={name} then={then} />;
  if (!shown) return null;
  const Tag = inline ? "span" : "p";
  return <Tag className={cn("text-sm text-muted-foreground", className)}>Loading…</Tag>;
}

/**
 * A region whose first read failed: "<name or This> couldn't be read." and
 * `failureLine`'s words, muted and `role="status"`, as the UX standard's
 * *A failure reads in afk's words, never the browser's* has it (AFK-4652).
 * For a region that waits with words of its own rather than `Loading`; inline,
 * it takes the size of the line it sits in.
 */
export function ReadFailed({
  className,
  inline = false,
  failure,
  name,
  then,
}: {
  className?: string;
  inline?: boolean;
  failure: string;
  name?: string;
  then?: string;
}) {
  // Inline, it takes the size of the line it sits in.
  const Tag = inline ? "span" : "p";
  return (
    <Tag role="status" className={cn(!inline && "text-sm", "text-muted-foreground", className)}>
      {readFailedLine(failure, name)}
      {then ? ` ${then}` : ""}
    </Tag>
  );
}

/** The line itself, for a place that draws words rather than an element. */
export function readFailedLine(failure: string, name?: string): string {
  return `${name ?? "This"} couldn't be read. ${failure}`;
}
