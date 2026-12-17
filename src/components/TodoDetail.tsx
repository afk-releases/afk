"use client";

import ScheduleAgeLine from "./ScheduleAgeLine";
import type { ScheduleAge } from "@/lib/domain/route-contracts";
import { useRef, useState, type ReactNode } from "react";
import { Calendar, Flag, LoaderCircle, Maximize2, Play, ShieldCheck, Siren, Snowflake } from "lucide-react";
import IncidentBadge from "./IncidentBadge";
import type { MilestoneLine, MilestoneRow, MilestoneStanding as Standing } from "@/lib/milestones";
import WhereItStands from "./WhereItStands";
import Link from "next/link";
import { type TodoReading } from "@/lib/domain/activity";
import { type DocMeta } from "@/lib/domain/documents";
import { type ReferenceRow } from "@/lib/domain/references";
import { type HoldInbox, type TodoPane } from "@/lib/domain/route-contracts";
import { type TodoSessionMode } from "@/lib/domain/sessions";
import { type ListedTodo, type Todo, type TodoEpic, toTodoKind, type TodoNeed, type TodoOutcome } from "@/lib/domain/todos";
import { useDetail } from "@/lib/client-data";
import { amendedDocumentName, askChip, holdLine } from "@/lib/holds";
import { heldBy, sayNeeds } from "@/lib/needs";
import { REVIVE_LABEL, REVIVING, START_FRESH_TITLE, reviveTitle, unresumedLine } from "@/lib/revive-words";
import type { StartOptions, TodoActions } from "./useTodoActions";
import { AskFindingBanner, AskOutcomes, AskSentBackLine, AskSteps, pressDone, type AskDrafts, type AskFinding } from "./AskPane";
import ClickOpPane from "./ClickOpPane";
import { isClickOp } from "@/lib/click-op";
import { itemKeyOfTodo, type ItemSpot } from "@/lib/order";
import PlaceButton from "./PlaceButton";
import { relativeTime } from "./relative-time";
import { useSessionUrlState } from "./SessionPane";
import AttachedDocs from "./AttachedDocs";
import AttachedDesigns, { useOwnedDesigns } from "./AttachedDesigns";
import Markdown from "./Markdown";
import RefChip from "./RefChip";
import { useRefKind } from "./RefKindsProvider";
import { useRefPrefixes } from "./RefPrefixProvider";
import { journeyLines } from "@/lib/journey-lines";
import { normalizeRef, refPattern } from "@/lib/refs";
import { EpicPillLink, plainClick } from "./EpicPill";
import { hiddenRow } from "@/lib/hidden-line";
import OwnerLine from "./OwnerLine";
import RunsOnLine from "./RunsOnLine";
import ToolsLine from "./ToolsLine";
import SpendLine from "./SpendLine";
import TodoJourney, { JourneyInPane, useJourneyFailure, useJourneyRead } from "./TodoJourney";
import { filerOf, journeyWhen } from "@/lib/journey-steps";
import { FilerMark } from "./FilerMark";
import { Section } from "./ReferenceRow";
import TodoKindGlyph from "./KindGlyph";
import TodoPills from "./TodoPills";
import TodoNeedsSections from "./TodoNeeds";
import WaitLine from "./WaitLine";
import TodoReferences from "./TodoReferences";
import { modeLabel } from "./todo-modes";
import { useTodoFailure, useTodoPress } from "./todo-press";
import PressRefusal from "./PressRefusal";
import Loading, { ReadFailed } from "./Loading";
import { useAppStatus } from "./StatusProvider";
import { useStatusFailure } from "./useStatusFailure";
import { adminAll } from "@/lib/sight";
import { useTodoPane, withWords } from "@/lib/todo-pane-client";
import { isIced } from "@/lib/icebox";
import { formatDay, isScheduled, untilDay } from "@/lib/scheduled";
import TodoMenu from "./TodoMenu";
import { RequestBody, RequestByline, RequestDetails, RequestHistory, RequestNeededBy, RequestPills } from "./RequestParts";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { momentWords } from "@/lib/moment-words";
import { criteriaCount, sectionHref, type RefSection } from "@/lib/ref-sections";
import { SummaryGroup, SummaryRow } from "./RefSummary";
import { REFERENCES_NAME, rowsCounted, useTodoReferences } from "./TodoReferences";
import { useSpend, useSpendFailure } from "./SpendLine";
import RefIcon from "./RefIcon";
import { formatUsd } from "@/lib/spend-format";
import { useSight, useSteers } from "./SightProvider";
import { useWriter } from "./useWrite";

/**
 * A todo's parts as its own page lays them out (AFK-3451, P1 of AFK-3411's
 * plan): the acts for the page header, the head and the body for the main
 * column, and the details and the foot's sections for the side column.
 */
export interface TodoPageParts {
  actions: ReactNode;
  head: ReactNode;
  main: ReactNode;
  side: ReactNode;
  /**
   * Its page below `lg` (AFK-3454): a summary of what a person acts on
   * (`lead`) and grouped rows (`rows`), each opening one of `sections` on a
   * page of its own. The same pieces the desk draws, cut by section.
   */
  phone: { head: ReactNode; lead: ReactNode; rows: ReactNode; sections: Partial<Record<RefSection, ReactNode>> };
}

/**
 * The pane's props: a row as a list carries it, its reading, and the acts on
 * it. A whole todo comes with its reading; a list's row may come without one
 * (AFK-1769), and then the pane draws the reading it reads with the todo.
 */
type TodoDetailProps = Omit<Parameters<typeof TodoDetailLoaded>[0], "todo" | "reading"> &
  ({ todo: Todo; reading: TodoReading } | { todo: Pick<ListedTodo, "ref" | "title">; reading?: TodoReading });

/**
 * The pane for a row (AFK-724). A list sends its rows without their words,
 * so the pane reads the whole todo by its ref (`useTodoPane`), which a hover
 * or focus on the row has usually already done. Until it is here the pane
 * says the title and that the rest is loading, rather than drawing an empty
 * body as though the todo had none. A list that sends no reading (Backlog,
 * Todos) draws the pane's, which carries what Place would bring along.
 */
export default function TodoDetail(props: TodoDetailProps) {
  // Beside a session pane, the path's steps open what they name there (AFK-10697).
  return props.sessionBeside ? (
    <JourneyInPane>
      <TodoDetailRead {...props} />
    </JourneyInPane>
  ) : (
    <TodoDetailRead {...props} />
  );
}

function TodoDetailRead(props: TodoDetailProps) {
  // A caller holding the whole todo needs no read of it.
  const whole = "body" in props.todo ? (props.todo as Todo) : null;
  const { pane, failure } = useTodoPane(whole ? null : props.todo.ref);
  if (whole) return <TodoDetailLoaded {...props} todo={whole} reading={props.reading!} />;
  if (!pane) {
    return (
      <div className="flex flex-col gap-2">
        <p className="wrap-anywhere text-base font-medium">{props.todo.title}</p>
        <Loading failure={failure} name="This todo" />
      </div>
    );
  }
  return <TodoDetailLoaded {...props} todo={withWords(props.todo, pane.todo)} reading={props.reading ?? pane} />;
}

/**
 * The detail pane: the whole todo, with the actions. Title and body edit in
 * place: a todo written by a session is a one-liner the human often wants to
 * sharpen before doing it. Blur or Enter saves; Escape cancels.
 *
 * Its own module since AFK-85, because two surfaces render it — a product's
 * master list, and Activity — and the five mutations behind its actions moved
 * out with it into `useTodoActions`. Nothing about the component is
 * surface-aware: it takes a todo, what is true of it, and the acts.
 *
 * **The primary slot says exactly one of four things.** `Reopen` on a closed
 * todo; `● In flight ›`, which opens the session already on it; `▶ Revive`
 * on a todo on Activity whose newest Do can be resumed, which resumes it at
 * once whatever ended it (AFK-2300, AFK-11146), and `▶ Start`, a fresh Do,
 * on one whose Do can't be, with `Start a fresh Do` in the `⋯` beside
 * Revive; otherwise the Ready button (AFK-254), `Ready` or `Ready +N`,
 * which queues it for the sweep. Starting now is `Start now`, at the top of the
 * `⋯`. The `Waiting` pill went with the line's queue and `Parked` with the menu
 * it opened (AFK-154).
 *
 * **An open todo's Start is held back while a need is unmet** (AFK-170):
 * greyed, with the needs line under the byline saying why, and `Start anyway`
 * at the top of the `⋯` under a line naming what it needs — where it replaces
 * `Start now`. Not on a parked card (AFK-1921): its needs are what it waits
 * on, so its Start stays live and revives the Do that parked (AFK-2300). Nor
 * Revive (AFK-11146): the `⋯`'s Start a fresh Do sits under their line.
 *
 * Everything else is behind the `⋯`, which is `TodoMenu` — the same menu a
 * Backlog row carries (AFK-202), so the two cannot disagree. `Done` was an
 * outlined button beside Start until AFK-154; it joined the menu once the menu
 * was down to four, and the row is now one button and a menu wherever the
 * pane is. `Take off Activity` was never a button for a measured reason that
 * still holds: at 12.8px medium the label alone is 139px, in a pane 302px
 * wide at its narrowest.
 */
function TodoDetailLoaded({
  todo,
  reading: { classifying, session, attachments, filedBy, epic, epicHidden, needs, placing, verify, amends, agreement, outputs, sentBackOutput, revive, request },
  actions,
  places = false,
  onOpenEpic,
  behind = [],
  behindFailure = null,
  alone = false,
  openAlone = false,
  sessionBeside = false,
  startNow = false,
  page,
  lead,
  holdInbox,
}: {
  todo: Todo;
  /** What is true of it beside its own row (AFK-1098): its session, files, filer, epic, needs, placing, and an ask's outputs where its pane's read carries them (AFK-10868). */
  reading: TodoReading & Pick<TodoPane, "outputs" | "sentBackOutput" | "request">;
  /**
   * Every act on it, as `useTodoActions` makes them — one object, so a new
   * act is one edit here rather than one per surface (AFK-1098). A surface
   * wraps it to add its own step, as Backlog's close keeps its row on show.
   * Null reads it only, as a Viewer does (AFK-1267): no Start, Place or ⋯.
   */
  actions: TodoActions | null;
  /**
   * Offer Place and the `⋯`'s row ice: a surface the order is moved from —
   * Todos, and the todo on its own page. Elsewhere there is no Place:
   * Backlog is read only, every move being the Roadmap's (AFK-1186), an
   * ask never takes one, and an Activity card is already on Activity.
   */
  places?: boolean;
  /**
   * Where a session is opened on its own page rather than in a pane beside
   * this one (AFK-833): Todos, and the todo on its own page. `In flight`
   * links to `/sessions/<id>`.
   */
  alone?: boolean;
  /** Offer the todo on its own page, beside the key (AFK-833): a pane in a list. */
  openAlone?: boolean;
  /**
   * A session region sits beside this at `lg` and shows the todo's live
   * Verify itself (AFK-2289): Activity. The `Verify · round N ›` button then
   * leaves the desk, and stays below `lg`, where it opens the Verify full
   * screen.
   */
  sessionBeside?: boolean;
  /**
   * The primary slot is `Start now` (AFK-3593): an Up next card on Activity,
   * already in the order and next to start, so what is left to do is start
   * it before its turn comes. Held back while a need is unmet, as Start is.
   */
  startNow?: boolean;
  /**
   * Draw it as a page rather than a pane (AFK-3451): the todo's own page
   * hands the parts to this, which lays them out in its header and two
   * columns. The panes beside lists draw the card, as they always have.
   */
  page?: (parts: TodoPageParts) => ReactNode;
  /**
   * What leads the page's main column, before the body (AFK-3452): a trust
   * todo's amendment, which its page reads and draws as the Inbox does.
   */
  lead?: ReactNode;
  /** On an ask's or a trust todo's page, its newest Inbox stay (AFK-3452): the Details' Waiting line. */
  holdInbox?: HoldInbox;
  /**
   * An Inbox ask's *Behind it* (AFK-1021): the open todos waiting further
   * down than what it unblocks. Null while its read is on its way, where the
   * phone's Needs row counts nothing yet (AFK-8506).
   */
  behind?: TodoNeed[] | null;
  /** Why *Behind it*'s first read failed, in `failureLine`'s words, while `behind` is null (AFK-8506). */
  behindFailure?: string | null;
  /**
   * Open the epic's pane without leaving, where this surface can — the Todos
   * pane that draws its container. True when it did; absent or false, the
   * chip's link goes to its home product.
   */
  onOpenEpic?: (epic: TodoEpic) => boolean;
}) {
  // A Viewer of its product reads it (AFK-1267): no Start, Place or ⋯,
  // since the gate refuses each of them.
  const steers = useSteers(todo.productId) && actions !== null;
  // Done's sender, at the todo's product (AFK-2771).
  const writer = useWriter();
  // The acts, bound to this todo. Offered only where `steers` holds, so with
  // null actions none of them is reachable.
  const onClose = (outcome: TodoOutcome) => void actions?.setState(todo, "closed", outcome);
  const onReopen = () => void actions?.setState(todo, "open");
  const onStart = async (mode: TodoSessionMode, options?: StartOptions) => actions?.startSession(todo, mode, options);
  const onLeaveActivity = async () => actions?.leaveActivity(todo);
  const onSchedule = async (day: string | null) => actions?.schedule(todo, day);
  const onIce = async (on: boolean) => actions?.ice(todo, on);
  const onMilestone = async (on: boolean) => actions?.milestone(todo, on);
  // Whether the line above the title carries a kind's pill: not on a hold or a milestone, which wear their own mark.
  // The line above the title draws a kind's pill or a size's (AFK-3406) as well as an epic's.
  const pillsOwn = !todo.hold && ((todo.milestoneAt == null && toTodoKind(todo.kind) !== null) || todo.size != null);
  const onCutNeed = async (ref: string) => actions?.cutNeed(todo, ref);
  const onReady = places && actions ? (on: boolean, withRefs: string[]) => actions.ready(todo, on, withRefs) : undefined;
  const onThaw = places && actions ? () => actions.thawRow(todo) : undefined;
  // Place's menu (AFK-3594): a todo in an epic places the epic, a milestone its own row, any other todo itself.
  // An epic the reader can't see is named by its row's opaque key, which Place reads back (AFK-3785).
  const item = epicHidden && placing.row ? placing.row.key : itemKeyOfTodo(todo);
  const placeMenu =
    places && actions
      ? { productId: todo.productId, item, onPlace: (at: ItemSpot) => actions.placeItem(todo, item, at) }
      : undefined;
  const onIceRow = places && actions ? (on: boolean) => (on ? actions.iceRow(todo) : actions.thawRow(todo)) : undefined;
  // Which job is starting, or null. Not merely cosmetic: until the POST
  // returns there is no session for `todoSessions` to report, so nothing else
  // stops a second press starting a second session on the same todo — two
  // agents shaping one piece of intent in different directions, which is
  // exactly what "In flight" exists to prevent.
  const [starting, setStarting] = useState<TodoSessionMode | null>(null);
  // Whether the start out is a Revive (AFK-11146), which reads Reviving….
  const [revivePressed, setRevivePressed] = useState(false);
  // A pressed Revive whose Do couldn't be resumed, and a fresh one started.
  const [unresumed, setUnresumed] = useState(false);
  // The same param the session pane reads, so "In flight" opens the session
  // rather than merely reporting it.
  const [, setOpenSession] = useSessionUrlState();
  // The journey's own read, shared with its line (AFK-1747): its Do sessions, for the spend line, and whose answer Revive's title says the Do waits on (AFK-13961).
  const { journey, whose } = useJourneyRead(todo);
  const closed = todo.state === "closed";
  // Closing… or Reopening…, while that press is out on it (AFK-4707).
  const pressWord = useTodoPress(todo.ref);
  const onActivity = todo.onActivityAt !== null;
  const scheduled = isScheduled(todo);
  const iced = isIced(todo);
  // What this todo closes against (AFK-375): its own words, or — absent its
  // own — its epic's, said so a reader does not mistake one for the other.
  const acceptance = todo.acceptance
    ? { text: todo.acceptance, fromEpic: false }
    : epic?.acceptance
      ? { text: epic.acceptance, fromEpic: true }
      : null;
  // What the menu's popovers anchor on — the menu itself has closed by then.
  const actionsRef = useRef<HTMLSpanElement>(null);
  // What holds Start back: the needs not done yet, abandoned ones first. A
  // closed todo is held by nothing — Reopen is its only act. Nor is Revive
  // (AFK-11146): ⋯'s Start a fresh Do is what they hold, under their line.
  const unmet = heldBy(todo, needs.needs);
  const held = !revive && unmet.length > 0;
  // A trust todo (AFK-525): never a Do's, so Start stays off and the line
  // under the title says why, where a phone can read it.
  const hold = closed ? null : holdLine(todo, amends, agreement);
  // The one cell off a hub, paused (AFK-1188): a person's Start still starts,
  // and says it goes past the pause.
  // Until the status answers, Loading… stands in the line's place, for an Admin at All clients, whom alone it names cells to (AFK-8508).
  const status = useAppStatus();
  const statusFailure = useStatusFailure();
  const ownsAll = adminAll(useSight());
  const cellsUnread = !status && ownsAll;
  const cells = status?.queue.cells ?? [];
  const pausedCell = cells.length === 1 && cells[0].pause ? cells[0] : null;
  // An open ask (AFK-684) is never a Do's either, and its pane leads with
  // its steps; its outcomes sit under them (AFK-864), Done runs its check,
  // and what it found shows just above that row.
  const asking = !closed && todo.hold === "ask";
  // An open ask carrying a click op draws the click op's pane (AFK-10219).
  // An open click op, and one closed after its approval, whose pane keeps what afk's browser did (AFK-10220).
  const clickOp = (asking || (closed && todo.hold === "ask" && todo.clickOp?.approved)) && isClickOp(todo) ? (todo as Todo & { clickOp: NonNullable<Todo["clickOp"]> }) : null;
  const [finding, setFinding] = useState<AskFinding | null>(null);
  const [checking, setChecking] = useState<"done" | "anyway" | null>(null);
  // The answers the steps hold unticked (AFK-10867), which Done sends.
  const drafts = useRef<AskDrafts>({});
  // What a command printed goes by its step's tick before Done (AFK-10868): the steps set it, and a refusal stops Done.
  const saveOutputs = useRef<(() => Promise<boolean>) | null>(null);
  async function done(anyway = false) {
    setChecking(anyway ? "anyway" : "done");
    try {
      if (saveOutputs.current && !(await saveOutputs.current())) return;
      setFinding(await pressDone(writer, todo, anyway, drafts.current));
    } finally {
      setChecking(null);
    }
  }
  // ⋯ Done on an open ask is the pane's Done: through the check, and the
  // banner says what it found.
  const close = (outcome: TodoOutcome) => (asking && outcome === "done" ? void done() : onClose(outcome));

  async function start(mode: TodoSessionMode, options?: StartOptions) {
    setStarting(mode);
    setRevivePressed(options?.revive === true);
    try {
      setUnresumed((await onStart(mode, options))?.unresumed === true);
    } catch {
      // A failed start reads under the title (AFK-11246); whatever else
      // throws, it must not stick on "Starting…".
    } finally {
      setStarting(null);
    }
  }

  // What both of its shapes draw (AFK-3451): the pane beside a list, and the
  // todo's own page, which lays the same parts out in two columns.
  const acts = (
    <>
      {!closed && verify?.live && verify.sessionId && (
        <Button
          variant="outline"
          size="sm"
          className={sessionBeside ? "gap-1 lg:hidden" : "gap-1"}
          title={`The Verify is reading round ${verify.round} — open it`}
          {...(alone
            ? { nativeButton: false, render: <Link href={`/sessions/${encodeURIComponent(verify.sessionId)}`} /> }
            : { onClick: () => setOpenSession(verify.sessionId!, "push") })}
        >
          <ShieldCheck aria-hidden className="size-3.5" />
          Verify · round {verify.round} ›
        </Button>
      )}
      {!steers ? null : pressWord ? (
        /* A close or reopen out on it (AFK-4707): the act's word holds
           the row's actions until afk answers, so nothing on it takes a
           second press meanwhile. */
        <span role="status" data-pending className="flex items-center gap-1.5 text-xs text-muted-foreground max-lg:min-h-11">
          <LoaderCircle aria-hidden className="size-3.5 animate-spin" />
          {pressWord}
        </span>
      ) : closed ? (
        <Button
          variant="outline"
          size="sm"
          onClick={onReopen}
          title="Reopen: it comes back in its filing place, stopped, and nothing starts it until a person lifts the stop or starts it"
        >
          Reopen
        </Button>
      ) : (
        <>
          {session && alone ? (
            /* The session opens on its own page (AFK-831), where nothing
               beside this pane shows it. */
            <Button
              size="sm"
              nativeButton={false}
              render={<Link href={`/sessions/${encodeURIComponent(session.id)}`} />}
              className="gap-1.5 bg-primary-soft text-primary hover:bg-primary-soft"
              title={`${modeLabel(session.mode)} session is on this one right now (${session.status}) — open it`}
            >
              <span className="inline-block size-2 animate-pulse rounded-full bg-primary" />
              In flight ›
            </Button>
          ) : session ? (
            /* Already being worked: the slot is replaced rather than
               disabled, because the useful thing to offer is the session
               itself. Two agents shaping one piece of intent in different
               directions is the collision the single slot exists to
               prevent, and a marker that only said "no" was a dead end.
               Pushed, not replaced, so Back closes the session and leaves
               you on the todo rather than off the board entirely. */
            <Button
              size="sm"
              onClick={() => setOpenSession(session.id, "push")}
              className="gap-1.5 bg-primary-soft text-primary hover:bg-primary-soft"
              title={`${modeLabel(session.mode)} session is on this one right now (${session.status}) — open it`}
            >
              <span className="inline-block size-2 animate-pulse rounded-full bg-primary" />
              In flight ›
            </Button>
          ) : asking || todo.hold ? (
            /* An ask never takes Ready (AFK-684), and its outcomes sit
               at the bottom of its steps (AFK-864): the header keeps
               only ⋯. Nor does a trust todo, which is outside every
               order and waits on its amendment (AFK-3452). */
            null
          ) : !onActivity && startNow ? (
            <span className="flex" title={hold ?? (held ? `Needs ${sayNeeds(unmet)} done first — Start anyway is in ⋯` : undefined)}>
              <Button
                size="sm"
                className="gap-1.5"
                disabled={starting !== null || held || hold !== null}
                onClick={() => start("do")}
                title="Next in the order: start a Do on it now, before its turn comes"
              >
                {starting === "do" ? (
                  "Starting…"
                ) : (
                  <>
                    <Play className="size-3.5 fill-current" />
                    Start now
                  </>
                )}
              </Button>
            </span>
          ) : !onActivity ? (
            /* The page's one filled button: queue it for the sweep, and
               the needs that come with it by name (AFK-254). */
            onReady && <PlaceButton todo={todo} reading={placing} look="pane" onReady={onReady} onThaw={onThaw} menu={placeMenu} />
          ) : (
            /* A todo on Activity cannot carry the mark, so its one filled
               button sets a Do running at once: Revive where its newest Do
               can be resumed (AFK-11146), and Start, a fresh Do, where not. */
            <span
              className="flex"
              // Held back while a need is unmet, and the wrapper carries
              // the reason: a disabled button takes no pointer, so its own
              // title would never show. The needs line says it too, where
              // a phone can see it (AFK-170). Revive is held by none.
              title={
                hold ??
                (held
                  ? `Needs ${sayNeeds(unmet)} done first — Start anyway is in ⋯`
                  : pausedCell && !revive
                    ? `${pausedCell.name} is paused. Start runs this Do anyway.`
                    : undefined)
              }
            >
              {pausedCell && !held && hold === null && (
                <span className="mr-2 self-center text-2xs text-warning">{pausedCell.name} is paused</span>
              )}
              {cellsUnread && !held && hold === null && (
                <Loading inline failure={statusFailure} name="afk's status" className="mr-2 self-center text-2xs" />
              )}
              <Button
                size="sm"
                className="gap-1.5"
                disabled={starting !== null || held || hold !== null}
                onClick={() => start("do", revive ? { revive: true } : undefined)}
                title={revive ? reviveTitle(todo, revive, pausedCell?.name ?? null, { whose }) : START_FRESH_TITLE}
              >
                {starting === "do" ? (
                  revivePressed ? REVIVING : "Starting…"
                ) : (
                  <>
                    <Play className="size-3.5 fill-current" />
                    {revive ? REVIVE_LABEL : "Start"}
                  </>
                )}
              </Button>
            </span>
          )}
          <TodoMenu
            todo={todo}
            busy={session !== null}
            unmet={unmet}
            starting={starting}
            withStart={!onActivity && !startNow}
            fresh={!!revive && !session}
            anchor={actionsRef}
            onStart={(mode, options) => void start(mode, options)}
            onClose={close}
            onLeaveActivity={() => void onLeaveActivity()}
            onSchedule={onSchedule}
            onIce={(on) => void onIce(on)}
            onMilestone={actions ? (on) => void onMilestone(on) : undefined}
            liftStop={actions ? { placed: placing.queued, onLift: () => void actions.liftStop(todo) } : undefined}
            rowIce={
              onIceRow && placing.row && placing.row.state !== "upkeep" && placing.row.state !== "upkeep_unordered"
                ? { iced: placing.row.state === "iced", onIce: (on) => void onIceRow(on) }
                : undefined
            }
          />
        </>
      )}
    </>
  );
  const badges = (
    <>
      {asking && (
        /* The wall and platform, one chip by the ref (AFK-684). */
        // A declared platform's name of up to 40 characters wraps by whole words, never clipped (AFK-11816, row P6).
        <Badge className="h-auto min-w-0 shrink whitespace-normal bg-info-soft text-info" title={todo.askWorking?.why}>
          <span className="min-w-0 break-words">{askChip(todo)}</span>
        </Badge>
      )}
      {/* An incident (AFK-1181) is the first thing to know about a todo:
          it starts ahead of everything placed. Its line is below. */}
      <IncidentBadge todo={todo} />
      {/* A milestone (AFK-2676): its line below says where it stands. Not on
          the page, where the header's mark says it (AFK-3451). */}
      {!page && todo.milestoneAt !== null && !closed && (
        <Badge className="min-w-0 shrink bg-primary-soft text-primary" title="A milestone in the Plan">
          <Flag aria-hidden className="shrink-0" />
          <span className="truncate">milestone</span>
        </Badge>
      )}
      {iced && (
        /* Up here because an iced todo is not work, and that is the first
           thing to know about it; the moment is the badge's own, so the
           byline no longer says it. */
        <Badge
          // Where the head wraps, the badge drops to a line of its own whole;
          // only on a line too narrow for it alone does its moment ellipsise,
          // and the title keeps it whole.
          className="min-w-0 shrink bg-info-soft text-info"
          title={`Iced ${momentWords(todo.icedAt!)} — it stays off the open list until you thaw it`}
        >
          <Snowflake aria-hidden className="shrink-0" />
          <span className="truncate">iced · {relativeTime(todo.icedAt!)}</span>
        </Badge>
      )}
    </>
  );
  const lines = (
    <>
      {todo.incident && (
        /* The filer's line on what is live and broken (AFK-1181), in the
           scheduled line's place and the destructive colour. A closed todo
           keeps it as the record of what it was. */
        <p
          className={`mt-0.5 flex min-w-0 items-start gap-1.5 text-xs font-medium ${closed ? "text-muted-foreground" : "text-destructive"}`}
          title={
            closed
              ? `Marked an incident ${momentWords(todo.incidentAt!)}`
              : `Marked an incident ${momentWords(todo.incidentAt!)} — it starts ahead of everything placed`
          }
        >
          <Siren aria-hidden className="mt-px size-3.5 shrink-0" />
          <span className="min-w-0">
            {closed ? "Was an incident" : "Incident"} · {todo.incident}
            <span className="font-normal text-muted-foreground"> · marked {relativeTime(todo.incidentAt!)}</span>
          </span>
        </p>
      )}
      {todo.milestoneAt !== null && !closed && <MilestoneStanding productId={todo.productId} todoRef={todo.ref} part={page ? "line" : "all"} />}
      {scheduled && (
        /* A line of its own, in the info colour (AFK-215): a scheduled todo
           is not work until its day, which deserves more than a byline
           segment. */
        <p
          className="mt-0.5 flex items-center gap-1.5 text-xs font-medium text-info"
          title="It comes back to Open on this day, in its filing place, and afk sends a push"
        >
          <Calendar aria-hidden className="size-3.5 shrink-0" />
          Surfaces {formatDay(todo.surfacesOn!)} · {untilDay(todo.surfacesOn!)}
        </p>
      )}
      <WaitLine todo={todo} />
      {unresumed && session && (
        /* A pressed Revive found its Do couldn't be resumed, so the Do now on it is a fresh one (AFK-11146). */
        <p role="status" className="mt-0.5 text-xs text-muted-foreground">
          {unresumedLine(todo.ref)}
        </p>
      )}
      {hold && !page && (
        /* A trust todo (AFK-525) in the scheduled line's register: it is not
           Do work, and this is why Start and Ready are off. On the page it
           leads the pill line, as the ask's wall chip does (AFK-3452). */
        <p className="mt-0.5 text-xs font-medium text-info">{hold}</p>
      )}
    </>
  );
  const asks = clickOp ? (
    /* A click op's pane (AFK-10219): its effect first, then Approve and Do it myself. */
    <>
      {!page && <AskSentBackLine todo={todo} output={sentBackOutput} />}
      <ClickOpPane
        todo={clickOp}
        steers={steers && asking}
        busy={checking !== null}
        finding={finding}
        onFinding={setFinding}
        onDone={() => void done()}
        onCloseAnyway={() => void done(true)}
        closing={checking === "anyway"}
        drafts={drafts}
        saveOutputs={saveOutputs}
        outputs={outputs}
      />
    </>
  ) : (
    <>
      {asking && !page && <AskSentBackLine todo={todo} output={sentBackOutput} />}
      {asking && <AskSteps todo={todo} onFinding={setFinding} drafts={drafts} saveOutputs={saveOutputs} outputs={outputs} finding={finding} />}
      {/* What Done found, just above the row it was pressed in (AFK-864). */}
      {asking && finding && (
        <AskFindingBanner finding={finding} closing={checking === "anyway"} onCloseAnyway={() => void done(true)} />
      )}
      {asking && steers && <AskOutcomes todo={todo} busy={checking !== null} onDone={() => void done()} />}
    </>
  );
  const body = todo.body ? (
    <Markdown>{todo.body}</Markdown>
  ) : (
    <p className="text-sm text-muted-foreground">No detail — the title is the whole thought.</p>
  );
  // A milestone's page leads with where it stands and its needs (AFK-3452).
  const milestonePage = Boolean(page) && todo.milestoneAt !== null && !closed;
  const main = (
    <>
      {page && asks}
      {page && lead}
      {milestonePage && (
        <>
          <MilestoneStanding productId={todo.productId} todoRef={todo.ref} part="stands" />
          <MilestoneNeeds todo={todo} needs={needs} onCut={closed || !steers ? undefined : onCutNeed} />
        </>
      )}
      {/* A request's own body (AFK-14295): its need, why and what we know, read from the request rather than its Markdown. */}
      {request ? <div className="mt-2">{<RequestBody todo={todo} view={request} />}</div> : <div className={`${page && (asking || lead) ? "mt-4" : "mt-2"} border-t border-border pt-2`}>{body}</div>}
      {acceptance && <TodoAcceptance text={acceptance.text} fromEpic={acceptance.fromEpic} />}
    </>
  );
  const foot = (
    <>
      {/* The foot: its sections on one rule, reading down from what this
          todo belongs to, through what is in your way, to what is only a
          record. Epic leads (AFK-215), then Needs and Needed by, because they
          are the only part of it you may have to go and do something about,
          and all three come off the board, so they are there the moment the
          todo is. Below them, what an earlier pass settled, then
          who says this todo's name and what happened because of it — that
          last pair reads its own endpoint, because the git and gh half is not
          something to ship with every board. Each renders nothing when it has
          nothing, so a fresh todo still ends at its body. */}
      {epic && (
        <Section
          label="Epic"
          counted={false}
          rows={[epicRow(epic)]}
          onOpen={(_, e) => {
            if (onOpenEpic && plainClick(e) && onOpenEpic(epic)) e.preventDefault();
          }}
        />
      )}
      {!epic && epicHidden && <Section label="Epic" counted={false} rows={[hiddenRow("epic", 1, ["epic", "epics"])]} />}
      <TodoNeedsSections
        todo={todo}
        needs={needs}
        onCut={closed || !steers ? undefined : onCutNeed}
        neededByLabel={todo.hold ? "Unblocks" : undefined}
        behind={behind}
        behindFailure={behindFailure}
        withNeeds={!milestonePage}
      />
      {milestonePage && <MilestoneStanding productId={todo.productId} todoRef={todo.ref} part="joined" />}
      {attachments.length > 0 && <TodoAttachments docs={attachments} />}
      <TodoDesigns todoId={todo.id} />
      {/* No Do works a request, so it has no work of its own to list (AFK-14295). */}
      {!request && <TodoReferences todoRef={todo.ref} />}
    </>
  );

  // The head above its path (AFK-3451), which a phone's summary leads with,
  // its path a row of its own there (AFK-3454).
  const headTop = (
    <>
      {/* The pill line (AFK-3411's design): the epic's, kind's and size's
          pills, then what the pane's key row says beside its key — the
          ask's wall, an incident, iced. A milestone's own mark is the
          header's, and its line below says where it stands. */}
      <div className="flex flex-wrap items-center gap-1.5 empty:hidden">
        {hold && <p className="text-xs font-medium text-info">{hold}</p>}
        {request && <RequestPills todo={todo} view={request} />}
        {(epic || pillsOwn) && <TodoPills todo={todo} epic={epic} onOpenEpic={onOpenEpic} />}
        {badges}
      </div>
      <h2 className={`mt-2 wrap-anywhere text-xl font-medium ${closed ? "text-muted-foreground" : ""}`}>{todo.title}</h2>
      {request && <RequestByline view={request} />}
      <Byline todo={todo} filedBy={filedBy} />
      {request && <RequestNeededBy view={request} />}
      {lines}
      {asking && <AskSentBackLine todo={todo} output={sentBackOutput} />}
    </>
  );

  if (page) {
    return page({
      actions: (
        <span ref={actionsRef} className="flex items-center gap-1.5">
          {acts}
        </span>
      ),
      head: (
        <>
          {headTop}
          {/* A request's page reads its position in its pills and Needed by, and has no path of a Do's (AFK-14295). */}
          {!request && <TodoJourney todo={todo} reading={{ filedBy, needs, session, placing }} filedAtOnly />}
        </>
      ),
      main,
      phone: {
        head: headTop,
        lead: (
          <>
            {asks}
            {lead}
            {request && <RequestBody todo={todo} view={request} />}
            {milestonePage && <MilestoneStanding productId={todo.productId} todoRef={todo.ref} part="stands" />}
          </>
        ),
        rows: (
          <>
            <SummaryGroup>
              <PathRow todo={todo} reading={{ filedBy, needs, session, placing }} />
              {/* A request's body leads its summary (AFK-14295), so it takes no row of its own. */}
              {!request && (
                <SummaryRow
                  // An ask's body is its why, and a trust todo's its reason (AFK-3452's boards).
                  label={todo.hold === "ask" ? "Why" : "Description"}
                  href={sectionHref(todo.ref, "description")}
                  preview={todo.body || "No detail — the title is the whole thought."}
                />
              )}
              {acceptance && <SummaryRow label="Done when" href={sectionHref(todo.ref, "done-when")} value={criteriaCount(acceptance.text)} />}
            </SummaryGroup>
            <SummaryGroup>
              {epic && (
                <SummaryRow
                  label="Epic"
                  href={epic.href}
                  value={
                    <>
                      <RefIcon kind={{ names: "epic", colour: epic.colour, productId: epic.productId }} />
                      <span className="truncate">{epic.members === 0 ? epic.ref : `${epic.done} of ${epic.members} done`}</span>
                    </>
                  }
                />
              )}
              <NeedsRow todo={todo} needs={needs} behind={behind} failure={behindFailure} />
              <ReferencesRows todoRef={todo.ref} spend={`/api/todos/${encodeURIComponent(todo.id)}/spend`} verify={verify} dos={journey?.dos?.count ?? null} />
              <AttachmentsRow todo={todo} attachments={attachments.length} />
              {todo.hold === "trust" && <SummaryRow label="Amends" value={<span className="truncate">{amendedDocumentName(amends, agreement)}</span>} />}
              {!closed && (
                <SummaryRow
                  label="Owner"
                  value={<OwnerLine owner={todo.owner} scope={{ kind: "product", id: todo.productId }} endpoint={`/api/todos/${encodeURIComponent(todo.id)}/owner`} />}
                />
              )}
              <SummaryRow label="Runs on" value={<RunsOnLine todoId={todo.id} />} />
              <SummaryRow label="Tools" value={<ToolsLine todoId={todo.id} />} />
            </SummaryGroup>
          </>
        ),
        sections: {
          description: body,
          path: <TodoJourney todo={todo} reading={{ filedBy, needs, session, placing }} filedAtOnly />,
          "done-when": acceptance && <TodoAcceptance text={acceptance.text} fromEpic={acceptance.fromEpic} />,
          needs: <TodoNeedsSections todo={todo} needs={needs} onCut={closed || !steers ? undefined : onCutNeed} neededByLabel={todo.hold ? "Unblocks" : undefined} behind={behind} behindFailure={behindFailure} />,
          mentions: <TodoReferences todoRef={todo.ref} only="mentions" />,
          work: (
            <>
              <SpendLine endpoint={`/api/todos/${encodeURIComponent(todo.id)}/spend`} verify={verify} dos={journey?.dos?.count ?? null} />
              <TodoReferences todoRef={todo.ref} only="work" />
            </>
          ),
          attachments: (
            <>
              {attachments.length > 0 && <TodoAttachments docs={attachments} />}
              <TodoDesigns todoId={todo.id} />
            </>
          ),
        },
      },
      side: (
        <>
          <section aria-label="Details" className="mt-3 border-t border-border pt-2">
            <p className="text-2xs uppercase tracking-wide text-muted-foreground">Details</p>
            <dl className="mt-1.5 grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs">
              {/* A request names its holder and team in place of a Do's owner, runner and tools (AFK-14295). */}
              {request ? (
                <RequestDetails view={request} />
              ) : (
                <>
                  <dt className="text-muted-foreground">Owner</dt>
                  <dd className="min-w-0">
                    <OwnerLine owner={todo.owner} scope={{ kind: "product", id: todo.productId }} endpoint={`/api/todos/${encodeURIComponent(todo.id)}/owner`} />
                  </dd>
                  <dt className="text-muted-foreground">Runs on</dt>
                  <dd className="min-w-0">
                    <RunsOnLine todoId={todo.id} />
                  </dd>
                  <dt className="text-muted-foreground">Tools</dt>
                  <dd className="min-w-0">
                    <ToolsLine todoId={todo.id} />
                  </dd>
                </>
              )}
              {closed && todo.closedAt && (
                <>
                  <dt className="text-muted-foreground">Closed</dt>
                  <dd className="min-w-0" title={momentWords(todo.closedAt)}>
                    {todo.outcome === "wont_do" ? "Won't do" : "Done"} · {journeyWhen(todo.closedAt)}
                  </dd>
                </>
              )}
              {asking && todo.askRaisedAt && (
                <>
                  <dt className="text-muted-foreground">Waiting</dt>
                  <dd className="min-w-0" title={momentWords(todo.askRaisedAt)}>
                    since {journeyWhen(todo.askRaisedAt)}
                  </dd>
                </>
              )}
              {!closed && todo.hold === "trust" && holdInbox?.stay?.open && (
                <>
                  <dt className="text-muted-foreground">Waiting</dt>
                  <dd className="min-w-0" title={momentWords(holdInbox.stay.arrivedAt)}>
                    since {journeyWhen(holdInbox.stay.arrivedAt)}
                  </dd>
                </>
              )}
              {todo.hold === "trust" && (
                <>
                  <dt className="text-muted-foreground">Amends</dt>
                  <dd className="min-w-0">{amendedDocumentName(amends, agreement)}</dd>
                </>
              )}
              {request ? (
                <>
                  <dt className="text-muted-foreground">Filed</dt>
                  <dd className="min-w-0" title={momentWords(todo.createdAt)}>
                    {journeyWhen(todo.createdAt)}
                  </dd>
                </>
              ) : (
                <SpendLine endpoint={`/api/todos/${encodeURIComponent(todo.id)}/spend`} verify={verify} dos={journey?.dos?.count ?? null} term />
              )}
            </dl>
          </section>
          {foot}
          {request && <RequestHistory todo={todo} view={request} filedBy={filerOf(todo, filedBy).by} />}
        </>
      ),
    });
  }

  return (
    <div
      /* Capped at the viewport and scrolling itself on a wide screen, so a
         pane longer than the window has a bottom you can reach — the
         attachment list, and the end of any long body, were simply gone
         before. Below `lg` the pane is the screen and the scroller is
         outside it, so the cap is `lg:` only (TODO-128). */
      className="@container rounded-lg border border-border bg-card px-4 py-3 lg:max-h-[calc(100vh-8rem)] lg:overflow-y-auto"
    >
      {/* 44pt tall below `lg` whoever reads it, so the ref's 44pt box stays
          inside the row even where it draws no buttons (AFK-4470). */}
      <div className="flex flex-wrap items-center gap-2 max-lg:min-h-11">
        {/* The row of what this todo *is* and what you can do about it, and
            nothing else (AFK-215): the glyph, the key, the icebox where it is
            there, and the actions pushed right by `ml-auto`. Who filed it is
            the byline's, its epic has a line of its own and a section in the
            foot, and closed and scheduled are said below the title — the
            chips that used to share this row drew over each other on a phone
            and lost their names on a desktop pane. Where the row runs out of
            width it wraps between its pieces, the actions dropping to a line
            of their own, rather than squeezing a badge to a sliver or pushing
            ⋯ past the pane's edge (AFK-9115). */}
        <TodoKindGlyph
          todo={todo}
          classifying={classifying}
          amends={amends}
          agreement={agreement}
          // Grey under the epic's pill, as on the row (AFK-208).
          muted={Boolean(epic)}
        />
        {/* The key links to the todo on its own page (AFK-833): it stands
            alone here, in no row. */}
        {/* Its 44pt box takes its own line's height below `lg`, so a wrapped
            line beneath never lies under it (AFK-9115). */}
        <RefChip refId={todo.ref} icon={false} href={`/todos/${encodeURIComponent(todo.ref)}`} className="max-lg:my-0" />
        {badges}
        <span ref={actionsRef} className="ml-auto flex shrink-0 items-center gap-1.5">
          {acts}
          {openAlone && (
            /* The todo on its own page, a tab of its own on ⌘-click (AFK-833). */
            <Button
              variant="outline"
              size="icon-sm"
              nativeButton={false}
              render={<Link href={`/todos/${encodeURIComponent(todo.ref)}`} />}
              // A phone has no tabs to open it in, and its drill-in is already the todo alone.
              className="max-lg:hidden"
              aria-label={`Open ${todo.ref} on its own`}
              title="Open on its own"
            >
              <Maximize2 />
            </Button>
          )}
        </span>
      </div>
      {/* The line above the title (AFK-215, AFK-3404): the epic's label,
          front and centre on the pane's whole width, then the kind's pill,
          which says what afk reads the todo as. The Epic section in the foot
          names the epic again, beside the other relations. */}
      {(epic || pillsOwn) && (
        <div className="mt-1.5">
          <TodoPills todo={todo} epic={epic} onOpenEpic={onOpenEpic} />
        </div>
      )}
      {/* Read, never typed into: a session rewrites a todo with update_todo or
          edit_todo (TODO-73). */}
      <PaneTitle todo={todo} epic={epic} pillsOwn={pillsOwn} />
      {/* Its journey from filing to production (AFK-1663), in the place
          the "filed by … closed …" byline had, so the pane gains no height:
          who filed it and when, what it waited for, its Do, its landing and
          how far its change has got, each linking to what owns it. */}
      <TodoJourney todo={todo} reading={{ filedBy, needs, session, placing }} />
      {/* What it has cost (AFK-318), under the journey, after when it was last edited: its
          sessions' turns and any eval run one started, counting its Do and its
          Verify sessions apart (AFK-1747). Nothing where nothing is recorded. */}
      <SpendLine
        endpoint={`/api/todos/${encodeURIComponent(todo.id)}/spend`}
        verify={verify}
        dos={journey?.dos?.count ?? null}
        lead={
          /* `edited` appears on strict inequality: the store keeps updated_at
             exactly equal to created_at until the first text edit. */
          todo.updatedAt !== todo.createdAt ? (
            <span className="whitespace-nowrap" title={momentWords(todo.updatedAt)}>
              edited {relativeTime(todo.updatedAt)}
            </span>
          ) : undefined
        }
      />
      {/* Who owns it (AFK-1040): who gets its questions and settles a
          disagreement, or nobody yet. An Admin of its product changes it. */}
      {!closed && (
        <p className="mt-1 flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
          <span>Owner</span>
          <OwnerLine owner={todo.owner} scope={{ kind: "product", id: todo.productId }} endpoint={`/api/todos/${encodeURIComponent(todo.id)}/owner`} />
        </p>
      )}
      {lines}
      {asks}
      {main}
      {foot}
    </div>
  );
}

/**
 * A todo's attached documents: what an earlier session settled about it,
 * listed under the body and read where they sit.
 *
 * The heading says "settled" rather than naming who settled it, because many
 * kinds of thing land here — a canvas and what it settles, a closing record
 * that outgrew a body, and from before AFK-154 an architect's plan or a refined
 * ask.
 *
 * Expanded in place rather than opened in the doc viewer, because you read a
 * plan while looking at the todo it is a plan for — sending you to another tab
 * to read it costs you the thing it is about. Content is fetched on expand:
 * an OpenAPI document is not something to ship with the board on the chance
 * someone opens it.
 *
 * Which one is expanded lives in `?doc=` — the same key every other owner's
 * view names its open document by, which is what lets a `[the seam](doc:<id>)`
 * link land here with the document already open rather than a click away
 * behind a collapsed list. It also makes an expanded attachment a link you
 * can hand to someone, and a reload keeps it open.
 */
/**
 * Who filed it, when, and when it was last edited, under the title on the
 * todo's own page (AFK-3451): the page's Filed step then says only when.
 * `edited` appears on strict inequality: the store keeps updated_at exactly
 * equal to created_at until the first text edit.
 */
function Byline({ todo, filedBy }: { todo: Todo; filedBy: TodoReading["filedBy"] }) {
  const { by, ref, href } = filerOf(todo, filedBy);
  // The prose pill, as every other byline names its filer (FilerMark).
  const who = ref && filedBy ? <FilerMark session={filedBy} /> : by;
  // The last press's failure on it, from the page or any row (AFK-11246), until the next press.
  const pressFailed = useTodoFailure(todo.ref);
  return (
    <>
      <p className="mt-1 text-xs text-muted-foreground">
        {by && (
          <>
            Filed by{" "}
            {href ? (
              <Link href={href} className="text-foreground/80 hover:underline decoration-dotted underline-offset-2">
                {who}
              </Link>
            ) : (
              who
            )}{" "}
            ·{" "}
          </>
        )}
        <span title={momentWords(todo.createdAt)}>{by ? journeyWhen(todo.createdAt) : `Filed ${journeyWhen(todo.createdAt)}`}</span>
        {todo.updatedAt !== todo.createdAt && (
          <span className="whitespace-nowrap" title={momentWords(todo.updatedAt)}>
            {" "}
            · edited {relativeTime(todo.updatedAt)}
          </span>
        )}
      </p>
      <PressRefusal line={pressFailed} className="mt-1.5" />
    </>
  );
}

/** The pane's title, and under it the last press's failure on the todo, from the pane or any row, until the next press (AFK-11246). */
function PaneTitle({ todo, epic, pillsOwn }: { todo: Todo; epic: TodoReading["epic"]; pillsOwn: boolean }) {
  const pressFailed = useTodoFailure(todo.ref);
  return (
    <>
      <p className={`${epic || pillsOwn ? "mt-1.5" : "mt-2"} wrap-anywhere text-base font-medium md:text-sm ${todo.state === "closed" ? "text-muted-foreground" : ""}`}>{todo.title}</p>
      <PressRefusal line={pressFailed} className="mt-1" />
    </>
  );
}

/**
 * The epic this todo is in, as the foot's Epic section draws it (AFK-215): a
 * relation like its needs, in their row's shape — its ref, its title, and how
 * far it has come. The pill is the line above the title's, not the row's.
 */
function epicRow(epic: TodoEpic): ReferenceRow {
  return {
    kind: "epic",
    id: `epic:${epic.ref}`,
    token: epic.ref,
    title: epic.title,
    meta: epic.members === 0 ? "" : `${epic.done} of ${epic.members} done`,
    href: epic.href,
    external: false,
    at: null,
  };
}

/**
 * What this todo closes against (AFK-375), read-only: the product manager's
 * contract with implementers, not the user's to edit here. `fromEpic` says
 * so when this todo carries none of its own and the words are its epic's.
 */
function TodoAcceptance({ text, fromEpic }: { text: string; fromEpic: boolean }) {
  return (
    <div className="mt-3 border-t border-border pt-2">
      <p className="text-2xs uppercase tracking-wide text-muted-foreground">
        Acceptance criteria{fromEpic ? " — from the epic" : ""}
      </p>
      <JourneysItChanges text={text} />
      <div className="mt-1.5 text-sm">
        <Markdown>{text}</Markdown>
      </div>
    </div>
  );
}

/**
 * The journeys this todo changes, beside its criteria (AFK-1856): each ref
 * its `Journey:` line names that is a journey, linking to its page. A ref
 * there that names a todo, or nothing, is prose and stays in the criteria.
 */
function JourneysItChanges({ text }: { text: string }) {
  const prefixes = useRefPrefixes();
  const pattern = refPattern(prefixes);
  const refs = [...new Set(journeyLines(text).flatMap((l) => [...l.matchAll(pattern)].map((m) => normalizeRef(m[0]))))];
  if (refs.length === 0) return null;
  return (
    <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs empty:hidden">
      {refs.map((ref) => (
        <JourneyLink key={ref} refId={ref} />
      ))}
    </p>
  );
}

function JourneyLink({ refId }: { refId: string }) {
  const kind = useRefKind(refId);
  if (kind?.names !== "journey") return null;
  return (
    <span className="flex items-center gap-1.5">
      <span className="text-muted-foreground">Changes the journey</span>
      <RefChip refId={refId} href={`/todos/${encodeURIComponent(refId)}`} />
    </span>
  );
}

function TodoAttachments({ docs }: { docs: DocMeta[] }) {
  return (
    <div className="mt-3 border-t border-border pt-2">
      <p className="text-2xs uppercase tracking-wide text-muted-foreground">
        {docs.length === 1 ? "1 attachment" : `${docs.length} attachments`} — what
        an earlier pass settled
      </p>
      <div className="mt-1.5">
        <AttachedDocs docs={docs} />
      </div>
    </div>
  );
}

/** The designs this todo owns, beside its attachments, each with its still (AFK-846). */
function TodoDesigns({ todoId }: { todoId: string }) {
  const { designs, failure } = useOwnedDesigns({ todo: todoId });
  // A failed read stands where the designs would go, with no head of its own (AFK-8509).
  if (failure !== null) {
    return (
      <div className="mt-3 border-t border-border pt-2">
        <ReadFailed failure={failure} name="This todo's designs" className="text-xs" />
      </div>
    );
  }
  if (designs.length === 0) return null;
  return (
    <div className="mt-3 border-t border-border pt-2">
      <p className="text-2xs uppercase tracking-wide text-muted-foreground">
        {designs.length === 1 ? "1 design" : `${designs.length} designs`}
      </p>
      <div className="mt-1.5">
        <AttachedDesigns designs={designs} />
      </div>
    </div>
  );
}

/** Before Plan's link, by where the milestone's row stands (AFK-13313): in the Plan only while it is placed. */
const MILESTONE_ROW_WORDS: Record<Exclude<MilestoneRow, "waiting">, string> = {
  placed: "Milestone in the",
  not_placed: "Milestone, not placed yet in the",
  iced: "Milestone, iced in the",
};

/**
 * The line under a milestone's title (AFK-13313): where its row stands, as
 * Plan and the path say it. One waiting for work is kept off Plan's page
 * (AFK-12521), so its line names no Plan to go to.
 */
function MilestoneRowLine({ row, slug }: { row: MilestoneRow; slug: string }) {
  if (row === "waiting") return <span className="min-w-0">Milestone waiting for work</span>;
  return (
    <span className="min-w-0">
      {MILESTONE_ROW_WORDS[row]}{" "}
      <Link href={`/p/${encodeURIComponent(slug)}/plan`} className="underline underline-offset-2">
        Plan
      </Link>
    </span>
  );
}

/**
 * Where a milestone stands (AFK-2676): that it is one, and where its row
 * stands in the Plan (AFK-3591, AFK-3592, AFK-13313), then *Where it
 * stands* (AFK-2905), dated at the product's own pace (AFK-3146). Until the milestones' read answers a pane's
 * line and the page's *Where it stands* read Loading…, and the shared line
 * once that read fails (AFK-8506); the page's head line and *Joined* come with it.
 */
function MilestoneStanding({
  productId,
  todoRef,
  part = "all",
}: {
  productId: string;
  todoRef: string;
  /**
   * Which of it to draw: all of it, as the panes do; or on the page
   * (AFK-3452), its line in the head, *Where it stands* in the main column
   * and *Joined* in the side column, each from the one read.
   */
  part?: "all" | "line" | "stands" | "joined";
}) {
  const { data, failure } = useDetail<{ milestones: MilestoneLine[]; slug: string; standing?: Standing | null; age?: ScheduleAge }>(
    `/api/products/${encodeURIComponent(productId)}/plan?milestones&standing=${encodeURIComponent(todoRef)}`,
  );
  if (data === null) {
    if (part === "line" || part === "joined") return null;
    return <Loading className={part === "all" ? "mt-0.5 text-xs" : undefined} failure={failure} name="Where it stands" />;
  }
  const lines = data?.milestones ?? [];
  const line = lines.find((m) => m.ref === todoRef);
  if (!line) return null;
  // Its date's schedule, said with its age once past its backstop (AFK-5094), above *Where it stands*.
  const age = <ScheduleAgeLine age={data?.age} shows="this date is from the last reading" className="mt-1" />;
  if (part === "joined") return data?.standing ? <WhereItStands standing={data.standing} part={part} /> : null;
  if (part === "stands")
    return data?.standing ? (
      <>
        {age}
        <WhereItStands standing={data.standing} part={part} />
      </>
    ) : null;
  return (
    <>
      <p className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs font-medium text-primary">
        <Flag aria-hidden className="size-3.5 shrink-0" />
        <MilestoneRowLine row={line.row} slug={data.slug} />
      </p>
      {part === "all" && data?.standing && (
        <>
          {age}
          <WhereItStands standing={data.standing} />
        </>
      )}
    </>
  );
}

/**
 * A milestone's needs in its page's main column (AFK-3452): what it is made
 * of, open first and the done folded behind *Show N done*, each cut from
 * here as from the side column's Needs.
 */
function MilestoneNeeds({ todo, needs, onCut }: { todo: Todo; needs: TodoReading["needs"]; onCut?: (ref: string) => Promise<void> }) {
  return <TodoNeedsSections todo={todo} needs={needs} onCut={onCut} only="needs" />;
}

/**
 * The phone summary's Path row (AFK-3454): the step it is at. Where the
 * journey's first read fails, the row keeps its label and link and the
 * shared line stands under it, outside the link (AFK-9161).
 */
function PathRow({ todo, reading }: { todo: Todo; reading: Pick<TodoReading, "filedBy" | "needs" | "session" | "placing"> }) {
  const failure = useJourneyFailure(todo.id);
  return (
    <SummaryRow
      label="Path"
      href={sectionHref(todo.ref, "path")}
      value={<TodoJourney todo={todo} reading={reading} filedAtOnly now />}
      below={failure !== null && <ReadFailed failure={failure} name="The path" />}
    />
  );
}

/**
 * The phone summary's Needs row (AFK-3454): *Needs*, *Needed by* or, on a
 * hold, *Unblocks*, by which it has, with the count. One row for both, since
 * one section page draws both. Nothing where it has neither.
 *
 * Until an ask's *Behind it* answers (`behind` null), what it unblocks has no
 * count: *Unblocks* with Loading… in the count's place (AFK-8506), and the
 * shared line under the row, outside its link, once the read fails (AFK-9161).
 */
function NeedsRow({ todo, needs, behind, failure }: { todo: Todo; needs: TodoReading["needs"]; behind: TodoNeed[] | null; failure: string | null }) {
  const own = needs.needs.length;
  const byWord = todo.hold ? "Unblocks" : "Needed by";
  if (behind === null) {
    // Once the read fails its line stands under the row, never inside the link, so the row keeps only what it knows (AFK-9161).
    const waiting = failure === null && <Loading inline />;
    return (
      <SummaryRow
        label={own > 0 ? "Needs" : byWord}
        href={sectionHref(todo.ref, "needs")}
        below={failure !== null && <ReadFailed failure={failure} name="What it unblocks" />}
        value={
          own > 0 ? (
            <>
              <span>
                {own} · {byWord.toLowerCase()}
              </span>
              {waiting}
            </>
          ) : (
            waiting
          )
        }
      />
    );
  }
  const by = needs.neededBy.length + (needs.holds ?? []).length + behind.length;
  if (own + by === 0) return null;
  return (
    <SummaryRow
      label={own > 0 ? "Needs" : byWord}
      href={sectionHref(todo.ref, "needs")}
      value={own > 0 && by > 0 ? `${own} · ${byWord.toLowerCase()} ${by}` : own + by}
    />
  );
}

/**
 * Its Mentioned in and Work rows (AFK-3454), each with its count, Work with
 * what it has cost where anything is spent. Each only where it has rows, or
 * Work while the scan runs. Where a first read fails, the shared line stands
 * in the group: the rows' one where they go, and the spend's under Work, or
 * where Work goes (AFK-9161).
 */
function ReferencesRows({
  todoRef,
  spend: endpoint,
  verify,
  dos,
}: {
  todoRef: string;
  spend: string;
  verify: TodoReading["verify"];
  dos: number | null;
}) {
  const { refs, failure } = useTodoReferences(todoRef);
  const spend = useSpend(endpoint, verify, dos);
  const spendFailure = useSpendFailure(endpoint);
  const mentions = refs ? rowsCounted(refs.mentions) : 0;
  const work = refs ? rowsCounted(refs.work) : 0;
  const spendFailed = spendFailure !== null && <ReadFailed failure={spendFailure} name="The spend" />;
  const workRow = work > 0 || spend || refs?.scan === "running";
  return (
    <>
      {mentions > 0 && <SummaryRow label="Mentioned in" href={sectionHref(todoRef, "mentions")} value={mentions} />}
      {/* A failed read says so where its rows go, never inside a row's link (AFK-9161). */}
      {failure !== null && (
        <li className="px-3.5 py-2.5">
          <ReadFailed failure={failure} name={REFERENCES_NAME} />
        </li>
      )}
      {workRow && (
        <SummaryRow
          label="Work"
          href={sectionHref(todoRef, "work")}
          below={spendFailed}
          value={
            spend ? (
              <span className="truncate">
                {spend.said && <>{spend.said} · </>}
                <span className="font-mono">{formatUsd(spend.figure.costUsd)}</span>
              </span>
            ) : (
              work
            )
          }
        />
      )}
      {!workRow && spendFailed && <li className="px-3.5 py-2.5">{spendFailed}</li>}
    </>
  );
}

/** Its Attachments row (AFK-3454): its documents and designs, counted together, as one page draws both. */
function AttachmentsRow({ todo, attachments }: { todo: Todo; attachments: number }) {
  const { designs, failure } = useOwnedDesigns({ todo: todo.id });
  const n = attachments + designs.length;
  // A failed read of its designs stands under the row, outside its link, so the count claims none (AFK-8509).
  if (n === 0 && failure === null) return null;
  return (
    <SummaryRow
      label="Attachments"
      href={sectionHref(todo.ref, "attachments")}
      value={n > 0 ? n : undefined}
      below={failure !== null && <ReadFailed failure={failure} name="This todo's designs" />}
    />
  );
}
