"use client";

import { Check, Circle, Clock, Hand } from "lucide-react";
import type { ReleaseGateMark } from "@/lib/domain/releases";

/**
 * A gate's mark on Releases (AFK-2012), one table for the grid, an opened
 * move and Releases across products: met (green), under way (blue), not yet
 * (a ring), or waiting on a person (peach).
 */
const MARK: Record<ReleaseGateMark, { Icon: typeof Check; tone: string }> = {
  met: { Icon: Check, tone: "text-success" },
  "under-way": { Icon: Clock, tone: "text-info" },
  "not-yet": { Icon: Circle, tone: "text-muted-foreground" },
  you: { Icon: Hand, tone: "text-warning" },
};

/** A mark as a screen reader names it on an opened move (AFK-4660). */
const MARK_WORDS: Record<ReleaseGateMark, string> = { met: "Met", "under-way": "Under way", "not-yet": "Not yet", you: "Needs you" };

/** A mark's name, for its icon's label. */
export const gateMarkWords = (mark: ReleaseGateMark) => MARK_WORDS[mark];

/** The colour a mark's words and icon wear. */
export const gateTone = (mark: ReleaseGateMark) => MARK[mark].tone;

/** A mark's icon. Named for a screen reader where `label` says so, else hidden beside its words. */
export default function GateMark({ mark, className, label }: { mark: ReleaseGateMark; className: string; label?: string }) {
  const { Icon } = MARK[mark];
  return label ? <Icon className={className} aria-label={label} /> : <Icon className={className} aria-hidden="true" />;
}
