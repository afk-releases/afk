"use client";

import Link from "next/link";
import { useMemo } from "react";
import { Filter } from "lucide-react";
import PageHeader from "./PageHeader";
import Loading from "./Loading";
import MissingOrLoading from "./MissingOrLoading";
import RefChip from "./RefChip";
import SearchBox from "./SearchBox";
import JourneyStanding, { STANDING_FILTER, journeyDay } from "./JourneyStanding";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { useDetail, useUrlState } from "@/lib/client-data";
import { rolesWith, type JourneyRow, type JourneysPayload, type JourneyStanding as Standing } from "@/lib/domain/journeys";
import { cn } from "@/lib/utils";

/* ---------------------------------------------------------------------------
 * A product's Journeys (AFK-1856, P21 of AFK-1826's plan), drawn as board 1
 * of design 47b3a725, the Journeys list by role.
 *
 * - **The strip of roles** filters to the journeys that include a role
 *   (`?role=`), All first, then each role by how many journeys name it.
 * - **The list is grouped by the role each journey starts with**, its other
 *   roles under its title ("with Manager and Server"), a retired journey last
 *   in its group.
 * - **Each row says where it stands** (`JourneyStanding`), or where its
 *   newest replay failed (AFK-1867), what it runs on
 *   and the newest todo naming it: the working wash while one is in flight.
 *   Its title is a real link to its page, so ⌘-click opens a tab of its own.
 * - **On a phone** the list is full width, each row 44pt, its title over
 *   where it stands; what it runs on and its last change are the page's.
 * - **At a desk** (AFK-14586) the filter row wraps, the state picker and the
 *   search one box that wraps whole, and the list draws its grid only where
 *   its column keeps every track's floor (`JOURNEYS_FLOOR`), read by a
 *   container query inside the scroller; narrower, it draws the phone's
 *   rows, centred at `max-w-3xl`.
 * ------------------------------------------------------------------------- */

/**
 * The narrowest column the desk grid fits (AFK-14586): each track's floor,
 * the title's 10rem (*A row's title yields last*) and the 190, 250 and 150px
 * of what it runs on, where it stands and its last change, then the three
 * 16px gaps (`gap-x-4`) and the row's 32px padding (`px-4`). The container
 * queries below spell it `830px`, which a test holds to this and the grid.
 */
export const JOURNEYS_FLOOR = 160 + 190 + 250 + 150 + 3 * 16 + 2 * 16;

const ALL_STATES = "all";
const STANDING_KINDS = Object.keys(STANDING_FILTER) as Standing["kind"][];

export default function JourneysView({ productId }: { productId: string }) {
  const { data, missing, failure } = useDetail<JourneysPayload>(`/api/products/${encodeURIComponent(productId)}/journeys`);
  const [role, setRole] = useUrlState("role", null);
  const [picked, setState] = useUrlState("state", null);
  const state = picked && (STANDING_KINDS as string[]).includes(picked) ? picked : ALL_STATES;
  const [query, setQ] = useUrlState("q", null);
  const q = query ?? "";

  const journeys = useMemo(() => data?.journeys ?? [], [data]);
  const roles = useMemo(() => {
    const counts = new Map<string, number>();
    for (const j of journeys) for (const r of j.roles) counts.set(r, (counts.get(r) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [journeys]);
  const shown = journeys.filter(
    (j) =>
      (!role || j.roles.includes(role)) &&
      (state === ALL_STATES || j.standing.kind === state) &&
      (!q.trim() || `${j.ref} ${j.title}`.toLowerCase().includes(q.trim().toLowerCase())),
  );
  const groups = byFirstRole(shown);

  if (!data) return <MissingOrLoading missing={missing} failure={failure} noun="product" title="Journeys" />;
  const building = journeys.filter((j) => j.standing.kind === "being_built").length;
  const waiting = journeys.filter((j) => j.standing.kind === "waiting").length;
  const failed = journeys.flatMap((j) => (j.replayFailed ? [j.replayFailed.place] : []));
  const meta = [
    data.productName,
    `${journeys.length} ${journeys.length === 1 ? "journey" : "journeys"}`,
    building ? `${building} being built` : null,
    waiting ? `${waiting} waiting for you` : null,
    failed.length ? `${failed.length} failed ${new Set(failed).size === 1 ? `on ${failed[0]}` : "on a replay"}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const base = `/p/${encodeURIComponent(data.productSlug)}/journeys`;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader title="Journeys" meta={<span className="truncate text-xs text-muted-foreground">{meta}</span>} />
      {journeys.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <p className="max-w-md text-center text-sm text-muted-foreground">
            {data.productName} has no journeys yet. The session that files the work building one adds it, and it shows
            here once it does.
          </p>
        </div>
      ) : (
        <>
          {/* At a desk the row wraps (AFK-14586): the strip scrolls only where it alone is wider than the column, and the
              picker and the search, one box, take a line of their own wherever the strip leaves them no room. */}
          <div className="flex shrink-0 flex-col gap-2 border-b border-border px-4 py-2 lg:flex-row lg:flex-wrap lg:items-center">
            <div
              role="group"
              aria-label="Show journeys that include"
              className="flex min-w-0 overflow-x-auto rounded-md border border-border"
            >
              <RoleButton label="All" count={journeys.length} pressed={!role} onPress={() => setRole(null)} />
              {roles.map(([name, n]) => (
                <RoleButton key={name} label={name} count={n} pressed={role === name} onPress={() => setRole(name)} />
              ))}
            </div>
            <div className="flex items-center gap-2 lg:ml-auto lg:shrink-0">
              <Select
                items={{ [ALL_STATES]: "All states", ...STANDING_FILTER }}
                value={state}
                onValueChange={(v) => setState(v === ALL_STATES ? null : ((v as string) ?? null))}
              >
                <SelectTrigger size="sm" aria-label="Where it stands" className="max-lg:min-h-11">
                  <Filter aria-hidden className="size-3.5 text-muted-foreground" />
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_STATES}>All states</SelectItem>
                  {STANDING_KINDS.map((k) => (
                    <SelectItem key={k} value={k}>
                      {STANDING_FILTER[k]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <SearchBox
                value={q}
                onChange={(next) => setQ(next.trim() ? next : null)}
                placeholder="Find a journey"
                label="Find a journey"
                className="min-w-0 flex-1 lg:w-60 lg:flex-none"
              />
            </div>
          </div>
          <JourneysTable groups={groups} base={base} />
        </>
      )}
    </div>
  );
}

/**
 * The list, its head and its groups: the desk's grid only where the column
 * keeps every track's floor, read inside the scroller (AFK-14586).
 */
function JourneysTable({ groups, base }: { groups: [string, JourneyRow[]][]; base: string }) {
  return (
    <section aria-label="Journeys by role" className="min-h-0 flex-1 overflow-y-auto">
      {/* The table's column, inside the scroller so a scrollbar counts as Plan's floor counts it (AFK-14586). */}
      <div className="@container/journeys">
        <div className="lg:@max-[830px]/journeys:mx-auto lg:@max-[830px]/journeys:max-w-3xl">
          <div className="hidden h-8 items-center border-b border-border px-4 text-2xs font-medium tracking-wide text-muted-foreground uppercase lg:@min-[830px]/journeys:grid lg:@min-[830px]/journeys:grid-cols-[minmax(10rem,1fr)_190px_250px_150px] lg:@min-[830px]/journeys:gap-x-4">
            <span>Journey</span>
            <span>Runs on</span>
            <span>Where it stands</span>
            <span>Last change</span>
          </div>
          {groups.length === 0 ? (
            <p className="px-4 py-6 text-sm text-muted-foreground">No journey matches.</p>
          ) : (
            <ul>
              {groups.map(([first, rows]) => (
                <li key={first}>
                  <h2 className="flex h-8 items-center gap-1.5 border-b border-border px-4 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
                    {first} <span className="font-mono">{rows.length}</span>
                  </h2>
                  <ul>
                    {rows.map((j) => (
                      <Row key={j.ref} journey={j} href={`${base}/${encodeURIComponent(j.ref)}`} />
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}

/** Rows grouped by the role each starts with, groups by name, a retired journey last in its group. */
function byFirstRole(rows: JourneyRow[]): [string, JourneyRow[]][] {
  const groups = new Map<string, JourneyRow[]>();
  for (const j of rows) {
    const first = j.roles[0] ?? "";
    groups.set(first, [...(groups.get(first) ?? []), j]);
  }
  return [...groups]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, list]) => [
      name,
      [...list.filter((j) => j.standing.kind !== "retired"), ...list.filter((j) => j.standing.kind === "retired")],
    ]);
}

function RoleButton({ label, count, pressed, onPress }: { label: string; count: number; pressed: boolean; onPress: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onPress}
      className={cn(
        "flex min-h-11 shrink-0 items-center gap-1.5 border-r border-border px-3 text-xs whitespace-nowrap last:border-r-0 lg:min-h-8",
        pressed ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
      )}
    >
      {label} <span className="font-mono text-2xs">{count}</span>
    </button>
  );
}

function Row({ journey: j, href }: { journey: JourneyRow; href: string }) {
  const sub = rolesWith(j.roles);
  return (
    <li
      className={cn(
        "relative grid min-h-11 items-center gap-x-4 border-b border-border px-4 py-1.5 text-xs hover:bg-muted/40 lg:@min-[830px]/journeys:grid-cols-[minmax(10rem,1fr)_190px_250px_150px]",
        j.standing.kind === "waiting" ? "bg-warning-wash" : j.inFlight > 0 && "bg-primary-wash",
      )}
    >
      {/* The row's link is an anchor of its own over the whole row, named by
          its title (AFK-3575), so its box and focus ring are the row's and
          ⌘-click opens a tab. */}
      <Link href={href} aria-label={j.title} className="absolute inset-0 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring" />
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-sm">{j.title}</span>
        {sub && <span className="truncate text-muted-foreground">{sub}</span>}
        <span className="mt-0.5 min-w-0 lg:@min-[830px]/journeys:hidden">
          <JourneyStanding standing={j.standing} inFlight={j.inFlight} retried={j.retried} fix={j.fix} replayFailed={j.replayFailed} />
        </span>
      </span>
      <span className="hidden truncate text-muted-foreground lg:@min-[830px]/journeys:block">
        {j.runsOn === null ? <Loading inline className="text-xs" /> : j.runsOn.join(" · ") || "—"}
      </span>
      <span className="hidden min-w-0 lg:@min-[830px]/journeys:block">
        <JourneyStanding standing={j.standing} inFlight={j.inFlight} retried={j.retried} replayFailed={j.replayFailed} />
      </span>
      <span className="relative z-10 hidden min-w-0 items-center gap-1.5 whitespace-nowrap lg:@min-[830px]/journeys:flex">
        {/* A flaky test's open fix todo stands here at a desk, as board 1
            draws it, unless a todo naming the journey is in flight (AFK-3504). */}
        {j.fix && !j.lastChange?.inFlight ? (
          <>
            <RefChip refId={j.fix} href={`/todos/${encodeURIComponent(j.fix)}`} overRow />
            <span className="text-muted-foreground">fixes it</span>
          </>
        ) : j.lastChange ? (
          <>
            <RefChip refId={j.lastChange.ref} href={`/todos/${encodeURIComponent(j.lastChange.ref)}`} overRow />
            <span className="text-muted-foreground">
              {j.lastChange.inFlight
                ? j.standing.kind === "being_built"
                  ? "builds it"
                  : "changes it"
                : j.lastChange.closedAt
                  ? journeyDay(j.lastChange.closedAt)
                  : "open"}
            </span>
          </>
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </span>
    </li>
  );
}
