"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { failureOf, usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";
import { Virtualizer } from "virtua";
import { Briefcase, PanelRight, Reply } from "lucide-react";
import { useRouter } from "next/navigation";
import { wakeLine, type WhereClient } from "@/lib/domain/activity";
import { type DocWithWriter } from "@/lib/domain/documents";
import { type EffortLevel } from "@/lib/domain/effort";
import { explorationNeedsYou, isLiveStatus, isRoleJob, REST_WORD, type Exploration, type ExplorationPlace, type RestState, type SessionStatus } from "@/lib/domain/sessions";
import { promptBeneath } from "@/lib/wakes";
import type { AttachmentUpload } from "@/lib/attachments";
import { isCompactViewport, useDetail, useUrlState, type UrlHistoryMode } from "@/lib/client-data";
import type { StagePayload } from "@/lib/domain/demo-deck";
import Loading from "./Loading";
import LoadMoreRow from "./LoadMoreRow";
import { useMinuteTick, useStableCallback, useStartMargin } from "./windowed";
import { useLiveSession } from "@/lib/session-client";
import { HereStack, PersonAvatar } from "./PersonAvatar";
import { useYou } from "./you-context";
import { statusWordFor, waitsOn } from "@/lib/waiting-on";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import SessionPanel from "./SessionPanel";
import { ScreenHost } from "./Screens";
import Stage from "./Stage";
import DocByline, { DocDescription } from "./DocByline";
import { clearDocView, DOC_VIEW_KEYS, DocTabs, useDocBack } from "./DocHistory";
import ExplorationDetailsPane, { useDetailsLive, type RowRead } from "./ExplorationDetails";
import type { HereView } from "@/lib/domain/delivery-chains";
import {
  ageWords,
  SessionComposer,
  SessionHeader,
  SessionStatusDot,
  SessionStrip,
} from "./SessionChrome";
import { sessionWash } from "./session-wash";
import { SESSION_PARAM, useSessionUrlState } from "./SessionPane";
import { InPlaceBack, useHrefWithout } from "./BackControl";
import { useChosenSize, useSplitter } from "./Splitter";
import FilterChip from "./FilterChip";
import SearchBox from "./SearchBox";
import RefChip from "./RefChip";
import { plainClick } from "./EpicPill";
import { matchesPlace, scopePlaces, type ExplorationPlaces } from "@/lib/exploration-places";
import type { PageScope } from "@/lib/scope";
import { EXPLORATIONS_LIST } from "@/lib/title-rows";
import { clearDraft } from "@/lib/drafts";
import { useDraft } from "./useDraft";
import RefText from "./RefText";
import { useWrite, useWriter } from "./useWrite";
import { roleScopeOf } from "./SightProvider";
import WherePicker, {
  sameWhere,
  useWhereMemory,
  wherePlaceExists,
  type WhereValue,
} from "./WherePicker";

/** The chat's floor beside the list and Details, and the 1px its divider's hairline takes. */
const CHAT_FLOOR = 360 + 1;

/** The column's splitter: the todo master column's bounds, under a key of its own. */
const SPLITTER = {
  axis: "x",
  side: "start",
  ...EXPLORATIONS_LIST,
  storageKey: "afk.explorationsWidth",
  otherMin: CHAT_FLOOR,
  label: "Resize the explorations list",
} as const;

/**
 * The details pane's splitter (AFK-231): the list column's numbers, on the
 * other side, under a key of its own. `otherMin` is the chat's floor; each
 * splitter adds the other column to it, so the chat keeps 360 with both open
 * (AFK-8427). The list counts Details at the width chosen for it, and Details
 * counts the list as drawn, so the list gives way first as the page narrows,
 * and neither divider narrows a column it doesn't border.
 */
const DETAILS_SPLITTER = {
  axis: "x",
  side: "end",
  min: 220,
  max: 640,
  initial: 300,
  storageKey: "afk.explorationDetailsWidth",
  otherMin: CHAT_FLOOR,
  label: "Resize the details pane",
} as const;

/**
 * The page's own width below which an exploration open with Details shows
 * one at a time with the list, as below `lg` (AFK-8427): the list at its
 * smallest, the chat at its floor and Details at its smallest, each divider's
 * 1px between. The container queries below spell it `802px`, since Tailwind
 * reads classes as written.
 */
export const EXPLORATIONS_SPLIT = EXPLORATIONS_LIST.min + 1 + CHAT_FLOOR + DETAILS_SPLITTER.min;

/** Whether the details pane is open beside the chat, per viewer. */
const DETAILS_OPEN_KEY = "afk.explorationDetailsOpen";

/**
 * The stage's own transcript column (AFK-379): a product manager session has
 * no details pane to toggle, so this is the one splitter its own layout
 * uses — the conversation beside the stage at `lg`, under a key of its own
 * so a viewer's choice here never fights the ordinary details pane's.
 */
const STAGE_SPLITTER = {
  axis: "x",
  side: "end",
  min: 280,
  max: 640,
  initial: 380,
  storageKey: "afk.stageTranscriptWidth",
  otherMin: 360,
  label: "Resize the conversation",
} as const;

/**
 * Where the last exploration was started, per viewer.
 */
const WHERE_KEY = "afk.explorationWhere";

const PLACEHOLDER = "Explore an idea, a question, a hunch…";

/**
 * What the screen says where a transcript would be, and under the composer on
 * a phone. It carries what only a client-level exploration can do, because
 * with the client page's Explorations entry gone this is the only place the
 * app says a product can be captured from a conversation.
 */
const HINT =
  "An exploration starts from a prompt, not a todo. Ask a question, think " +
  "something through, have a design drawn, which afk stores beside the work it " +
  "is for. Pick where it runs: a product, " +
  "and it works that workspace; or a whole client, where it can capture an ask " +
  "as a new product and write the client's documents. Loose ends come to you " +
  "before they become todos. Nothing here goes on Activity.";

/** What the pane says beside a list with rows in it and none picked (AFK-2000). */
const PICK = "Pick an exploration to read it.";

/** The column's three lists (AFK-1591). */
const PLACE_LABEL: Record<ExplorationPlace, string> = {
  open: "Open",
  delivering: "Delivering",
  done: "Done",
};

/** What a list says with nothing in it. */
const EMPTY: Record<ExplorationPlace, string> = {
  open: "Nothing open. No exploration here is waiting on you or talking with you now.",
  delivering: "Nothing delivering. No exploration here has work it filed still open.",
  done: "Nothing done yet.",
};

/** What a list says when a search leaves nothing in it (AFK-1594), as Todos says it. */
const NO_MATCH: Record<ExplorationPlace, string> = {
  open: "Nothing open matches that search.",
  delivering: "Nothing delivering matches that search.",
  done: "Nothing done matches that search.",
};

/** What a row says a session is doing, in a word, before a verdict refines it. */
export const STATUS_WORD: Record<SessionStatus, string> = {
  starting: "starting",
  running: "working",
  retrying: "retrying",
  compacting: "compacting",
  awaiting_permission: "awaiting input",
  idle: "idle",
  ended: "ended",
  error: "error",
};

/**
 * The same word, with the rest verdict read in where there is one (AFK-266).
 *
 * `idle` is the only live status it touches, and it is the only one worth
 * touching: the other six are exact from the stream, and `idle` on its own
 * says a turn ended and nothing more. A row and the details pane beside it
 * ask this, so they cannot say different words about the same session.
 *
 * An exploration that has ended says where it sits (AFK-1591): one still in
 * Open says what its last rest left with you, *needs you* or *stalled*, and
 * the others *delivering* or *done*. `place` absent (a role's session, which
 * no list sorts) reads as it always did.
 */
export function explorationWord(
  status: SessionStatus,
  rest: { state: RestState } | null | undefined,
  asks: number,
  standing?: { place?: ExplorationPlace; lastRest?: RestState | null } | null,
): string {
  // A stored card (AFK-588) is a question to you, whatever the turn that
  // raised it rests on — and that turn rests `waiting`.
  if (asks > 0) return REST_WORD.needs_you;
  if (!isLiveStatus(status) && standing?.place) {
    if (standing.place === "open") return REST_WORD[standing.lastRest ?? "needs_you"];
    return standing.place;
  }
  return status === "idle" && rest ? REST_WORD[rest.state] : STATUS_WORD[status];
}

/**
 * The composer's Start (AFK-11246): whether its write is out, the last
 * press's refusal, drawn under the composer until Start is pressed again,
 * and the key bumped after a start, to remount the composer empty.
 */
function useStartPress() {
  const [starting, setStarting] = useState(false);
  const { failure, saying } = usePressFailure();
  const [composerKey, setComposerKey] = useState(0);
  return { starting, setStarting, failure, saying, composerKey, setComposerKey };
}

/**
 * Explorations: the sessions started from a prompt at an altitude above a
 * todo — a product's, or a client's (AFK-148). Questions, deep dives,
 * designs, plans: work whose outcome is unknown when it is typed, and so is
 * not a todo.
 *
 * A column in the todo master column's idiom — the composer at its head, then
 * `Open` / `Delivering` / `Done` (AFK-1591), then one row per session — beside the selected one's
 * transcript, which fills the rest, and — behind the header's Details toggle
 * — a details pane on its right (AFK-231): what the exploration is and what
 * it has made, as each thing stands now. The transcript stays the detail of
 * *how*; the pane is the place that says what came of it, which the row's
 * band, capped and stateless, cannot. No rank and no drag: an exploration is
 * left rather than parked, and where it sits is when it was born. None of
 * them is on Activity: AFK-151 put them there in an Explore column (ADR
 * 0013), and AFK-216 took them off again, back to the first rule.
 *
 * **Every place at once, since AFK-323.** This was one product's list, or one
 * client's, and the page you were on said which. Now it is all of them, so
 * each row's band says where it belongs and the composer has to ask: the
 * where-picker leads its footer, ahead of the model, because where is settled
 * before which model and a prompt that started somewhere you did not mean is
 * not undone by ending it. With nothing remembered the chip reads
 * `Choose where…` and Start stays off — never a silent default.
 *
 * The filter mirrors that picker, and narrowing it to one place is how a
 * product's own explorations are read now that its page has no tab for them.
 * A one-place filter also moves the picker: typing under a lens usually means
 * typing about what is under it. It moves it rather than locking it, so
 * starting one elsewhere is still a click away.
 *
 * The selection is `?session=`, as it is for every session surface, so a link
 * from the bell or a push lands on the one it names — and the filter follows
 * it, as the todo board's does: a link to an ended exploration shows the
 * ended half, and one to a place the filter excludes shows that place. With
 * nothing named, nothing is selected, at any width (AFK-2000): opening a row
 * streams its transcript, and a stream marks the exploration's rest read, so
 * the page's load opening the top row would read it for you. Beside a list
 * with rows in it the pane asks for a pick, as Activity's does; beside an
 * empty one it keeps the hint, since nothing there can be picked.
 *
 * Below `lg` the column is the screen. A tapped row opens its transcript as
 * the full-screen overlay every session surface uses, pushed so Back closes
 * it, and while anything is open a strip under the column says so. There
 * the details pane is a sheet over the chat, opened by the same toggle and
 * never on its own: it would cover what was tapped into.
 *
 * A draft the selected exploration keeps (AFK-234) opens in the transcript's
 * place, named in `?doc=` beside `?session=` — which is where every `doc:`
 * link to one lands, through the /sessions resolver. The host page owns
 * `?doc=`, because it already reads it for its own documents; this column
 * only shows one that its selected exploration owns, and otherwise leaves it
 * be.
 */
export default function Explorations({
  scope,
  sessions: rows,
  places,
  counts,
  search,
  more,
  loaded,
  failure = null,
  refresh,
  doc,
  onSelectDoc,
}: {
  /** The switcher's scope (AFK-829): which places are on show, and where the picker starts. */
  scope: PageScope;
  /** Every exploration the host's poll holds, newest first by birth. */
  sessions: Exploration[];
  /** Where one can be started: the picker's rows, and the filter's. */
  places: WhereClient[];
  /** How many each list holds at the scope, loaded or not (AFK-724, AFK-1591). */
  counts: Record<ExplorationPlace, number>;
  /**
   * The search under the chips (AFK-1594), kept in `?q=` by the host. The
   * server cuts Delivering and Done to its matches; Open comes whole, and
   * `unmatched` names the rows of it the search leaves out. `active` once the
   * server has answered one.
   */
  search: { value: string; onChange: (q: string) => void; active: boolean; unmatched: Set<string> };
  /** Delivering's and Done's page before the ones loaded, where there is one. */
  more: Record<Exclude<ExplorationPlace, "open">, { load: () => void; loading: boolean } | null>;
  /** False before the host's first answer — an empty list is not yet "none". */
  loaded: boolean;
  /** Why the host's first read failed, while it has no answer (AFK-4652): the list says so in place of its words. */
  failure?: string | null;
  /** Re-read the host's poll now, after a start or an end; resolves once it has. */
  refresh: () => unknown;
  /** The host's open document (`?doc=`), kept fresh by its `useDoc`. */
  doc: DocWithWriter | null;
  onSelectDoc: (id: string | null, history?: UrlHistoryMode) => void;
}) {
  const [param, setParam] = useSessionUrlState();
  // Which list, in ?explorations= — and absent until someone presses one, so
  // the column can open on the first with something in it (AFK-1591).
  const [listFilter, setListFilter] = useUrlState<ExplorationPlace>(
    "explorations",
    null,
    ["open", "delivering", "done"] as const,
  );
  // Which places are on show: the scope's (AFK-829). A client's is its own
  // explorations and its live products'; a product's is its own.
  const filter: ExplorationPlaces = useMemo(() => scopePlaces(scope), [scope]);
  const { starting, setStarting, failure: startFailure, saying, composerKey, setComposerKey } = useStartPress();
  const [detailsOpen, setDetailsOpen] = useDetailsOpen();
  // Details shows beside the chat only with an exploration open.
  const withDetails = param !== null && detailsOpen;
  // Each column's splitter keeps the chat's floor past the other column, in
  // the same render: the list counts Details at its chosen width, so it gives
  // way first, and Details counts the list as drawn.
  const detailsChosen = useChosenSize(DETAILS_SPLITTER);
  const { size: width, extent, panelRef, separator } = useSplitter({
    ...SPLITTER,
    otherMin: SPLITTER.otherMin + (withDetails ? 1 + detailsChosen.chosen : 0),
  });
  // Too narrow for all three, the list steps aside (the container queries
  // below), and Details has only the chat beside it.
  const alone = withDetails && !!extent && extent < EXPLORATIONS_SPLIT;
  const details = useSplitter(
    { ...DETAILS_SPLITTER, otherMin: DETAILS_SPLITTER.otherMin + (alone ? 0 : 1 + width) },
    detailsChosen,
  );
  // From `lg`, the classes that show one at a time on a page too narrow for
  // the list, the chat and Details; below `lg` it is one at a time anyway.
  const listAside = withDetails ? "lg:@max-[802px]/explorations:hidden" : "";
  // Below `lg` an open session is a full-screen drill-in, and its back names
  // the list (AFK-986).
  const listHref = useHrefWithout(SESSION_PARAM, "doc");

  const named = param !== null ? rows.find((r) => r.id === param) : undefined;
  // Which list shows while a row is open is settled when it opens (AFK-2460):
  // the list it was in then. A change of its place while you are in it
  // leaves the chip and the row's slot alone, and only its word says where
  // it now sits; opening another row, pressing a chip or reloading puts it
  // where it now belongs.
  const [held, setHeld] = useState<{ id: string; place: ExplorationPlace } | null>(null);
  const namedPlace = named?.place;
  useEffect(() => {
    if (param === null) setHeld(null);
    else if (namedPlace && held?.id !== param) setHeld({ id: param, place: namedPlace });
  }, [param, namedPlace, held]);
  const placeOf = (r: Exploration): ExplorationPlace => listedPlace(r, held, param);
  // The place filter narrows the list, and the row you are looking at is
  // never one of the things it takes away: a link into an exploration the
  // filter excludes opens it and leaves it in the list, where its band says
  // which place it came from. Clearing the filter instead would undo a lens
  // nobody asked to drop.
  const inPlace = rows.filter((r) => r.id === param || matchesPlace(r.where, filter));
  // Where each sits is the read's (AFK-1591): the rule is the server's.
  const lists: Record<ExplorationPlace, Exploration[]> = {
    open: inPlace.filter((r) => placeOf(r) === "open" && (r.id === param || !search.unmatched.has(r.id))),
    delivering: inPlace.filter((r) => placeOf(r) === "delivering"),
    done: inPlace.filter((r) => placeOf(r) === "done"),
  };
  const open = lists.open;
  const half: ExplorationPlace = named
    ? placeOf(named)
    : (listFilter ?? (["open", "delivering", "done"] as const).find((p) => lists[p].length > 0) ?? "open");
  const shown = lists[half];
  const pages = half === "open" ? null : more[half];
  const selectedId = param;
  const expanded = param !== null;
  // The header's history reads newest-first off the order sessions were born,
  // not the order this column sorts them in.
  const byBirth = [...rows].sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  /* --- the where-picker's value ------------------------------------------
   *
   * Three things can say where the next exploration goes, in this order of
   * standing: what you last picked here, what the filter narrowed to, and
   * what you last *started* one in. Nothing at all is a fourth state and it
   * is the one that matters — `Choose where…`, Start off, no silent default.
   *
   * `picked` is held rather than derived because the filter must be able to
   * move the value without taking the choice away: narrowing to one place
   * sets it, and a pick after that stands until the filter narrows again. A
   * place that has since been archived is not a place, so a remembered or
   * filtered value that no longer exists falls back to asking.
   */
  const { remembered, remember, loaded: memoryLoaded } = useWhereMemory(WHERE_KEY);
  const [picked, setPicked] = useState<WhereValue | null>(null);
  const followed: WhereValue | null =
    scope.scope.kind === "all" ? null : { id: scope.scope.id, altitude: scope.scope.kind };
  // What the filter last narrowed to, so its *change* is what moves the
  // picker rather than its standing value — otherwise a pick made under a
  // one-place filter would be overwritten on the next render.
  const followedRef = useRef<WhereValue | null>(null);
  useEffect(() => {
    if (sameWhere(followedRef.current, followed)) return;
    followedRef.current = followed;
    if (followed) setPicked(followed);
  }, [followed]);

  // The start box's draft (AFK-3092), per scope of this page: the box keeps
  // its text, dials and files under `startDraft`, and the where pick is kept
  // beside it here. Restored after the filter has had its say, so a kept pick
  // stands over it.
  const startDraft = `start:${scope.scope.kind === "all" ? "all" : `${scope.scope.kind}:${scope.scope.id}`}`;
  const whereDraft = useDraft(`${startDraft}:where`, (kept) => {
    const w = kept.extra?.where as Partial<WhereValue> | undefined;
    if (typeof w?.id === "string" && (w.altitude === "product" || w.altitude === "client")) {
      setPicked({ id: w.id, altitude: w.altitude });
    }
  });
  const saveWhere = whereDraft.save;
  const pick = useCallback(
    (w: WhereValue | null) => {
      setPicked(w);
      saveWhere("", w ? { where: w } : undefined);
    },
    [saveWhere],
  );

  // Starting one is a Member's at the place (AFK-1267), as POST /api/explorations' need
  // says at the place its body names: the picker offers only those, and a
  // Viewer of every place gets no box at all.
  const writer = useWriter();
  const steersAt = useCallback((w: WhereValue) => writer("POST", "/api/explorations", { kind: w.altitude, id: w.id }) !== null, [writer]);
  const startable = useMemo(
    () =>
      places
        .map((c) => ({ ...c, products: c.products.filter((p) => steersAt({ id: p.id, altitude: "product" })) }))
        .filter((c) => c.products.length > 0 || steersAt({ id: c.id, altitude: "client" })),
    [places, steersAt],
  );
  const where = [picked, remembered].find((w) =>
    wherePlaceExists(startable, w, true) && steersAt(w!),
  ) ?? null;

    /**
   * Beside the list it is only a selection; below `lg` it is a screen Back
   * undoes. Selecting a row shows its transcript, so a draft another row had
   * open goes.
   */
  const select = useCallback(
    (id: string) => {
      const compact = isCompactViewport();
      onSelectDoc(null);
      setParam(id, compact ? "push" : "replace");
    },
    [setParam, onSelectDoc],
  );

  const start = useCallback(
    async (
      prompt: string,
      model?: string,
      attachments?: AttachmentUpload[],
      effort?: EffortLevel | null,
    ) => {
      // The composer's Start is off without one, so this cannot fire; the
      // guard is here because `where` is what makes the body valid and a
      // request that guessed would start a session in the wrong workspace.
      const send = where && writer("POST", "/api/explorations", { kind: where.altitude, id: where.id });
      if (!where || !send) return;
      setStarting(true);
      // A refusal reads under the composer (AFK-11246); Starting… holds until the list's read after it lands.
      try {
        const res = await saying("Could not start the exploration", send<{ id: string }>({
          body: { ...where, attachId: where.id, prompt, model, attachments, effort },
        }));
        if (!res.ok) return;
        // Remembered on the start, not on the pick: the habit worth keeping is
        // where you work, and picking is sometimes just looking.
        remember(where);
        // The draft goes before the remount, so the box comes back empty.
        clearDraft(startDraft);
        clearDraft(`${startDraft}:where`);
        setComposerKey((k) => k + 1);
        const read = refresh();
        setListFilter("open");
        select(res.data.id);
        await read;
      } finally {
        setStarting(false);
      }
    },
    [where, writer, saying, remember, refresh, setListFilter, select, startDraft],
  );

  // One handler for every row, fixed for the column's life, so a memoised
  // row skips a refetch that did not change it (AFK-725).
  const onRowSelect = useStableCallback(select);
  const listRef = useRef<HTMLDivElement>(null);
  const startMargin = useStartMargin(listRef, panelRef);

  // Ending the selected one is a Member's of its own scope (AFK-2771), where its row is listed; one
  // opened by `?session=` from a list not loaded yet is judged at the page's scope until it is: the
  // scope the server resolved, since the switcher's has no id until the status answers (AFK-4708).
  const selectedRow = selectedId ? rows.find((r) => r.id === selectedId) : undefined;
  const endSend = selectedId
    ? writer(
        "POST",
        `/api/sessions/${encodeURIComponent(selectedId)}/end`,
        selectedRow ? (selectedRow.scope ?? { kind: selectedRow.altitude === "client" ? "client" : "product", id: selectedRow.attachId }) : roleScopeOf(scope.scope),
      )
    : null;
  const end = useCallback(
    async (id: string) => {
      if (!endSend) return;
      const res = await endSend({ url: `/api/sessions/${encodeURIComponent(id)}/end` });
      await refresh();
      return failureOf("Could not end session", res);
    },
    [endSend, refresh],
  );

  return (
    <div className="@container/explorations flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* A session's screen takes the list's place while it is open (AFK-613). */}
        <ScreenHost>
        <div
          ref={panelRef}
          style={{ "--explorations-w": `${width}px` } as React.CSSProperties}
          className={`flex w-full min-w-0 shrink-0 flex-col gap-2 overflow-y-auto p-3 lg:w-[var(--explorations-w)] ${listAside}`}
        >
          {startable.length > 0 && (
          <SessionComposer
            key={composerKey}
            draftKey={startDraft}
            className="shrink-0"
            placeholder={PLACEHOLDER}
            starting={starting}
            // Off until somewhere is picked: the one thing worse than asking
            // where is starting somewhere you did not mean.
            blocked={!where && memoryLoaded}
            seedFor={where ? `${where.altitude}=${encodeURIComponent(where.id)}` : undefined}
            where={
              <WherePicker
                places={startable}
                value={where}
                onChange={pick}
                clients
                clientPickable={(id) => steersAt({ id, altitude: "client" })}
                disabled={starting}
              />
            }
            onStart={start}
          />
          )}
          <PressRefusal line={startFailure} className="shrink-0 px-1" />
          {rows.length === 0 && !search.value ? (
            // Beside the list the hint sits where the transcript would; on a
            // phone there is no beside, so it sits under the composer.
            // Before the first answer it says nothing of the list, or why that read failed (AFK-8506).
            loaded ? <p className="px-1 text-sm text-muted-foreground lg:hidden">{HINT}</p> : <Loading className="px-1" failure={failure} name="Explorations" />
          ) : (
            <>
              <div className="flex items-center gap-1">
                {(["open", "delivering", "done"] as const).map((place) => (
                  <FilterChip
                    key={place}
                    label={PLACE_LABEL[place]}
                    // Counted where each row sits now: the row held in its
                    // list while you are in it (AFK-2460) isn't counted there.
                    // Left out, not zero, until the host's first answer (AFK-8506).
                    n={loaded ? Math.max(lists[place].filter((r) => r.place === place).length, counts[place]) : null}
                    on={half === place}
                    onClick={() => {
                      setListFilter(place);
                      setParam(null);
                      onSelectDoc(null);
                    }}
                  />
                ))}
              </div>
              {/* Search, under the chips as on Todos (AFK-1594): it narrows
                  all three lists, and the chips count its matches. */}
              <SearchBox
                value={search.value}
                onChange={(q) => {
                  search.onChange(q);
                  setParam(null);
                }}
                placeholder="Search titles, prompts, refs"
                label="Search explorations"
                className="shrink-0"
              />
              {shown.length === 0 && !loaded ? (
                // A search opened by a link reads nothing of the lists until they are in (AFK-8506).
                <Loading failure={failure} name="Explorations" />
              ) : shown.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {search.active ? NO_MATCH[half] : EMPTY[half]}
                </p>
              ) : (
                <div ref={listRef} className="flex flex-col gap-1">
                  {half !== "open" ? (
                    // Delivering and Done are the long ones, so they are
                    // windowed: only the rows near the viewport are mounted
                    // (AFK-725). Open stays whole, and short, so browser find
                    // reaches it.
                    <Virtualizer data={shown} scrollRef={panelRef} startMargin={startMargin}>
                      {(row) => (
                        <div key={row.id} className="pb-1">
                          <ExplorationRow
                            row={row}
                            selected={row.id === selectedId}
                            onSelect={onRowSelect}
                          />
                        </div>
                      )}
                    </Virtualizer>
                  ) : (
                    shown.map((row) => (
                      <ExplorationRow
                        key={row.id}
                        row={row}
                        selected={row.id === selectedId}
                        onSelect={onRowSelect}
                      />
                    ))
                  )}
                  {/* Delivering and Done load as you scroll (AFK-724). */}
                  {pages && <LoadMoreRow onLoad={pages.load} loading={pages.loading} />}
                </div>
              )}
            </>
          )}
        </div>
        </ScreenHost>

        <div className={`contents ${listAside}`}>{separator}</div>

        {selectedId ? (
          <ExplorationSession
            key={selectedId}
            sessionId={selectedId}
            row={rows.find((r) => r.id === selectedId) ?? null}
            rowRead={{ loaded, failure }}
            chatClassName={chatClassName(expanded)}
            header={(toggle) => (
              <SessionHeader
                sessions={byBirth}
                loaded={loaded}
                failure={failure}
                more={more.done ?? more.delivering}
                activeId={selectedId}
                lead={
                  expanded && (
                    <InPlaceBack
                      label="Explorations"
                      href={listHref}
                      onUp={() => window.history.pushState(null, "", listHref)}
                      // Shown from `lg` too where the list steps aside.
                      className={withDetails ? "lg:@min-[802px]/explorations:hidden" : "lg:hidden"}
                    />
                  )
                }
                onSelect={(id) => {
                  onSelectDoc(null);
                  setParam(id);
                }}
                onEnd={endSend ? end : undefined}
                actions={toggle}
              />
            )}
            onRevived={refresh}
            detailsOpen={detailsOpen}
            onDetailsOpenChange={setDetailsOpen}
            detailsSplitter={details}
            doc={doc?.sessionId === selectedId ? doc : null}
            onSelectDoc={onSelectDoc}
            leaveRoles
          />
        ) : (
          <div className={chatClassName(expanded)}>
            {loaded && shown.length > 0 ? (
              <p className="flex min-h-0 flex-1 items-center justify-center p-3 text-center text-sm text-muted-foreground">
                {PICK}
              </p>
            ) : loaded && (
              <div className="flex flex-1 items-center justify-center overflow-y-auto px-6">
                <div className="flex max-w-sm flex-col items-center gap-3 text-center">
                  <span aria-hidden className="text-3xl text-primary">
                    ✻
                  </span>
                  <p className="text-sm text-muted-foreground">{HINT}</p>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Below `lg`, while anything is open: the one that needs you, else the
          top of the open list. Reversed because the strip's fallback is the
          last session it is handed — so the strip and the column name the same
          row, and since AFK-301 that row holds still instead of re-pointing
          at whichever session spoke last. */}
      {!expanded && open.length > 0 && (
        <div className="shrink-0 border-t border-border lg:hidden">
          <SessionStrip
            sessions={[...open].reverse()}
            activeId={null}
            onOpen={select}
            // An ended one still in Open needs you too (AFK-1591).
            needs={(s) => explorationNeedsYou(s as Exploration)}
            word={(s) => explorationWord(s.status, s.rest, s.asks ?? 0, s as Exploration)}
          />
        </div>
      )}
    </div>
  );
}

/**
 * The list a row is shown in (AFK-2460): the one it was in when it was
 * opened, while it stays open, else where it sits now.
 */
export function listedPlace(
  row: Pick<Exploration, "id" | "place">,
  held: { id: string; place: ExplorationPlace } | null,
  open: string | null,
): ExplorationPlace {
  return held && held.id === open && row.id === open ? held.place : row.place;
}

/** The chat's region: beside the list at `lg`, the full-screen overlay below it. */
function chatClassName(expanded: boolean): string {
  return `min-w-0 flex-1 flex-col overflow-hidden lg:static lg:z-auto lg:flex lg:pb-0 ${
    expanded
      ? // Over everything below `lg`, nav bar included — the same
        // overlay the session pane opens, padded past the home
        // indicator so the composer does not sit under it.
        "fixed inset-0 z-40 flex bg-background pb-[env(safe-area-inset-bottom)]"
      : "hidden"
  }`;
}

/**
 * Whether the details pane is open beside the chat: per viewer, in
 * localStorage, and open where nothing is stored — the three columns are the
 * screen as drawn. Read after mount, as the splitter's width is.
 */
function useDetailsOpen(): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(true);
  useEffect(() => {
    try {
      if (localStorage.getItem(DETAILS_OPEN_KEY) === "false") setOpen(false);
    } catch {
      // storage unavailable; keep the default
    }
  }, []);
  const set = useCallback((next: boolean) => {
    setOpen(next);
    try {
      localStorage.setItem(DETAILS_OPEN_KEY, String(next));
    } catch {
      // storage unavailable; the choice just won't persist
    }
  }, []);
  return [open, set];
}

/**
 * A session's `job` and `attachId`, for the one case `listExplorations`'
 * payload cannot answer it from (AFK-379): a standing role's own session,
 * excluded from that list outright, `openId` included. Asked only when
 * `known` is false — an ordinary exploration's `row` already has both, and
 * this never runs a second, redundant fetch for it.
 */
function useUnlistedSession(
  sessionId: string,
  known: boolean,
): { job: string; attachId: string } | null {
  const [info, setInfo] = useState<{ job: string; attachId: string } | null>(null);
  useEffect(() => {
    if (known) {
      setInfo(null);
      return;
    }
    let cancelled = false;
    fetch(`/api/sessions/${sessionId}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data) setInfo({ job: data.job, attachId: data.attachId });
      })
      .catch(() => {
        // Left null: the ordinary chat renders, same as any session lookup gone wrong.
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, known]);
  return info;
}

/**
 * The selected exploration: its chat, and its details pane beside it. The one
 * place its stream is opened (`useLiveSession`), so the transcript the chat
 * renders is the one the pane folds — one session, one stream. Keyed on the
 * selection, as the panel was.
 *
 * Its two regions are flex children of the screen's row, so it hands back a
 * fragment. Below `lg` the pane is a sheet over the chat, open only while
 * this selection's toggle says so; at `lg` it is a column, open while the
 * viewer's stored choice says so.
 *
 * A document of its own, when the host has one open, takes the transcript's
 * place under the header; the transcript stays mounted behind it, so its
 * composer keeps what was being typed.
 */
function ExplorationSession({
  sessionId,
  row,
  rowRead,
  chatClassName,
  header,
  onRevived,
  detailsOpen,
  onDetailsOpenChange,
  detailsSplitter,
  doc,
  onSelectDoc,
  leaveRoles = false,
  todoRef,
}: {
  sessionId: string;
  row: Exploration | null;
  /** Whether the host's read of the rows has answered, and why its first failed (AFK-8506). */
  rowRead: RowRead;
  chatClassName: string;
  header: (toggle: React.ReactNode) => React.ReactNode;
  onRevived: () => void;
  detailsOpen: boolean;
  onDetailsOpenChange: (open: boolean) => void;
  detailsSplitter: ReturnType<typeof useSplitter>;
  /** One of this exploration's own documents, open; null shows the transcript. */
  doc: DocWithWriter | null;
  onSelectDoc: (id: string | null, history?: UrlHistoryMode) => void;
  /** On Explorations: a role's session is sent on to its tab rather than shown. */
  leaveRoles?: boolean;
  /** A Do's todo, whose ref heads Details as the link to it (AFK-9314). */
  todoRef?: string;
}) {
  const live = useLiveSession(sessionId, useWriter());
  const [sheetOpen, setSheetOpen] = useState(false);
  const status = row?.status ?? live.status;
  const you = useYou();
  // What the header, the open document and Details read, apart from the
  // rows: a stream frame that only moves rows renders none of them (AFK-14902).
  const detailsLive = useDetailsLive(live);
  const toggleDetails = useStableCallback(() => {
    if (isCompactViewport()) setSheetOpen((o) => !o);
    else onDetailsOpenChange(!detailsOpen);
  });
  const closeDetails = useStableCallback(() => {
    if (isCompactViewport()) setSheetOpen(false);
    else onDetailsOpenChange(false);
  });
  const openOwnDoc = useStableCallback((id: string) => {
    // Below `lg` the pane is a sheet over the chat, and the document
    // opens in the chat.
    setSheetOpen(false);
    // A push, so Back (afk's or the browser's) returns to the
    // transcript (AFK-985).
    onSelectDoc(id, "push");
  });
  const toTranscript = useStableCallback(() => onSelectDoc(null, "push"));
  const here = live.here;
  const headed = useMemo(
    () => header(<DetailsToggle here={here} detailsOpen={detailsOpen} sheetOpen={sheetOpen} onToggle={toggleDetails} />),
    [header, here, detailsOpen, sheetOpen, toggleDetails],
  );
  const kept = useMemo(() => doc && <KeptDocument doc={doc} onUp={toTranscript} />, [doc, toTranscript]);

  // A standing role's session leaves the Explorations payload outright
  // (`listExplorations`, AFK-380, AFK-701) — `openId` included — so `row` is
  // null for one even when opened by its own direct link.
  // `useUnlistedSession` is the fallback that still learns its job, only
  // asked where `row` did not already answer, and the screen sends it on to
  // its own page, `/sessions/<id>` (AFK-831), which renders it as its role's
  // tab does.
  const unlisted = useUnlistedSession(sessionId, row !== null || !leaveRoles);
  const roleSession = leaveRoles && isRoleJob(unlisted?.job);
  const router = useRouter();
  useEffect(() => {
    if (roleSession) router.replace(`/sessions/${encodeURIComponent(sessionId)}`);
  }, [roleSession, router, sessionId]);
  if (roleSession) return <div className={chatClassName} />;

  return (
    <>
      <div className={chatClassName}>
        {headed}
        {kept}
        <div className={doc ? "hidden" : "contents"}>
          <SessionPanel sessionId={sessionId} onRevived={onRevived} live={live} ownPage />
        </div>
      </div>
      {detailsOpen && detailsSplitter.separator}
      <div
        ref={detailsSplitter.panelRef}
        style={{ "--details-w": `${detailsSplitter.size}px` } as React.CSSProperties}
        className={`min-w-0 flex-col overflow-hidden lg:static lg:z-auto lg:w-[var(--details-w)] lg:shrink-0 lg:pb-0 ${
          sheetOpen
            ? "fixed inset-0 z-50 flex bg-background pb-[env(safe-area-inset-bottom)]"
            : "hidden"
        } ${detailsOpen ? "lg:flex" : "lg:hidden"}`}
      >
        <ExplorationDetailsPane
          sessionId={sessionId}
          row={row}
          rowRead={rowRead}
          statusWord={statusWordFor(explorationWord(status, row?.rest, row?.asks ?? 0, row), waitsOn(row) ?? live.reader?.owner, you)}
          live={detailsLive}
          todoRef={todoRef}
          onClose={closeDetails}
          onOpenOwnDoc={openOwnDoc}
        />
      </div>
    </>
  );
}

/**
 * Details' toggle in the session's header, with who is here now on a phone,
 * where Details is a sheet away (AFK-1038). The pressed state is the
 * column's at `lg` and the sheet's below it; each breakpoint's button says
 * its own.
 */
function DetailsToggle({ here, detailsOpen, sheetOpen, onToggle }: { here: HereView[]; detailsOpen: boolean; sheetOpen: boolean; onToggle: () => void }) {
  return (
    <>
      <HereStack here={here} className="lg:hidden" />
      <Button
        variant="ghost"
        size="xs"
        className={`text-muted-foreground ${detailsOpen ? "lg:bg-muted lg:text-foreground" : ""} ${sheetOpen ? "max-lg:bg-muted max-lg:text-foreground" : ""}`}
        title={detailsOpen ? "Hide details" : "Show details"}
        onClick={onToggle}
      >
        <PanelRight />
        Details
      </Button>
    </>
  );
}

/**
 * A session's transcript with its details pane beside it, filling the region
 * it is given (AFK-701): how a standing role's session opens in place on its
 * tab, under the header the tab hands it. The same `ExplorationSession` the
 * Explorations screen mounts, with the pane's open state and width that
 * screen keeps, so a viewer's choice there holds here too.
 */
export function SessionWithDetails({
  sessionId,
  row,
  rowRead,
  header,
  onRevived,
  doc,
  onSelectDoc,
  todoRef,
}: {
  sessionId: string;
  row: Exploration | null;
  /** Whether the host's read of its row has answered, and why its first failed (AFK-8506). */
  rowRead: RowRead;
  header: (toggle: React.ReactNode) => React.ReactNode;
  onRevived: () => void;
  doc: DocWithWriter | null;
  onSelectDoc: (id: string | null, history?: UrlHistoryMode) => void;
  /** A Do's todo, whose ref heads Details as the link to it (AFK-9314). */
  todoRef?: string;
}) {
  const [detailsOpen, setDetailsOpen] = useDetailsOpen();
  const details = useSplitter(DETAILS_SPLITTER);
  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <ExplorationSession
        sessionId={sessionId}
        row={row}
        rowRead={rowRead}
        chatClassName="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        header={header}
        onRevived={onRevived}
        detailsOpen={detailsOpen}
        onDetailsOpenChange={setDetailsOpen}
        detailsSplitter={details}
        doc={doc?.sessionId === sessionId ? doc : null}
        onSelectDoc={onSelectDoc}
        todoRef={todoRef}
      />
    </div>
  );
}

/**
 * A product manager session's own render (AFK-379, AFK-372's *The stage*):
 * the current slide fills the view, with the session's own transcript
 * (`SessionPanel`, unchanged) beside it on a laptop — the opposite split
 * from `ExplorationSession`'s, where the chat is primary and a details
 * column is secondary. There is no details pane here to toggle, so `header`
 * is called with no toggle at all.
 *
 * With no product manager live (AFK-521) there is no transcript to show:
 * `sessionId` is null, and the conversation side is the sitting's own
 * message box (`SittingComposer`), whose words wake one. The demo's slides
 * need no session at all.
 *
 * Below `lg` the two are tabs, Slides and Conversation (AFK-520), in place
 * of the 45/55 split a phone had: the stage takes the screen. Both stay
 * mounted, so switching keeps the clip where it was and the transcript's
 * scroll and draft.
 */
export function StageSession({
  sessionId,
  productId,
  chatClassName,
  header,
  onRevived,
  live,
}: {
  sessionId: string | null;
  productId: string;
  chatClassName: string;
  header: (toggle: React.ReactNode) => React.ReactNode;
  onRevived: () => void;
  live?: ReturnType<typeof useLiveSession>;
}) {
  const { size: transcriptWidth, panelRef, separator } = useSplitter(STAGE_SPLITTER);
  const [tab, setTab] = useState<"stage" | "conversation">("stage");
  // None of these reads the stream: a frame that renders the transcript leaves them (AFK-14902).
  const headed = useMemo(() => header(null), [header]);
  const tabs = useMemo(() => <StageTabs tab={tab} onTab={setTab} />, [tab]);
  const stage = useMemo(() => <Stage productId={productId} />, [productId]);

  return (
    <div className={chatClassName}>
      {headed}
      {tabs}
      <div
        className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row"
        style={{ "--stage-transcript-w": `${transcriptWidth}px` } as React.CSSProperties}
      >
        <div
          className={`min-h-0 flex-1 flex-col overflow-hidden lg:flex lg:border-r lg:border-border ${
            tab === "stage" ? "flex" : "hidden"
          }`}
        >
          {stage}
        </div>
        <div className="hidden lg:flex">{separator}</div>
        <div
          ref={panelRef}
          className={`min-h-0 flex-1 flex-col overflow-hidden lg:flex lg:flex-none lg:w-[var(--stage-transcript-w)] ${
            tab === "conversation" ? "flex" : "hidden"
          }`}
        >
          {sessionId ? (
            <SessionPanel sessionId={sessionId} onRevived={onRevived} live={live} ownPage />
          ) : (
            <SittingComposer productId={productId} />
          )}
        </div>
      </div>
    </div>
  );
}

/** Slides or Conversation, below `lg` (AFK-520). */
function StageTabs({ tab, onTab }: { tab: "stage" | "conversation"; onTab: (tab: "stage" | "conversation") => void }) {
  return (
    <Tabs value={tab} onValueChange={(v) => onTab(v as typeof tab)} className="shrink-0 px-4 pt-2 lg:hidden">
      <TabsList className="w-full" aria-label="Kick-off">
        <TabsTrigger value="stage">Slides</TabsTrigger>
        <TabsTrigger value="conversation">Conversation</TabsTrigger>
      </TabsList>
    </Tabs>
  );
}

/**
 * The conversation side of a demo with no product manager live (AFK-521):
 * Start demo wakes nobody, so until the user's first input there is no
 * transcript. Words sent here wake one with the sitting's rules ahead of
 * them, and the stage then shows its transcript in this place.
 */
function SittingComposer({ productId }: { productId: string }) {
  // A Member's of the product, as the route's need says.
  const message = useWrite("POST", `/api/products/${encodeURIComponent(productId)}/sittings/message`, productId);
  // The stage's own read, which names the product manager the words wake: once it lands, its transcript takes this place.
  const { refresh: rereadStage } = useDetail<StagePayload>(`/api/products/${encodeURIComponent(productId)}/decks`);
  const steers = message !== null;
  const [text, setText] = useState("");
  // Set while the words' write is out: the box locks, keeping focus, with Sending… beneath it until afk answers (AFK-10591).
  const [sending, setSending] = useState(false);
  // A refusal reads under the box, beside Sending…'s place (AFK-11246).
  const { failure, saying } = usePressFailure();
  // Kept per product while typed (AFK-3092), and cleared once afk accepts it.
  const draftKey = `sitting:${productId}`;
  const draft = useDraft(draftKey, (kept) => setText(kept.text));

  async function send() {
    const said = text.trim();
    if (!said || sending || !message) return;
    setSending(true);
    const res = await saying("Couldn't send that", message({ body: { text: said } }));
    // Sending… stands until the stage is read back naming the session the words woke.
    if (res.ok) await rereadStage();
    setSending(false);
    if (res.ok) {
      clearDraft(draftKey, said);
      setText("");
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground">
        <p>
          {steers
            ? "The product manager joins when you answer, message or leave feedback."
            : "The product manager joins when someone who steers here answers, messages or leaves feedback."}
        </p>
      </div>
      {steers && (
      <div className="shrink-0 border-t border-border p-3">
        <Textarea
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            draft.save(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          placeholder="Message the product manager"
          aria-label="Message the product manager"
          rows={2}
          readOnly={sending}
        />
        {sending && (
          <span role="status" className="mt-1 block text-xs text-muted-foreground">
            Sending…
          </span>
        )}
        <PressRefusal line={failure} className="mt-1" />
      </div>
      )}
    </div>
  );
}

/**
 * A document a session keeps of its own — a draft (AFK-234), its plan
 * (AFK-1318) or a record (AFK-100) — read where its transcript was, AFK-156's view. Either is prose
 * with tables and mermaid, which the details column is too narrow to read.
 *
 * The chip says which, in the same two colours the details pane uses: peach
 * for a draft, because unfinished is the thing worth catching the eye, and
 * plain for a plan or a record.
 *
 * It opens with a push, and `‹ Transcript` (`InPlaceBack`, AFK-985) is a step
 * back in history to the transcript it was opened from; from a deep link,
 * `onUp` pushes the transcript instead.
 */
function KeptDocument({ doc, onUp }: { doc: DocWithWriter; onUp: () => void }) {
  const transcript = useHrefWithout("doc", ...DOC_VIEW_KEYS);
  // On a phone the document's History and a version are pages of their own, each with its own way back.
  const docBack = useDocBack(doc.title);
  const toTranscript = () => {
    clearDocView();
    onUp();
  };
  return (
    <>
      <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1 lg:py-0.5">
        {docBack && (
          <span className="contents lg:hidden">
            <InPlaceBack label={docBack.label} href={docBack.href} onUp={docBack.onUp} className="min-w-0" />
          </span>
        )}
        <span className={docBack ? "contents max-lg:hidden" : "contents"}>
          <InPlaceBack label="Transcript" href={transcript} onUp={toTranscript} className="shrink-0" />
        </span>
        <span aria-hidden className="h-3.5 w-px shrink-0 bg-border" />
        <span
          className={`px-2 text-xs font-medium ${doc.record || doc.plan ? "text-muted-foreground" : "text-warning"}`}
        >
          {doc.record ? "record" : doc.plan ? "plan" : "draft"} · on this exploration
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <article className="mx-auto max-w-3xl px-6 py-6">
          <DocTabs
            doc={doc}
            head={
              <>
                <h1 className="text-xl font-semibold">{doc.title}</h1>
                <DocDescription doc={doc} />
              </>
            }
            byline={<p className="text-2xs text-muted-foreground"><DocByline doc={doc} /></p>}
          />
        </article>
      </div>
    </>
  );
}

/**
 * One exploration, calm (AFK-1593, AFK-1503's plan Decided 2). **A row is a
 * session**: its title leads, in two lines, with no handle, kind or creator
 * face, since every exploration was typed by a person and none has a rank.
 *
 * Under the title is one line: the prompt it came from (`promptBeneath`),
 * or, while a wake's turn runs, why it woke, after the reply glyph. Under
 * that is one line of metadata: its ref (AFK-174), **where it belongs**
 * (AFK-323; a client's name behind a briefcase), the status dot and word,
 * and its age. The place truncates first. The status word says *needs you*
 * in peach, or *waiting on Sam* where Sam owns it (AFK-1132). When it last
 * moved is in Details.
 *
 * At the end is its owner's avatar, named for them, with the green dot while
 * they have it open, and anyone else here as a smaller stack before it
 * (AFK-1038, AFK-3243). Your own avatar shows as anyone's would. An
 * exploration from before owners (16 Oct) has none. What it yielded is in Details only.
 *
 * The ground is the todo row's: mauve while it works, peach while it needs
 * you, green while it has delivered something nobody has read, and plain
 * otherwise (`sessionWash`).
 */
const ExplorationRow = memo(function ExplorationRow({
  row,
  selected,
  onSelect,
}: {
  row: Exploration;
  selected: boolean;
  /** Named by id, so one handler serves every row and a memoised row keeps it. */
  onSelect: (id: string) => void;
}) {
  // Its age keeps moving between the refetches it now skips.
  useMinuteTick();
  // Who it waits on (AFK-1040): "needs you" to its owner, anyone else told who.
  const you = useYou();
  const word = explorationWord(row.status, row.rest, row.asks, row);
  const said = explorationNeedsYou(row) ? statusWordFor(word, waitsOn(row), you) : word;
  const beneath = row.wake ? null : promptBeneath(row.title, row.prompt);
  const owner = row.owner ?? null;
  const ownerHere = !!owner && row.here.some((p) => p.id === owner.id);
  const others = owner ? row.here.filter((p) => p.id !== owner.id) : row.here;
  return (
    <div
      // A plain click selects in place, and stops the link under it going; a
      // modified one is left to the link, which opens the session alone.
      onClick={(e) => {
        if (!plainClick(e)) return;
        e.preventDefault();
        onSelect(row.id);
      }}
      className={`relative cursor-pointer rounded-lg border px-3 py-2 ${
        sessionWash(row.status, row.rest, row.asks, you?.id) || "bg-secondary"
      } ${selected ? "border-primary" : "border-border"}`}
    >
      {/* The row is a link to the session on its own page (AFK-835),
          stretched over it as the Todos row's is, so ⌘-click and middle-click
          open it in a tab. */}
      <a
        href={`/sessions/${encodeURIComponent(row.id)}`}
        aria-label={row.ref ? `${row.ref} ${row.title}` : row.title}
        aria-current={selected ? "true" : undefined}
        className="absolute inset-0 rounded-lg focus-visible:outline-2 focus-visible:outline-ring"
      />
      <div className="pointer-events-none">
        <p className="line-clamp-2 wrap-anywhere text-sm">{row.title}</p>
        {row.wake ? (
          <p className="mt-0.5 flex min-w-0 items-center gap-1 text-2xs text-muted-foreground">
            <Reply aria-hidden className="size-3 shrink-0" />
            <span className="truncate"><RefText linked={false} text={wakeLine(row.wake)} /></span>
          </p>
        ) : (
          beneath && <p className="mt-0.5 truncate text-2xs text-muted-foreground">{beneath}</p>
        )}
        <div className="mt-1.5 flex min-h-[18px] min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
          {row.ref && (
            <span className="shrink-0">
              <RefChip refId={row.ref} />
            </span>
          )}
          {/* The place gives way first, then the status word and the age;
              the ref and the avatars never do. */}
          <span className="flex min-w-0 shrink-[100] items-center gap-1 text-foreground">
            {row.where.altitude === "client" && (
              <Briefcase aria-hidden className="size-3 shrink-0 text-muted-foreground" />
            )}
            <span className="truncate">{row.where.name}</span>
          </span>
          <span className={`flex items-center gap-1 ${said === REST_WORD.needs_you ? "shrink-0" : "min-w-[5.5em]"}`}>
            <SessionStatusDot status={row.status} rest={row.rest} asks={row.asks} />
            <span className={`truncate ${said === REST_WORD.needs_you ? "text-warning" : ""}`}>{said}</span>
          </span>
          <span className="min-w-0 shrink-[0.1] truncate whitespace-nowrap">
            · {ageWords(row.createdAt)}
          </span>
          {(owner || others.length > 0) && (
            <span className="ml-auto flex shrink-0 items-center gap-1 pl-1">
              <HereStack here={others} size="xs" />
              {owner && (
                <span role="img" aria-label={`${owner.name}${ownerHere ? ", here now" : ""}`}>
                  <PersonAvatar name={owner.name} id={owner.id} size="sm" here={ownerHere} />
                </span>
              )}
            </span>
          )}
        </div>
      </div>
    </div>
  );
});
