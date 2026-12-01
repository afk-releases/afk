import type { LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * Which half of a list, with how much is in it — the todo board's Open and
 * Closed, the explorations column's Open and Ended. One control, so the two
 * columns cannot drift into two ways of saying the same thing.
 *
 * Tight on purpose: px-1.5 and a 2px count gap rather than the button's own
 * px-2 and 4px, because the todo board's strip carries four of these and the
 * filter in a 276px column (AFK-402). Below `lg` it is at least 44pt wide
 * as well as tall, since a glyph and a count alone leave it 40 (AFK-2089).
 */
export default function FilterChip({
  label,
  icon: Icon,
  n,
  on,
  onClick,
}: {
  label: string;
  /**
   * Drawn in place of the word, which stays as the chip's name and tooltip —
   * for a section whose glyph the rows already teach (Icebox's snowflake,
   * Scheduled's calendar), where the word would not fit the strip.
   */
  icon?: LucideIcon;
  /** Left out, not zero, before the list's first answer (AFK-8506). */
  n: number | null;
  on: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      size="xs"
      variant={on ? "secondary" : "ghost"}
      onClick={onClick}
      aria-label={Icon ? (n === null ? label : `${label} ${n}`) : undefined}
      title={Icon ? label : undefined}
      className={`min-w-11 gap-0.5 rounded-4xl px-1.5 lg:min-w-0 ${on ? "bg-primary-soft text-primary" : "text-muted-foreground"}`}
    >
      {Icon ? <Icon aria-hidden className="size-3.5 lg:size-3" /> : label}
      {n !== null && <span>{n}</span>}
    </Button>
  );
}
