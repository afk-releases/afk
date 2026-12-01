"use client";

import { History } from "lucide-react";
import type { ScheduleAge } from "@/lib/domain/route-contracts";
import { sinceCompact } from "./ActivityCard";
import { useMinuteTick } from "./windowed";

/**
 * The kept cells' schedule's age (AFK-5094), as Plan's age line says its own
 * reading's: nothing while the reading is fresh, and once past its `oldAt` by
 * the page's own clock, how long it has gone unread, naming no cause a tab
 * waking from sleep would make untrue. `shows` says what on the page is the
 * last reading.
 */
export default function ScheduleAgeLine({ age, shows, className = "" }: { age: ScheduleAge | undefined; shows: string; className?: string }) {
  useMinuteTick();
  if (!age || Date.now() < Date.parse(age.oldAt)) return null;
  return (
    <p data-age className={`flex items-start gap-1.5 text-2xs text-muted-foreground ${className}`}>
      <History aria-hidden className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0">
        Not read for {sinceCompact(age.readAt)}: {shows}, since a fresh one hasn&apos;t come back.
      </span>
    </p>
  );
}
