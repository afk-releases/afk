import type { EpicProgress } from "@/lib/domain/todos";

/** The whole epic as one bar: done green, in flight mauve, open grey — the legend's colours. Explorations' Details and the epic's page (AFK-3453) draw it. */
export default function EpicBar({ progress }: { progress: EpicProgress }) {
  const open = Math.max(0, progress.open - progress.inFlight);
  return (
    <span
      role="img"
      aria-label={`${progress.done} done, ${progress.inFlight} in flight, ${open} open`}
      className="flex h-1.5 overflow-hidden rounded-full bg-muted"
    >
      {progress.done > 0 && <i className="block bg-success" style={{ flex: progress.done }} />}
      {progress.inFlight > 0 && <i className="block bg-primary" style={{ flex: progress.inFlight }} />}
      {open > 0 && <i className="block bg-muted-foreground/30" style={{ flex: open }} />}
    </span>
  );
}
