import { Siren } from "lucide-react";
import { Badge } from "@/components/ui/badge";

/**
 * An incident's one mark (AFK-1181, AFK-4028): destructive-badge, the Siren,
 * "incident". The todo's pane, its Activity card, its Up next card and its
 * hover card all wear this, and nothing else marks an incident (the UX
 * manager's terms, AFK-3992). Drawn only while the todo is open and marked:
 * a closed todo keeps its line as the record, and wears no badge for it.
 * The line itself is the hover title.
 */
export default function IncidentBadge({
  todo,
  className = "",
}: {
  todo: { incident?: string | null; state?: "open" | "closed" };
  className?: string;
}) {
  if (!todo.incident || todo.state === "closed") return null;
  return (
    <Badge className={`min-w-0 shrink bg-destructive-badge text-destructive ${className}`} title={todo.incident}>
      <Siren aria-hidden className="shrink-0" />
      <span className="truncate">incident</span>
    </Badge>
  );
}
