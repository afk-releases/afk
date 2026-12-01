import { ArrowRightToLine } from "lucide-react";
import type { NeedLeaf } from "@/lib/domain/route-contracts";
import { isAbandoned, sayNeeds } from "@/lib/needs";
import { ChipIcon } from "./RefChip";

/**
 * What a todo needs that is not done, as one mark at a band's end (AFK-170):
 * an arrow into a stop, the first unmet ref, and `+N` for the rest.
 *
 * Worn by both places a todo is a row — the product's ranked list and an
 * Activity card — so the two say it the same way. Peach when the need it names
 * was closed as won't do, the colour that already means a human has to act:
 * that need will never be met on its own, and `unmetNeeds` puts such needs
 * first so the mark names one. Not `↳`, which an exploration card already
 * spends on what it yielded.
 *
 * On a Ready row (AFK-254) it is the only thing the row says, and it is peach
 * exactly while the row is stalled — a need in its closure is not Ready and
 * will not finish by itself — naming such a need first. `stalledOn` is those
 * refs, from the row's Ready reading; absent on any other row. `stalled` says
 * the row is stalled where `stalledOn` names only its own needs (AFK-1773),
 * since what stalls it may be further down its chain.
 *
 * `unmet` is `unmetNeeds`'s answer; nothing renders for an empty list.
 *
 * The need's ref wears the icon for what it names (AFK-1838), after the
 * arrow, at 12px so the mark stays as tall as the line it sits in. It rides
 * the ref's own text, as `.ref-icon-inline` places it, so it sits on the
 * ref's capitals at every pixel ratio (AFK-2534).
 */
export default function NeedsMark({
  unmet: given,
  stalledOn,
  stalled: stalledGiven,
  className = "",
}: {
  unmet: NeedLeaf[];
  stalledOn?: string[];
  stalled?: boolean;
  className?: string;
}) {
  if (given.length === 0) return null;
  const stalled = stalledGiven ?? (stalledOn !== undefined && stalledOn.length > 0);
  // One the reader can see leads, where there is one (AFK-1131).
  const seenFirst = [...given].sort((a, b) => Number(!!a.hidden) - Number(!!b.hidden));
  const unmet = stalled && stalledOn
    ? seenFirst.sort((a, b) => Number(!stalledOn.includes(a.ref)) - Number(!stalledOn.includes(b.ref)))
    : seenFirst;
  const first = unmet[0];
  return (
    <span
      title={`Needs ${sayNeeds(unmet)} done first`}
      className={`flex shrink-0 items-center gap-1 text-2xs ${
        stalled || isAbandoned(first) ? "text-warning" : "text-muted-foreground"
      } ${className}`}
    >
      <ArrowRightToLine aria-label="Needs" className="size-2.5" />
      {first.hidden ? (
        <span>elsewhere</span>
      ) : (
        <span className="whitespace-nowrap font-mono tracking-tight">
          <ChipIcon refId={first.ref} className={REF_ICON} />
          {first.ref}
        </span>
      )}
      {unmet.length > 1 && <span>+{unmet.length - 1}</span>}
    </span>
  );
}

/** The need's icon, in the ref's text. */
const REF_ICON = "ref-icon-inline mr-1 [--ref-icon-size:12px]";
