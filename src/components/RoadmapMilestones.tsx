"use client";

import Link from "next/link";
import { Flag, Route } from "lucide-react";
import type { RoadmapMilestone } from "@/lib/domain/role-pages";
import { journeysWords, standsWords } from "@/lib/roadmap-milestone-words";
import { ROLE_LABEL } from "@/lib/domain/jobs";
import { TodosBar } from "./PlanParts";
import RefChip from "./RefChip";

/**
 * The roadmap's list of milestones (AFK-12522, design 90825e2a v11, boards
 * *The product manager page: the roadmap's milestones* and *The Roadmap card,
 * on a phone*): one row a milestone, in the roadmap's order, with Plan's
 * Flag, its ref and title opening it, where it stands, Plan's bar of its
 * todos and its journeys. The Roadmap card shows it, and What to place
 * next's roadmap section too (AFK-12526). Below `lg` where it stands moves
 * under its title, and the title's line is 44pt tall, so the title is a
 * control at its floor however short, and the ref's grown box stays inside
 * that line (AFK-12811).
 */
export default function RoadmapMilestones({ milestones }: { milestones: readonly RoadmapMilestone[] }) {
  return (
    <ol aria-label="Milestones, in the roadmap's order" className="flex flex-col divide-y divide-border rounded-md border border-border">
      {milestones.map((m) => (
        <MilestoneRow key={m.ref} milestone={m} />
      ))}
    </ol>
  );
}

/**
 * The Roadmap card's head (AFK-12522): the list, or the line saying none are
 * filed yet; nothing while the read carries no list, as from a server before it.
 */
export function RoadmapMilestonesOrNone({ milestones }: { milestones: readonly RoadmapMilestone[] | null }) {
  if (!milestones) return null;
  if (milestones.length > 0) return <RoadmapMilestones milestones={milestones} />;
  return (
    <p className="rounded-md border border-dashed border-border px-3 py-2.5 text-sm text-muted-foreground">
      No milestones yet. The {ROLE_LABEL.product_manager.toLowerCase()} files the roadmap&apos;s milestones when you finish a
      kick-off.
    </p>
  );
}

function MilestoneRow({ milestone: m }: { milestone: RoadmapMilestone }) {
  const href = `/todos/${encodeURIComponent(m.ref)}`;
  const reached = m.stands.kind === "reached";
  const tone = reached ? "text-success" : m.stands.kind === "under_way" ? "text-primary" : "text-muted-foreground";
  const journeys = journeysWords(m.journeys);
  return (
    <li data-milestone={m.ref} className="flex gap-3 px-3 py-2.5 text-sm">
      <Flag aria-hidden className={`mt-0.5 size-3.5 shrink-0 ${reached ? "text-success" : "text-muted-foreground"}`} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 flex-col gap-0.5 lg:flex-row lg:items-baseline lg:gap-3">
          <span className="flex min-h-11 min-w-0 items-center gap-2 lg:min-h-0 lg:items-baseline">
            <RefChip refId={m.ref} href={href} icon={false} />
            <Link
              href={href}
              className="flex min-h-11 min-w-11 items-center font-medium hover:underline lg:block lg:min-h-0 lg:min-w-0"
            >
              {m.title}
            </Link>
          </span>
          <span data-stands className={`text-xs lg:ml-auto lg:shrink-0 ${tone}`}>
            {standsWords(m.stands)}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {m.status ? <TodosBar status={m.status} /> : <span>No work in it yet</span>}
          {journeys && (
            <span data-journeys className="inline-flex items-center gap-1.5">
              <Route aria-hidden className="size-3 shrink-0" />
              {journeys}
            </span>
          )}
        </div>
      </div>
    </li>
  );
}
