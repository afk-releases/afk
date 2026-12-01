"use client";

import Link from "next/link";
import { useReadOnce } from "@/lib/client-data";
import { relativeTime } from "./relative-time";
import type { DesignCard } from "@/lib/design-ref";
import { DesignStill, versionLine } from "./DesignCard";

/**
 * The designs a todo, a session, a product or a client owns, listed beside
 * its documents (AFK-846, AFK-927): each row its first board's still,
 * its title and its version, opening the design page. Read once when the pane opens; a design lands by
 * a session's publish, never by this pane. A failed read says why, in
 * `failureLine`'s words, rather than reading as no designs, and reads again
 * one try at a time, backing off to the minute (`useReadOnce`, AFK-8509,
 * AFK-9351).
 */
export function useOwnedDesigns(
  owner: { todo: string } | { session: string } | { product: string } | { client: string },
): { designs: DesignCard[]; failure: string | null } {
  const [key, value] = Object.entries(owner)[0];
  const { data, failure } = useReadOnce<{ designs?: DesignCard[] }>(`/api/designs?${key}=${encodeURIComponent(value)}`);
  return { designs: Array.isArray(data?.designs) ? data.designs : EMPTY, failure };
}

const EMPTY: DesignCard[] = [];

/**
 * One design as a row. `kept` is for an exploration's own pane (AFK-1318):
 * a design it still holds reads *draft* or *plan* · on this exploration, in
 * the colours its documents' rows use.
 */
export function DesignRow({ card, kept }: { card: DesignCard; kept?: "draft" | "plan" }) {
  return (
    <Link
      href={card.href}
      className="flex items-center gap-3 rounded-lg border border-border bg-secondary p-2 hover:border-primary"
    >
      {/* The box sizes the still: `.design-still` fills whatever holds it. */}
      <span className="block max-h-20 w-24 shrink-0 overflow-hidden rounded-sm">
        <DesignStill card={card} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-sm" title={card.title}>
          {card.title}
        </span>
        <span className="text-2xs text-muted-foreground">
          {kept && (
            <>
              <span className={`font-medium ${kept === "draft" ? "text-warning" : ""}`}>{kept}</span> · on this
              exploration ·{" "}
            </>
          )}
          {versionLine(card)} · {relativeTime(card.updatedAt)}
        </span>
      </span>
    </Link>
  );
}

export default function AttachedDesigns({ designs }: { designs: DesignCard[] }) {
  return (
    <div className="flex flex-col gap-1.5">
      {designs.map((d) => (
        <DesignRow key={d.id} card={d} />
      ))}
    </div>
  );
}
