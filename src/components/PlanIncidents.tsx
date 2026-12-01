"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Ellipsis, Play } from "lucide-react";
import EpicPill from "./EpicPill";
import IncidentBadge from "./IncidentBadge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { DROPDOWN_PARTS, type TodoMenuAsk } from "./TodoMenu";
import { doneByWords, workingWords, type PlanIncident } from "@/lib/plan-rows";
import { todoHref } from "./PlanParts";
import { failTodo, useTodoFailure, useTodoPress } from "./todo-press";
import { failureOf } from "./usePressFailure";
import PressRefusal from "./PressRefusal";
import { useWrite } from "./useWrite";
import { type Chart, GRID, PhoneText, RowRef, TICK, TodoAsk, TodoBar, TodoItems } from "./PlanPieces";

/**
 * Plan's Incidents band (AFK-4027, out of `PlanView.tsx` by AFK-5965): each
 * open incident, oldest mark first, where it stands and Start now on one that
 * waits, on the desk and on a phone.
 */

/** The band's head: "Incidents · N", and why they lead. */
function IncidentsHead({ count }: { count: number }) {
  return (
    <h2 className="flex min-h-[30px] items-center gap-2 px-4 text-2xs max-lg:flex-wrap max-lg:py-1.5">
      <span className="font-semibold tracking-wide text-destructive uppercase">Incidents · {count}</span>
      <span className="text-muted-foreground">They start ahead of everything else</span>
    </h2>
  );
}

/** Where an incident stands, as its row says it: "Working · 41 min", or why it waits. */
function standsWords(incident: PlanIncident, now: string): string {
  return incident.stands.kind === "working" ? workingWords(incident.stands.since, now) : incident.stands.words;
}

/** Start now on a waiting incident: a Do on it now, or its parked Do revived (AFK-2300). */
function StartNow({ productId, refId, onStarted, phone = false }: { productId: string; refId: string; onStarted: () => unknown; phone?: boolean }) {
  const [busy, setBusy] = useState(false);
  // A Member's of the Plan's product, as the route's need says.
  const send = useWrite("POST", `/api/todos/${encodeURIComponent(refId)}/sessions`, productId);
  if (!send) return null;
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={busy}
      className={`shrink-0 gap-1.5 ${phone ? "h-11 self-start px-4" : ""}`}
      onClick={async () => {
        setBusy(true);
        failTodo(refId, null);
        const res = await send({ body: { mode: "do" } });
        // A refusal reads on the incident's row, where it stands (AFK-11246); Starting… holds until the read after it lands.
        failTodo(refId, failureOf(`Could not start ${refId}`, res));
        await onStarted();
        setBusy(false);
      }}
    >
      {busy ? (
        "Starting…"
      ) : (
        <>
          <Play aria-hidden className="size-3.5" />
          Start now
        </>
      )}
    </Button>
  );
}

/**
 * Where a desk's incident stands: Closing… while its menu's Done or Won't do
 * is out (AFK-4707), or the last press's failure on it (AFK-11246).
 */
function DeskStands({ incident: i, now }: { incident: PlanIncident; now: string }) {
  const pressWord = useTodoPress(i.ref);
  const pressFailed = useTodoFailure(i.ref);
  if (pressWord) {
    return (
      <span role="status" data-pending className="text-muted-foreground">
        {pressWord}
      </span>
    );
  }
  if (pressFailed) return <PressRefusal line={pressFailed} className="min-w-0" />;
  return (
    <span data-stands={i.stands.kind} className={`min-w-0 ${i.stands.kind === "waiting" ? "line-clamp-2 text-warning" : "truncate text-primary"}`}>
      {standsWords(i, now)}
    </span>
  );
}

/** Where a phone's incident stands, or the last press's failure on it (AFK-11246). */
function PhoneStands({ incident: i, now }: { incident: PlanIncident; now: string }) {
  const pressFailed = useTodoFailure(i.ref);
  if (pressFailed) return <PressRefusal line={pressFailed} />;
  return (
    <span data-stands={i.stands.kind} className={`text-xs ${i.stands.kind === "waiting" ? "text-warning" : "text-primary"}`}>
      {standsWords(i, now)}
    </span>
  );
}

/**
 * The Incidents band at the desk: under the column headers and above
 * upkeep, only while an incident is open. Each row, oldest mark first, has
 * no handle, since its place is its mark's age: the badge, its epic's pill,
 * the ref and title with the incident line under them, where it stands, the
 * done-by and its bar.
 */
export function IncidentsBand({
  productId,
  incidents,
  chart,
  steers,
  onStarted,
}: {
  productId: string;
  incidents: PlanIncident[];
  chart: Chart;
  steers: boolean;
  onStarted: () => void;
}) {
  if (incidents.length === 0) return null;
  return (
    <section aria-label="Incidents" className="border-b border-border">
      <IncidentsHead count={incidents.length} />
      <ul aria-label="Open incidents">
        {incidents.map((i) => (
          <IncidentRow key={i.ref} productId={productId} incident={i} chart={chart} steers={steers} onStarted={onStarted} />
        ))}
      </ul>
    </section>
  );
}

function IncidentRow({ productId, incident: i, chart, steers, onStarted }: { productId: string; incident: PlanIncident; chart: Chart; steers: boolean; onStarted: () => void }) {
  const router = useRouter();
  const row = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState(false);
  const [asking, setAsking] = useState<TodoMenuAsk | null>(null);
  const waiting = i.stands.kind === "waiting";
  return (
    <li data-incident={i.ref} className="relative">
      <div ref={row} className={`${GRID} min-h-11 items-center py-1`}>
        {TICK}
        <span />
        <div className="flex min-w-0 flex-col gap-px pl-[30px]">
          <span className="flex min-w-0 items-center gap-1.5">
            <IncidentBadge todo={{ incident: i.line }} className="shrink-0" />
            {i.epic && <EpicPill refId={i.epic.ref} label={i.epic.label} colour={i.epic.colour} title={i.epic.title} className="shrink-0" />}
            <RowRef refId={i.ref} icon={false} className="text-xs text-muted-foreground" />
            <Link href={todoHref(i.ref)} className="min-w-0 truncate text-sm [-webkit-touch-callout:none] hover:underline">
              {i.title}
            </Link>
          </span>
          <span className="truncate text-xs text-muted-foreground" title={i.line}>
            {i.line}
          </span>
        </div>
        <span className="flex min-w-0 items-center gap-2 text-xs">
          <DeskStands incident={i} now={chart.now} />
          {waiting && steers && <StartNow productId={productId} refId={i.ref} onStarted={onStarted} />}
        </span>
        <span className={`text-xs whitespace-nowrap transition-opacity ${chart.stale ? "opacity-35" : ""}`}>
          {doneByWords({ segments: i.bar.spans }, chart.now)}
        </span>
        <span className="contents">
          <TodoBar bar={i.bar} chart={chart} />
        </span>
        <DropdownMenu onOpenChange={setMenu}>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                title={`More for ${i.ref}`}
                aria-label={`More for ${i.ref}`}
                className="shrink-0 text-muted-foreground data-popup-open:bg-muted data-popup-open:text-foreground"
              />
            }
          >
            <Ellipsis />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-[min(15rem,var(--available-width))]">
            <DROPDOWN_PARTS.Item onClick={() => router.push(todoHref(i.ref))}>Open</DROPDOWN_PARTS.Item>
            {steers && menu && <TodoItems refId={i.ref} onAsk={setAsking} parts={DROPDOWN_PARTS} />}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {steers && asking && <TodoAsk refId={i.ref} asking={asking} anchor={row} onClose={() => setAsking(null)} />}
    </li>
  );
}

/**
 * The band on a phone: at the head of the list, the same order, each row
 * the badge, its epic's pill and the title, where it stands under them, and
 * a 44pt Start now on one that waits. No handle: its place is its mark's age.
 */
export function PhoneIncidents({ productId, incidents, now, steers, onStarted }: { productId: string; incidents: PlanIncident[]; now: string; steers: boolean; onStarted: () => void }) {
  if (incidents.length === 0) return null;
  return (
    <section aria-label="Incidents" className="border-b border-border">
      <IncidentsHead count={incidents.length} />
      <ul aria-label="Open incidents">
        {incidents.map((i) => {
          const waiting = i.stands.kind === "waiting";
          return (
            <li key={i.ref} data-incident={i.ref} className="flex flex-col gap-1 px-3 pb-2">
              <PhoneText
                href={todoHref(i.ref)}
                title={
                  <>
                    <span className="mr-1.5 inline-flex items-center gap-1.5 align-[-2px]">
                      <IncidentBadge todo={{ incident: i.line }} />
                      {i.epic && <EpicPill refId={i.epic.ref} label={i.epic.label} colour={i.epic.colour} title={i.epic.title} />}
                    </span>
                    {i.title}
                  </>
                }
              >
                <PhoneStands incident={i} now={now} />
              </PhoneText>
              {waiting && steers && <StartNow productId={productId} refId={i.ref} onStarted={onStarted} phone />}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
