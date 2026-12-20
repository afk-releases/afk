"use client";

import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import PressRefusal from "./PressRefusal";
import { Virtualizer } from "virtua";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { relativeTime } from "./relative-time";
import { ChevronDown, Zap } from "lucide-react";
import { EFFORT_LABEL, NO_EFFORT_LABEL, type EffortLevel } from "@/lib/domain/effort";
import { needsYou, REST_WORD, type HarnessSession, type SessionRest, type SessionStatus } from "@/lib/domain/sessions";
import { useDetail } from "@/lib/client-data";
import { formatUsd } from "@/lib/spend-format";
import { effortLevelsOf, type ModelOption } from "@/lib/session-client";
import type { AttachmentUpload } from "@/lib/attachments";
import { Button } from "@/components/ui/button";
import { AttachMenu, AttachmentTray, useAttachments } from "./Attachments";
import { useDraft } from "./useDraft";
import Loading, { ReadFailed } from "./Loading";
import { ScreenStrip, ScreensButton, useSessionScreens } from "./Screens";
import LoadMoreRow from "./LoadMoreRow";
import { useStableCallback, useStartMargin } from "./windowed";
import { useYou } from "./you-context";
import { statusWordFor, waitsOn } from "@/lib/waiting-on";
import { verifyPickerWords } from "@/lib/verify-words";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuInfo,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/* Session chrome shared by every SessionPanel host, styled after the VSCode
   extension (see the *VSCode chat parity* document in afk's own doc store):
   a slim header with a session-history
   dropdown (status dot · title · relative time rows), and the composer that
   starts one — which heads an explorations column rather than sitting under
   an empty pane, since AFK-148 made that the one place a session is typed. */

/**
 * How long ago something started, as an Explorations row says it (AFK-1593):
 * "21 minutes old", "6 hours old", "1 month old" — ADR 0001's words, with
 * "old" where `relativeTime` says "ago".
 */
export function ageWords(iso: string): string {
  if (Date.now() - new Date(iso).getTime() < 60000) return "just started";
  return `${formatDistanceToNowStrict(new Date(iso))} old`;
}

/** A session's name in the header and its history: a todo's Verify round as "Verify · round 2" (AFK-2289), else its title. */
function sessionName(s: HarnessSession): string {
  return s.verify ? verifyPickerWords(s.verify).title : s.title;
}

/**
 * One row of the session-history dropdown (AFK-725): memoised, since the
 * dropdown can hold hundreds and only the ones on screen are mounted.
 */
const HistoryRow = memo(function HistoryRow({
  session: s,
  active,
  onPick,
}: {
  session: HarnessSession;
  active: boolean;
  onPick: (id: string) => void;
}) {
  return (
    <button
      onClick={() => onPick(s.id)}
      className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-card max-lg:min-h-11 ${
        active ? "bg-primary-soft" : ""
      }`}
    >
      <SessionStatusDot status={s.status} rest={s.rest} asks={s.asks ?? 0} />
      <span className="min-w-0 flex-1 truncate">{sessionName(s)}</span>
      {/* A Verify round says how it ended (AFK-2289): "passed Sat 00:15". */}
      {s.verify && <span className="shrink-0 text-3xs text-muted-foreground">{verifyPickerWords(s.verify).ended}</span>}
      {s.spendUsd !== undefined && (
        <span className="shrink-0 font-mono text-3xs text-muted-foreground">
          {formatUsd(s.spendUsd)}
        </span>
      )}
      <span className="shrink-0 text-3xs text-muted-foreground">{relativeTime(s.createdAt)}</span>
      {/* Its status in hidden words after all it shows, as the dot's title reaches no screen reader (AFK-10668); a Verify round's words say how it ended. */}
      <span className="sr-only">{s.verify ? "," : `, ${sessionWord(s.status, s.rest, s.asks ?? 0)},`}</span>
    </button>
  );
});

/**
 * Grow a composer textarea to fit its content, up to 200px — the extension's
 * editor behaviour — or, while it is empty, its placeholder.
 *
 * The zero guard matters because a session pane can be mounted inside a
 * `display: none` subtree (the collapsed pane below `lg` keeps its transcript
 * alive behind the strip). An unlaid-out element measures `scrollHeight` 0,
 * and pinning that would leave the composer a padding-high sliver once it is
 * shown. Leaving the height unset falls back to the element's own `rows`,
 * which is right until there is something to measure.
 */
export function useAutoGrow(
  ref: React.RefObject<HTMLTextAreaElement | null>,
  ...deps: unknown[]
) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    // An empty box is measured with its placeholder in it, which a browser
    // leaves out of `scrollHeight`: a placeholder that wraps on a narrow
    // phone was otherwise cut off at one row (AFK-1634).
    const empty = el.value === "" && el.placeholder !== "";
    if (empty) el.value = el.placeholder;
    const height = el.scrollHeight;
    if (empty) el.value = "";
    if (height === 0) {
      el.style.height = "";
      return;
    }
    el.style.height = Math.min(height, 200) + "px";
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

/**
 * What a session is doing, in one dot.
 *
 * Warning for both kinds of needing you, and the same pulse: an idle session
 * is a stopped one, not a resting one. The `title` still names the raw status
 * — and the verdict's own line where there is one — so "frozen mid-tool"
 * versus "turn ended, waiting on a sweep" is one hover away.
 *
 * `retrying` gets info blue and its own pulse rather than either of those.
 * It is not the brand pulse, because the session is not thinking; it is not
 * the warning pulse, because nothing needs you. What it needs to say is
 * "alive, and not your problem" — which is the readout that matters when
 * Claude.ai goes down and ten sessions fall quiet at once (AFK-96).
 *
 * The verdict moves two of them (AFK-266). `waiting` takes the working pulse,
 * because that is what it is — stopped on a task it started, and it will wake
 * itself. `finished` takes a steady green, no pulse: nothing is thinking and
 * nothing is wanted. Both follow `needsYou`, so a dot can never disagree with
 * the bell counting the session beside it, which is the lie `needsYou`'s own
 * comment rules out.
 */
export function SessionStatusDot({
  status,
  rest,
  asks,
}: {
  status: SessionStatus;
  rest?: SessionRest | null;
  /** Its stored cards waiting for you (AFK-588) — required, as `needsYou`'s is. */
  asks: number;
}) {
  const verdict = status === "idle" ? (rest ?? null) : null;
  const cls = needsYou(status, verdict, asks)
    ? "bg-warning animate-pulse"
    : verdict?.state === "finished"
      ? "bg-success"
      : status === "running" ||
          status === "starting" ||
          status === "compacting" ||
          verdict?.state === "waiting"
        ? "bg-primary animate-pulse"
        : status === "retrying"
          ? "bg-info animate-pulse"
          : status === "error"
            ? "bg-destructive"
            : "bg-muted-foreground";
  const label =
    status === "awaiting_permission"
      ? "awaiting input"
      : status === "retrying"
        ? "retrying after an API error"
        : status === "compacting"
          ? "compacting the conversation"
          : verdict
          ? `${REST_WORD[verdict.state]} — ${verdict.line}`
          : status.replace("_", " ");
  return (
    <span
      title={label}
      className={`inline-block size-2 shrink-0 rounded-full ${cls}`}
    />
  );
}

/**
 * The word a row puts at its far end for a session that is live: what it is
 * doing, or what it has come to rest on.
 *
 * One function because the bell's rows, the mobile strip and a ref's hover
 * card all say it, and three surfaces re-deriving it from a status compare is
 * how they come to disagree. A verdict answers it where there is one; a
 * status that has none reads as it always did.
 */
export function sessionWord(status: SessionStatus, rest: SessionRest | null | undefined, asks: number): string {
  // A stored card is a question to you (AFK-588), whatever the session is doing.
  if (asks > 0) return REST_WORD.needs_you;
  const verdict = status === "idle" ? (rest ?? null) : null;
  // The verdict first, because two of its states are counted on the bell and
  // only one of those is a question: a stall saying "needs you" would lose
  // the one word that tells you it is not going to answer itself.
  if (verdict) return REST_WORD[verdict.state];
  if (needsYou(status, verdict, asks)) return REST_WORD.needs_you;
  return status.replace("_", " ");
}

/**
 * The collapsed pane below `lg`: one line saying whether anything is running
 * and needing you, tappable to open the full-screen overlay. It reads only
 * the session list the host already has — no transcript, no extra stream.
 */
export function SessionStrip({
  sessions,
  activeId,
  onOpen,
  emptyLabel = "No sessions yet",
  loaded = true,
  needs = (s) => needsYou(s.status, s.rest, s.asks ?? 0),
  word = (s) => sessionWord(s.status, s.rest, s.asks ?? 0),
}: {
  sessions: HarnessSession[];
  /** Whether one wants a human, so it wins the strip: `needsYou`, unless the list knows better (AFK-1591). */
  needs?: (s: HarnessSession) => boolean;
  /** The word at the strip's end: `sessionWord`, unless the list knows better. */
  word?: (s: HarnessSession) => string;
  /** False before the host's first load: say so rather than `emptyLabel`. */
  loaded?: boolean;
  activeId: string | null;
  /** Called with the session to open. */
  onOpen: (id: string) => void;
  /** What the strip says with nothing to open; it is inert then. */
  emptyLabel?: string;
}) {
  const active =
    sessions.find((s) => s.id === activeId) ?? sessions[sessions.length - 1] ?? null;
  // Anything wanting a human wins the strip over whatever is merely selected.
  const wants = sessions.find(needs) ?? null;
  const shown = wants ?? active;

  return (
    <button
      onClick={() => shown && onOpen(shown.id)}
      disabled={!shown}
      className="flex min-h-11 w-full shrink-0 items-center gap-2 px-3 py-2.5 text-left lg:hidden"
    >
      {shown ? (
        <>
          <SessionStatusDot status={shown.status} rest={shown.rest} asks={shown.asks ?? 0} />
          <span className="min-w-0 flex-1 truncate text-xs font-medium">
            {shown.title}
          </span>
          <span className="shrink-0 text-2xs text-muted-foreground">
            {word(shown)}
          </span>
        </>
      ) : (
        <span className="min-w-0 flex-1 text-xs italic text-muted-foreground">
          {loaded ? emptyLabel : <Loading inline className="text-xs" />}
        </span>
      )}
      <svg
        className="shrink-0 text-muted-foreground"
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
      >
        <path d="M4 10l4-4 4 4" />
      </svg>
    </button>
  );
}

/**
 * The strip above a transcript: which session, its history, and End.
 *
 * No `+`. A session is started by typing in exactly one place — the composer
 * at the head of an explorations column (AFK-148) — and a todo's sessions
 * start by mode from the todo, so no header has a composer of its own to
 * open.
 */
export function SessionHeader({
  sessions,
  activeId,
  onSelect,
  onEnd,
  loaded = true,
  failure = null,
  actions,
  lead,
  more = null,
  others = [],
  heading = "Sessions",
}: {
  sessions: HarnessSession[];
  /** False before the host's first load: say so rather than "No session". */
  loaded?: boolean;
  /**
   * Why the host's first load failed (AFK-4652). The trigger then reads only
   * *Sessions*, and the list says why: the line never reads as its value.
   */
  failure?: string | null;
  /** Older sessions than the list holds, where there are any (AFK-724): loaded at the history's foot. */
  more?: { load: () => void; loading: boolean } | null;
  activeId: string | null;
  onSelect: (id: string) => void;
  /**
   * End the session named in the row. Resolves once the server has and the
   * host has read the session back, to the failure's line where afk refused
   * it or never got it (AFK-11246), which the header draws under its row.
   */
  onEnd?: (id: string) => Promise<string | null | void>;
  /** A host's own controls, before End — the Explorations screen's Details toggle. */
  actions?: ReactNode;
  /**
   * A host's way back, ahead of the history: a role tab's at every width
   * (AFK-701), and below `lg` the phone's back out of a full-screen session
   * to the list or card it was opened from (AFK-986).
   */
  lead?: ReactNode;
  /**
   * Rows for what the host shows that is no session: a todo's landings on
   * Activity (AFK-2291, AFK-10697), listed among the sessions newest first by
   * when each began. While one is `active` the header names it, and End has
   * no session to end.
   */
  others?: OtherRow[];
  /** The list's heading: Work on Activity, where landings are in it (AFK-10697). */
  heading?: string;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // Ending a session is a Member's of its own scope (AFK-1039): its host hands
  // `onEnd` on only where its sender is (AFK-2771), so a Viewer has no End.
  const [ending, setEnding] = useState(false);
  // The last End's failure, as `role="alert"` under the row, until End is pressed again (AFK-11246).
  const [endFailure, setEndFailure] = useState<EndFailure | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const active = sessions.find((s) => s.id === activeId) ?? null;
  const you = useYou();
  const waits =
    active && you?.signOut && needsYou(active.status, active.status === "idle" ? active.rest : null, active.asks ?? 0)
      ? statusWordFor(REST_WORD.needs_you, waitsOn(active), you)
      : null;
  // Its screens (AFK-613), asked for only while it is live: an ended
  // session's browser went with it.
  const screenLive = !!active && active.status !== "ended" && active.status !== "error";
  const { screens, folded, toggle } = useSessionScreens(activeId, screenLive);
  // A session is selected whose row has not reached this list yet — a session
  // just started elsewhere on the page. Saying "No session" over a live
  // transcript is the chrome describing the wrong thing; say it is starting.
  // Before the list's first load nothing is known either way, so it is
  // neither starting nor absent — it is loading.
  const starting = loaded && activeId !== null && active === null;
  // Newest first, like the extension's resume list, with the host's other
  // rows among them by when each began (AFK-10697).
  const listed = interleaved(sessions, others);
  const shownOther = others.find((o) => o.active) ?? null;

  // What End is pointed at. A session whose row this list has not caught up
  // with yet is the moment after Do, and `starting` is what it is — so it
  // ends on the press like every other status that is not mid-flight, rather
  // than sitting inert for a poll because the chrome cannot name it.
  const endStatus: SessionStatus | null = activeId ? (active?.status ?? "starting") : null;
  // An ended exploration still in Open (AFK-2460) is ended by hand too: a
  // person's End is what takes it out of Open.
  const endsEnded = endStatus === "ended" && (active as { place?: string } | null)?.place === "open";
  const canEnd = onEnd !== undefined && endStatus !== null && (endStatus !== "ended" || endsEnded);
  // The statuses where the press costs something. Two of them cost something
  // happening right now; `retrying` costs something about to happen without
  // you, which is the same loss one minute deferred — it is the one press
  // that turns a recoverable outage into a session that never came back
  // (AFK-96). Everywhere else — including the abandoned session this control
  // exists for — asking would be the bell's mistake repeated.
  // Before the list's first load nothing says the session isn't running, so
  // End asks first as for one that is (AFK-8507), with no lede: the status
  // the lede would name is not known yet.
  const statusUnknown = !loaded && activeId !== null && active === null;
  const asksFirst = statusUnknown || endAsksFirst(endStatus);
  // The list answering, while the ask is open, that the session has ended
  // takes the ask away: End no longer applies.
  useEffect(() => {
    if (confirming && !canEnd) setConfirming(false);
  }, [confirming, canEnd]);

  // The history's rows are windowed and memoised (AFK-725): one handler for
  // all of them, and the list's offset under its heading.
  const historyRef = useRef<HTMLDivElement>(null);
  const historyListRef = useRef<HTMLDivElement>(null);
  const historyMargin = useStartMargin(historyListRef, historyRef);
  const pickHistory = useStableCallback((id: string) => {
    setOpen(false);
    onSelect(id);
  });
  const pickOther = useStableCallback((row: OtherRow) => {
    setOpen(false);
    row.onPick();
  });

  async function runEnd() {
    if (!activeId || !onEnd) return;
    setConfirming(false);
    setEnding(true);
    setEndFailure(null);
    try {
      setEndFailure({ id: activeId, line: (await onEnd(activeId)) ?? null });
    } finally {
      setEnding(false);
    }
  }

  return (
    <>
    {/* Below `lg` the history opens the row's whole width, under the back and End, at 44pt rows (AFK-10697). */}
    <div className="relative flex shrink-0 items-center gap-1 border-b border-border px-2 lg:py-1.5">
      {lead}
      <div className="min-w-0 flex-1 lg:relative" ref={rootRef}>
        <button
          onClick={() => setOpen((o) => !o)}
          title="Session history"
          className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-xs hover:bg-secondary lg:min-h-0"
        >
          {shownOther ? (
            <>
              <span aria-hidden className={`size-2 shrink-0 rounded-full ${shownOther.dot}`} />
              <span className="truncate font-medium">{shownOther.label}</span>
              <span className="shrink-0 text-muted-foreground">· {shownOther.word}</span>
            </>
          ) : starting ? (
            <span className="italic text-muted-foreground">Starting…</span>
          ) : !active ? (
            <span className="italic text-muted-foreground">
              {loaded ? "No session" : failure ? "Sessions" : <Loading inline className="text-xs" />}
            </span>
          ) : (
            <>
              <SessionStatusDot status={active.status} rest={active.rest} asks={active.asks ?? 0} />
              <span className="truncate font-medium">{sessionName(active)}</span>
              {/* Who it waits on (AFK-1132), as *A session two people are
                  steering* draws it: "waiting on Sam Okafor", or "needs you"
                  for that person, in place of the shared word. */}
              {waits && <span className="shrink-0 text-muted-foreground">· {waits}</span>}
              {/* Its status in hidden words, where it names nobody it waits on (AFK-10668). */}
              {!waits && <span className="sr-only">, {sessionWord(active.status, active.rest, active.asks ?? 0)},</span>}
            </>
          )}
          <svg
            className="ml-auto shrink-0 text-muted-foreground"
            width="12"
            height="12"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M4 6l4 4 4-4" />
          </svg>
        </button>
        {open && (
          <div
            ref={historyRef}
            className="absolute left-0 top-full z-30 mt-1 max-h-[300px] w-full min-w-[240px] overflow-y-auto rounded-lg border border-border bg-secondary p-1 shadow-lg"
          >
            <p className="px-2 py-1 text-2xs text-muted-foreground">{heading}</p>
            {listed.length === 0 &&
              (loaded ? (
                <p className="px-2 py-1.5 text-xs text-muted-foreground">No sessions yet.</p>
              ) : (
                <Loading failure={failure} name="The sessions" className="px-2 py-1.5 text-xs" />
              ))}
            <div ref={historyListRef}>
              <Virtualizer
                data={listed}
                scrollRef={historyRef}
                startMargin={historyMargin}
                // A row is one line, so mounted rows can be guessed before
                // they are measured.
                itemSize={30}
              >
                {(row) =>
                  "session" in row ? (
                    <HistoryRow
                      key={row.session.id}
                      session={row.session}
                      active={row.session.id === activeId}
                      onPick={pickHistory}
                    />
                  ) : (
                    <OtherHistoryRow key={row.other.id} row={row.other} onPick={pickOther} />
                  )
                }
              </Virtualizer>
            </div>
            {more && <LoadMoreRow onLoad={more.load} loading={more.loading} label="Older sessions" />}
          </div>
        )}
      </div>
      {/* A word in a row of glyphs, which is the whole of why it cannot be
          read as the composer's Stop square. Always in the row, at every
          status, so the row never reflows around it — it dims where there is
          nothing to end rather than going away. */}
      <ScreensButton count={screens.length} folded={folded} onToggle={toggle} />
      {actions}
      {onEnd && (
      <button
        onClick={() => (asksFirst ? setConfirming(true) : void runEnd())}
        disabled={!canEnd || ending}
        title={
          endStatus === "ended" && !endsEnded
            ? "This session has ended"
            : endStatus === null
              ? "No session to end"
              : "End this session"
        }
        className={`flex h-11 min-w-11 shrink-0 items-center justify-center rounded-[5px] px-2 text-xs text-muted-foreground hover:bg-destructive-soft lg:h-[26px] lg:min-w-0 hover:text-destructive focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none ${
          canEnd ? "" : "opacity-40"
        }`}
      >
        {ending ? "Ending…" : "End"}
      </button>
      )}
      {confirming && (
        <EndSessionDialog
          status={statusUnknown ? null : endStatus}
          onCancel={() => setConfirming(false)}
          onConfirm={runEnd}
        />
      )}
    </div>
    <PressRefusal line={endLineFor(endFailure, activeId)} className="border-b border-border px-3 py-1.5" />
    {activeId && <ScreenStrip sessionId={activeId} screens={screens} folded={folded} />}
    </>
  );
}

/** The session an End failed on, and its line. */
type EndFailure = { id: string; line: string | null };

/** The last End's failure, only while the session it failed on is the one shown: another session's header says nothing of it (AFK-11246). */
function endLineFor(failure: EndFailure | null, activeId: string | null): string | null {
  return failure?.id === activeId ? failure.line : null;
}

/** `SessionHeader`'s row for what a host shows that is no session: a landing (AFK-2291, AFK-10697). */
export interface OtherRow {
  /** Unique among the rows: `landing:<id>`. */
  id: string;
  label: string;
  /** Its state, after its label in the header: "queued". */
  word: string;
  /** What the picker's row says after its label: "2 ahead", "checking: suite", "landed 06:33" (ActivitySession.tsx). */
  detail: string;
  /** Its dot's colour class. */
  dot: string;
  /** When it began, which orders it among the sessions and its age reads; null puts it first, ageless. */
  at: string | null;
  active: boolean;
  onPick: () => void;
}

type HistoryItem = { session: HarnessSession } | { other: OtherRow };

/**
 * The sessions, oldest first as the host holds them, and its other rows,
 * newest first as the host holds them, together newest first by when each
 * began (AFK-10697). A row with no moment leads. On a tie, sessions keep
 * the host's order reversed and other rows the host's order, so each reads
 * newest first.
 */
export function interleaved(sessions: HarnessSession[], others: OtherRow[]): HistoryItem[] {
  const at = (item: HistoryItem) => ("session" in item ? item.session.createdAt : item.other.at);
  const items: HistoryItem[] = [...sessions.map((session) => ({ session })), ...others.map((other) => ({ other }))];
  const tie = (a: { item: HistoryItem; i: number }, b: { item: HistoryItem; i: number }) =>
    "other" in a.item && "other" in b.item ? a.i - b.i : b.i - a.i;
  return items
    .map((item, i) => ({ item, i }))
    .sort((a, b) => {
      const x = at(a.item);
      const y = at(b.item);
      if (x === null || y === null) return x === y ? tie(a, b) : x === null ? -1 : 1;
      return y.localeCompare(x) || tie(a, b);
    })
    .map(({ item }) => item);
}

const OtherHistoryRow = memo(function OtherHistoryRow({ row, onPick }: { row: OtherRow; onPick: (row: OtherRow) => void }) {
  return (
    <button
      onClick={() => onPick(row)}
      className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-card max-lg:min-h-11 ${row.active ? "bg-primary-soft" : ""}`}
    >
      <span aria-hidden className={`size-2 shrink-0 rounded-full ${row.dot}`} />
      <span className="min-w-0 flex-1 truncate">{row.label}</span>
      <span className="shrink-0 text-3xs text-muted-foreground">{row.detail}</span>
      {row.at && <span className="shrink-0 text-3xs text-muted-foreground">{relativeTime(row.at)}</span>}
    </button>
  );
});

/**
 * The statuses where End's press costs something in flight, so it asks first.
 * Shared with the stage's End (AFK-473), which asks for these too.
 */
export function endAsksFirst(status: SessionStatus | null): boolean {
  return (
    status === "running" ||
    status === "awaiting_permission" ||
    status === "retrying" ||
    status === "compacting"
  );
}

/**
 * The one question End ever asks, and only where the press costs something:
 * a turn in flight. Slides carried to the next deck were a second cost until
 * AFK-1955, since nothing carries from a kick-off. No close cross: Cancel is the way out, and a confirm with
 * two ways to say no is one too many.
 */
export function EndSessionDialog({
  status,
  title = "End this session?",
  confirmLabel = "End session",
  onCancel,
  onConfirm,
}: {
  status: SessionStatus | null;
  title?: string;
  confirmLabel?: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  // Only the lede moves; a frozen tool call is cancelled where a turn in
  // flight is stopped, and a session waiting out an outage is abandoned
  // rather than interrupted — nothing is running to stop.
  const lede = !endAsksFirst(status)
    ? null
    : status === "awaiting_permission"
      ? "A tool call needs your answer. Ending cancels it and closes the session."
      : status === "retrying"
        ? "Claude.ai is failing and this session is waiting to try again. Ending gives up on it."
        : status === "compacting"
          ? "Claude is compacting this conversation. Ending stops it and closes the session."
          : "Claude is mid-turn. Ending stops it and closes the session.";

  return (
    <Dialog open onOpenChange={(next) => !next && onCancel()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {lede && `${lede} `}
            The transcript stays — send a message and it picks up from here.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The words for "nothing chosen here", said the same way in all three places. */
export const NO_MODEL_LABEL = "Claude Code's default";

/** What a Kiro seat's catalogue says of itself (AFK-8555), as `/api/models` and the Models card's read send it. */
export type KiroCatalogue = { account: string; defaultFamily: string | null } | null;

/**
 * "Nothing chosen here" over the catalogue in hand: on a Kiro seat's, the
 * family the account's default runs now, since an unset dial runs that
 * rather than anything Claude Code picks (AFK-8555).
 */
export function noModelLabel(kiro: Pick<NonNullable<KiroCatalogue>, "defaultFamily"> | null | undefined): string {
  if (!kiro) return NO_MODEL_LABEL;
  return kiro.defaultFamily ? `Default (${kiro.defaultFamily})` : "Default";
}

/* ---------------------------------------------------------------------------
 * The effort dial (AFK-116)
 *
 * Effort is the one setting in this app that is ordinal, so it is the one
 * drawn as a track rather than as a list: five notches, a thumb, and a fill
 * behind it. The geometry is the VSCode extension's, read out of its webview
 * bundle and recorded in the *VSCode chat parity* document — 76×18 track,
 * 14px thumb on a 2px inset, 4px notches evenly spaced, the fill running to
 * the thumb's trailing edge.
 *
 * **Auto is where afk diverges, deliberately.** The extension has no such
 * state: effort always has a value there, and an unset one puts the thumb at
 * Low. Here nothing is a real answer — no effort parameter is sent and the
 * CLI picks — so it must not read as a level somebody chose. Unset paints the
 * notches alone: no fill, no thumb.
 * ------------------------------------------------------------------------- */
const TRACK_W = 76;
const TRACK_H = 18;
const THUMB = 14;
const INSET = 2;
/** How far the thumb's left edge travels from end to end. */
const SPAN = TRACK_W - THUMB - INSET * 2;

/** What one rung of the dial is called, Auto included. */
export function effortLabel(level: EffortLevel | null): string {
  return level ? EFFORT_LABEL[level] : NO_EFFORT_LABEL;
}

/**
 * The track. Pointer-driven and precise — press or drag to any notch, and
 * press the notch the thumb is already on to go back to Auto. It is
 * `aria-hidden` and not focusable: the row around it is a menu item that
 * cycles, which is the whole keyboard story and reaches every level including
 * Auto without inventing a focus stop the menu primitive does not manage.
 */
function EffortTrack({
  levels,
  selected,
  dimmed,
  onChange,
}: {
  levels: EffortLevel[];
  selected: EffortLevel | null;
  /** Showing what runs while saying it was not chosen here — an inherited rung. */
  dimmed: boolean;
  onChange: (level: EffortLevel | null) => void;
}) {
  const index = selected ? levels.indexOf(selected) : -1;
  const at = (i: number) => (levels.length > 1 ? i / (levels.length - 1) : 0);
  // Armed when the press landed on the notch already chosen, and disarmed by
  // the first drag off it: pressing where you already are is how Auto comes
  // back, and dragging through your own notch must not trigger it.
  const unsetting = useRef(false);
  const lastIndex = useRef(-1);

  const indexAt = (e: React.PointerEvent<HTMLSpanElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - box.left) / box.width));
    return Math.round(ratio * (levels.length - 1));
  };

  const pick = (i: number) => {
    lastIndex.current = i;
    if (levels[i] !== selected) onChange(levels[i]);
  };

  return (
    <span
      aria-hidden
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => {
        // Left button only, and never let the press reach the menu item —
        // this is the precise control, the row behind it is the coarse one.
        if (e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        const i = indexAt(e);
        unsetting.current = i === index;
        lastIndex.current = i;
        if (!unsetting.current) pick(i);
      }}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const i = indexAt(e);
        if (i === lastIndex.current) return;
        unsetting.current = false;
        pick(i);
      }}
      onPointerUp={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        e.currentTarget.releasePointerCapture(e.pointerId);
        if (unsetting.current) onChange(null);
        unsetting.current = false;
      }}
      className={`relative shrink-0 cursor-pointer rounded-full bg-border ${dimmed ? "opacity-50" : ""}`}
      style={{ width: TRACK_W, height: TRACK_H, touchAction: "none" }}
    >
      {index >= 0 && (
        <span
          className="absolute inset-y-0 left-0 rounded-full bg-primary transition-[width] duration-150"
          style={{ width: at(index) * SPAN + THUMB + INSET * 2 }}
        />
      )}
      {levels.map((level, i) => (
        <span
          key={level}
          className="absolute top-1/2 size-1 -translate-x-1/2 -translate-y-1/2 rounded-full"
          style={{
            left: at(i) * SPAN + THUMB / 2 + INSET,
            // On the fill the notch is a hole punched in the mauve; off it,
            // a dim mark on the track.
            background:
              i <= index
                ? "color-mix(in srgb, var(--primary-foreground) 35%, transparent)"
                : "color-mix(in srgb, var(--muted-foreground) 40%, transparent)",
          }}
        />
      ))}
      {index >= 0 && (
        <span
          className="absolute rounded-full bg-foreground shadow-sm transition-[left] duration-150"
          style={{ top: INSET, width: THUMB, height: THUMB, left: INSET + at(index) * SPAN }}
        />
      )}
    </span>
  );
}

/** How the picker is told about the dial. Absent, or no levels: no row. */
export interface EffortControl {
  /** What this model takes, weakest first — empty hides the control entirely. */
  levels: EffortLevel[];
  /** What is chosen *here*; null is Auto, or inheritance from a lower rung. */
  selected: EffortLevel | null;
  /**
   * What actually runs when nothing is chosen here — a settings job rung
   * showing the base's value. Absent in the composer and mid-session, which
   * inherit from nothing a human can see.
   */
  inherited?: EffortLevel | null;
  /** The words after the level when it is inherited, e.g. "from base". */
  inheritedFrom?: string;
  /**
   * False while what runs isn't known yet (AFK-8507): a live session's
   * effort before its own model read answers. The row reads Loading…, draws
   * no thumb and is disabled, so a press changes nothing. Absent: known.
   */
  known?: boolean;
  onChange: (level: EffortLevel | null) => void;
}

/**
 * The row: the extension's anatomy, rehomed. afk has no permission-mode
 * picker to hang it under — the harness is pinned to auto — so it sits at the
 * foot of the model popup, which is the only other place the two dials are
 * read together.
 *
 * A menu item rather than a plain block, and that is what makes it
 * keyboard-operable: arrow to it and press Enter to cycle
 * Auto → Low → … → Max → Auto. `closeOnClick` off, because a dial you have to
 * reopen the menu to nudge is a dial nobody nudges.
 */
function EffortRow({ control }: { control: EffortControl }) {
  const { levels, selected, inherited, inheritedFrom, known = true, onChange } = control;
  const shown = known ? (selected ?? inherited ?? null) : null;
  const inheriting = known && selected === null && inheritedFrom !== undefined;
  const label = known ? `${effortLabel(shown)}${inheriting ? ` · ${inheritedFrom}` : ""}` : "Loading…";

  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        closeOnClick={false}
        disabled={!known}
        aria-label={known ? `Effort: ${label}. Activate to change.` : `Effort: ${label}`}
        onClick={() => {
          if (!known) return;
          // Auto is part of the cycle, at the far end rather than below Low:
          // it is not the weakest setting, it is the absence of one.
          const next = selected === null ? 0 : levels.indexOf(selected) + 1;
          onChange(next >= levels.length ? null : levels[next]);
        }}
        className="justify-between gap-3"
      >
        <span className="inline-flex items-center gap-1.5">
          <Zap className="size-3.5" />
          Effort
          <span className="text-muted-foreground">({label})</span>
        </span>
        {/* Unknown, the bare notches: no thumb, and no press reaches onChange. */}
        <EffortTrack
          levels={levels}
          selected={shown}
          dimmed={!known || selected === null}
          onChange={known ? onChange : () => {}}
        />
      </DropdownMenuItem>
    </>
  );
}

/**
 * Which model something runs on — the one control, on all three surfaces:
 * the pre-session composer, the mid-session switch, and the seven rows of the
 * Settings page.
 *
 * On the app's `DropdownMenu` since AFK-118, rather than the bare button over
 * an absolutely-positioned div it was: seven instances on a page, none of
 * them keyboard-operable, was the point at which the hand-rolled popup stopped
 * paying for itself. Keyboard navigation, focus management and aria come with
 * the primitive, and `side` is what lets the same control open upward in a
 * composer and downward in a settings row.
 *
 * The choices are a radio group because that is what they are — one of N, with
 * a tick on the current one. A `clear` item above the rule is how a row is put
 * back to whatever it inherits; the composer has nothing to inherit and passes
 * none.
 *
 * Since AFK-116 it carries a second dial below a rule: how hard the model
 * tries. It lives here because effort is meaningless without a model — the
 * levels on offer are the model's own, and Haiku has none, in which case the
 * rule and the row are simply absent.
 */
export function ModelPicker({
  models,
  selected,
  fallbackLabel,
  label,
  disabled,
  onChange,
  clear,
  effort,
  info,
  side = "top",
  align = "start",
  chevron = false,
  filled = false,
  wrap = false,
  className = "",
}: {
  models: ModelOption[];
  selected: string | null;
  /** What the trigger says when nothing in `models` is selected. */
  fallbackLabel?: string | null;
  /**
   * The trigger's whole label, when the caller knows more than the picker
   * does — a settings row saying where an inherited value came from, or a raw
   * id when there is no catalogue to name it out of.
   */
  label?: ReactNode;
  disabled: boolean;
  onChange: (value: string) => void;
  /** The item that unsets this rung, above the rule. Absent: no such item. */
  clear?: { label: string; description?: string; onClear: () => void };
  /** The effort dial below the rule. Absent, or no levels: no dial. */
  effort?: EffortControl;
  /** A line under the choices — what picking here does, and does not, change. */
  info?: ReactNode;
  side?: "top" | "bottom";
  align?: "start" | "end";
  /** A chevron after the label: for a settings row, which must read as a control. */
  chevron?: boolean;
  /** The "set" trigger state — foreground on a raised fill. */
  filled?: boolean;
  /**
   * The label wraps at a space inside the trigger, which grows taller, rather
   * than truncating: for a settings row, whose label ends with where its model
   * comes from and is held to a card's width (AFK-8465).
   */
  wrap?: boolean;
  className?: string;
}) {
  const current = models.find((m) => m.value === selected);
  const shown = label ?? current?.displayName ?? fallbackLabel ?? "model";

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            disabled={disabled}
            title={current?.description}
            // `min-w-0` with the truncating label below: the composer's
            // footer is a 300px column carrying two dials since AFK-323, and
            // "Claude Code's default" is a long name. Squeezed, it ellipses
            // rather than wrapping inside itself, but never under 44pt wide
            // below lg (AFK-2089); the footer wraps between its controls
            // where a place picker leads it (AFK-10156).
            className={`flex min-w-11 items-center lg:min-w-0 gap-1 rounded-[5px] px-2 text-xs hover:bg-card hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 ${
              wrap ? "max-w-full min-h-11 py-1 text-left lg:min-h-[26px]" : "h-11 lg:h-[26px]"
            } ${filled ? "bg-secondary text-foreground" : "text-muted-foreground"} ${className}`}
          />
        }
      >
        <span className={wrap ? "min-w-0" : "truncate"}>{shown}</span>
        {chevron && <ChevronDown className="size-3 shrink-0 text-muted-foreground" />}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side={side}
        align={align}
        className="w-[min(17rem,var(--available-width))]"
      >
        {/* The header and the clear item sit inside the radio group because
            `GroupLabel` needs a group to label, and this is the only one in
            the menu. The clear item is a plain item, not a radio: it is how a
            rung is unset, not a sixth model, and the tick belongs to whatever
            is actually chosen — the todo kind glyph's menu is this shape. */}
        <DropdownMenuRadioGroup
          value={selected ?? ""}
          onValueChange={(value) => onChange(String(value))}
        >
          <DropdownMenuLabel>Select a model</DropdownMenuLabel>
          {clear && (
            <>
              <DropdownMenuItem
                onClick={clear.onClear}
                className="flex-col items-start gap-0 py-1.5"
              >
                <span>{clear.label}</span>
                {clear.description && (
                  <span className="text-2xs text-muted-foreground">{clear.description}</span>
                )}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          {models.map((m) => (
            <DropdownMenuRadioItem
              key={m.value}
              value={m.value}
              className="flex-col items-start gap-0 py-1.5"
            >
              <span>{m.displayName}</span>
              <span className="text-2xs text-muted-foreground">{m.description}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {effort && effort.levels.length > 0 && <EffortRow control={effort} />}
        {info && <DropdownMenuInfo>{info}</DropdownMenuInfo>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The pre-session composer: a prompt, attachments, the model and effort, and
 * Enter to start. It heads an explorations column (AFK-148), which is the one
 * place a session is started by typing, and it stays mounted there once a
 * session has started — so the host empties it by remounting it under a fresh
 * `key`, which also puts the dials back on what Settings says.
 */
/** How often the composer reads `/api/models` again while it has no answer (AFK-8507). */
const MODELS_UNREAD_POLL_MS = 15_000;

export function SessionComposer({
  placeholder,
  starting,
  onStart,
  where,
  seedFor,
  blocked = false,
  className = "",
  draftKey = null,
}: {
  placeholder: string;
  /**
   * Where the box keeps its draft (AFK-3092): the text, the dials once
   * picked, and the files, under one key. The host clears it on a start that
   * succeeds, before remounting the box.
   */
  draftKey?: string | null;
  starting: boolean;
  onStart: (
    prompt: string,
    model?: string,
    attachments?: AttachmentUpload[],
    effort?: EffortLevel | null,
  ) => void;
  /**
   * The where-picker, leading the footer (AFK-323). Where is settled before
   * which model, so it goes ahead of the model dial, and the paperclip moves
   * to the right beside Start: attaching a file is a secondary action and the
   * two dials belong adjacent.
   */
  where?: ReactNode;
  /**
   * Where the session will start, as `/api/models` names it
   * (`product=<id>` or `client=<id>`), so the dials seed from that scope's
   * Explore rung (AFK-982). Absent, they seed from All clients'.
   */
  seedFor?: string;
  /**
   * Start is off even with a prompt typed — the composer is missing something
   * only the host can name. Separate from `starting`, which is the press
   * already in flight.
   */
  blocked?: boolean;
  className?: string;
}) {
  const [value, setValue] = useState("");
  const [model, setModel] = useState<string | null>(null);
  const [effort, setEffort] = useState<EffortLevel | null>(null);
  // A dial follows the seed until it is picked, and then stands: the seed
  // moves with where, and a pick is this one session's.
  const pickedModel = useRef(false);
  const pickedEffort = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const files = useAttachments(draftKey);
  const draft = useDraft(draftKey, (kept) => {
    setValue(kept.text);
    if (typeof kept.extra?.model === "string") {
      pickedModel.current = true;
      setModel(kept.extra.model);
    }
    if (typeof kept.extra?.effort === "string") {
      pickedEffort.current = true;
      setEffort(kept.extra.effort as EffortLevel);
    }
  });
  /** Kept with the text: only a dial that was picked, since an unpicked one follows its seed. */
  const keep = (text: string, dials: { model?: string | null; effort?: EffortLevel | null } = {}) => {
    const m = "model" in dials ? dials.model : pickedModel.current ? model : null;
    const e = "effort" in dials ? dials.effort : pickedEffort.current ? effort : null;
    const extra = { ...(m ? { model: m } : {}), ...(e ? { effort: e } : {}) };
    draft.save(text, Object.keys(extra).length > 0 ? extra : undefined);
  };

  // The server fetches the catalogue from the CLI on demand (memoised an
  // hour). Until it answers nothing on screen can name what a start runs on,
  // so Start waits, Loading… stands beside the dial and a failed read says so
  // above the box (AFK-8507); it is read again every 15 s until one answers.
  const answered = useRef(false);
  const { data, failure } = useDetail<{
    models: ModelOption[];
    default: string | null;
    defaultEffort: EffortLevel | null;
    kiro?: KiroCatalogue;
  }>(seedFor ? `/api/models?${seedFor}` : "/api/models", { pollMs: answered.current ? null : MODELS_UNREAD_POLL_MS });
  const models = Array.isArray(data?.models) ? data.models : [];
  const read = data !== null;
  answered.current = read;

  // Seed both dials with the Explore rung from Settings, which is what
  // anything typed here resolves on (AFK-149), in the scope it will start in
  // (AFK-982). Picking here starts this one session on it and stores nothing.
  useEffect(() => {
    if (!data) return;
    if (!pickedModel.current) setModel(data.default ?? null);
    if (!pickedEffort.current) setEffort(data.defaultEffort ?? null);
  }, [data]);

  useAutoGrow(inputRef, value);

  const levels = effortLevelsOf(models, model);

  function submit() {
    const text = value.trim();
    if (!text || starting) return;
    if (blocked || !read) return;
    // The dial goes over the wire even when it is Auto: the composer shows
    // what this session will run on, and a picker that says Auto must start
    // an Auto session whatever the chain would otherwise have answered.
    onStart(text, model ?? undefined, files.uploads(), effort);
  }

  return (
    <div className={className} {...files.dropTargetProps}>
      {files.error && <p role="alert" className="px-2 pb-1 text-xs text-destructive">{files.error}</p>}
      {!read && failure !== null && (
        <ReadFailed failure={failure} name="The models" then="Start waits until they're in." className="px-2 pb-1 text-xs" />
      )}
      <div className="cc-composer rounded-lg border border-border bg-secondary shadow-sm transition-[border-color,box-shadow]">
        <AttachmentTray drafts={files.drafts} onRemove={files.remove} />
        <textarea
          ref={inputRef}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            keep(e.target.value);
          }}
          onPaste={files.onPaste}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder={placeholder}
          disabled={starting}
          rows={1}
          className="block w-full resize-none bg-transparent px-3.5 py-2.5 text-sm leading-normal outline-none placeholder:text-muted-foreground disabled:opacity-40"
        />
        <div className={`flex items-center gap-1 border-t border-border px-1.5 py-1 ${where ? "flex-wrap" : ""}`}>
          {where}
          <ModelPicker
            models={models}
            selected={model}
            // An empty catalogue still seeds the Explore rung's model, which a
            // start sends: the dial names it rather than a default (AFK-8507).
            fallbackLabel={models.length === 0 && data?.default ? data.default : noModelLabel(data?.kiro)}
            // Unread, it names no model at all: Loading… beside it says why.
            label={read ? undefined : "Model"}
            disabled={starting || models.length === 0}
            onChange={(picked) => {
              pickedModel.current = true;
              setModel(picked);
              keep(value, { model: picked });
            }}
            effort={{
              levels,
              selected: effort,
              onChange: (level) => {
                pickedEffort.current = true;
                setEffort(level);
                keep(value, { effort: level });
              },
            }}
          />
          {starting && (
            <span className="px-1.5 text-2xs text-muted-foreground animate-pulse">
              Starting…
            </span>
          )}
          {!read && failure === null && <Loading inline className="px-1.5 text-2xs" />}
          <ComposerSend
            starting={starting}
            blocked={blocked}
            read={read}
            text={value}
            onFiles={files.addFiles}
            onSubmit={submit}
          />
        </div>
      </div>
    </div>
  );
}

/**
 * The composer's end: Attach and Start in one box held at the footer's end.
 * With a place picker leading it, the footer takes a second line between its
 * controls where the picked place and the model dial can't share one, and
 * the two wrap together (AFK-10156). Start is off
 * while a start is in flight, the host blocks it, the models are unread or
 * nothing is typed.
 */
function ComposerSend({
  starting,
  blocked,
  read,
  text,
  onFiles,
  onSubmit,
}: {
  starting: boolean;
  blocked: boolean;
  read: boolean;
  text: string;
  onFiles: (files: FileList) => void;
  onSubmit: () => void;
}) {
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1">
      <AttachMenu disabled={starting} onFiles={onFiles} />
      <button
        onClick={onSubmit}
        disabled={starting || blocked || !read || !text.trim()}
        aria-label="Start session"
        title="Start session (Enter)"
        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[5px] bg-primary text-primary-foreground hover:brightness-110 active:brightness-90 disabled:cursor-not-allowed disabled:opacity-40 lg:h-[26px] lg:w-[26px]"
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M12 19V5M5 12l7-7 7 7" />
        </svg>
      </button>
    </div>
  );
}
