"use client";

import { memo, useState } from "react";
import Link from "next/link";
import { Flag, Route } from "lucide-react";
import type { AppStatus } from "@/lib/domain/chrome-status";
import type { UpNext, UpNextCard as Card } from "@/lib/domain/route-contracts";
import type { FoldedPlanPayload, FoldedRow, PlanIncident } from "@/lib/plan-rows";
import { clockWords, holdWords, roomHoldOf, roomHoldRead, workingWords, type RoomHold, type RoomRead } from "@/lib/plan-rows";
import { aheadWords, possessive } from "@/lib/hold-words";
import { prefetchTodo } from "@/lib/todo-pane-client";
import RefChip from "./RefChip";
import IncidentBadge from "./IncidentBadge";
import RefText from "./RefText";
import EpicPill, { plainClick, UpkeepChip } from "./EpicPill";
import { capital, KindMark } from "./KindGlyph";
import { ItemMarker, PlanRoom, PlanWaitingWords, StatusLine, TodoState, usePlanAnswer, useRowTodos } from "./PlanParts";
import Loading from "./Loading";
import { useAppStatus } from "./StatusProvider";
import { useStatusFailure } from "./useStatusFailure";
import { upNextPlace } from "./activity-words";

/**
 * One card in Up next (AFK-3593): a todo at the head of the order that has
 * never started. The title, the kind and ref, its place in the queue, and the
 * item it starts with; above a product, the product's name beside the item.
 * Dashed until it starts (decided with AFK-3553, 30 Oct 2026): it tells work
 * no Do has touched from the cards with one on them, on a phone's stacked
 * board and a scrolled desk. The border carries selection, as every card's
 * does, so a selected card is solid in the primary.
 */
function UpNextCard({
  card,
  place,
  named,
  selected,
  onSelect,
}: {
  card: Card;
  /** Its place in the scope's queue, from 0. */
  place: number;
  /** Above a product: the card names it. */
  named: boolean;
  selected: boolean;
  onSelect: (card: Card) => void;
}) {
  const { todo } = card;
  // Up next holds only open todos, so its mark is the whole test.
  const incident = Boolean(todo.incident);
  return (
    <div
      onClick={(e) => {
        if (!plainClick(e)) return;
        e.preventDefault();
        onSelect(card);
      }}
      onMouseEnter={() => prefetchTodo(todo.ref)}
      onFocus={() => prefetchTodo(todo.ref)}
      title={`${card.product.name} · ${todo.ref}`}
      data-up-next={todo.ref}
      className={`relative flex cursor-pointer items-start gap-1.5 rounded-lg border px-3 py-2 bg-secondary ${
        selected ? "border-primary" : "border-dashed border-border"
      }`}
    >
      <a
        href={`/todos/${encodeURIComponent(todo.ref)}`}
        aria-label={`${todo.ref} ${todo.title}`}
        aria-current={selected ? "true" : undefined}
        className="absolute inset-0 rounded-lg focus-visible:outline-2 focus-visible:outline-ring"
      />
      <div className="pointer-events-none min-w-0 flex-1">
        <p className="line-clamp-3 wrap-anywhere text-sm">{todo.title}</p>
        <div className="mt-1.5 flex min-h-[18px] flex-wrap items-center gap-1.5">
          <KindMark kind={todo.kind} muted={card.item.epic !== null} />
          <RefChip refId={todo.ref} icon={false} />
          <span className="ml-auto shrink-0 text-2xs text-muted-foreground">{upNextPlace(place)}</span>
        </div>
        {(card.item.kind !== "todo" || named || incident) && (
          <div className="mt-1.5 flex min-h-[18px] min-w-0 items-center gap-1.5">
            {/* An incident wears its badge where the item sits (AFK-4028),
                and starts ahead of every item, so upkeep's chip goes: an
                epic's pill, a milestone's or a journey's mark stays beside. */}
            <IncidentBadge todo={todo} />
            {!(incident && card.item.kind === "upkeep") && <ItemChip item={card.item} />}
            {named && <span className="min-w-0 truncate text-2xs text-muted-foreground">{card.product.name}</span>}
          </div>
        )}
      </div>
    </div>
  );
}

export default memo(UpNextCard);

/** The item a card starts with: an epic's pill, upkeep's chip, or a milestone's or journey's mark and title. A todo of its own is its own item, and wears nothing. */
function ItemChip({ item }: { item: Card["item"] }) {
  if (item.epic) return <EpicPill refId={item.epic.ref} label={item.epic.label} colour={item.epic.colour} title={item.epic.title} />;
  if (item.kind === "upkeep") return <UpkeepChip />;
  if (item.kind !== "milestone" && item.kind !== "journey") return null;
  const Mark = item.kind === "milestone" ? Flag : Route;
  return (
    <span className="inline-flex min-w-0 items-center gap-1 text-2xs text-muted-foreground">
      <Mark role="img" aria-label={item.kind === "milestone" ? "Milestone" : "Journey"} className="size-3.5 shrink-0 text-primary" />
      <span className="min-w-0 truncate">{item.title}</span>
    </span>
  );
}

/** The item a card starts with in Plan's payload: the row its key names, else upkeep. */
export function planItemOf(plan: FoldedPlanPayload, key: string): FoldedRow | null {
  return key === "upkeep" ? null : (plan.rows.find((r) => r.key === key) ?? null);
}

/** "first", "second" … "tenth", then "11th": where an item sits among those with work that can start. */
const ORDINAL_WORDS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
function ordinalWord(n: number): string {
  if (n < ORDINAL_WORDS.length) return ORDINAL_WORDS[n];
  const m = n + 1;
  const tail = m % 100 >= 11 && m % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[m % 10] ?? "th";
  return `${m}${tail}`;
}

/**
 * When the card starts: once room frees where its cell placed by Kubernetes
 * holds its product's next start (AFK-6585), since the schedule counts no
 * room queue; else at its schedule's time, or, where that is now, when a
 * slot frees if every one is in use, else at the sweep's next turn.
 */
export function startsWords(card: Card, cell: UpNext["cells"][string] | null, now: string, room: RoomHold | null = null): string {
  // Room on its pool's accounts (AFK-12491) holds only the next start: a later one keeps its schedule's words.
  if (room?.accounts !== undefined) {
    if (card.todo.ref === room.next) return `when room frees on ${possessive(room.accounts)} accounts`;
  } else if (room) return `when room frees in ${room.cell}`;
  const full = cell !== null && cell.inUse >= cell.slots;
  const slots = cell ? ` · ${cell.inUse} of ${cell.slots} in use` : "";
  if (!card.startsAt || Date.parse(card.startsAt) <= Date.parse(now) + 60_000) {
    return full ? `when a slot frees${slots}` : card.startsAt ? `at the sweep's next turn${slots}` : "when its turn comes";
  }
  return `about ${clockWords(card.startsAt, now)}`;
}

/**
 * What holds the card's start, first that applies: its pinned account's
 * stop, where it is pinned to one (AFK-7264); its cell's schedule (the
 * pace, the meter guard or an account, as Plan's hold line says it), room in
 * a cell placed by Kubernetes (AFK-6585: the next start with how many wait
 * ahead, a later one behind it), or its cell paused; null
 * where nothing does, and undefined where only the chrome's status could
 * say and it hasn't answered yet (AFK-4708).
 */
export function heldWords(cell: UpNext["cells"][string] | null, status: AppStatus | null, now: string, card?: Card): string | null | undefined {
  // A todo pinned to an account waits on that account alone (AFK-7264), whatever its product's pool says.
  if (card?.pinHeld) return card.pinHeld;
  if (cell?.hold) return holdWords({ kind: "pace", ...cell.hold }, now);
  if (!status) return undefined;
  const room = card ? roomHoldOf(status?.queue.products, card.product.id) : null;
  if (room?.accounts !== undefined) {
    if (card!.todo.ref === room.next) return room.line;
  } else if (room) return card!.todo.ref === room.next ? aheadWords(room.cell, room.ahead) : `waiting for room in ${room.cell}, behind ${room.next}`;
  const paused = cell ? status?.queue.cells.find((c) => c.name === cell.name && c.pause) : undefined;
  if (paused) return `${paused.name} is paused, so no new Do starts there`;
  return null;
}

/**
 * The right-hand region for an Up next card (AFK-3593, as drawn): three
 * facts — where it sits in the Plan, when it starts, what holds it — then the
 * item's todos by status and the todos left, in the state words an unfolded
 * Plan row uses. Read from Plan's own payload for the card's product, so the
 * two say the same; above a product it names the product first.
 */
export function UpNextRegion({
  card,
  place,
  cell,
  named,
}: {
  card: Card;
  /** Its place in the scope's queue, from 0. */
  place: number;
  cell: UpNext["cells"][string] | null;
  named: boolean;
}) {
  // With nothing kept, as after a boot, `waiting` says the plan is still being read (AFK-8781).
  const { plan, waiting, failure } = usePlanAnswer(card.product.id);
  // The holds every page reads off the chrome's status: the cells' pauses and their room.
  const status = useAppStatus();
  const statusFailure = useStatusFailure();
  const [all, setAll] = useState(false);
  // The item's todos as its Plan row unfolds to them (AFK-4525), fetched again whenever Plan's reading moves.
  const row = plan ? planItemOf(plan, card.item.key) : null;
  const { todos: fetched, failure: todosFailure } = useRowTodos({ productId: card.product.id, pace: null, at: plan?.readAt ?? plan?.now ?? "" }, row?.key ?? (plan ? "upkeep" : card.item.key));
  if (!plan) return waiting ? <PlanWaitingWords waiting={waiting} what="Where this todo sits in your Plan" className="p-3 text-xs" /> : <Loading failure={failure} className="p-3" />;
  // An incident goes ahead of every item (AFK-4027), so its panel is the band's.
  const incident = plan.incidents.find((i) => i.ref === card.todo.ref);
  if (incident) return <IncidentRegion card={card} incident={incident} place={place} plan={plan} held={heldWords(cell, status, plan.now, card)} named={named} cell={cell} room={roomHoldRead(status?.queue, card.product.id)} />;
  const todos = fetched ?? [];
  // Where it sits: among the placed items with work that can start, which is what the bands leave in the order.
  const able = plan.rows.filter((r) => r.state === "placed" && !r.band);
  const at = row ? able.findIndex((r) => r.key === row.key) : -1;
  const held = heldWords(cell, status, plan.now, card);
  // Undefined until the chrome's status answers, when Starts and Held by say Loading… (AFK-4708).
  const room = roomHoldRead(status?.queue, card.product.id);
  const shown = all ? todos : todos.slice(0, 8);
  return (
    <section aria-label="Up next" className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4 text-xs">
      <h2 className="mb-3 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">Up next</h2>
      <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5">
        {named && (
          <>
            <dt className="text-muted-foreground">Product</dt>
            <dd>{card.product.name}</dd>
          </>
        )}
        <dt className="text-muted-foreground">In your Plan</dt>
        <dd className="flex min-w-0 flex-wrap items-center gap-1.5">
          {row ? (
            <>
              <ItemMarker row={row} />
              <span>{at >= 0 ? `${ordinalWord(at)} with work that can start` : row.title}</span>
            </>
          ) : (
            <>
              <UpkeepChip />
              <span>{plan.upkeep.share}% of the starts</span>
            </>
          )}
        </dd>
        <dt className="text-muted-foreground">Starts</dt>
        <dd>{room === undefined ? <Loading inline failure={statusFailure} name="afk's status" className="text-xs" /> : startsWords(card, cell, plan.now, room)}</dd>
        <dt className="text-muted-foreground">Held by</dt>
        <dd>{held === undefined ? <Loading inline failure={statusFailure} name="afk's status" className="text-xs" /> : held ? <RefText text={held} /> : "nothing"}</dd>
      </dl>
      <h3 className="mt-5 mb-1 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
        {row ? row.title : "Upkeep"}
      </h3>
      <p className="mb-2">
        <StatusLine status={row ? row.status : plan.upkeep.status} />
      </p>
      <PlanRoom.Provider value={room}>
        <ul aria-label="The todos left" className="flex flex-col">
          {/* Its row's todos come from their own GET (AFK-4525): Loading…, or why they couldn't be read, until they do, as Plan's unfolded row reads. */}
          {fetched === null && (
            <li className="px-1 py-1">
              <Loading inline failure={todosFailure} className="text-xs" />
            </li>
          )}
          {shown.map((t) => (
            <li
              key={t.ref}
              data-todo={t.ref}
              className={`grid grid-cols-[auto_auto_minmax(0,1fr)_auto] items-center gap-2 rounded px-1 py-1 ${t.ref === card.todo.ref ? "bg-muted" : ""}`}
            >
              <KindMark kind={t.kind} hold={t.hold ?? null} milestone={t.milestone} clickOp={t.clickOp} />
              <span className="font-mono text-2xs text-muted-foreground">{t.ref}</span>
              <Link href={`/todos/${encodeURIComponent(t.ref)}`} className="min-w-0 truncate hover:underline">
                {t.title}
              </Link>
              <span className="max-w-[14rem] justify-self-end">
                {t.ref === card.todo.ref ? <span className="text-primary">{capital(upNextPlace(place))}</span> : <TodoState todo={t} now={plan.now} size={false} wrap />}
              </span>
            </li>
          ))}
        </ul>
      </PlanRoom.Provider>
      {todos.length > shown.length && (
        <button type="button" onClick={() => setAll(true)} className="mt-1 min-h-6 w-fit text-left text-muted-foreground underline underline-offset-2 hover:text-foreground max-lg:min-h-11">
          Show {todos.length - shown.length} more
        </button>
      )}
    </section>
  );
}

/**
 * Up next's region for an incident (AFK-4027, design 0dbcc285 v2's
 * activity.html): In your Plan is the badge and "ahead of every item", Held
 * by is why the sweep passed it over (AFK-3995's stamp, as the band says
 * it), else what holds the head; then the product's open incidents, oldest
 * mark first, each where it stands.
 */
function IncidentRegion({
  card,
  incident,
  place,
  plan,
  held,
  named,
  cell,
  room,
}: {
  card: Card;
  incident: PlanIncident;
  place: number;
  plan: FoldedPlanPayload;
  held: string | null | undefined;
  named: boolean;
  cell: UpNext["cells"][string] | null;
  room: RoomRead;
}) {
  const statusFailure = useStatusFailure();
  const waits = incident.stands.kind === "waiting" ? incident.stands.words : null;
  const heldBy = waits ?? held;
  return (
    <section aria-label="Up next" className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4 text-xs">
      <h2 className="mb-3 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">Up next</h2>
      <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5">
        {named && (
          <>
            <dt className="text-muted-foreground">Product</dt>
            <dd>{card.product.name}</dd>
          </>
        )}
        <dt className="text-muted-foreground">In your Plan</dt>
        <dd className="flex min-w-0 flex-wrap items-center gap-1.5">
          <IncidentBadge todo={{ incident: incident.line }} />
          <span>ahead of every item</span>
        </dd>
        <dt className="text-muted-foreground">Starts</dt>
        <dd>{room === undefined ? <Loading inline failure={statusFailure} name="afk's status" className="text-xs" /> : startsWords(card, cell, plan.now, room)}</dd>
        <dt className="text-muted-foreground">Held by</dt>
        <dd className={waits ? "text-warning" : ""}>
          {heldBy === undefined ? <Loading inline failure={statusFailure} name="afk's status" className="text-xs" /> : heldBy ? <RefText text={waits ? waits.charAt(0).toLowerCase() + waits.slice(1) : heldBy} /> : "nothing"}
        </dd>
      </dl>
      <h3 className="mt-5 mb-1 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">Incidents · {plan.incidents.length}</h3>
      <ul aria-label="Open incidents" className="flex flex-col">
        {plan.incidents.map((i) => (
          <li
            key={i.ref}
            data-incident={i.ref}
            className={`grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 rounded px-1 py-1 ${i.ref === card.todo.ref ? "bg-muted" : ""}`}
          >
            <span className="font-mono text-2xs text-muted-foreground">{i.ref}</span>
            <Link href={`/todos/${encodeURIComponent(i.ref)}`} className="min-w-0 truncate hover:underline">
              {i.title}
            </Link>
            <span className={`max-w-[14rem] justify-self-end truncate ${i.ref === card.todo.ref || i.stands.kind === "working" ? "text-primary" : "text-warning"}`}>
              {i.ref === card.todo.ref
                ? capital(upNextPlace(place))
                : i.stands.kind === "working"
                  ? workingWords(i.stands.since, plan.now)
                  : i.stands.words}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
