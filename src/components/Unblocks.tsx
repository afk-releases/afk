import { hiddenLine } from "@/lib/hidden-line";
import RefChip from "./RefChip";

/** One row of an *Unblocks* list: a todo by ref and title, or work on a product the viewer can't see (AFK-1131). */
export interface UnblocksRow {
  id: string;
  ref: string;
  title: string;
  hidden?: boolean;
}

/**
 * The Inbox's *Unblocks* list: the todos an item would let start, each by
 * its ref chip and title. Install now and a delivery's card list who waits on
 * a delivery with it too (AFK-1925).
 */
export function Unblocks({ label, needs, className = "border-t border-border pt-2.5" }: { label: string; needs: UnblocksRow[]; className?: string }) {
  return (
    <div className={className}>
      <h3 className="mb-1 text-2xs uppercase tracking-wide text-muted-foreground">
        {label} · {needs.length}
      </h3>
      <ul>
        {needs.filter((n) => !n.hidden).map((n) => (
          <li key={n.id} className="flex min-w-0 items-center gap-2 py-1 text-sm">
            <RefChip refId={n.ref} />
            <span className="truncate">{n.title}</span>
          </li>
        ))}
        {/* Work on products you can't see, as one count that names none of it (AFK-1131). */}
        {needs.some((n) => n.hidden) && (
          <li className="py-1 text-sm text-muted-foreground">{hiddenLine(needs.filter((n) => n.hidden).length)}</li>
        )}
      </ul>
    </div>
  );
}
