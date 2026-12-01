"use client";

import { memo, useCallback, useEffect, useRef, useState } from "react";
import { Virtualizer } from "virtua";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Calendar, Snowflake } from "lucide-react";
import { type DocMeta } from "@/lib/domain/documents";
import { type ProductTodoMaps, type EpicSummary } from "@/lib/domain/route-contracts";
import { type SessionRest, type SessionStatus } from "@/lib/domain/sessions";
import { type ClosedTodoCounts, type ProductEpic, TODO_KINDS, type Todo, type ListedTodo, type TodoEpic, type TodoOutcome } from "@/lib/domain/todos";
import { isCompactViewport, useCompactViewport, useDetail, useUrlState } from "@/lib/client-data";
import { prefetchTodo } from "@/lib/todo-pane-client";
import Loading from "./Loading";
import LoadMoreRow from "./LoadMoreRow";
import { icedFor, isIced } from "@/lib/icebox";
import { formatDay, isScheduled, untilDay } from "@/lib/scheduled";
import { outstandingNeeds } from "@/lib/needs";
import { readingOf, type ReadingMaps } from "@/lib/todo-reading";
import NeedsMark from "./NeedsMark";
import { useAutoGrow } from "./SessionChrome";
import { sessionWash } from "./session-wash";
import { relativeTime } from "./relative-time";
import { useSplitter } from "./Splitter";
import Markdown from "./Markdown";
import RefChip from "./RefChip";
import TodoKindGlyph from "./KindGlyph";
import { EpicPillLink } from "./EpicPill";
import EpicContainer, { useCollapsedEpics } from "./EpicContainer";
import EpicPane from "./EpicPane";
import TodoFilter, { ActiveFilters, NO_EPIC, NO_KIND, parseKindFilter, type KindFilter, type PeopleFilter } from "./TodoFilter";
import { BY_UNNAMED, keysOf, peopleCounts, peopleMatch } from "@/lib/todo-people";
import { useYou } from "./you-context";
import SearchBox from "./SearchBox";
import { plainClick } from "./EpicPill";
import TodoDetail from "./TodoDetail";
import { useTodoActions, type TodoActions } from "./useTodoActions";
import { useMinuteTick, useStableCallback, useStartMargin } from "./windowed";
import TodoReferences from "./TodoReferences";
import FilterChip from "./FilterChip";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import TabTitle from "./TabTitle";
import { DrillInRow } from "./BackControl";
import { refTitle } from "@/lib/tab-title";
import RefText from "./RefText";

/** The master column's splitter: its own bounds, its own stored width. */
const SPLITTER = {
  axis: "x",
  side: "start",
  min: 220,
  max: 640,
  initial: 300,
  storageKey: "afk.todoMasterWidth",
  // The pane's 360px, and the 1px the divider's hairline takes (AFK-8427).
  otherMin: 361,
  label: "Resize the todo list",
} as const;

/**
 * The todo board: a product's single home of unfinished intent, newest at
 * the top; what starts next is the Roadmap's order, not this one. Master
 * rows beside an always-on detail pane on a wide screen; below `lg` there is
 * only room for one, so the list is the screen and a todo drills into it.
 *
 * Open and closed are one filter rather than a list and a `<details>` block
 * underneath it, and a closed todo gets the same pane as an open one
 * (TODO-24) — because the why-it-closed lives in its body, and a `TODO-92`
 * link pasted into a message should land on the todo it names rather than on
 * "not an open todo here". The selection is what drives the filter: naming a
 * closed todo switches to Closed, and pressing Done keeps you on the todo you
 * just closed, now showing its outcome and a Reopen.
 *
 * The board owns the whole notion of a todo selection — `?todo=`, `?todos=`,
 * the push-vs-replace history rule, the master-column width — so the page
 * around it never has to know what one is. An epic is a selection too
 * (AFK-208): in the Open half its open members sit inside its container, at
 * the place of the newest filed of them, and `?epic=` swaps the todo pane for the
 * epic's. The other three halves stay flat, their rows wearing the epic's
 * pill. It reads its rows from a prop and
 * writes through `useTodoActions`, calling `onChanged` when the server has moved.
 */
export default function TodoBoard({
  productId,
  base,
  matching = null,
  todos,
  todoSessions,
  todoDocs = {},
  todoFiledBy = {},
  todoNeeds,
  todoPlacing = {},
  todosClassifying,
  epics,
  todoEpic,
  todoEpicHidden = [],
  todoAmends = {},
  todoAgreement = [],
  onChanged,
  closedCount,
  closedCounts,
  closedMore = null,
  closedPending = false,
  closedFailure = null,
  resolving = false,
}: {
  productId: string;
  /**
   * The list's own path, `/p/<slug>/todos` (AFK-833): a selected todo is
   * `<base>/<ref>`, so a reload or a link lands on it.
   */
  base: string;
  /**
   * The open todos the search keeps, by id, matched on the server since a row
   * carries no body (AFK-833); null where nothing is searched. The closed rows
   * arrive already searched.
   */
  matching?: ReadonlySet<string> | null;
  /** Every todo, open and closed; the board does its own splitting. */
  todos: ListedTodo[];
  /** Todo ref → the session on it, for the todos one is live on — the row's wash, and the pane's In flight. */
  todoSessions: ProductTodoMaps["todoSessions"];
  /** Todo ref → its attached documents, for a todo held whole (AFK-1769): a listed row's pane reads its own. */
  todoDocs?: ProductTodoMaps["todoDocs"];
  /** Todo ref → the session that filed it, for a todo held whole, as `todoDocs` is. */
  todoFiledBy?: ProductTodoMaps["todoFiledBy"];
  /** Todo ref → what it needs, for the todos with any (AFK-170): the row's mark. */
  todoNeeds: ProductTodoMaps["todoNeeds"];
  /** Todo ref → where its row stands (AFK-1184). */
  todoPlacing?: ProductTodoMaps["todoPlacing"];
  /** The refs a classifier is answering for right now — `classifying` chips. */
  todosClassifying: string[];
  /** Every epic homed here or holding a member here (AFK-208), as its container draws it. */
  epics: EpicSummary[];
  /** Todo ref → the epic it is in, for the todos in one. */
  todoEpic: Record<string, TodoEpic>;
  /** The refs whose epic is on a product the reader can't see (AFK-1131): the pane says so, naming none. */
  todoEpicHidden?: string[];
  /** Todo ref → the document its amendment edits, for a trust todo held whole (AFK-2064): its hold line names it. */
  todoAmends?: ProductTodoMaps["todoAmends"];
  todoAgreement?: string[];
  /** The store moved — reload the page's detail. */
  onChanged: () => void;
  /**
   * How many closed todos match the filter (AFK-724), where the closed half
   * is paged and `todos` holds only the pages loaded. Absent, the board
   * counts the closed rows it holds.
   */
  closedCount?: number;
  /** The closed half's counts by kind and creator, from the server, where it is paged. */
  closedCounts?: ClosedTodoCounts;
  /** The next page of the closed half, where there is one to load. */
  closedMore?: { load: () => void; loading: boolean } | null;
  /** The closed half's first page is on its way. */
  closedPending?: boolean;
  /** Why the closed half's first page couldn't be read, in failureLine's words (AFK-8509). */
  closedFailure?: string | null;
  /** The todo `?todo=` names is being looked up, being in no list loaded. */
  resolving?: boolean;
}) {
  // Which todo, in the path — `<base>/<ref>` (AFK-833) — so a reload, or a
  // link handed to someone else, lands on the same one. Named by its durable
  // ref (TODO-46), the name it goes by everywhere else.
  const [selectedTodoRef, setSelectedTodoRef] = useTodoPath(base);
  // Which epic, in ?epic= — never both: selecting one clears the other.
  const [selectedEpicRef, setSelectedEpicRef] = useUrlState("epic", null);
  const { collapsed, toggle: toggleEpic } = useCollapsedEpics();
  // Which half of the list, in ?todos= — so a filtered board is a link too.
  const [listFilter, setListFilter] = useUrlState(
    "todos",
    "open",
    ["open", "iced", "scheduled", "closed"] as const,
  );
  // Who filed them, in ?by=, whose they are, in ?owner= (AFK-1132), and what
  // they are, in ?kind= — the cuts that live in the Filter panel. Both are links like the first: a filtered board
  // is something you can hand to someone.
  const [byFilter, setByFilter] = useUrlState("by", null);
  const [ownerFilter, setOwnerFilter] = useUrlState("owner", null);
  const [kindFilter, setKindFilter] = useUrlState("kind", null);
  // Which epics, in ?epics= — `?epic=` is the epic the pane shows — and the
  // search's words in ?q= (AFK-833).
  const [epicsFilter, setEpicsFilter] = useUrlState("epics", null);
  const [queryParam, setQueryParam] = useUrlState("q", null);
  const { size: masterWidth, panelRef, separator } = useSplitter(SPLITTER);
  // Below `lg` a todo is a screen you drill into, so selecting one is a
  // navigation and gets a history entry Back can undo. Beside the list it is
  // only a selection — pushing there would fill history with every click.
  const drilledIntoTodo = selectedTodoRef !== null || selectedEpicRef !== null;
  // The list a drilled-in todo or epic goes back to: the base, its filters kept.
  const listParams = new URLSearchParams(useSearchParams()?.toString() ?? "");
  listParams.delete("epic");
  const listQuery = listParams.toString();
  const listHref = listQuery ? `${base}?${listQuery}` : base;

  // Every act the pane offers, shared with Activity so the two surfaces cannot
  // disagree about what pressing Done does. The selection is deliberately kept
  // through a close: the todo you just acted on stays in the pane, showing its
  // outcome and the opposite button, rather than vanishing from under the press.
  // A session started here opens on its own page (AFK-833): nothing beside
  // the pane shows one any more.
  const you = useYou();
  const actions = useTodoActions(onChanged, (ref) => setSelectedTodoRef(ref), { openStarted: "page" });

  const wantedBy = keysOf(byFilter);
  const wantedOwners = keysOf(ownerFilter);
  const wantedKinds = parseKindFilter(kindFilter);
  const wantedEpics = (epicsFilter ?? "").split(",").filter(Boolean);
  const epicOf = (t: ListedTodo) => todoEpic[t.ref]?.ref ?? NO_EPIC;
  // A row nothing has answered for is matched by `none`, not by every value —
  // "show me the bugs" must not also show the rows whose kind is unknown.
  // The search is the server's (AFK-833): `matching` for the open rows, and
  // the closed ones arrive searched.
  const matches = (t: ListedTodo) =>
    peopleMatch(t, wantedBy, wantedOwners) &&
    (wantedKinds.length === 0 || wantedKinds.includes(t.kind ?? NO_KIND)) &&
    (wantedEpics.length === 0 || wantedEpics.includes(epicOf(t))) &&
    (matching === null || t.state === "closed" || matching.has(t.id));
  // Newest filed first, as the store lists them: the order that decides what
  // starts is the Roadmap's, and Up next on Activity shows its head (AFK-2910, AFK-3593).
  const open = todos.filter((t) => halfOf(t) === "open" && matches(t));
  // Newest filed first, as Open is (AFK-201).
  const iced = todos.filter((t) => isIced(t) && matches(t));
  // Soonest first: when a scheduled todo was filed says nothing about which
  // day comes first (AFK-153).
  const scheduled = todos
    .filter((t) => isScheduled(t) && matches(t))
    .sort((a, b) => a.surfacesOn!.localeCompare(b.surfacesOn!));
  // Freshest-closed first: when a closed todo was filed stopped meaning
  // anything the moment it closed.
  const closed = todos
    .filter((t) => t.state === "closed" && matches(t))
    .sort((a, b) => (b.closedAt ?? "").localeCompare(a.closedAt ?? ""));
  // The Scheduled chip is there only while something is: most lists have
  // nothing scheduled, and a third chip reading 0 costs the narrow column the
  // room it has least of. Counted before the panel's filters, so the chip does
  // not blink out because of a kind you pressed.
  const anyScheduled = todos.some(isScheduled);
  // The Icebox chip follows the same rule, and sits between Open and
  // Scheduled. With both drawn the strip wraps; both at once is rare.
  const anyIced = todos.some(isIced);

  // The pane is always on: no selection means the top row of the list you are
  // looking at (next up). A ?todo= naming something not this product's at
  // all falls through to nothing rather than to the top one — arriving from a
  // TODO-46 link in prose and being shown a different todo with no sign of it
  // is worse than being shown none.
  const named = selectedTodoRef !== null ? todos.find((t) => t.ref === selectedTodoRef) : undefined;
  const namedEpic =
    selectedEpicRef !== null ? epics.find((e) => e.ref === selectedEpicRef) : undefined;
  // The selection drives the filter, not the other way round: a ref that
  // names a closed todo shows the closed list, so a pasted ref always lands
  // on the thing it names.
  // A link to Scheduled once the last scheduled todo has surfaced lands on
  // Open rather than on an empty list behind a chip that is not drawn, and
  // so does a link to the Icebox once the last iced todo has thawed.
  // An epic's container is only ever in Open, so naming one shows Open.
  const emptyHalf = (listFilter === "scheduled" && !anyScheduled) || (listFilter === "iced" && !anyIced);
  const filter = named ? halfOf(named) : namedEpic || emptyHalf ? "open" : listFilter;
  // A link that fell back says so in the URL, which then names the list drawn:
  // the accessibility check tells a list drawn in another's place by it
  // (AFK-2722). The board is drawn only once its rows have answered, so an
  // empty first render never drops it; a named todo or epic keeps the link.
  const fellBack = emptyHalf && selectedTodoRef === null && selectedEpicRef === null;
  useEffect(() => {
    if (fellBack) setListFilter("open");
  }, [fellBack, setListFilter]);
  const rows =
    filter === "closed"
      ? closed
      : filter === "scheduled"
        ? scheduled
        : filter === "iced"
          ? iced
          : open;
  const classifying = new Set(todosClassifying);
  // Counted over the half you are looking at, so the numbers in the panel
  // move with Open/Icebox/Scheduled/Closed and answer the question actually being
  // asked — "how much of *this* is a bug". Counted before this panel's own
  // filters are applied, so a value's number does not collapse to zero the
  // moment you press one of its neighbours.
  // A paged closed half is counted by the server (AFK-724), over every closed
  // row rather than the pages loaded.
  const half = todos.filter((t) => halfOf(t) === filter);
  // Until the closed page answers, its counts are left out, not zero (AFK-8509).
  const countsOut = filter === "closed" && closedPending;
  const kindCounts = countsOut
    ? null
    : filter === "closed" && closedCounts
      ? closedCounts.kinds
      : (Object.fromEntries(
          KIND_VALUES.map((k) => [k, half.filter((t) => (t.kind ?? NO_KIND) === k).length]),
        ) as Record<KindFilter, number>);
  // Who filed them and whose they are, over the same half; the people come
  // from its rows, so the panel names nobody the reader wasn't sent.
  const halfPeople = peopleCounts(half);
  const peopleCount = filter === "closed" && closedCounts ? closedCounts : halfPeople;
  // A Mac is one person, who filed every todo filed by hand, those from
  // before filers were kept included: there, You is what Human was.
  const macYou = you?.id && !you.signOut ? you.id : null;
  const byCounts = macYou ? foldUnnamed(peopleCount.by, macYou) : peopleCount.by;
  const people: PeopleFilter = {
    by: macYou ? wantedBy.filter((k) => k !== BY_UNNAMED) : wantedBy,
    owners: wantedOwners,
    byCounts: countsOut ? null : byCounts,
    ownerCounts: countsOut ? null : peopleCount.owners,
    names: { ...halfPeople.names, ...(filter === "closed" ? closedCounts?.names : {}), ...(you?.id ? { [you.id]: you.name } : {}) },
    youId: you?.id ?? null,
    onBy: (picked) => {
      const next = macYou && picked.includes(macYou) ? [...picked, BY_UNNAMED] : picked;
      setByFilter(next.length ? next.join(",") : null);
      clearSelection();
    },
    onOwners: (next) => {
      setOwnerFilter(next.length ? next.join(",") : null);
      clearSelection();
    },
  };
  const epicCounts: Record<string, number> = {};
  if (filter === "closed" && closedCounts) Object.assign(epicCounts, closedCounts.epics);
  else for (const t of half) epicCounts[epicOf(t)] = (epicCounts[epicOf(t)] ?? 0) + 1;
  const epicFilter = {
    offered: epics,
    wanted: wantedEpics,
    counts: countsOut ? null : epicCounts,
    onChange: (next: string[]) => {
      setEpicsFilter(next.length ? next.join(",") : null);
      clearSelection();
    },
  };
  const narrowed = wantedKinds.length > 0 || wantedBy.length > 0 || wantedOwners.length > 0 || wantedEpics.length > 0 || matching !== null;
  const epicByRef = new Map(epics.map((e) => [e.ref, e]));
  const items = filter === "open" ? groupByEpic(rows, todoEpic, epicByRef) : rows.map(flat);
  // A container is folded where its twisty says, except around a todo named
  // in the URL: the pane never shows a row the list hides.
  const folded = (item: Extract<BoardItem, { kind: "epic" }>) =>
    collapsed.includes(item.epic.ref) && !item.members.some((t) => t.id === named?.id);
  // With nothing named, the pane shows the top row you can see.
  const topRow = items
    .flatMap((item) => (item.kind === "todo" ? [item.todo] : folded(item) ? [] : item.members))
    .at(0);
  const selected =
    named ?? (selectedTodoRef === null && selectedEpicRef === null ? (topRow ?? null) : null);
  // Below `lg` the list shows alone until a todo is named, so only a named
  // one is marked open there (AFK-9115); at desk the pane opens on the top row.
  const listAlone = useCompactViewport();
  const marked = listAlone ? named : selected;
  const missingTodoRef = selectedTodoRef !== null && !named ? selectedTodoRef : null;
  const missingEpicRef = selectedEpicRef !== null && !namedEpic ? selectedEpicRef : null;

  // The rows' handlers, fixed for the board's life so a memoised row skips a
  // refetch that did not change it (AFK-725).
  const onRowSelect = useStableCallback((ref: string) => selectTodo(ref));
  const onRowEpic = useStableCallback((epic: TodoEpic) => openEpic(epic));
  const listRef = useRef<HTMLDivElement>(null);
  const startMargin = useStartMargin(listRef, panelRef);

  function selectTodo(ref: string) {
    const compact = isCompactViewport();
    setSelectedEpicRef(null);
    // A plain click changes the URL (AFK-833): beside the list it replaces,
    // so history does not fill with every click.
    setSelectedTodoRef(ref, compact ? "push" : "replace");
  }

  function selectEpic(ref: string) {
    const compact = isCompactViewport();
    setSelectedTodoRef(null);
    // Its container is in Open, so that is the half the link names.
    setListFilter("open");
    setSelectedEpicRef(ref, compact ? "push" : "replace");
  }

  /** A row's pill, or the todo pane's epic chip: the epic's pane, here, where this board has it. */
  function openEpic(epic: TodoEpic): boolean {
    if (!epicByRef.has(epic.ref)) return false;
    selectEpic(epic.ref);
    return true;
  }

  /** Clearing a half's selection clears both kinds. */
  function clearSelection() {
    setSelectedTodoRef(null);
    setSelectedEpicRef(null);
  }

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* The todo the path names leads the tab (AFK-867); the top row the
          pane falls back to is not a selection. An epic names it from its pane. */}
      {named && <TabTitle selected={refTitle(named.ref, named.title)} />}
      {/* Master beside detail on a wide screen; below `lg` there is only
          room for one, so the list is the screen and a todo drills into it. */}
      <div
        ref={panelRef}
        style={{ "--todo-master-w": `${masterWidth}px` } as React.CSSProperties}
        className={`min-w-0 shrink-0 flex-col gap-2 overflow-y-auto p-3 lg:flex lg:w-[var(--todo-master-w)] ${
          drilledIntoTodo ? "hidden" : "flex w-full"
        }`}
      >
        {/* One filter where there used to be a list and a `<details>` that
            hid three quarters of the board's rows behind a twisty. With
            Icebox or Scheduled drawn, Filter is its funnel alone, and those
            two are their row glyphs and a count: as words, four chips need
            ~350px of a 276px column and padding cannot buy it back
            (AFK-402). Glyphs put Open 64, the two glyphs, Closed 419 and the funnel
            in ~240px, and ~270 of a phone's 296 at 320. It still wraps a
            column dragged toward its 220px minimum, between chips. */}
        <div className="flex flex-wrap items-center gap-0.5">
          <FilterChip
            label="Open"
            n={open.length}
            on={filter === "open"}
            onClick={() => {
              setListFilter("open");
              clearSelection();
            }}
          />
          {anyIced && (
            <FilterChip
              label="Icebox"
              icon={Snowflake}
              n={iced.length}
              on={filter === "iced"}
              onClick={() => {
                setListFilter("iced");
                setSelectedTodoRef(null);
              }}
            />
          )}
          {anyScheduled && (
            <FilterChip
              label="Scheduled"
              icon={Calendar}
              n={scheduled.length}
              on={filter === "scheduled"}
              onClick={() => {
                setListFilter("scheduled");
                setSelectedTodoRef(null);
              }}
            />
          )}
          <FilterChip
            label="Closed"
            n={closedCount ?? closed.length}
            on={filter === "closed"}
            onClick={() => {
              setListFilter("closed");
              clearSelection();
            }}
          />
          {/* Every other cut, behind one button. Pressed to the right so
              the strip reads "which half" and then "narrowed how" — and
              because eleven chips in three registers do not fit a 300px
              column, let alone a 220px one. */}
        </div>
        {/* The search and Filter (AFK-833), under the strip: which half,
            then narrowed how. The search reaches bodies, closed ones too. */}
        <div className="flex items-center gap-1">
          <SearchBox
            value={queryParam ?? ""}
            onChange={(q) => {
              setQueryParam(q.trim() ? q : null);
              clearSelection();
            }}
            placeholder="Search titles, bodies"
            label="Search this product's todos"
            className="min-w-0 flex-1"
          />
          <TodoFilter
            kinds={wantedKinds}
            kindCounts={kindCounts}
            onKinds={(next) => {
              setKindFilter(next.length ? next.join(",") : null);
              clearSelection();
            }}
            people={people}
            epics={epicFilter}
          />
        </div>
        <ActiveFilters
          kinds={wantedKinds}
          onKinds={(next) => setKindFilter(next.length ? next.join(",") : null)}
          people={people}
          epics={epicFilter}
        />
        {filter === "closed" && closedPending ? (
          <Loading failure={closedFailure} name="The closed todos" />
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {narrowed
              ? `Nothing ${filter} matches that ${matching !== null ? "search" : "filter"}.`
              : filter === "open"
                ? "Nothing open. The single home of unfinished intent — a session puts its loose ends to you before any of them lands here."
                : filter === "scheduled"
                  ? "Nothing scheduled."
                  : filter === "iced"
                    ? "Nothing iced."
                  : "Nothing closed yet."}
          </p>
        ) : (
          <div ref={listRef} className="flex flex-col gap-1">
            {(() => {
              const row = (t: ListedTodo, inContainer: boolean) => (
                <TodoRow
                  key={t.id}
                  todo={t}
                  epic={inContainer ? undefined : todoEpic[t.ref]}
                  onOpenEpic={onRowEpic}
                  needs={todoNeeds[t.ref]?.needs}
                  live={todoSessions[t.ref] ?? null}
                  classifying={classifying.has(t.ref)}
                  selected={marked?.id === t.id}
                  onSelect={onRowSelect}
                />
              );
              // The closed half is the long one, so it is windowed: only the
              // rows near the viewport are mounted (AFK-725). The others stay
              // whole, so browser find still reaches every row of them.
              if (filter === "closed") {
                return (
                  <Virtualizer data={rows} scrollRef={panelRef} startMargin={startMargin}>
                    {(t) => (
                      <div key={t.id} className="pb-1">
                        {row(t, false)}
                      </div>
                    )}
                  </Virtualizer>
                );
              }
              return items.map((item) => {
              if (item.kind === "todo") return row(item.todo, false);
              return (
                <EpicContainer
                  key={item.epic.id}
                  epic={item.epic}
                  here={productId}
                  selected={namedEpic?.id === item.epic.id}
                  collapsed={folded(item)}
                  onSelect={() => selectEpic(item.epic.ref)}
                  onToggle={() => toggleEpic(item.epic.ref)}
                >
                  {item.members.map((t) => row(t, true))}
                </EpicContainer>
              );
              });
            })()}
            {/* The closed half loads as you scroll (AFK-724). */}
            {filter === "closed" && closedMore && (
              <LoadMoreRow onLoad={closedMore.load} loading={closedMore.loading} />
            )}
          </div>
        )}
      </div>

      {separator}

      <div
        className={`min-w-0 flex-1 flex-col overflow-hidden lg:flex ${
          drilledIntoTodo ? "flex" : "hidden"
        }`}
      >
        {/* The way back sits where the tab strip does — the same drill-in
            idiom the docs tree uses. */}
        <DrillInRow label="Todos" href={listHref} onUp={() => window.history.pushState(null, "", listHref)} />
        <div className="min-h-0 flex-1 overflow-y-auto p-3 [scrollbar-gutter:stable]">
          {namedEpic ? (
            <EpicPaneLoader
              key={namedEpic.id}
              refId={namedEpic.ref}
              here={productId}
              actions={actions}
              onChanged={onChanged}
            />
          ) : missingEpicRef ? (
            <p className="text-sm text-muted-foreground">
              <RefText text={missingEpicRef} /> is not an epic on this
              product.
            </p>
          ) : selected ? (
            <TodoDetail
              key={selected.id}
              todo={selected}
              // A row the list sent draws the pane's reading, which carries what
              // Place brings along (AFK-1769). A todo held whole was read with its
              // pane, whose maps are whole, so its reading is read off them.
              reading={
                "body" in selected
                  ? readingOf(
                      { todoSessions, todoDocs, todoFiledBy, todoNeeds, todoPlacing, todosClassifying, todoEpic, todoEpicHidden, todoAmends, todoAgreement } as ReadingMaps,
                      selected.ref,
                    )
                  : undefined
              }
              actions={actions}
              places
              onOpenEpic={openEpic}
              alone
              openAlone
            />
          ) : missingTodoRef && resolving ? (
            <Loading />
          ) : missingTodoRef ? (
            <p className="text-sm text-muted-foreground">
              <RefText text={missingTodoRef} /> is not a todo
              on this product.
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** What the list draws: a todo's row, or an epic's container with its members inside. */
type BoardItem =
  | { kind: "todo"; todo: ListedTodo }
  | { kind: "epic"; epic: EpicSummary; members: ListedTodo[] };

function flat(todo: ListedTodo): BoardItem {
  return { kind: "todo", todo };
}

/**
 * The Open half as the list draws it (AFK-208): newest filed first, with
 * each epic's members gathered into one container at the place of its
 * newest filed member, newest filed first inside. The rows arrive already filtered, so a
 * container holds only what matches, and an epic none of whose members
 * match is not drawn. A todo whose epic the board was not sent reads flat.
 */
export function groupByEpic(
  rows: ListedTodo[],
  todoEpic: Record<string, TodoEpic>,
  epicByRef: Map<string, EpicSummary>,
): BoardItem[] {
  const items: BoardItem[] = [];
  const containers = new Map<string, ListedTodo[]>();
  for (const todo of rows) {
    const epic = epicByRef.get(todoEpic[todo.ref]?.ref ?? "");
    if (!epic) {
      items.push(flat(todo));
      continue;
    }
    const members = containers.get(epic.ref);
    if (members) {
      members.push(todo);
    } else {
      const fresh = [todo];
      containers.set(epic.ref, fresh);
      items.push({ kind: "epic", epic, members: fresh });
    }
  }
  return items;
}

/**
 * Which of the list's four halves a todo is in. Scheduled and iced are
 * readings of an open todo, not states (AFK-153, AFK-201), so it is decided
 * here once rather than by four filters that each have to remember it.
 */
function halfOf(todo: ListedTodo): "open" | "iced" | "scheduled" | "closed" {
  if (todo.state === "closed") return "closed";
  if (isScheduled(todo)) return "scheduled";
  return isIced(todo) ? "iced" : "open";
}

/**
 * The todo a Todos path names (AFK-833): `<base>/<ref>`, or null at `<base>`.
 * Written as `useUrlState` writes a param, through the history Next patches,
 * so a selection changes the URL without a navigation, and the list, its
 * scroll and its loaded pages stay where they are. The query rides along.
 */
export function useTodoPath(
  base: string,
): [string | null, (ref: string | null, history?: "push" | "replace") => void] {
  const pathname = usePathname() ?? "";
  const ref = pathname.startsWith(`${base}/`)
    ? decodeURIComponent(pathname.slice(base.length + 1).split("/")[0]) || null
    : null;
  const set = useCallback(
    (next: string | null, history: "push" | "replace" = "replace") => {
      const url = `${next ? `${base}/${encodeURIComponent(next)}` : base}${window.location.search}`;
      if (history === "push") window.history.pushState(null, "", url);
      else window.history.replaceState(null, "", url);
    },
    [base],
  );
  return [ref, set];
}

/** `?by=`'s counts with the unnamed hand filings counted as this one person's (a Mac's, AFK-1132). */
function foldUnnamed(by: Record<string, number>, personId: string): Record<string, number> {
  const { [BY_UNNAMED]: unnamed = 0, ...rest } = by;
  return { ...rest, [personId]: (rest[personId] ?? 0) + unnamed };
}

/** Everything `?kind=` may name: the five, plus the rows with no answer. `parseKindFilter` reads it. */
const KIND_VALUES = [...TODO_KINDS, NO_KIND] as const satisfies readonly KindFilter[];

/** One end of a needs edge, as the board is sent it. */
type TodoNeedList = ProductTodoMaps["todoNeeds"][string]["needs"];

/** A row that needs nothing — most of them. */
const NO_UNMET: TodoNeedList = [];

/** A todo with no needs edges either way, for the pane. */

/**
 * The master row, laid out as Jira lays a card (AFK-186): two lines on a card whose own ground says whether anything is working on
 * it (AFK-79).
 *
 * **Line 1 is the full title, and nothing else.** It starts at the left margin
 * and has the card's whole width. **Line 2 is the band**: the kind glyph, the
 * ref, `Won't do`, and at the far end the day a scheduled todo returns and
 * what it needs that is not done (AFK-170), in that fixed order — glyph then
 * key, as Jira reads. The band is always there, so every row is the same
 * height for the same title: 62px for a one-line title, at every state.
 *
 * **Between the two, where it is in an epic and not drawn inside its
 * container, is the epic's pill** (AFK-208), on a line of its own; a row in no
 * epic, and a row in a container, has no such line. It is the one colour the
 * row carries, so the glyph on the band drops to grey beside it. A press on
 * it opens the epic's pane and stops at the pill, rather than also selecting
 * the row.
 *
 * What the row stopped saying, and where it is said instead: who filed it
 * (the filter panel and the pane's filed-by chip), which jobs have run (the
 * pane's sessions list), `needs you` and what the session says it is doing
 * (the ground, and the session pane), and that Start was pressed on it
 * (Activity). A parked on-Activity row reads like any other row here; that
 * trade was named when the play glyph went.
 *
 * The title is `line-clamp-3` — a ceiling so one pathological title cannot
 * push a card to 160px, not a truncation any real title has reached.
 *
 * **Liveness is the card's background; selection is its border.** Two
 * channels, never the same one, which is the only reason a selected live row
 * can show both with neither ambiguous — nothing here tints a border and
 * nothing here paints a selected card. Mauve is working, peach is needs you,
 * and the peach is the whole of that word. A closed todo can still have a
 * session running on it, so it washes too, under its struck, muted title.
 *
 * A plain click selects; the row is a link to the todo on its own page, so
 * ⌘-click opens it alone (AFK-833). There is no handle: the order is Plan's, and moving a
 * todo in it is Plan's (AFK-200). A closed row says which outcome it was.
 */
/**
 * A scheduled row's day and how far off it is. Its own component so the
 * minute tick redraws the mark and not the memoised row (AFK-785): a board
 * left open overnight moves "in 2 days" to "in 1 day" with nothing refetched.
 */
function ScheduledMark({ day }: { day: string }) {
  useMinuteTick();
  return (
    <span className="flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
      <Calendar aria-hidden className="size-2.5" />
      {formatDay(day)} · {untilDay(day)}
    </span>
  );
}

/** How long an iced row has been put off, kept current as `ScheduledMark` is. */
function IcedMark({ icedAt }: { icedAt: string }) {
  useMinuteTick();
  return (
    <span className="flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
      <Snowflake aria-hidden className="size-2.5" />
      iced {icedFor(icedAt)}
    </span>
  );
}

const TodoRow = memo(function TodoRow({
  todo,
  epic,
  onOpenEpic,
  live = null,
  needs = NO_UNMET,
  classifying = false,
  selected = false,
  onSelect,
}: {
  todo: ListedTodo;
  /** The epic it is in — its pill, where the row is not inside the epic's container. */
  epic?: TodoEpic;
  /** Open the epic in place: true when it could, and the pill's link does not go. */
  onOpenEpic?: (epic: TodoEpic) => boolean;
  /** The session on it right now, or null — the row's ground (AFK-266). */
  live?: { status: SessionStatus; rest: SessionRest | null; asks: number } | null;
  /** What it needs, done or not — the far-end mark is what is not done. */
  needs?: TodoNeedList;
  /** afk is reading this row right now. */
  classifying?: boolean;
  selected?: boolean;
  /** Named by ref, so one handler serves every row and a memoised row keeps it. */
  onSelect?: (ref: string) => void;
}) {
  const closed = todo.state === "closed";
  // What an open row needs that is not done — its mark. A closed row needs
  // nothing any more, whatever its edges say.
  // The mark shows what it still needs, a parked card included (AFK-1921).
  const unmet = outstandingNeeds(todo, needs);
  const you = useYou();
  const ground = sessionWash(live?.status ?? "ended", live?.rest, live?.asks ?? 0, you?.id) || "bg-secondary";
  return (
    <div
      // A plain click selects in place, and stops the link under it going; a
      // modified one is left to the link, which opens the todo alone.
      onClick={(e) => {
        if (!onSelect || !plainClick(e)) return;
        e.preventDefault();
        onSelect(todo.ref);
      }}
      // Its pane's read, ahead of the click (AFK-724): a row carries no body.
      onMouseEnter={() => prefetchTodo(todo.ref)}
      className={`relative flex items-start gap-1.5 rounded-lg border px-3 py-2 ${ground} ${
        selected ? "border-primary" : "border-border"
      } ${onSelect ? "cursor-pointer" : ""}`}
    >
      {/* The row is a link to the todo on its own page (AFK-833), stretched
          over the card so ⌘-click and middle-click open it in a tab; a plain
          click selects it in place. The epic's pill sits above it, so a link
          never holds another control. */}
      <a
        href={`/todos/${encodeURIComponent(todo.ref)}`}
        aria-label={`${todo.ref} ${todo.title}`}
        aria-current={selected ? "true" : undefined}
        onFocus={() => prefetchTodo(todo.ref)}
        className="absolute inset-0 rounded-lg focus-visible:outline-2 focus-visible:outline-ring"
      />
      <div className="pointer-events-none min-w-0 flex-1">
        {/* Line 1 — the title, and nothing else. */}
        <p className={`line-clamp-3 wrap-anywhere text-sm ${closed ? "text-muted-foreground line-through" : ""}`}>
          {todo.title}
        </p>
        {/* Line 2, only where it wears its epic's pill — that pill, alone
            (AFK-208). No line at all otherwise. */}
        {epic && (
          <div className="pointer-events-auto relative mt-1.5 flex min-h-[18px] w-fit items-center">
            <EpicPillLink epic={epic} onOpen={onOpenEpic} />
          </div>
        )}
        {/* The band. One line for everything the row says *about* the todo,
            in a fixed order so the eye learns where to look: what kind of
            work it is, what it is called, whether it was abandoned, and at
            the far end what stands between it and being work. It wraps rather
            than truncates, and in practice does not: a glyph and a ref are
            80px of the 152px band a 220px column leaves. */}
        <div className="mt-1.5 flex min-h-[18px] flex-wrap items-center gap-1.5">
          {/* Its kind (AFK-3404): a mark, not a control, under the row's link
              like the rest of the band, so afk's reason is the pane's to say
              (AFK-3243). Grey beside a pill, so the row carries one colour. */}
          <TodoKindGlyph todo={todo} classifying={classifying} muted={Boolean(epic)} />
          <RefChip refId={todo.ref} icon={false} />
          {/* Only the undelivered outcome is worth a word: "done" is what a
              closed todo already reads as. */}
          {closed && todo.outcome === "wont_do" && (
            <Badge
              className="shrink-0 border border-border bg-transparent text-2xs uppercase tracking-wide text-muted-foreground"
            >
              Won&apos;t do
            </Badge>
          )}
          {/* The band's far end, where the eye goes for "what about it" —
              pushed right as one group, so two marks never split the slack
              between them. */}
          {(isScheduled(todo) || isIced(todo) || unmet.length > 0) && (
            <span className="ml-auto flex shrink-0 items-center gap-1.5">
              {/* When a scheduled todo becomes work: the day, and how far off.
                  A row only Scheduled draws, so it never crowds an open one. */}
              {isScheduled(todo) && <ScheduledMark day={todo.surfacesOn!} />}
              {/* How long it has been put off. A row only the Icebox draws. */}
              {isIced(todo) && <IcedMark icedAt={todo.icedAt!} />}
              {/* What it needs that is not done (AFK-170). */}
              <NeedsMark unmet={unmet} />
            </span>
          )}
        </div>
      </div>
    </div>
  );
});

/**
 * An epic's pane, read whole when it opens (AFK-724): the board's containers
 * carry only its counts, so its words, members and documents come from
 * `/api/epics/[id]`.
 */
function EpicPaneLoader({
  refId,
  here,
  actions,
  onChanged,
}: {
  refId: string;
  here: string;
  actions: TodoActions;
  onChanged: () => void;
}) {
  const { data: epic, failure, refresh } = useDetail<ProductEpic>(`/api/epics/${encodeURIComponent(refId)}`);
  if (!epic) return <Loading failure={failure} />;
  return (
    <EpicPane
      epic={epic}
      here={here}
      actions={actions}
      onChanged={() => {
        onChanged();
        return refresh();
      }}
    />
  );
}
