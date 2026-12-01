"use client";

import Link from "next/link";
import { format } from "date-fns/format";
import { isToday } from "date-fns/isToday";
import type { ToolCallState } from "@/lib/domain/declared-tools";
import type { ToolCallView } from "@/lib/domain/delivery-chains";
import { Badge } from "@/components/ui/badge";

/** How each state reads on a call's chip, and its colour. */
const STATE: Record<ToolCallState, [string, string]> = {
  ok: ["Done", "bg-success-soft text-success"],
  failed: ["Failed", "bg-destructive-soft text-destructive"],
  refused: ["Refused", "bg-destructive-soft text-destructive"],
  declined: ["Declined", "bg-muted text-muted-foreground"],
  stored: ["Waiting for you", "bg-info-soft text-info"],
  running: ["Running", "bg-info-soft text-info"],
  interrupted: ["Interrupted", "bg-muted text-muted-foreground"],
};

/** A clock time, with the day where it is not today. */
function clock(iso: string): string {
  const d = new Date(iso);
  return isToday(d) ? format(d, "HH:mm") : format(d, "d MMM, HH:mm");
}

/** A call's state as a chip: `exit 2` where it failed with a code. */
export function ToolCallChip({ call }: { call: Pick<ToolCallView, "state" | "exitCode" | "answered"> }) {
  // A state a later release added reads as itself rather than breaking the list.
  const [word, colour] = call.answered ? ["Answered", "bg-muted text-muted-foreground"] : (STATE[call.state] ?? [call.state, "bg-muted text-muted-foreground"]);
  return (
    <Badge className={`shrink-0 border-0 ${colour}`}>
      {call.state === "failed" && call.exitCode !== null ? `Exit ${call.exitCode}` : word}
    </Badge>
  );
}

/**
 * Declared tools' calls (AFK-991), newest first, every attempt: what ran
 * where, how it came out, with what or why not, and who asked, linked to
 * their session. The ops manager's tab and a product's Settings list them.
 */
export default function ToolCalls({ calls, empty }: { calls: ToolCallView[]; empty: string }) {
  if (calls.length === 0) return <p className="text-sm text-muted-foreground">{empty}</p>;
  return (
    <ul className="flex flex-col">
      {calls.map((c) => (
        <li key={c.id} className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 border-t border-border py-1.5 text-xs first:border-t-0">
          <span className="font-mono tabular-nums text-muted-foreground">{clock(c.startedAt)}</span>
          <span>
            <span className="font-mono">{c.tool}</span> <span className="text-muted-foreground">on {c.step}</span>
          </span>
          <ToolCallChip call={c} />
          <span className="min-w-0 flex-1 truncate text-muted-foreground" title={c.detail}>
            {c.detail}
          </span>
          {c.href ? (
            <Link href={c.href} className="-my-1.5 inline-flex min-h-11 min-w-11 shrink-0 items-center text-primary hover:underline lg:my-0 lg:min-h-0 lg:min-w-0">
              {c.who}
            </Link>
          ) : (
            <span className="shrink-0 text-muted-foreground">{c.who}</span>
          )}
        </li>
      ))}
    </ul>
  );
}
