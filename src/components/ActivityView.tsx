"use client";

import ScheduleAgeLine from "./ScheduleAgeLine";
import { ChevronRight, CirclePause } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppStatus } from "@/lib/domain/chrome-status";
import { ACTIVITY_COLUMN_CAP, activityUrl, type ActivityAsk, type ActivityBoard, type ActivityColumnCount, type ActivityBoardOnWire, type ActivityCard as Card, type ActivityCardOnWire, type ScheduleAge, type UpNext, type UpNextCard as UpCard } from "@/lib/domain/route-contracts";
import type { ActivityColumn } from "@/lib/domain/todos";
import { cardFromWire } from "@/lib/activity-wire";
import { forget, isCompactViewport, useCompactViewport, useDelayed, useDetail, useDropWhenGone, useUrlState } from "@/lib/client-data";
import Loading, { ReadFailed } from "./Loading";
import PageHeader from "./PageHeader";
import { DrillInRow, useHrefWithout } from "./BackControl";
import ActivityCard from "./ActivityCard";
import { Button } from "@/components/ui/button";
import { columnCounts } from "@/lib/activity-columns";
import { ACTIVITY_COLUMNS } from "@/lib/activity-order";
import { ACTIVITY_COLUMN_EMPTY, ACTIVITY_COLUMN_HINT, ACTIVITY_COLUMN_LABEL, UP_NEXT_HINT, UP_NEXT_LABEL, upNextEmpty, upNextUnread } from "./activity-words";
import ReadingWords from "./ReadingWords";
import UpNextCard, { heldWords, UpNextRegion } from "./UpNextCard";
import { upNextAt } from "@/lib/up-next-scope";
import { useAppStatus } from "./StatusProvider";
import { useStatusFailure } from "./useStatusFailure";
import type { PageScope } from "@/lib/scope";
import ActivitySession from "./ActivitySession";
import { regionVerifySession } from "@/lib/verify-words";
import SessionPane, { useSessionUrlState } from "./SessionPane";
import { ScreenHost } from "./Screens";
import TodoDetail from "./TodoDetail";
import { useSplitter } from "./Splitter";
import { useTodoActions } from "./useTodoActions";
import { useStableCallback } from "./windowed";
import TabTitle from "./TabTitle";
import { RefPill } from "./RefText";
import { refTitle } from "@/lib/tab-title";

/**
 * Activity: what is in flight, across every product, and Up next ahead of it.
 *
 * **Up next leads** (AFK-3593): the head of the order at the scope, as many
 * cards as the cells' slots plus two, before the two holds. None has started,
 * so it is no column of `columnFor`'s: it is read from the order, and a card
 * there leaves it for Building when its Do starts. Selected, its region is
 * three facts and its item's todos (`UpNextRegion`), and its detail offers
 * Start now. It took over Backlog's one job no other page did: saying what
 * starts next at every scope.
 *
 * Six fixed columns — **Waiting on people · Blocked · Building → Verifying →
 * Proving → Done** (AFK-573, AFK-1747). A card sits in the column that says
 * who it waits on, worked out by `columnFor` and never stored: Building →
 * Verifying → Proving → Done is progress,
 * read left to right, and Needs you and Blocked are holds, set to the left
 * and read first. A held card steps out of the flow and rejoins it when the
 * hold lifts. Done holds a card for six hours once closed and pushed. The
 * whole order comes down the wire already applied, because it is a fact
 * about the board rather than a rendering choice.
 *
 * **The board is the todos a human put on it.** AFK-148 kept explorations off
 * it on that ground, AFK-151 put them back in an Explore column (ADR 0013),
 * and AFK-216 took them off again: the board had grown past what is in flight
 * into everything anyone had asked lately. An exploration is on its product's
 * or client's Explorations, and the filed-by chip goes there.
 *
 * **Read-only describes the board, not what is on it.** There is no drag, no
 * card control and no rearranging columns; clicking a card fills the two
 * regions beside it — the todo with every action it has anywhere else, and its
 * most recent session. Activity visualises what is in flight and jumps you into it; it
 * is not where work is planned.
 *
 * **`?todo=` names the selected card**, as the product board names its rows.
 * `?session=` says which transcript the session region shows, and below `lg`
 * its presence opens the overlay.
 *
 * **Three regions on `lg`, and none of them is revealed.** The session sits
 * down the right at full height, because steering one is what you came for;
 * the rest is a column with the board over the detail. Nothing appears and
 * nothing has to be dismissed — a click changes what two regions *say*, never
 * how much room the board gets (AFK-127, where
 * a revealed pane could not be put away again).
 *
 * **Below `lg` the same three are a drill-in**: the board is the seven columns
 * stacked vertically, a card opens its detail, and `In flight ›` opens the
 * session over everything. Each has its way back, `‹ Activity` and `‹ <the
 * todo's ref>` (AFK-986), and each is a pushed history entry, so the system
 * Back and an edge swipe do the same thing the control does.
 *
 * Before the first load the board says "Loading…" rather than that it is
 * empty, or, where that first read failed, that it couldn't be read and why
 * (AFK-4652). A later failed read stays silent: on the 5s poll the page
 * renders what it last had.
 */

/**
 * The seven, left to right, and what hovering a header says. `flows` marks the
 * columns a card moves on from, so a chevron follows them: Building into
 * Verifying into Landing into Proving into Done. The holds take none — a held card rejoins the flow
 * where it left it, not in the column beside it.
 */
const COLUMNS: { column: ActivityColumn; hint: string; flows: boolean }[] = (
  ["needs_you", "blocked", "building", "verifying", "landing", "proving", "done"] as const
).map((column) => ({
  column,
  hint: ACTIVITY_COLUMN_HINT[column],
  flows: column === "building" || column === "verifying" || column === "landing" || column === "proving",
}));

/**
 * Up next and the seven columns at their 216px floor, plus seven 12px gutters. Below this the row
 * scrolls sideways with its header rule — 216px is above the 196px card the
 * master list already draws at its own 220px minimum, so nothing here is
 * narrower than something that already works.
 *
 * Above it the columns share what there is, so the session region beside them
 * costs width rather than reachability until the board is squeezed under
 * 1812px; on a narrower `lg` window the row scrolls rather than crushing
 * eight columns.
 * Always drawn, empty included: a column that came and went would shift the
 * rest sideways as work moves.
 */
const BOARD_MIN = "min-w-[1812px]";

/** The detail region's height, under the board. `lg` only — below it the two
 *  are a drill-in and there is no seam to drag. */
const DETAIL_SPLITTER = {
  axis: "y",
  side: "end",
  min: 160,
  max: 640,
  initial: 320,
  storageKey: "afk.activityDetailHeight",
  // The board keeps a stage header and two cards' worth, whatever the drag.
  otherMin: 220,
  label: "Resize the detail pane",
} as const;


/**
 * Each card as the page draws it, what `cardOnWire` left off put back (AFK-8801),
 * kept for the card the poll sent: `shareEqual` keeps a card the poll left
 * unchanged, so its drawn card keeps its identity too and its memoised card
 * skips the render (AFK-725).
 */
const fromWire = new WeakMap<ActivityCardOnWire, Card>();

export function boardFromWire(wire: ActivityBoardOnWire): ActivityBoard {
  const cards = wire.cards.map((c) => {
    let card = fromWire.get(c);
    if (!card) fromWire.set(c, (card = cardFromWire(c)));
    return card;
  });
  return { ...wire, cards };
}

export default function ActivityView({ scope }: { scope: PageScope }) {
  // Which todo, in `?todo=` — the same key the product board names its
  // selection by, so a card and a row are the same kind of link.
  const [selectedRef, setSelectedRef] = useUrlState("todo", null);
  const { board, all, cards, failure, refresh, figures, widen } = useActivityBoard(scope, selectedRef);
  // The chrome's status poll carries the ready queue, account holds included.
  const status = useAppStatus();
  const [openSession, setOpenSession] = useSessionUrlState();
  const { size: detailHeight, panelRef, separator } = useSplitter(DETAIL_SPLITTER);
  const actions = useTodoActions(refresh, (ref) => setSelectedRef(ref));
  // Below `lg` a card is a screen you drill into, so selecting one is a
  // navigation Back can undo. Beside the board it is only a selection.
  const listHref = useHrefWithout("todo", "session");

  // The scope's products (AFK-829), which the path names, as `?product=` did.
  const chosen = scope.productIds;
  const selected = cards.find((c) => c.todo.ref === selectedRef) ?? null;
  // Up next (AFK-3593): the head of the order at this scope, which a card on the board never is.
  const upNext = board?.upNext ? upNextAt(board.upNext, chosen) : [];
  // Still being worked out after a restart (AFK-5094): the column says so, and the board is not empty for it.
  const upReading = board?.upNext?.reading === true;
  // Couldn't be read (AFK-8807): the column says so and when afk reads it again, and the page asks again then.
  const upRetryAt = board?.upNext?.unread ? (board.upNext.retryAt ?? null) : null;
  // Up next not known yet: no card of it can be said to be gone, and the board is not empty for it.
  const upPending = upReading || upRetryAt !== null;
  useAskAgainAt(upRetryAt, refresh);
  const upAt = selected ? -1 : upNext.findIndex((c) => c.todo.ref === selectedRef);
  const selectedUp = upAt >= 0 ? upNext[upAt] : null;
  // Above a product a card names its product, and so does its region.
  const named = scope.scope.kind !== "product";
  const picked = selected ?? selectedUp;
  // A link to a card neither the board nor Up next holds at this scope drops
  // `?todo=` and any `?session=` beside it, and names the todo above the
  // board until you open a card or leave (AFK-3103).
  const [went, setWent] = useState<string | null>(null);
  if (went !== null && selectedRef !== null && selectedRef !== went) setWent(null);
  const gone = board && !upPending && selectedRef !== null && picked === null ? selectedRef : null;
  const dropGone = useCallback(() => {
    setWent(selectedRef);
    if (openSession !== null) setOpenSession(null);
    setSelectedRef(null);
  }, [selectedRef, openSession, setOpenSession, setSelectedRef]);
  useDropWhenGone(gone, refresh, dropGone);
  const noCard = gone ?? (selectedRef === null ? went : null);
  const drilledIn = picked !== null;
  // Nothing to pick — the board is empty, or the filter has emptied it. The two
  // regions go with the columns rather than standing there inviting a click
  // there is nothing to click, which is the same argument `NothingOnTheLine`
  // already makes about drawing seven empty columns.
  const nothingToPick = cards.length === 0 && upNext.length === 0;
  // The account hold at this scope alone (AFK-4045), as the board's rows are.
  const heldHere = accountHeldAt(status?.queue, scope);

  // One handler for every card, fixed for the page's life, so a memoised
  // card skips a refetch that did not change it (AFK-725).
  const onCardSelect = useStableCallback((card: Card | UpCard) => selectCard(card));

  function selectCard(card: Card | UpCard) {
    const compact = isCompactViewport();
    // Whichever session `?session=` names belonged to the card you are
    // leaving. Cleared first, so the region falls back to the new card's own
    // rather than showing the old card's transcript beside the new card.
    setOpenSession(null);
    setSelectedRef(card.todo.ref, compact ? "push" : "replace");
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {picked && <TabTitle selected={refTitle(picked.todo.ref, picked.todo.title)} />}
      {/* Below `lg` a card drilled into takes the screen, and its own back row
          says where it goes: the header would be a second title above it. */}
      <div className={drilledIn ? "max-lg:hidden" : ""}>
        <PageHeader
          // No crumb: Activity is under nothing. No page-level Start either —
          // starting is something you do to a todo, on the todo.
          title="Activity"
          meta={
            board ? (
              <Meta
                board={board}
                shown={ACTIVITY_COLUMNS.reduce((n, column) => n + figures[column].count, 0)}
                heldForAccount={heldHere}
                statusRead={status !== null}
              />
            ) : undefined
          }
        />
        <AccountHoldLine heldForAccount={heldHere} statusRead={status !== null} />
        {noCard && (
          <p data-no-card className="px-4 pt-2 text-xs text-muted-foreground">
            <RefPill todoRef={noCard} /> has no card here.
          </p>
        )}
      </div>

      <div className="flex min-h-0 flex-1 overflow-hidden lg:flex-row">
        {/* The board over the detail. On `lg` both are always drawn and the
            seam between them drags; below it they take turns, which is what
            the back bar in the second one undoes. A session's screen takes
            both's place while it is open (AFK-613). */}
        <ScreenHost>
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <div
            className={`min-h-0 flex-1 flex-col overflow-hidden lg:flex ${
              drilledIn ? "hidden" : "flex"
            }`}
          >
            {!board ? (
              <Loading className="p-3" failure={failure} />
            ) : all.length === 0 && board.products.length === 0 && upNext.length === 0 && !upPending ? (
              <NothingOnTheLine />
            ) : cards.length === 0 && upNext.length === 0 && !upPending ? (
              <p className="p-3 text-sm text-muted-foreground">
                Nothing from{" "}
                <strong className="font-medium text-foreground">
                  {scope.scope.kind === "all" ? "anywhere" : scope.scope.name}
                </strong>{" "}
                is on the board.
              </p>
            ) : (
              <Line
                cards={cards}
                columns={widen}
                upNext={upNext}
                upReading={upReading}
                upRetryAt={upRetryAt}
                upAge={board.upNext?.age}
                upHold={upNextHold(board.upNext ?? null, upNext, status)}
                named={named}
                selectedId={picked?.todo.id ?? null}
                onSelect={onCardSelect}
              />
            )}
          </div>

          {!nothingToPick && separator}

          <div
            ref={panelRef}
            style={{ "--activity-detail-h": `${detailHeight}px` } as React.CSSProperties}
            className={`min-w-0 flex-col overflow-hidden lg:h-[var(--activity-detail-h)] lg:flex-none ${
              nothingToPick ? "hidden" : "lg:flex"
            } ${drilledIn ? "flex min-h-0 flex-1" : "hidden"}`}
          >
            {/* The way back sits where the board's header rule does — the
                same drill-in idiom the todo board and the docs tree use. */}
            {drilledIn && (
              <DrillInRow label="Activity" href={listHref} onUp={() => window.history.pushState(null, "", listHref)} />
            )}
            {selected ? (
              <div className="min-h-0 flex-1 overflow-y-auto p-3 [scrollbar-gutter:stable]">
                <TodoDetail key={selected.todo.id} todo={selected.todo} reading={selected} actions={actions} sessionBeside />
              </div>
            ) : selectedUp ? (
              <div className="min-h-0 flex-1 overflow-y-auto p-3 [scrollbar-gutter:stable]">
                {/* Below `lg` no region sits beside it, so its three facts head the drill-in. */}
                <div className="mb-3 flex rounded-lg border border-border lg:hidden">
                  <UpNextRegion card={selectedUp} place={upAt} cell={board?.upNext?.cells[selectedUp.product.id] ?? null} named={named} />
                </div>
                <TodoDetail key={selectedUp.todo.id} todo={selectedUp.todo} actions={actions} sessionBeside startNow />
              </div>
            ) : (
              <PickACard>Pick a card to see what it is.</PickACard>
            )}
          </div>
        </div>
        </ScreenHost>

        {/* The session region, permanent on `lg` and absent below it until
            `In flight ›` writes `?session=` — where it is the full-screen
            overlay `SessionPane` already draws, so Back and an edge swipe
            close it. No mini-player strip: the session here belongs to the
            selected card, not to the page. */}
        {!nothingToPick && (
        <SessionPane whenCollapsed="hidden">
          {selectedUp ? (
            <UpNextRegion
              key={selectedUp.todo.id}
              card={selectedUp}
              place={upAt}
              cell={board?.upNext?.cells[selectedUp.product.id] ?? null}
              named={named}
            />
          ) : selected ? (
            <ActivitySession
              key={selected.todo.id}
              todoId={selected.todo.id}
              productId={selected.product.id}
              todoRef={selected.todo.ref}
              verifySessionId={regionVerifySession(selected.todo, selected.verify)}
              landing={selected.landing ?? null}
              queuedReason={selected.queued?.reason ?? null}
              queuedHeldBy={selected.queued?.heldBy ?? null}
              onChanged={refresh}
            />
          ) : (
            <PickACard>Pick a card to see its session.</PickACard>
          )}
        </SessionPane>
        )}
      </div>
    </div>
  );
}

/**
 * What a region says before anything is selected. Nothing is chosen for you on
 * load — the board is what the page is about, and picking the "most
 * interesting" card would put a todo and a transcript in front of you that you
 * did not ask for and cannot tell you did not.
 */
function PickACard({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex min-h-0 flex-1 items-center justify-center p-3 text-center text-sm text-muted-foreground">
      {children}
    </p>
  );
}

/**
 * The header's one sentence: `N running`, or `nothing running` for a board
 * where no todo card has a session on it — which is what a restart looks like
 * — and absent entirely when the board is empty. It carried `· K exploring`
 * until AFK-216 took explorations off the board.
 *
 * It read `N of 4 running · M waiting` while the line had a ceiling and a
 * queue, and both went with it (AFK-154).
 *
 * Work waiting for an account its owner may use (AFK-1053) it says after,
 * in amber, by ref.
 */
function Meta({
  board,
  shown,
  heldForAccount,
  statusRead,
}: {
  board: ActivityBoard;
  shown: number;
  heldForAccount: string[];
  /** The chrome's status has answered: until it has, the holds' place says Loading… rather than that nothing holds (AFK-4708). */
  statusRead: boolean;
}) {
  const words = shown === 0 ? null : board.running === 0 ? "nothing running" : `${board.running} running`;
  const held = accountHoldWords(heldForAccount);
  // Below `lg` meta hides whole where the row can't hold it (AFK-1998), so
  // there it carries only the count, which gives way as counts do: the holds
  // go with their ` · ` (AFK-2712). `AccountHoldLine` says the account hold
  // at every width.
  const parts = [
    words && { text: words, narrow: true },
    held && {
      text: (
        <span className="text-warning" title={heldForAccount.join(", ")}>
          {held}
        </span>
      ),
      narrow: false,
    },
  ].filter((part) => !!part);
  if (parts.length === 0 && statusRead) return null;
  return (
    <span className="text-xs text-muted-foreground">
      {parts.map((part, i) => (
        <span key={i} className={part.narrow ? undefined : "max-lg:hidden"}>
          {i > 0 && " · "}
          {part.text}
        </span>
      ))}
      {!statusRead && <HoldsLoading after={parts.length > 0} />}
    </span>
  );
}

/** The holds' place in the header's meta before the chrome's status answers (AFK-4708): Loading…, as `Loading` waits to say it, or why its first read failed (AFK-8508). */
function HoldsLoading({ after }: { after: boolean }) {
  const failure = useStatusFailure();
  const shown = useDelayed(failure === null);
  if (!shown && failure === null) return null;
  return (
    <span data-holds-loading className="max-lg:hidden">
      {after && " · "}
      {failure !== null ? <ReadFailed inline failure={failure} name="afk's status" /> : "Loading…"}
    </span>
  );
}

/**
 * The account-held refs whose product is at the page's scope (AFK-4045): all
 * of them at All. A status from a server of the release before carries no
 * products, so it names them at All and none at a client or a product.
 */
function accountHeldAt(
  queue: Pick<AppStatus["queue"], "heldForAccount" | "heldForAccountProducts"> | undefined,
  scope: PageScope,
): string[] {
  const refs = queue?.heldForAccount ?? [];
  if (scope.productIds === null) return refs;
  const products = queue?.heldForAccountProducts;
  if (!products) return [];
  const here = new Set(scope.productIds);
  return refs.filter((_, i) => here.has(products[i]));
}

function accountHoldWords(heldForAccount: string[]): string | null {
  return heldForAccount.length === 0
    ? null
    : heldForAccount.length === 1
      ? `${heldForAccount[0]} needs an account its owner may use`
      : `${heldForAccount.length} need an account their owner may use`;
}

/**
 * Below `lg`, the account hold on a line of its own beneath the header
 * (AFK-2712), as a design board alone puts its size there: meta gives way
 * first, so it may carry only what the page's rows say too, and no row says
 * why a start waits for an account. Nothing is drawn while none is held.
 */
function AccountHoldLine({ heldForAccount, statusRead }: { heldForAccount: string[]; statusRead: boolean }) {
  // Until the chrome's status answers, nobody knows yet whether a hold stands (AFK-4708).
  const statusFailure = useStatusFailure();
  if (!statusRead) return <Loading failure={statusFailure} name="afk's status" className="px-4 pt-2 text-xs lg:hidden" />;
  const held = accountHoldWords(heldForAccount);
  if (!held) return null;
  return (
    <p data-account-hold className="px-4 pt-2 text-xs text-warning lg:hidden" title={heldForAccount.join(", ")}>
      {held}
    </p>
  );
}

/**
 * The board, in its two shapes, and only the one the viewport wants (AFK-725):
 * the stack is not the columns reflowed — the header strip becomes seven
 * headings *inside* the scroll, and the chevrons go, since "the next column
 * is to the right" is not true of a stack — so each is its own tree, and
 * drawing both with CSS hiding one drew every card twice.
 */
function Line({
  cards,
  columns,
  upNext,
  upReading,
  upRetryAt,
  upAge,
  upHold,
  named,
  selectedId,
  onSelect,
}: BoardProps) {
  const compact = useCompactViewport();
  const props = { cards, columns, upNext, upReading, upRetryAt, upAge, upHold, named, selectedId, onSelect };
  return compact ? <Stacked {...props} /> : <Columns {...props} />;
}

/**
 * A column's count in its header (AFK-4932): its cards, and where any are
 * queued, how many — `8 · 35 queued`, the first figure counting the others.
 * Queued is every card whose word reads `queued`: a Do that resumes once a
 * slot frees, and in Landing a landing queued on the lander. With none
 * queued, the one figure. Both count the whole column at the scope, the
 * cards past the cap included (AFK-11914).
 */
function ColumnCount({ figure }: { figure: ActivityColumnCount }) {
  const { count, queued } = figure;
  return (
    <span className="text-2xs text-muted-foreground">
      {queued > 0 ? `${(count - queued).toLocaleString("en-GB")} · ${queued.toLocaleString("en-GB")} queued` : count.toLocaleString("en-GB")}
    </span>
  );
}

/**
 * Activity's board at the page's scope, as one capped look asks for it
 * (AFK-11914): the cards the scope's products hold, each column's whole
 * figures, and the widening a column's *N more* asks.
 */
function useActivityBoard(scope: PageScope, selectedRef: string | null) {
  // Each column a person widened past the cap: asked on every poll after, with the scope and the
  // selected card, so a refetch never shrinks a column back nor loses a card `?todo=` names past it.
  const [limits, setLimits] = useState<ActivityAsk["limits"]>({});
  const urlOf = (asked: ActivityAsk["limits"]) => activityUrl({ products: scope.productIds, limits: asked, todo: selectedRef });
  const { data, failure, refresh } = useDetail<ActivityBoardOnWire>(urlOf(limits));
  const board = useMemo(() => data && boardFromWire(data), [data]);
  const chosen = scope.productIds;
  const all = board?.cards ?? [];
  const cards = chosen === null ? all : all.filter((c) => chosen.includes(c.product.id));
  // Each column's whole count and its queued at the scope, as the server counts them before the cap.
  const figures = useMemo(() => board?.columns ?? columnCounts(cards), [board, cards]);
  const widen = useWiden({ cards, figures, failure, limits, setLimits, urlOf });
  return { board, all, cards, failure, refresh, figures, widen };
}

/** What the columns know of the cap (AFK-11914): each column's whole figures, and its widening, as `useWiden` keeps them. */
interface ColumnWidening {
  figures: Record<ActivityColumn, ActivityColumnCount>;
  /** The column whose next cards are being read. */
  reading: ActivityColumn | null;
  /** The column whose last widening couldn't be read, and why. */
  failed: { column: ActivityColumn; failure: string } | null;
  /** The card a widening drew first, which takes focus once drawn. */
  focusAt: { column: ActivityColumn; index: number } | null;
  focused: () => void;
  widen: (column: ActivityColumn) => void;
}

/**
 * A column past the cap, widened where a person asks (AFK-11914): a press
 * asks for up to `ACTIVITY_COLUMN_CAP` more of the column, by its limit in
 * the URL the page polls, while the board drawn stays as it was. Once the
 * column holds more cards than before, focus goes to the first the press
 * drew; where the read fails, the limit goes back and the column says why.
 */
function useWiden({ cards, figures, failure, limits, setLimits, urlOf }: {
  cards: Card[];
  figures: Record<ActivityColumn, ActivityColumnCount>;
  failure: string | null;
  limits: ActivityAsk["limits"];
  setLimits: (next: (was: ActivityAsk["limits"]) => ActivityAsk["limits"]) => void;
  urlOf: (limits: ActivityAsk["limits"]) => string;
}): ColumnWidening {
  const [reading, setReading] = useState<{ column: ActivityColumn; before: number; prior: number | undefined } | null>(null);
  const [failed, setFailed] = useState<ColumnWidening["failed"]>(null);
  const [focusAt, setFocusAt] = useState<ColumnWidening["focusAt"]>(null);
  useEffect(() => {
    if (!reading) return;
    const { column, before, prior } = reading;
    if (failure !== null) {
      setFailed({ column, failure });
      setLimits((was) => ({ ...was, [column]: prior }));
      setReading(null);
      return;
    }
    const sent = cards.filter((c) => c.column === column).length;
    if (sent > before) setFocusAt({ column, index: before });
    if (sent > before || sent >= figures[column].count) setReading(null);
  }, [reading, failure, cards, figures, setLimits]);
  const widen = (column: ActivityColumn) => {
    if (reading) return;
    const sent = cards.filter((c) => c.column === column).length;
    setFailed(null);
    const next = { ...limits, [column]: sent + ACTIVITY_COLUMN_CAP };
    // A press after a failed read asks afk again, never the keep's failure.
    forget(urlOf(next));
    setReading({ column, before: sent, prior: limits[column] });
    setLimits(() => next);
  };
  return { figures, reading: reading?.column ?? null, failed, focusAt, focused: () => setFocusAt(null), widen };
}

/**
 * Every *N more* on Activity (AFK-11914, the UX manager's terms on it): a
 * column's foot past the cap, and Up next's on a phone. N is every card
 * not yet drawn; its accessible name says which list it ends; while its
 * read is out it says Loading… and keeps focus, and a failed read says so
 * beside it. It never loads by itself as it scrolls into view.
 */
function MoreCards({ n, list, loading = false, failure = null, onMore }: { n: number; list: string; loading?: boolean; failure?: string | null; onMore: () => void }) {
  return (
    <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs">
      <Button
        variant="link"
        size="xs"
        className="px-0 text-muted-foreground underline underline-offset-2 hover:text-foreground"
        disabled={loading}
        focusableWhenDisabled
        onClick={onMore}
      >
        {loading ? (
          "Loading…"
        ) : (
          <>
            {`${n.toLocaleString("en-GB")} more `}
            <span className="sr-only">in {list}</span>
          </>
        )}
      </Button>
      {failure !== null && !loading && <ReadFailed inline failure={failure} name={`The next cards in ${list}`} />}
    </p>
  );
}

/** Focus the card at `index` of the list `ref` holds, its link, once it is drawn (AFK-11914). */
function useFocusCard(ref: React.RefObject<HTMLDivElement | null>, index: number | null, focused: () => void): void {
  useEffect(() => {
    if (index === null) return;
    const link = ref.current?.children[index]?.querySelector<HTMLElement>(":scope > a");
    if (!link) return;
    link.focus();
    focused();
  }, [ref, index, focused]);
}

/** A column's cards, and its *N more* where the cap leaves any undrawn (AFK-11914). */
function ColumnCards({
  column,
  inColumn,
  widening,
  selectedId,
  onSelect,
}: {
  column: ActivityColumn;
  inColumn: Card[];
  widening: ColumnWidening;
  selectedId: string | null;
  onSelect: (card: Card | UpCard) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const focusAt = widening.focusAt?.column === column ? widening.focusAt.index : null;
  useFocusCard(ref, focusAt, widening.focused);
  const undrawn = widening.figures[column].count - inColumn.length;
  return (
    <>
      <div ref={ref} className="flex flex-col gap-1">
        {inColumn.map((card) => (
          <ActivityCard key={card.todo.id} card={card} selected={card.todo.id === selectedId} onSelect={onSelect} />
        ))}
      </div>
      {undrawn > 0 && (
        <MoreCards
          n={undrawn}
          list={ACTIVITY_COLUMN_LABEL[column]}
          loading={widening.reading === column}
          failure={widening.failed?.column === column ? widening.failed.failure : null}
          onMore={() => widening.widen(column)}
        />
      )}
    </>
  );
}

interface BoardProps {
  cards: Card[];
  /** Each column's whole figures and its widening past the cap (AFK-11914). */
  columns: ColumnWidening;
  /** Up next at this scope (AFK-3593): never started, so in no column of `columnFor`'s. */
  upNext: UpCard[];
  /** Up next's schedule is still being worked out after a restart (AFK-5094). */
  upReading: boolean;
  /** Where Up next's schedule couldn't be read (AFK-8807), when afk reads it again; null otherwise. */
  upRetryAt: string | null;
  /** The kept schedule's age (AFK-5094): the column says it once past its backstop. */
  upAge: ScheduleAge | undefined;
  /** What holds the head of Up next, as Plan's hold line words it; null where nothing does, undefined until the chrome's status answers (AFK-4708). */
  upHold: string | null | undefined;
  /** Above a product: each Up next card names its product. */
  named: boolean;
  selectedId: string | null;
  onSelect: (card: Card | UpCard) => void;
}

/** What holds Up next's head (AFK-3593), as its region's Held by says it: its cell's schedule, room in its cell (AFK-6585), or its cell paused. */
function upNextHold(all: UpNext | null, upNext: UpCard[], status: AppStatus | null): string | null | undefined {
  const head = upNext[0];
  if (!head || !all) return null;
  const held = heldWords(all.cells[head.product.id] ?? null, status, new Date().toISOString(), head);
  return held ? held.charAt(0).toUpperCase() + held.slice(1) : held;
}

/** Up next's count in its header, left out while its schedule is still being read or couldn't be, since no count is known (AFK-8807). */
function UpNextCount({ upNext, upReading, upRetryAt }: Pick<BoardProps, "upNext" | "upReading" | "upRetryAt">) {
  if (upReading || upRetryAt !== null) return null;
  return <span className="text-2xs text-muted-foreground">{upNext.length}</span>;
}

/** What an empty Up next says: nothing can start, it is still being worked out, or it couldn't be read and when afk reads it again (AFK-8807). */
function UpNextEmpty({ upReading, upRetryAt }: Pick<BoardProps, "upReading" | "upRetryAt">) {
  if (upRetryAt !== null) return <ReadingWords className="text-2xs">{upNextUnread(upRetryAt)}</ReadingWords>;
  return <p className="text-2xs text-muted-foreground">{upNextEmpty(upReading)}</p>;
}

/** How long past a failed reading's `retryAt` the page asks again, so its look is the one that starts the reading (AFK-8807, as Metrics'). */
const RETRY_SLACK_MS = 500;
/** The least time between asks while the answer still names a retry that has passed. */
const ASK_AGAIN_MS = 3_000;

/** Ask again just after `retryAt`, and every few seconds after while the answer still names it: an unchanged answer draws nothing new, so each ask schedules the next. */
function useAskAgainAt(retryAt: string | null, refresh: () => Promise<unknown>): void {
  useEffect(() => {
    if (retryAt === null) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const again = () => {
      const due = Math.max(ASK_AGAIN_MS, Date.parse(retryAt) - Date.now() + RETRY_SLACK_MS);
      timer = setTimeout(() => void refresh().finally(() => live && again()), due);
    };
    again();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [retryAt, refresh]);
}

/** How many Up next cards a phone shows before "N more" (as drawn). */
const PHONE_UP_NEXT = 4;

/** Up next's cards, in their queue's order. */
function UpNextCards({ upNext, named, selectedId, onSelect }: Pick<BoardProps, "upNext" | "named" | "selectedId" | "onSelect">) {
  return upNext.map((card, i) => (
    <UpNextCard key={card.todo.id} card={card} place={i} named={named} selected={card.todo.id === selectedId} onSelect={onSelect} />
  ));
}

/** The hold at Up next's head, said once (as drawn on a phone, and at the desk above the column's cards). */
function UpNextHold({ hold }: { hold: string | null | undefined }) {
  const statusFailure = useStatusFailure();
  if (hold === undefined) return <Loading failure={statusFailure} name="afk's status" className="mb-1 text-2xs" />;
  if (!hold) return null;
  return (
    <p className="mb-1 flex items-start gap-1.5 text-2xs text-muted-foreground">
      <CirclePause aria-hidden className="mt-px size-3.5 shrink-0" />
      <span>{hold}</span>
    </p>
  );
}

/**
 * Below `lg`: Up next, its first four cards and the rest behind "N more", then
 * the seven columns one under another, in one vertical scroll —
 * the holds first, as they read first on `lg`.
 *
 * All seven, empty ones included — the board is fixed, and an empty column is a
 * fact about it, which is the same reason the columns draw empty. A phone that
 * showed only the columns with work in them would change length as work moved
 * and lose the reading of the board altogether.
 */
function Stacked({ cards, columns, upNext, upReading, upRetryAt, upAge, upHold, named, selectedId, onSelect }: BoardProps) {
  const [more, setMore] = useState(false);
  const shown = more ? upNext : upNext.slice(0, PHONE_UP_NEXT);
  // Once pressed, focus goes to the first card the press drew, as a column's does (AFK-11914).
  const upList = useRef<HTMLDivElement>(null);
  const [upFocus, setUpFocus] = useState<number | null>(null);
  useFocusCard(upList, upFocus, useCallback(() => setUpFocus(null), []));
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-3 lg:hidden">
      {/* Up next leads (AFK-3593, as drawn): the head of the order, its hold said once at the top. */}
      <section className="mb-4">
        <div title={UP_NEXT_HINT} className="mb-2 flex items-center gap-1.5 border-b border-border pb-1.5">
          <span className="text-2xs uppercase tracking-wide text-muted-foreground">{UP_NEXT_LABEL}</span>
          <UpNextCount upNext={upNext} upReading={upReading} upRetryAt={upRetryAt} />
        </div>
        <ScheduleAgeLine age={upAge} shows="Up next shows the last reading" className="mb-1" />
        <UpNextHold hold={upHold} />
        {upNext.length === 0 ? (
          <UpNextEmpty upReading={upReading} upRetryAt={upRetryAt} />
        ) : (
          <div ref={upList} className="flex flex-col gap-1">
            <UpNextCards upNext={shown} named={named} selectedId={selectedId} onSelect={onSelect} />
          </div>
        )}
        {upNext.length > shown.length && (
          <MoreCards
            n={upNext.length - shown.length}
            list={UP_NEXT_LABEL}
            onMore={() => {
              setMore(true);
              setUpFocus(shown.length);
            }}
          />
        )}
      </section>
      {COLUMNS.map(({ column, hint }) => {
        const inColumn = cards.filter((c) => c.column === column);
        return (
          <section key={column} className="mb-4 last:mb-0">
            <div
              title={hint}
              className="mb-2 flex items-center gap-1.5 border-b border-border pb-1.5"
            >
              <span className="text-2xs uppercase tracking-wide text-muted-foreground">
                {ACTIVITY_COLUMN_LABEL[column]}
              </span>
              <ColumnCount figure={columns.figures[column]} />
            </div>
            {inColumn.length === 0 ? (
              <p className="text-2xs text-muted-foreground">{ACTIVITY_COLUMN_EMPTY[column]}</p>
            ) : (
              <ColumnCards column={column} inColumn={inColumn} widening={columns} selectedId={selectedId} onSelect={onSelect} />
            )}
          </section>
        );
      })}
    </div>
  );
}

/**
 * On `lg` and up: one horizontal scroller holding a fixed header strip over
 * seven columns that each scroll their own overflow.
 *
 * The rule lives *inside* the scroller and inset by the board's padding, so it
 * travels with the columns rather than sitting across a viewport they have
 * scrolled out of. A twenty-card Blocked column must not push Done's header off
 * the screen, which is why the strip is a sibling of the columns and not the
 * first row of each.
 *
 * It opens scrolled to the left, always: the board reads left to right, and
 * where you last were is not a fact about it.
 */
function Columns({ cards, columns, upNext, upReading, upRetryAt, upAge, upHold, named, selectedId, onSelect }: BoardProps) {
  return (
    <div className="hidden min-h-0 flex-1 overflow-x-auto lg:block">
      <div className={`flex h-full flex-col p-3 ${BOARD_MIN}`}>
        <div className="flex shrink-0 gap-3 border-b border-border pb-2">
          {/* Up next leads (AFK-3593), before the two holds: what starts flows into Building. */}
          <div title={UP_NEXT_HINT} className="flex min-w-[216px] flex-1 basis-0 items-center gap-1.5">
            <span className="text-2xs uppercase tracking-wide text-muted-foreground">{UP_NEXT_LABEL}</span>
            <UpNextCount upNext={upNext} upReading={upReading} upRetryAt={upRetryAt} />
            <ChevronRight aria-hidden className="ml-auto size-3.5 text-border" />
          </div>
          {COLUMNS.map(({ column, hint, flows }) => (
            <div
              key={column}
              title={hint}
              className="flex min-w-[216px] flex-1 basis-0 items-center gap-1.5"
            >
              <span className="text-2xs uppercase tracking-wide text-muted-foreground">
                {ACTIVITY_COLUMN_LABEL[column]}
              </span>
              <ColumnCount figure={columns.figures[column]} />
              {/* What makes the flow read as one board rather than
                  three lists. The holds and Done have none: nothing
                  follows Done, and a held card goes back where it was. */}
              {flows && (
                <ChevronRight aria-hidden className="ml-auto size-3.5 text-border" />
              )}
            </div>
          ))}
        </div>
        <div className="flex min-h-0 flex-1 gap-3 pt-2">
          <div className="flex min-w-[216px] flex-1 basis-0 flex-col gap-1 overflow-y-auto">
            <ScheduleAgeLine age={upAge} shows="Up next shows the last reading" className="mb-1" />
            <UpNextHold hold={upHold} />
            {upNext.length === 0 ? (
              <UpNextEmpty upReading={upReading} upRetryAt={upRetryAt} />
            ) : (
              <UpNextCards upNext={upNext} named={named} selectedId={selectedId} onSelect={onSelect} />
            )}
          </div>
          {COLUMNS.map(({ column }) => {
            const inColumn = cards.filter((c) => c.column === column);
            return (
              <div
                key={column}
                className="flex min-w-[216px] flex-1 basis-0 flex-col gap-1 overflow-y-auto"
              >
                {inColumn.length === 0 ? (
                  // All seven always draw, empty ones included: the board is
                  // fixed, and an empty column is a fact about it.
                  <p className="text-2xs text-muted-foreground">{ACTIVITY_COLUMN_EMPTY[column]}</p>
                ) : (
                  <ColumnCards column={column} inColumn={inColumn} widening={columns} selectedId={selectedId} onSelect={onSelect} />
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/**
 * With nothing at all on the board the columns are not drawn: the page is one
 * paragraph, the way the todo list already answers an empty board. Five empty
 * columns would be a diagram of a thing that is not happening.
 */
function NothingOnTheLine() {
  return (
    <p className="max-w-prose p-3 text-sm text-muted-foreground">
      Nothing on the board. <strong className="font-medium text-foreground">Start</strong> on
      a todo puts it here and runs one Do session that grills, builds, lands and closes it. The
      card sits in Building while the session works, in Verifying while a Verify reviews the
      change before it lands, in Landing while the change queues and lands, and in Proving while
      landed work needs proof. It moves to
      Waiting on people or Blocked while it needs a person or something else, and stays in Done
      for six hours once the work is pushed.
    </p>
  );
}
