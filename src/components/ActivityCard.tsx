"use client";

import { memo } from "react";
import Link from "next/link";
import { ArrowUp, Inbox, RotateCcw } from "lucide-react";
import { cardWordPick } from "@/lib/activity-columns";
import { type ActivityTodoCard as Card } from "@/lib/domain/route-contracts";
import { restReadFor } from "@/lib/domain/sessions";
import { type ActivityCardState } from "@/lib/domain/todos";
import { type InboxPlace, type LeanInboxItem } from "@/lib/domain/activity";
import { ACTIVITY_WORD } from "./activity-words";
import RefChip from "./RefChip";
import RefText from "./RefText";
import { EpicPillLink, plainClick } from "./EpicPill";
import TodoKindGlyph from "./KindGlyph";
import NeedsMark from "./NeedsMark";
import IncidentBadge from "./IncidentBadge";
import { inboxHref, inboxItemFor, useInbox } from "./InboxProvider";
import { useYou } from "./you-context";
import { waitingOnWords, waitsOn, waitWhom, waitWhose, whoseOf } from "@/lib/waiting-on";
import { waitingWords } from "@/lib/requests/signal";
import { outstandingNeeds } from "@/lib/needs";
import { restAtLabel } from "@/lib/rest";
import { cardNextTry } from "@/lib/start-failure";
import { waitLine } from "@/lib/wait-kinds";
import { heldCardLine, queuedCardLine, savedLeadLine } from "@/lib/answers-queued";
import { prefetchTodo } from "@/lib/todo-pane-client";
import { sentBackLine, verifyingLine, verifyStartFailed } from "@/lib/verify-words";
import { landingLine } from "@/lib/landing-words";
import { Badge } from "@/components/ui/badge";
import { useMinuteTick } from "./windowed";

/**
 * One card on Activity.
 *
 * It shares `TodoRow`'s geometry and the design system's primitives — the ref
 * chip and the kind glyph — and nothing else. What the two have in common is
 * the design system, not behaviour: the master row carries drag, an
 * interactive glyph and selection, all of which this refuses, and threading
 * "off" flags through it would leave one component answering to two surfaces.
 *
 * Laid out as the row is since AFK-186, as Jira lays a card: the title alone;
 * where it is in an epic, that epic's pill on a line of its own (AFK-208);
 * then the glyph, the ref and the far end. No product name (AFK-670): the
 * ref's prefix says which product, and the name ahead of it pushed the ref to
 * a different place on every card. The hover title still names the product,
 * for the prefixes two products share. A press on the pill
 * opens the epic's pane on its home product. No face, no word for
 * a session that needs you — the peach wash is that word — and no sentence
 * from the session; the session pane carries what it says.
 *
 * **Three channels, never crossed.** The ground says whether anything is live
 * and whether that needs you, the one word at the band's end says a card with
 * nothing live will not move without you, and the border says whether it is
 * selected. That is the only reason a selected live card can show both with
 * neither ambiguous.
 */

/** Liveness, as the card's ground. */
const GROUND: Record<ActivityCardState, string> = {
  working: "bg-primary-wash",
  needs_you: "bg-warning-wash",
  // Alive and will wake itself, which is what the working ground means — the
  // word carries the difference (AFK-266).
  waiting: "bg-primary-wash",
  // Stopped without finishing and without asking: peach, because nothing
  // moves it but you.
  stalled: "bg-warning-wash",
  // Delivered, and nobody has opened it yet. The one ground here that is news
  // rather than work; reading it drops the card to `parked` or `done`.
  finished: "bg-success-wash",
  // Nothing moving: the plain raised row, and the word at the band's end says
  // whether that needs you.
  parked: "bg-secondary",
  done: "bg-secondary",
};

/**
 * The one word at the band's end, shared with every surface that names where
 * a todo is (AFK-563): `resting`, `queued` and `compacting` are
 * `activityWord`'s rules. A queued card says `queued` wherever it resumes
 * (AFK-4932); otherwise a card in Verifying says its round (AFK-1747), in
 * the working colour while its Verify reads, muted while the round waits,
 * and a card whose Do sleeps on its landing says where that is (AFK-2291):
 * queued, muted; landing, in the working colour; landed, in Proving. Which
 * of them is `cardWordPick`'s, which the column's count of `queued` reads
 * too (AFK-11914).
 */
export function cardWord(card: Card, state: ActivityCardState = card.state): { text: string; className: string } | null {
  const pick = cardWordPick(card, state);
  if (!pick) return null;
  if (pick.kind === "word") return ACTIVITY_WORD[pick.key];
  if (pick.kind === "round") return { text: pick.text, className: pick.live ? "text-primary" : "text-muted-foreground" };
  return { text: pick.text, className: pick.className };
}

function ActivityCard({
  card,
  selected,
  onSelect,
}: {
  card: Card;
  selected: boolean;
  /** Handed the card, so one handler serves the board and a memoised card keeps it. */
  onSelect: (card: Card) => void;
}) {
  // Its ages keep moving between the refetches it now skips (AFK-725).
  useMinuteTick();
  const you = useYou();
  const { todo } = card;
  // A finished report this reader has opened is quiet for them alone (AFK-1132).
  const rest = card.session?.rest;
  const state = card.state === "finished" && rest && restReadFor(rest, you?.id) ? "parked" : card.state;
  const closed = todo.state === "closed";
  const incident = Boolean(todo.incident) && !closed;
  const word = cardWord(card, state);
  // Needs you keeps its column but not a badge (AFK-685): a card there says
  // where its item is, and the Inbox is where it is answered.
  const { inbox } = useInbox();
  const item = cardInboxItem(card, inbox);
  // Who it waits on (AFK-1040): the column is everyone's, so a card that
  // isn't in the reader's own Inbox says whose it is, once the Inbox has
  // answered: until then it names nobody (AFK-4708).
  const { waits, waitsTone, whose } = whoseWords(card, item, inbox, you);

  return (
    <div
      // A plain click selects in place, and stops the link under it going; a
      // modified one is left to the link, which opens the todo alone.
      onClick={(e) => {
        if (!plainClick(e)) return;
        e.preventDefault();
        onSelect(card);
      }}
      // Its pane's read, ahead of the click (AFK-724): a card carries no body.
      onMouseEnter={() => prefetchTodo(todo.ref)}
      onFocus={() => prefetchTodo(todo.ref)}
      title={`${card.product.name} · ${todo.ref}`}
      className={`relative flex cursor-pointer items-start gap-1.5 rounded-lg border px-3 py-2 ${
        GROUND[state]
      } ${selected ? "border-primary" : "border-border"}`}
    >
      {/* The card is a link to the todo on its own page (AFK-835), stretched
          over it as the Todos row's is, so ⌘-click and middle-click open it
          in a tab. The epic's pill and the Inbox link sit above it, so a
          link never holds another. */}
      <a
        href={`/todos/${encodeURIComponent(todo.ref)}`}
        aria-label={`${todo.ref} ${todo.title}`}
        aria-current={selected ? "true" : undefined}
        className="absolute inset-0 rounded-lg focus-visible:outline-2 focus-visible:outline-ring"
      />
      <div className="pointer-events-none min-w-0 flex-1">
        {/* Line 1 — the title, and nothing else. A closed todo is struck
            through whatever its card is doing: that channel is the todo's
            state, not the session's. */}
        <p
          className={`line-clamp-3 wrap-anywhere text-sm ${closed ? "text-muted-foreground line-through" : ""}`}
        >
          {todo.title}
        </p>
        {/* Line 2, only where it is in an epic or an open incident — the
            incident's badge (AFK-4028), then the epic's pill as the row wears
            it (AFK-208). A press on the pill opens the epic's pane on its home
            product, and does not also select this card. */}
        {(card.epic || incident) && (
          <div className="relative mt-1.5 flex min-h-[18px] w-fit max-w-full items-center gap-1.5">
            <IncidentBadge todo={todo} />
            {card.epic && (
              <span className="pointer-events-auto flex min-w-0 items-center">
                <EpicPillLink epic={card.epic} />
              </span>
            )}
          </div>
        )}
        {/* The band, in a fixed order so the eye learns where to look. The
            glyph and the key lead it, as the row reads, so the ref sits in
            the same place on every card (AFK-670); the one word goes to the
            far end. The glyph is inert here: the board is read-only, and the
            pane one click away carries the picker. Beside a pill it is grey,
            so the card carries one colour. */}
        <div className="mt-1.5 flex min-h-[18px] flex-wrap items-center gap-1.5">
          <TodoKindGlyph
            todo={todo}
            classifying={card.classifying}
            muted={Boolean(card.epic)}
          />
          <RefChip refId={todo.ref} icon={false} />
          {closed && todo.outcome === "wont_do" && (
            <Badge
              className="shrink-0 border border-border bg-transparent text-2xs uppercase tracking-wide text-muted-foreground"
            >
              Won&apos;t do
            </Badge>
          )}
          {/* What it needs that is not done — a parked card's reason Start
              will not go, and a Start anyway card's standing caveat. Before
              the word, which keeps the far end (AFK-170). */}
          <NeedsMark unmet={outstandingNeeds(todo, card.needs.needs)} />
          {word && (
            <span className={`ml-auto shrink-0 text-2xs ${word.className}`}>{word.text}</span>
          )}
        </div>
        <Line3 card={card} whose={whose} />
        {item && <InboxLink item={item} />}
        {waits && waits !== "Needs you" && <p className={`mt-1 text-2xs ${waitsTone}`}>{waits}</p>}
      </div>
    </div>
  );
}

/**
 * The Inbox item a Needs-you card is waiting on, where it is the reader's
 * own (`inboxItemFor`): one in their Others' waits on someone else
 * (AFK-13843), so the card says on whom rather than linking it as theirs.
 */
function cardInboxItem(card: Card, inbox: ReturnType<typeof useInbox>["inbox"]): LeanInboxItem | null {
  if (card.column !== "needs_you") return null;
  const waitRef = card.todo.waitOn?.kind === "todo" ? card.todo.waitOn.ref : null;
  const found = inboxItemFor(inbox, card.todo.ref, waitRef);
  return found?.place === "others" ? null : found;
}

/** Where the card's item sits in the reader's Inbox (AFK-13843), as its link says. */
const INBOX_PLACE_WORDS: Record<Exclude<InboxPlace, "others">, string> = { yours: "In your Inbox", unclaimed: "Unclaimed in your Inbox" };

/** The card's link to its item in the reader's Inbox, saying the tab it is in (Yours or Unclaimed). */
function InboxLink({ item }: { item: LeanInboxItem }) {
  const unclaimed = item.place ? item.place === "unclaimed" : item.tab === "groups";
  return (
    <Link
      href={inboxHref(item.key)}
      onClick={(e) => e.stopPropagation()}
      // 24px tall at desk (AFK-2086), by padding a negative margin gives
      // back; 44pt below it (AFK-2089), over the words around it.
      className="pointer-events-auto relative mt-1 flex w-fit items-center gap-1 text-2xs text-warning hover:underline max-lg:-my-2.5 max-lg:min-h-11 lg:-mb-1 lg:mt-0 lg:py-1"
    >
      <Inbox aria-hidden className="size-3" />
      {INBOX_PLACE_WORDS[unclaimed ? "unclaimed" : "yours"]}
    </Link>
  );
}

/** Memoised (AFK-725): a refetch that did not change the card does not redraw it. */
export default memo(ActivityCard);

/**
 * Line 3 — one sentence Activity alone knows, and which one depends on what the
 * card is doing.
 *
 * A live card has none: what its session says it is doing is the session
 * pane's to show, and the card stopped repeating it with AFK-186 — but for
 * its Verify's (AFK-1747), which no session pane on the card shows: a card
 * in Verifying says its Verify is reading, and a send-back says so in any
 * column. A parked one
 * says how long it has been quiet, not which of the three things happened to
 * it: the detail pane has the session history. A Done card says one of the two
 * Done things and never both — unpushed work, while there is any, or else how
 * long ago it closed. When it will leave the column is Activity's business,
 * and never a label (AFK-236).
 */
function Line3({ card, whose }: { card: Card; whose?: { own?: string; behind?: string } }) {
  const line = "mt-1.5 line-clamp-2 text-2xs";

  // Answers saved, or its wait over, and queued for a slot (AFK-626,
  // AFK-775): what happened, and what it is waiting on — the line that keeps
  // an answer from looking lost and a closed wait from looking like yours.
  // Or its wait over and held by a need (AFK-2787), which it names instead of a slot.
  if (card.queued) {
    const said = card.queued.heldBy
      ? heldCardLine(card.queued.heldBy, card.queued.lead)
      : queuedCardLine(card.queued.reason, card.queued.lead);
    return <p className={`${line} text-muted-foreground`}>{said}</p>;
  }
  // Its landing (AFK-2291): its place on its repo's queue and when it should
  // start, what it is checking, or, in Proving after the push, its restart.
  // Led by whose messages are saved for it while it sleeps on it (AFK-5119).
  const landing = card.landing ? landingLine(card.landing, card.column, Date.now()) : null;
  if (landing) {
    const said = savedLeadLine(card.savedFrom ?? [], landing, landingLine(card.landing!, card.column, Date.now(), false) ?? landing);
    return <p className={`${line} text-muted-foreground`}>{said}</p>;
  }
  // In Verifying (AFK-1747): its Verify reading the change, or the round
  // waiting for a slot, led by whose messages are saved for it (AFK-5119).
  // A round queued again after a failed start says so, and its next try, in the warning colour a Do's does (AFK-4781).
  const verifying = card.column === "verifying" ? verifyingLine(card.todo, card.verify, Date.now(), card.verifyHeld ?? null) : null;
  if (verifying) {
    const tone = verifyStartFailed(card.todo, card.verify) ? "text-warning" : "text-muted-foreground";
    return <p className={`${line} ${tone}`}>{savedLeadLine(card.savedFrom ?? [], verifying)}</p>;
  }
  // Sent back, in whatever column the card is while the Do fixes or
  // disputes, until it asks the next round (AFK-1747).
  const sentBack = sentBackLine(card.todo, card.verify);
  if (sentBack) {
    return (
      <p className={`${line} flex items-start gap-1 text-muted-foreground`}>
        <RotateCcw aria-hidden className="mt-px size-2.5 shrink-0" />
        {sentBack}
      </p>
    );
  }
  // A start or a wake on this todo that failed before its process was up
  // (AFK-548): who didn't come up, and why. Whatever it would have used up —
  // the wait, the answers — is back on the todo, so this is the one line
  // that says anything happened at all.
  // A fresh start the sweep tries again (AFK-4262) names when, and only
  // where the retry pass will (AFK-4313), or what holds a try already due (AFK-5468).
  if (card.state === "parked" && card.todo.startFailedWhy) {
    const next = cardNextTry(card.todo, card.retryComing, Date.now(), card.retryHeld ?? null);
    return (
      <p className={`${line} text-warning`}>
        {card.todo.startFailedWhy}
        {next && ` · ${next}`}
      </p>
    );
  }
  // Parked past a day and put to its filer (AFK-472): how long, and on what,
  // in the warning colour — nothing it named has woken it. A clock rest put
  // to its filer still reads when it resumes, below (AFK-1169).
  if (card.state === "parked" && card.todo.parkSurfacedAt && !card.todo.restAt && card.quietSince) {
    return (
      <p className={`${line} text-warning`}>
        parked {sinceCompact(card.quietSince)} ·{" "}
        {card.todo.waitOn ? <RefText linked={false} text={`still waiting on ${waitLine(card.todo.waitOn, card.chain, whose?.own, whose?.behind)}`} /> : "waiting on nothing it named"}
      </p>
    );
  }
  // Resting on the clock, or a revive that could not happen (AFK-407): what
  // the Do was waiting for says more than how long it has been quiet.
  if (card.state === "parked" && card.todo.restAt) {
    return (
      <p className={`${line} text-muted-foreground`}>
        resumes {restAtLabel(card.todo.restAt)} · <RefText linked={false} text={card.todo.restWhy} />
      </p>
    );
  }
  // Waiting on an event it named (AFK-472).
  if (card.state === "parked" && card.todo.waitOn) {
    return (
      <p className={`${line} text-muted-foreground`}>
        <RefText linked={false} text={`waiting on ${waitLine(card.todo.waitOn, card.chain, whose?.own, whose?.behind)}`} />
        {card.todo.restWhy && <> · <RefText linked={false} text={parkedWhy(card.todo.restWhy)} /></>}
      </p>
    );
  }
  if (card.state === "parked" && card.todo.restWhy) {
    return <p className={`${line} text-warning`}><RefText linked={false} text={card.todo.restWhy} /></p>;
  }
  if (card.state === "parked" && card.quietSince) {
    return (
      <p className={`${line} text-muted-foreground`}>
        nothing running for {sinceCompact(card.quietSince)}
      </p>
    );
  }
  if (card.state === "done" && card.unpushed && card.unpushed.count > 0) {
    return (
      <p className={`${line} flex items-center gap-1 text-warning`}>
        <ArrowUp className="size-2.5 shrink-0" />
        {card.unpushed.count} unpushed
      </p>
    );
  }
  if (card.state === "done" && card.todo.closedAt) {
    return (
      <p className={`${line} text-muted-foreground`}>
        done {sinceCompact(card.todo.closedAt)} ago
      </p>
    );
  }
  return null;
}

/**
 * Who a Needs-you card waits on, and whose answer its stored question waits
 * for (AFK-13958), from the same inputs, so the card's two lines agree; and
 * whose act a Security standard amendment it waits on, or the end of its
 * chain, is (AFK-13961).
 */
function whoseWords(
  card: Card,
  /** Its item in the reader's own Inbox, where Needs you holds it. */
  item: ReturnType<typeof inboxItemFor>,
  inbox: ReturnType<typeof useInbox>["inbox"],
  you: ReturnType<typeof useYou>,
): { waits: string | null; waitsTone: string; whose: { own?: string; behind?: string } } {
  const whom = waitsOn({ askee: card.askee, owner: card.todo.owner });
  const shown = card.column === "needs_you" && Boolean(inbox);
  const behind = card.chain?.behind;
  return {
    waits: shown && !item ? waitsWords(card, whom, you) : null,
    waitsTone: waitsToneOf(card),
    // Whose act its own wait and the end of its chain are (AFK-13961).
    whose: {
      own: waitWhose(waitWhom(card.todo.waitOn, { askee: card.askee, owner: card.todo.owner }), you, Boolean(ownItemOf(card, item, inbox))),
      behind: behind && behind.whom !== undefined ? whoseOf(behind.whom, you) : undefined,
    },
  };
}

/**
 * Whom a Needs-you card waits on, in words: where its chain ends at a
 * request, where that request stands with its team (AFK-14299), "Waiting on
 * Payments platform · raised 12 days ago, no answer"; else its person.
 */
function waitsWords(card: Card, whom: ReturnType<typeof waitsOn>, you: ReturnType<typeof useYou>): string {
  const request = card.chain?.behind?.request;
  return (request ? waitingWords(request, new Date(), you?.id ?? null) : null) ?? waitingOnWords(whom, you);
}

/** The colour of that line: amber where the request it ends at is past a stall figure (AFK-14299). */
function waitsToneOf(card: Card): string {
  return card.chain?.behind?.request?.stalled ? "text-warning" : "text-muted-foreground";
}

/** The reader's own Inbox item its own wait is on: a Security standard amendment's, by its ref, or its Needs-you item (AFK-13961). */
function ownItemOf(card: Card, item: ReturnType<typeof inboxItemFor>, inbox: ReturnType<typeof useInbox>["inbox"]): ReturnType<typeof inboxItemFor> {
  const wait = card.todo.waitOn;
  const amendment = wait?.kind === "guardrail" ? (wait.amendment?.ref ?? null) : null;
  if (!amendment) return item;
  // One in the reader's Others' waits on someone else's answer (AFK-13843).
  const found = inboxItemFor(inbox, card.todo.ref, amendment);
  return found?.place === "others" ? null : found;
}

/**
 * A parked Do's why beside its wait. The floor's own why on a stored
 * question, `your answer to: <header>`, reads `to: <header>` once the line
 * has named whose answer (AFK-13958); a why the Do wrote stays as written.
 */
function parkedWhy(why: string): string {
  return why.startsWith(FLOOR_WHY) ? `to: ${why.slice(FLOOR_WHY.length)}` : why;
}
const FLOOR_WHY = "your answer to: ";

/**
 * A duration in one token — `12m`, `3h`, `2d`.
 *
 * Deliberately not `relativeTime`, which is date-fns's long form ("about 3
 * hours ago") and reads as a moment. These two lines are lengths, and they sit
 * inside a sentence that supplies the tense.
 */
function compact(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

export function sinceCompact(iso: string): string {
  return compact(Date.now() - Date.parse(iso));
}
