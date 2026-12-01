"use client";

import Link from "next/link";
import { cn } from "@/lib/utils";
import RefIcon from "./RefIcon";
import { useRefKind } from "./RefKindsProvider";

/**
 * A todo's durable human ref — AFK-31, TODO-121. Text inside rows whose whole
 * job is to navigate, so nothing clickable there ever fires by accident
 * (AFK-80). Where it stands alone — a pane's key, a page's header — `href`
 * makes it the link to the todo on its own page (AFK-833), which ⌘-click
 * opens in a tab.
 *
 * It leads with the icon for what the ref names (AFK-1836, epic AFK-1834):
 * 14px, 4px before the ref, no pill, since the row already groups them.
 * `icon={false}` where the row already says it ("nothing repeats"): a todo
 * row's own kind glyph, an epic's own pill, an Inbox row whose glyph names
 * the item, and the hover card, which draws its own (AFK-1825).
 */
export default function RefChip({
  refId,
  href,
  icon = true,
  inline = false,
  overRow = false,
  className = "",
}: {
  refId: string;
  /** Where it links, where it stands in no row: `/todos/<ref>`. */
  href?: string;
  icon?: boolean;
  /** It sits in a run of text rather than a flex row: the icon rides the text's baseline. */
  inline?: boolean;
  /**
   * It is drawn over a row's own link, so it can never stand clear of it: its
   * box stays 24px at desk too, growing past its words without moving them
   * (AFK-7755).
   */
  overRow?: boolean;
  className?: string;
}) {
  // In a row the ref sits in a 16px line box, so the row's own leading
  // doesn't move it (AFK-1836); in a run of text it takes the run's.
  const look = cn(
    "shrink-0 font-mono text-2xs tracking-tight text-muted-foreground",
    icon && "whitespace-nowrap",
    icon && !inline && "leading-4",
    className,
  );
  const body = icon ? (
    <>
      <ChipIcon refId={refId} className={inline ? INLINE_ICON : CHIP_ICON} />
      {refId}
    </>
  ) : (
    refId
  );
  if (href) {
    // Standing alone it is a control, 44pt below `lg` (AFK-2089): its box
    // grows into the padding around it and its words keep their line, held
    // in a span of their own so the icon still rides their baseline.
    return (
      <Link
        href={href}
        title={`Open ${refId} on its own`}
        className={cn(
          look,
          "hover:text-foreground hover:underline",
          !inline && "-my-3.5 inline-flex min-h-11 min-w-11 items-center",
          !inline && (overRow ? "lg:-my-1 lg:min-h-6 lg:min-w-6" : "lg:my-0 lg:inline lg:min-h-0 lg:min-w-0"),
        )}
      >
        {inline ? body : <span>{body}</span>}
      </Link>
    );
  }
  return <span className={look}>{body}</span>;
}

/**
 * A ref's icon in a run of text, sized to it: about 1.15em, its centre on the
 * ref's capitals. `.ref-icon-inline` in `globals.css` rounds its drop and its
 * size to whole pixels, so the icon and the text round together (AFK-2534).
 */
export const INLINE_ICON = "ref-icon-inline mr-[0.3em] [--ref-icon-size:1.15em]";

/** A chip's icon: about 14px, 4px before the ref, in the ref's own flow. */
const CHIP_ICON = "ref-icon-inline mr-1 [--ref-icon-size:14px]";

/**
 * The icon before a ref in a row, link or header. Until the page knows what
 * the ref names its slot is kept, empty, so the text doesn't shift when the
 * answer arrives; a ref that names nothing the reader can see drops it.
 *
 * It sits in its ref's own flow, a chip's icon (`CHIP_ICON`) unless a
 * `className` says otherwise (`INLINE_ICON` in a run of text), which holds
 * within 0.25px in Safari and Chromium at every pixel ratio (AFK-2534). So its
 * ref must share its line: a flex item ignores `vertical-align`, and centred
 * in a flex row the icon sits on the box's middle, not the capitals', up to
 * 1.5px off (AFK-2571).
 */
export function ChipIcon({ refId, className = CHIP_ICON }: { refId: string; className?: string }) {
  const kind = useRefKind(refId);
  if (kind === null) return null;
  const box = cn("size-3.5 shrink-0", className);
  if (kind === undefined) return <span aria-hidden className={`ref-icon inline-block ${box}`} />;
  return <RefIcon kind={kind} className={box} />;
}
