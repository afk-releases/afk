"use client";

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Virtualizer } from "virtua";
import Markdown from "./Markdown";
import { heldLine } from "@/lib/held-line";
import { SentAttachments } from "./Attachments";
import { Button } from "@/components/ui/button";
import { sameRows } from "@/lib/session-client";
import { toolDisplayName, type Item } from "@/lib/transcript";
import { LoaderCircle } from "lucide-react";
import { GO_AHEAD_CHECK_LABEL } from "@/lib/grill";
import { PersonAvatar } from "./PersonAvatar";
import { useYou } from "./you-context";
import { PERSON_TEXT, personColour } from "@/lib/person-colour";
import { stampText } from "@/lib/bubbles";
import RefText from "./RefText";
import { Chevron } from "./PermissionBody";
import { complete as answerComplete, toggle as toggleLabel } from "@/lib/answer-form";
import type { RoleScope } from "@/lib/domain/jobs";
import { useWrite } from "./useWrite";
import { usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";
import { useStartMargin } from "./windowed";
import { AnsweredBy, CARD_BUTTON, CARD_BUTTON_PRIMARY, QuestionBlock } from "./QuestionCard";
import { RowsOpen, ToolRow, partKey, useRowOpen, type AuthoriseChannel } from "./SessionToolRows";

/**
 * The transcript's rows below the view: the window that draws only the rows
 * near the screen, the agent's timeline, people's runs of messages, and the
 * rows that stand alone. SessionPanel.tsx draws them with `TranscriptRows`.
 */

/* ---------- row renderers ---------- */

/** A run of the transcript's rows: the agent's timeline, a run of people's messages, or a row alone. */
export type RowGroup =
  | { group: true; key: string; items: Item[] }
  | { group: false; key: string; item: Item }
  | { group: "run"; key: string; items: RunItem[]; stamp: string | null };

/**
 * What the window draws one at a time (AFK-14903): a row of the timeline on
 * its own, since one stretch of the agent's work can run to hundreds of rows,
 * with where it sits in its stretch for the line that joins them; a run of
 * people's messages; or a row alone.
 */
type DrawnRow =
  | { group: true; key: string; item: Item; first: boolean; last: boolean }
  | Exclude<RowGroup, { group: true }>;

function drawnRows(groups: RowGroup[]): DrawnRow[] {
  return groups.flatMap((g): DrawnRow[] =>
    g.group === true
      ? // By the row's own id, never its stretch's, which changes as earlier rows join it at the front (AFK-15279).
        g.items.map((item, i) => ({ group: true, key: item.id === undefined ? `${g.key}.${i}` : `t${item.id}`, item, first: i === 0, last: i === g.items.length - 1 }))
      : [g],
  );
}

/** The class that joins a timeline row to the rows beside it in its stretch, as the extension's connector does. */
function stretchClass(first: boolean, last: boolean): string {
  return `cc-group${first ? " cc-group-start" : ""}${last ? " cc-group-end" : ""}`;
}

/**
 * The transcript's rows, of which only those near the screen are drawn
 * (AFK-14903): the earlier ones as a person scrolls up to them, from the fold
 * already here. What a person opened in a row is kept for it while it is out
 * of the window.
 */
export function TranscriptRows({
  groups,
  scrollerRef,
  sessionId,
  active,
  authorise,
  live,
  partial = false,
  scope,
  startAgain,
}: {
  groups: RowGroup[];
  scrollerRef: React.RefObject<HTMLDivElement | null>;
  sessionId: string;
  active: boolean;
  authorise: AuthoriseChannel;
  live: boolean;
  /** Only the newest rows, the rest on their way (AFK-15279): read, with nothing to press until all have come. */
  partial?: boolean;
  scope: RoleScope | null;
  startAgain: (() => Promise<string | null>) | null;
}) {
  // Below the lines above the rows, whose height virtua must know.
  const listRef = useRef<HTMLDivElement>(null);
  const startMargin = useStartMargin(listRef, scrollerRef);
  // One for each session shown.
  const rowsOpen = useMemo(() => new Map<string, boolean>(), [sessionId]);
  const rows = useMemo(() => drawnRows(groups), [groups]);
  const grewAbove = useGrewAbove(rows);
  return (
    <div ref={listRef}>
      <RowsOpen.Provider value={rowsOpen}>
        {/* One for each session, so another's rows take none of its measures. */}
        <Virtualizer key={sessionId} data={rows} shift={grewAbove} scrollRef={scrollerRef} startMargin={startMargin}>
          {(g) =>
            g.group === "run" ? (
              <PeopleRun key={g.key} items={g.items} stamp={g.stamp} sessionId={sessionId} />
            ) : g.group ? (
              // Each row carries its id, so the newest is found by it (AFK-14906).
              <div key={g.key} className={stretchClass(g.first, g.last)} data-row={g.item.id}>
                <TimelineRow
                  item={g.item}
                  active={active}
                  // Only a refused row reads it, so only a refused row is handed
                  // it: a new channel then re-renders those and nothing else.
                  authorise={g.item.kind === "tool" && g.item.denial ? authorise : undefined}
                />
              </div>
            ) : (
              // In a box of no layout of its own, so a row that draws nothing still carries its id (AFK-14906).
              <div key={g.key} className="contents" data-row={g.item.id}>
                <SoloRow item={g.item} live={live && !partial} sessionId={sessionId} scope={scope} startAgain={partial ? null : startAgain} />
              </div>
            )
          }
        </Virtualizer>
      </RowsOpen.Provider>
    </div>
  );
}

/**
 * Whether the render in hand put rows in front of those last drawn, as the
 * whole transcript does to a long session's newest rows (AFK-15279), so
 * virtua holds the place being read by its distance from the end. Judged by
 * the row that was first: still there, and no longer first.
 */
function useGrewAbove(rows: DrawnRow[]): boolean {
  const first = useRef<string | null>(null);
  useLayoutEffect(() => {
    first.current = rows[0]?.key ?? null;
  }, [rows]);
  const was = first.current;
  return was !== null && rows[0]?.key !== was && rows.some((r) => r.key === was);
}

const TimelineRow = memo(function TimelineRow({
  item,
  active,
  authorise,
}: {
  item: Item;
  active: boolean;
  authorise?: AuthoriseChannel;
}) {
  if (item.kind === "text") {
    // Markdown from the first token, so the block keeps its size and spacing
    // when it lands (AFK-757). Re-parsing per frame costs 0.3–3ms at the
    // longest messages seen; AFK-730's batching to one render a frame and
    // memoised finished rows are what keep that cheap.
    return (
      <div className={`cc-row cc-md ${item.streaming ? "cc-dot-progress" : "cc-dot-success"}`}>
        <Markdown streaming={item.streaming}>{item.text}</Markdown>
      </div>
    );
  }
  if (item.kind === "thinking") {
    return <ThinkingRow item={item} />;
  }
  if (item.kind === "tool") {
    return <ToolRow item={item} active={active} authorise={authorise} />;
  }
  return null;
});

/** A thinking block, folded until a person opens it. */
function ThinkingRow({ item }: { item: Extract<Item, { kind: "thinking" }> }) {
  const [open, setOpen] = useRowOpen(partKey(item.id, "open"));
  return (
    <div className={`cc-row ${item.streaming ? "cc-dot-progress" : "cc-dot-success"}`}>
      <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary className="inline-flex min-h-11 cursor-pointer select-none list-none items-center gap-1 text-sm text-muted-foreground hover:text-foreground lg:min-h-0 [&::-webkit-details-marker]:hidden">
          {item.streaming ? "Thinking..." : "Thinking"}
          <Chevron />
        </summary>
        <div className="cc-md mt-1 text-muted-foreground">
          <Markdown streaming={item.streaming}>{item.text}</Markdown>
        </div>
      </details>
    </div>
  );
}

/** Who an answer's row names: afk's go-ahead check by its label (AFK-10942), any other answerer as the answer recorded it. */
function answererName(item: Extract<Item, { kind: "origin_answer" }>): string {
  return item.check ? GO_AHEAD_CHECK_LABEL : item.origin;
}

/** The origin's answer, struck through once overridden, beside the override. */
function AnswerOverridden({ answer, overridden }: { answer: string; overridden: string | null }) {
  return (
    <>
      <span className={overridden ? "line-through" : "text-foreground"}>{answer}</span>
      {overridden && (
        <>
          {" "}
          · you overrode it → <span className="text-foreground">{overridden}</span>
        </>
      )}
    </>
  );
}

/**
 * An answer the todo's origin gave this session (AFK-178): who, the question,
 * what it picked and why — and, while the session is live, Override, which
 * opens the question's own options where the row stands. The answer is the
 * origin's and the row says so, because the user did not give it and is the
 * one who can take it back.
 */
function OriginAnswerRow({
  item,
  live,
  sessionId,
  scope,
}: {
  item: Extract<Item, { kind: "origin_answer" }>;
  live: boolean;
  sessionId: string;
  scope: RoleScope | null;
}) {
  // Overriding an answer is a Member's of the session's scope, as the route's need says.
  const override = useWrite("POST", `/api/sessions/${sessionId}/override`, scope);
  const [open, setOpen] = useState(false);
  const [sel, setSel] = useState<string[]>([]);
  const [other, setOther] = useState("");
  const [sending, setSending] = useState(false);
  // The override as afk's answer words it, drawn until the stream's event carries it.
  const [overrode, setOverrode] = useState<string | null>(null);
  const overridden = item.overridden ?? overrode;
  // A refused override reads under its press, in the open box (AFK-11246).
  const { failure, saying } = usePressFailure();
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const q = item.question;
  const complete = answerComplete({ labels: sel, otherText: other });

  function toggle(label: string) {
    if (sending) return;
    setSel((current) => toggleLabel(current, label, q.multiSelect));
  }

  async function send() {
    if (!complete || sending || !override) return;
    setSending(true);
    const res = await saying("Override failed", override<{ answer: string }>({ body: { question: q.question, labels: sel, otherText: other } }));
    // Sending… gives way, in one render, to the row naming the override afk recorded.
    setSending(false);
    if (res.ok) {
      setOverrode(res.data.answer);
      setOpen(false);
    }
  }

  return (
    <div className="px-2 py-1 text-xs text-muted-foreground">
      <p className="break-words">
        <span className="font-bold text-foreground">{answererName(item)}</span> answered ·{" "}
        <span>{q.header ?? q.question}</span> →{" "}
        <AnswerOverridden answer={item.answer} overridden={overridden} />
        {live && override && !overridden && !open && (
          <>
            {" "}
            <button
              type="button"
              onClick={() => setOpen(true)}
              className="underline underline-offset-2 outline-none hover:text-foreground focus-visible:text-foreground"
            >
              Override
            </button>
          </>
        )}
      </p>
      {item.why && <p className="break-words italic">{item.why}</p>}
      {open && (
        <div className="mt-1.5 rounded-lg border border-border bg-secondary p-2.5 text-foreground">
          <QuestionBlock
            q={q}
            sel={sel}
            other={other}
            locked={sending}
            onToggle={toggle}
            onOther={setOther}
            optionRefs={optionRefs}
          />
          <div className="mt-2 flex flex-col gap-2">
            <button
              type="button"
              onClick={() => void send()}
              disabled={!complete || sending}
              className={`${CARD_BUTTON} ${CARD_BUTTON_PRIMARY} disabled:cursor-not-allowed disabled:opacity-50`}
            >
              {sending ? "Sending…" : `Override ${item.origin}'s answer`}
            </button>
            <PressRefusal line={failure} />
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="self-center py-1 text-xs text-muted-foreground underline underline-offset-2 outline-none hover:text-foreground focus-visible:text-foreground"
            >
              Keep {item.origin}&rsquo;s answer
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * A conversation a restart took before its first turn, which afk could not
 * start again itself (AFK-5904): why, and one press that starts it again with
 * the message that opened it. A later start withdraws the press.
 */
function StartAgainRow({
  item,
  startAgain,
}: {
  item: Extract<Item, { kind: "start_again" }>;
  startAgain: (() => Promise<string | null>) | null;
}) {
  const [pressing, setPressing] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  async function press() {
    if (!startAgain || pressing) return;
    setPressing(true);
    setFailed(null);
    const why = await startAgain().finally(() => setPressing(false));
    setFailed(why);
  }
  return (
    <div className="my-1 rounded-lg border border-border px-3 py-2 text-xs text-muted-foreground" data-testid="start-again">
      <p>
        The first message went unanswered: {item.why}. afk could not start the session again by itself, since {item.again}.
      </p>
      {item.offered && startAgain && (
        <Button size="xs" variant="outline" className="mt-1.5" onClick={() => void press()} disabled={pressing} focusableWhenDisabled>
          {pressing && <LoaderCircle className="animate-spin" aria-hidden />}
          {pressing ? "Starting again…" : "Start again"}
        </Button>
      )}
      {failed && (
        <p className="mt-1 text-destructive" role="alert">
          {failed}
        </p>
      )}
    </div>
  );
}

/**
 * The follow-ups an answer against the recommendation dropped from a stored
 * batch (AFK-761), struck through with what each assumed: muted, beneath the
 * answers, because they are nobody's words (AFK-1323).
 */
function DroppedAnswersRow({ item }: { item: Extract<Item, { kind: "dropped_answers" }> }) {
  return (
    <div className="px-2 py-1 text-xs text-muted-foreground">
      {item.dropped.map((d, i) => (
        <p key={i} className="break-words">
          <span className="line-through">{d.title}</span> · dropped{d.reason ? `: ${d.reason}.` : "."}
        </p>
      ))}
    </div>
  );
}

type UserItem = Extract<Item, { kind: "user" }>;
type AnswerItem = Extract<Item, { kind: "answer" }>;
/** A row of a person's run: something they said, or their answer to a question (AFK-1323). */
export type RunItem = UserItem | AnswerItem;

/** Where a run's row was given, other than here (AFK-1323). */
export function whereOf(item: RunItem): AnswerItem["where"] {
  return item.kind === "answer" ? item.where : undefined;
}

const WHERE_NOTE: Record<NonNullable<AnswerItem["where"]>, string> = {
  inbox: "In the Inbox",
  sitting: "At the sitting",
};

/**
 * A person's answer inside their bubble (AFK-1323): the question quoted in
 * full, its header above it, then the answer. A chosen option is italic, with
 * "(recommended)" after it where it was; words typed into Other are upright,
 * on their own line, so a chosen answer reads differently from a written one.
 */
function AnswerBody({ item }: { item: AnswerItem }) {
  return (
    <>
      <span className="bub-quote">
        {item.header && <span className="block text-2xs font-medium leading-snug">{item.header}</span>}
        <span className="block text-xs leading-snug text-muted-foreground"><RefText text={item.question} /></span>
      </span>
      {item.labels.length > 0 && (
        <em className="block">
          {item.labels.join(", ")}
          {item.recommended ? " (recommended)" : ""}
        </em>
      )}
      {item.typed && <span className="block"><RefText text={item.typed} /></span>}
    </>
  );
}


/**
 * One person's run of messages (AFK-1038), as the multi-user design draws
 * them, iMessage's look: yours on the right in dark mauve; anyone else's on
 * the left on surface0 (AFK-1323), their name in their colour above the first and their avatar
 * beside the last; the last with a tail. A time above where a gap opened.
 * Every message names who said it, a one-person conversation included, for
 * whoever opens the session later. A row from before people were named was
 * a Mac's one person's: yours on a Mac, and unnamed on a hub. A person's
 * answers to the session's questions are bubbles in their run too, each
 * quoting its question (AFK-1323), with where they were given beneath.
 */
const PeopleRun = memo(function PeopleRun({
  items,
  stamp,
  sessionId,
}: {
  items: RunItem[];
  stamp: string | null;
  sessionId: string;
}) {
  const you = useYou();
  const where = whereOf(items[items.length - 1]);
  const person = items[0].person ?? null;
  const mine = person ? person.id === you?.id : !you?.signOut;
  const colour = person ? personColour(person.id) : null;
  return (
    <div className="py-1" data-row={items[items.length - 1].id}>
      {stamp && <p className="py-2 text-center text-2xs text-muted-foreground">{stamp}</p>}
      <div className={`flex flex-col ${mine ? "items-end" : "items-start"}`}>
        {!mine && (
          <span className={`mb-0.5 ml-10 text-2xs ${colour ? PERSON_TEXT[colour] : "text-muted-foreground"}`}>
            {person?.name ?? "Someone, before names were kept"}
          </span>
        )}
        <div className={`flex w-full items-end gap-2 ${mine ? "justify-end pr-2" : "pl-0"}`}>
          {!mine && (person ? <PersonAvatar name={person.name} id={person.id} size="sm" /> : <span className="size-6 shrink-0" />)}
          <div className={`flex min-w-0 flex-1 flex-col gap-0.5 ${mine ? "items-end" : "items-start"}`}>
            {items.map((item, i) => {
              const tail = i === items.length - 1;
              if (item.kind === "answer") {
                const said = item.header ?? item.question;
                return (
                  <div
                    key={item.id ?? i}
                    className={`bub text-sm ${mine ? "bub-mine" : "bub-theirs"} ${tail ? "bub-tail" : ""}`}
                  >
                    <span className="sr-only">
                      {mine ? `You answered ${said}: ` : `${person?.name ?? "Someone"} answered ${said}: `}
                    </span>
                    <AnswerBody item={item} />
                  </div>
                );
              }
              return <UserBubble key={item.id ?? i} item={item} mine={mine} tail={tail} who={person?.name ?? "Someone"} sessionId={sessionId} />;
            })}
          </div>
        </div>
        {where && (
          <span className={`mt-0.5 text-2xs text-muted-foreground ${mine ? "pr-2" : "ml-10"}`}>{WHERE_NOTE[where]}</span>
        )}
      </div>
    </div>
  );
},
// The run's array is new every frame, its rows are not (AFK-14902): it renders again only when one of its rows is a new object.
(a, b) =>
  a.stamp === b.stamp && a.sessionId === b.sessionId && sameRows(a.items, b.items),
);

/**
 * One message a person typed, as a bubble in their run, with the line afk
 * draws beneath one held for the turn's end (AFK-13833): its own line, as
 * the transcript draws such lines, in the words the UX manager wrote.
 */
function UserBubble({ item, mine, tail, who, sessionId }: { item: UserItem; mine: boolean; tail: boolean; who: string; sessionId: string }) {
  // Slash commands render monospace at .9em, like the extension.
  const slash = item.text.startsWith("/");
  return (
    <>
      <div className={`bub text-sm ${mine ? "bub-mine" : "bub-theirs"} ${tail ? "bub-tail" : ""} ${slash ? "font-mono text-[0.9em]" : ""}`}>
        <span className="sr-only">{mine ? "You: " : `${who}: `}</span>
        {/* Attachments sit at the top of the bubble, above the words
            that came with them — the extension's order. */}
        {item.attachments && item.attachments.length > 0 && (
          <SentAttachments sessionId={sessionId} attachments={item.attachments} />
        )}
        <RefText text={item.text} />
      </div>
      {item.held && <HeldNote held={item.held} />}
    </>
  );
}

/** The line beneath a message held for the turn's end (AFK-13833), in red once it can't be sent. */
function HeldNote({ held }: { held: NonNullable<UserItem["held"]> }) {
  const refused = held.state.state === "refused";
  return (
    <span role="status" className={`px-1 text-2xs ${refused ? "text-destructive" : "text-muted-foreground"}`}>
      {heldLine(held.state, held.names)}
    </span>
  );
}

/** How much of a long prompt the clamped box lays out: wake prompts run to tens of thousands of characters. */
const PROMPT_CLAMPED_CHARS = 3000;

/**
 * A prompt afk wrote into the session (AFK-7380): a wake's, or a Do's opening
 * line. Nobody typed it, so it is no person's bubble, and no timeline row
 * either, since a dot would make afk's words read as the agent's work: the
 * extension's own prompt box, under *afk's prompt* and its time. Clamped at
 * six lines, with Show all only where the clamp hides some of it, and opened
 * while a link inside has keyboard focus. While the clamp hides some of it,
 * its fenced blocks draw no Copy (AFK-10864), which would copy lines the
 * reader can't see.
 */
function PromptRow({ item }: { item: Extract<Item, { kind: "prompt" }> }) {
  const [all, setAll] = useRowOpen(partKey(item.id, "all"));
  const [overflows, setOverflows] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const cut = !all && item.text.length > PROMPT_CLAMPED_CHARS;
  const shown = cut ? item.text.slice(0, PROMPT_CLAMPED_CHARS) : item.text;
  useEffect(() => {
    const el = box.current;
    if (!el || all) return;
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [all, shown]);
  const hides = !all && (cut || overflows);
  return (
    <div className="flex flex-col items-start py-1">
      <p className="px-2 pb-0.5 text-xs italic text-muted-foreground">
        afk&apos;s prompt{item.at && ` · ${stampText(item.at, null)}`}
      </p>
      <div className="max-w-[85%] rounded-[6px] border border-border bg-secondary px-1.5 py-1 text-sm text-muted-foreground">
        <div
          ref={box}
          data-testid="prompt-text"
          className={
            all
              ? ""
              : `max-h-[6lh] overflow-hidden has-[:focus-visible]:max-h-none ${
                  hides ? "[mask-image:linear-gradient(to_bottom,#000_calc(100%_-_1lh),transparent)] has-[:focus-visible]:[mask-image:none]" : ""
                }`
          }
        >
          <Markdown copy={!hides}>{shown}</Markdown>
        </div>
      </div>
      {(hides || all) && (
        <Button
          variant="link"
          size="xs"
          className="px-2 text-muted-foreground"
          onClick={() => setAll((a) => !a)}
        >
          {all ? "Show less" : "Show all"}
        </Button>
      )}
    </div>
  );
}

const SoloRow = memo(function SoloRow({
  item,
  live,
  sessionId,
  scope,
  startAgain,
}: {
  item: Item;
  live: boolean;
  sessionId: string;
  /** The session's scope, from its stream's reader frame: where its writes' needs are read. */
  scope: RoleScope | null;
  /** Start again on a lost first turn, or null where this reader can't write; resolves to what went wrong, or null. */
  startAgain: (() => Promise<string | null>) | null;
}) {
  if (item.kind === "start_again") {
    return <StartAgainRow item={item} startAgain={startAgain} />;
  }
  if (item.kind === "origin_answer") {
    return <OriginAnswerRow item={item} live={live} sessionId={sessionId} scope={scope} />;
  }
  if (item.kind === "interrupt") {
    return <p className="py-1 text-sm italic text-muted-foreground">{item.text}</p>;
  }
  if (item.kind === "prompt") {
    return <PromptRow item={item} />;
  }
  if (item.kind === "info") {
    return (
      <p className="px-2 py-1 text-xs italic text-muted-foreground">
        <RefText text={item.text} />
        {item.sent && ` · sent ${stampText(item.sent, new Date().toISOString())}`}
        {item.by && (
          <>
            {" "}
            <AnsweredBy by={item.by} />
          </>
        )}
      </p>
    );
  }
  if (item.kind === "dropped_answers") {
    return <DroppedAnswersRow item={item} />;
  }
  if (item.kind === "error") {
    return (
      <p className="my-1 rounded-lg border border-destructive bg-destructive-soft px-3 py-2 text-xs text-destructive">
        {item.text}
      </p>
    );
  }
  if (item.kind === "permission") {
    if (item.replaced) {
      return (
        <p className="px-2 py-0.5 text-2xs italic text-muted-foreground">
          <span className="font-mono">{toolDisplayName(item.toolName)}</span> asked again after afk restarted
        </p>
      );
    }
    if (item.allow === undefined && item.gone && item.stored) {
      return (
        <p className="px-2 py-0.5 text-2xs italic text-muted-foreground">
          <span className="font-mono">{toolDisplayName(item.toolName)}</span> waited with nobody here, so it moved to
          your Inbox, where you can still answer it
        </p>
      );
    }
    if (item.allow === undefined && item.gone) {
      return (
        <p className="px-2 py-0.5 text-2xs italic text-muted-foreground">
          <span className="font-mono">{toolDisplayName(item.toolName)}</span> went unanswered, and can&apos;t be answered now
        </p>
      );
    }
    if (item.allow !== undefined) {
      return (
        <p className="px-2 py-0.5 text-2xs text-muted-foreground">
          <span className={`mr-1 ${item.allow ? "text-success" : "text-destructive"}`}>
            {item.allow ? "✓" : "✗"}
          </span>
          {item.allow ? "allowed" : "denied"}{" "}
          <span className="font-mono">{toolDisplayName(item.toolName)}</span>
          {item.by && (
            <>
              {" "}by <AnsweredBy by={item.by} />
            </>
          )}
          {!item.allow && item.denyMessage && <span className="italic"> — {item.denyMessage}</span>}
        </p>
      );
    }
    if (!live) {
      return (
        <p className="px-2 py-0.5 text-2xs text-muted-foreground italic">
          permission request for <span className="font-mono">{toolDisplayName(item.toolName)}</span>{" "}
          unresolved (session gone)
        </p>
      );
    }
    return null; // pending + live renders as the card above the composer
  }
  return null;
});
