import { cn } from "@/lib/utils";

/**
 * A refused press's line beside its control (AFK-11245): `pressFailure`'s
 * words as `role="alert"`, wrapping within its column, or nothing while
 * afk has refused nothing. `as="span"` draws it in an inline host, such as a
 * paragraph or a span, where a `<p>` may not sit (AFK-11246).
 */
export default function PressRefusal({ line, className, as: Tag = "p" }: { line: string | null; className?: string; as?: "p" | "span" }) {
  if (!line) return null;
  return (
    <Tag role="alert" className={cn("text-xs break-words text-destructive", className)}>
      {line}
    </Tag>
  );
}
