"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { JOURNEY_STATE_LABEL, JOURNEY_STATE_NOTE, type EpicPreview, type ExplorationPreview, type JourneyPreview, type RefKind, type TodoPreview } from "@/lib/domain/journeys";
import { type RefPreview as Preview } from "@/lib/domain/references";
import { isLiveStatus, needsYou, REST_WORD } from "@/lib/domain/sessions";
import { type TodoNeeds, type TodoPlace } from "@/lib/domain/todos";
import type { MilestoneLine } from "@/lib/milestones";
import { dateHead } from "@/lib/milestone-words";
import {
  PreviewCard,
  PreviewCardContent,
  PreviewCardTrigger,
} from "@/components/ui/preview-card";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import RefChip from "./RefChip";
import { ReadFailed } from "./Loading";
import EpicPill from "./EpicPill";
import IncidentBadge from "./IncidentBadge";
import RefIcon, { refKindWord } from "./RefIcon";
import { FilerMark } from "./FilerMark";
import { SheetGrip } from "./SheetGrip";
import { drawnByPart, epicProgressParts } from "./epic-progress";
import { sessionWash } from "./session-wash";
import { useYou } from "./you-context";
import { useScope } from "./ScopeProvider";
import { ACTIVITY_COLUMN_LABEL, ACTIVITY_WORD } from "./activity-words";
import { formatDay } from "@/lib/scheduled";
import { attemptSignal, failureLine, readReply, useAgainWhile } from "@/lib/client-data";
import { trustAmendment } from "@/lib/holds";
import { stoppedTitle } from "@/lib/stop-words";

/**
 * A bare ref in prose, with a card behind it.
 *
 * What a ref hides is which thing it is and whether anything is happening to
 * it, so that is what the card answers — and nothing else. There is
 * deliberately no body excerpt (AFK-136): prose that names a ref is usually
 * already saying what it is about, and a second reading surface inside a
 * popover is a worse place to read than the todo itself.
 *
 * Every kind of ref wears one face in four lines (AFK-3455, from AFK-3411's
 * hover board): what it is, its title, where it stands, and one line that
 * depends on the kind. See `Face`. Every mark on it is the board's own,
 * unchanged — the ref's icon, the chip, the place badge and the wash a live
 * session paints. A ref that previewed in a private vocabulary would be a
 * second thing to learn.
 *
 * Wraps the ref wherever Markdown renders one: todo bodies, documents,
 * session transcripts, activity lines. `doc:` links are untouched — their
 * label is already the document's title.
 *
 * At a desk a hover opens the card and a click goes straight to the ref's
 * page. On a device with no hover, at any width, a tap opens the same face
 * in a sheet from the bottom instead (AFK-3411's Decided 5), with a 48pt
 * link to the page: a popover there covered the text it was tapped from.
 */
export default function RefPreview({
  href,
  todoRef,
  children,
  className,
}: {
  /** Where the ref goes — spelled by `refHref`, never assembled here. */
  href: string;
  todoRef: string;
  children: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [sheet, setSheet] = useState(false);
  const preview = useTodoPreview(todoRef, open || sheet);
  const you = useYou();
  const ground = groundOf(preview, you?.id ?? null);

  return (
    <>
      <PreviewCard
        open={open}
        onOpenChange={(next) => {
          // Without hover the sheet is the way in, never the popover.
          if (next && coarsePointer()) return;
          setOpen(next);
        }}
      >
        <PreviewCardTrigger
          // 400ms: long enough that reading past a body full of refs stays
          // quiet, short enough that a deliberate hover is not a wait.
          delay={400}
          onClick={(e) => {
            // A pointer navigates on the first click, as it always has.
            // Without hover there is no other way in, so a tap opens the
            // sheet, whose link goes there.
            if (!coarsePointer()) return;
            e.preventDefault();
            setOpen(false);
            setSheet(true);
          }}
          render={<Link href={href} className={className} />}
        >
          {children}
        </PreviewCardTrigger>
        <PreviewCardContent
          align="start"
          // The ground is the row's, not the popover's, whenever a session is
          // on it: the wash says "something is happening to this" before a
          // word of the card has been read.
          className={`gap-1.5 ${ground}`}
        >
          <Card todoRef={todoRef} href={href} state={preview} />
        </PreviewCardContent>
      </PreviewCard>
      <RefSheet todoRef={todoRef} href={href} state={preview} ground={ground} open={sheet} onOpenChange={setSheet} />
    </>
  );
}

/**
 * True on a device with no hover at all. Only safe from an event handler —
 * reading it during render would differ between server and client and tear
 * hydration, which is the rule `isCompactViewport` already states for the
 * viewport width.
 */
function coarsePointer(): boolean {
  return (
    typeof window !== "undefined" && window.matchMedia("(hover: none)").matches
  );
}

/** What the card knows about what its ref names, from the moment it opened. */
type PreviewState =
  | { status: "loading" }
  | { status: "ready"; preview: Preview }
  | { status: "missing" }
  | { status: "failed"; failure: string };

/**
 * The thing behind a ref, fetched when the card opens and dropped when it
 * closes.
 *
 * Deliberately not cached for the page's life and deliberately not polled: a
 * card that says `working` from a fetch four minutes ago is lying about the
 * one fact it was added for, and a card you are looking at for four seconds
 * does not need to tick. Hovering a ref is rare and the answer is one row.
 *
 * A read that fails otherwise than by a 404 says why, in `failureLine`'s
 * words (AFK-8509), and reads again while the card stays open, one try at a
 * time and backing off to the minute (`useAgainWhile`, AFK-9351), and at the
 * next hover.
 */
function useTodoPreview(todoRef: string, open: boolean): PreviewState {
  const [state, setState] = useState<PreviewState>({ status: "loading" });
  const { tries, reading } = useAgainWhile(open && state.status === "failed", todoRef);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const { signal, end } = attemptSignal();
    // A read again after a failure keeps the line until it answers.
    setState((s) => (s.status === "failed" ? s : { status: "loading" }));
    async function load() {
      let res: Response;
      try {
        res = await fetch(`/api/todos/${encodeURIComponent(todoRef)}/preview`, { signal });
      } catch (e) {
        const failure = await failureLine(e);
        if (!cancelled) setState({ status: "failed", failure });
        return;
      }
      if (cancelled) return;
      // A ref naming nothing is the ordinary 404 here, not an error: prose
      // auto-links any ref with a known prefix without checking it exists.
      // The fence answers 403 for a ref it can't place, which names nothing
      // this reader may see.
      if (res.status === 404 || res.status === 403) {
        setState({ status: "missing" });
        return;
      }
      const reply = await readReply<Preview>(res);
      if (cancelled) return;
      setState(reply.ok ? { status: "ready", preview: reply.data } : { status: "failed", failure: reply.line });
    }
    void reading(load());
    return () => {
      cancelled = true;
      end();
    };
  }, [todoRef, open, tries, reading]);

  return state;
}

/**
 * A second read some kinds' fourth line needs (a milestone's figures, what a
 * trust todo unblocks), asked only once lines 1–3 are drawn, so a slow read
 * never holds the card. Null while it is asked, and where it fails: the line
 * is then left out (AFK-3411's answer to AFK-3455).
 */
function useLaterRead<T>(url: string | null): T | null {
  const [data, setData] = useState<{ url: string; body: T } | null>(null);
  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    fetch(url)
      .then(async (res) => {
        if (!cancelled && res.ok) setData({ url, body: (await res.json()) as T });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [url]);
  return data && data.url === url ? data.body : null;
}

/**
 * The card's ground: the row's wash while a session is on it — the todo's, or
 * the exploration that is one — else the popover's.
 */
function groundOf(state: PreviewState, readerId: string | null): string {
  if (state.status !== "ready") return "";
  // An epic is never in flight itself; its members are, and the yield says
  // so. Nor is a journey: the todos changing it are.
  if (state.preview.names === "epic" || state.preview.names === "journey") return "";
  const live =
    state.preview.names === "exploration"
      ? state.preview
      : state.preview.session;
  if (!live) return "";
  return sessionWash(live.status, live.rest, live.asks, readerId);
}

/**
 * The card at a desk. The whole of it is the link, so it stays one door to
 * the ref's page, as the ref in the prose is.
 */
function Card({ todoRef, href, state }: { todoRef: string; href: string; state: PreviewState }) {
  if (state.status === "loading") return <Loading />;
  if (state.status === "missing") return <Face todoRef={todoRef} state={state} />;
  // A failed read keeps a door to the ref's page, beside the line rather than around it (AFK-8509).
  if (state.status === "failed") {
    return (
      <span className="flex flex-col gap-1.5">
        <Face todoRef={todoRef} state={state} />
        <Link href={href} className="text-2xs">
          Open {todoRef}
        </Link>
      </span>
    );
  }
  return (
    <Link href={href} className="flex flex-col gap-1.5 no-underline">
      <Face todoRef={todoRef} state={state} />
    </Link>
  );
}

/** The shape the card is about to become, so nothing jumps when the answer lands. */
function Loading() {
  return (
    <>
      <span className="flex items-center gap-1.5">
        <Skeleton className="size-3.5 rounded-full bg-border" />
        <Skeleton className="h-2 w-13 bg-border" />
      </span>
      <Skeleton className="h-2.5 w-full bg-border" />
      <Skeleton className="h-2.5 w-3/5 bg-border" />
    </>
  );
}

/**
 * The same face on a device with no hover (AFK-3455): a sheet from the
 * bottom, at the phone's sizes, over a 48pt link to the ref's page. A tap
 * outside it, or a drag down from its top, puts it away.
 */
function RefSheet({
  todoRef,
  href,
  state,
  ground,
  open,
  onOpenChange,
}: {
  todoRef: string;
  href: string;
  state: PreviewState;
  ground: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [drop, setDrop] = useState(0);
  const from = useRef<number | null>(null);
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        setDrop(0);
        onOpenChange(next);
      }}
    >
      <SheetContent
        side="bottom"
        showCloseButton={false}
        className={`gap-3 rounded-t-2xl px-4 pt-0 pb-[calc(1rem+env(safe-area-inset-bottom))] ${ground}`}
        style={drop ? { transform: `translateY(${drop}px)` } : undefined}
      >
        <div
          className="-mx-4 flex touch-none justify-center px-4 pt-2"
          onPointerDown={(e) => {
            from.current = e.clientY;
            (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (from.current !== null) setDrop(Math.max(0, e.clientY - from.current));
          }}
          onPointerUp={() => {
            from.current = null;
            if (drop > 72) onOpenChange(false);
            else setDrop(0);
          }}
          onPointerCancel={() => {
            from.current = null;
            setDrop(0);
          }}
        >
          <SheetGrip />
        </div>
        <SheetTitle className="sr-only">{todoRef}</SheetTitle>
        <div className="flex flex-col gap-2">
          {state.status === "loading" ? <Loading /> : <Face todoRef={todoRef} state={state} big />}
        </div>
        {state.status !== "missing" && (
          <Link
            href={href}
            onClick={() => onOpenChange(false)}
            className="flex min-h-12 items-center justify-between rounded-xl border border-border bg-secondary pr-3 pl-3.5 font-medium text-primary no-underline"
          >
            Open {todoRef}
            <ChevronRight aria-hidden className="size-5 text-muted-foreground" />
          </Link>
        )}
      </SheetContent>
    </Sheet>
  );
}

/** The face's sizes: the card's at a desk, the sheet's at a phone's (`big`). */
function sizes(big: boolean) {
  return {
    icon: big ? "size-4.5" : "size-3.5",
    small: big ? "text-xs" : "text-2xs",
    title: big ? "text-base" : "text-sm",
    badge: big ? "h-5.5 text-3xs" : "text-2xs",
  };
}

/**
 * One face for every kind of ref, in four lines (AFK-3455):
 * 1. the band: the ref's icon, the ref and what it is in words
 *    (`refKindWord`), with its product's name at the right only where it
 *    isn't the page's;
 * 2. the title, up to three lines;
 * 3. where it stands, as one outlined badge and its word;
 * 4. one line that depends on the kind: an epic's pill for a todo in one;
 *    who drew an epic; what a session filed; a milestone's figure, place and
 *    date; what a trust todo unblocks; a journey's roles.
 *
 * A line with nothing to say is left out. A ref that names nothing is its
 * band alone.
 */
function Face({ todoRef, state, big = false }: { todoRef: string; state: Exclude<PreviewState, { status: "loading" }>; big?: boolean }) {
  const s = sizes(big);
  if (state.status === "failed") {
    // Not a claim that the ref names nothing: why its read failed (AFK-8509).
    return (
      <span className="flex flex-col gap-1">
        <RefChip refId={todoRef} icon={false} className={s.small} />
        <ReadFailed inline failure={state.failure} name={todoRef} className={s.small} />
      </span>
    );
  }
  if (state.status === "missing") {
    // Worth opening for: you learn the ref is dead without spending a
    // navigation to find out. The link in the prose is left exactly as it
    // is, and the band is bare: there is nothing to show an icon for.
    return (
      <span className="flex min-h-[18px] items-center gap-1.5">
        <RefChip refId={todoRef} icon={false} className={s.small} />
        <span className={`${s.small} text-muted-foreground`}>· Nothing has this ref</span>
      </span>
    );
  }
  const p = state.preview;
  if (p.names === "exploration") return <SessionFace session={p} big={big} />;
  if (p.names === "epic") return <EpicFace epic={p} big={big} />;
  if (p.names === "journey") return <JourneyFace journey={p} big={big} />;
  return <TodoFace todo={p} big={big} />;
}

/** Line 1: the icon, the ref, what it is in words, and its product's name where it isn't the page's. */
function Band({
  kind,
  refId,
  muted = false,
  where,
  big,
}: {
  kind: RefKind;
  refId: string;
  muted?: boolean;
  where: { productId: string; productName: string };
  big: boolean;
}) {
  const s = sizes(big);
  const foreign = useForeignProduct(where);
  return (
    <span className="flex min-h-[18px] items-center gap-1.5">
      <RefIcon kind={kind} muted={muted} className={s.icon} />
      <RefChip refId={refId} icon={false} className={s.small} />
      <span className={`min-w-0 truncate ${s.small} text-muted-foreground`}>· {refKindWord(kind)}</span>
      {/* `ml-auto` rather than a spacer: the name sits at the right only where there is one. */}
      {foreign && (
        <span className="ml-auto shrink-0 whitespace-nowrap text-3xs text-muted-foreground">{where.productName}</span>
      )}
    </span>
  );
}

/** Line 2: the title, up to three lines. */
function Title({ children, big }: { children: ReactNode; big: boolean }) {
  return <span className={`line-clamp-3 wrap-anywhere ${sizes(big).title} text-foreground`}>{children}</span>;
}

/** Lines 3 and 4 share one shape: a row that wraps. */
function Line({ children }: { children: ReactNode }) {
  return <span className="flex min-h-[18px] min-w-0 flex-wrap items-center gap-1.5">{children}</span>;
}

/** The outlined badge where a thing stands: the one place word the card names. */
function PlaceWord({ text, title, big }: { text: string; title?: string; big: boolean }) {
  return (
    <Badge
      title={title}
      className={`shrink-0 border border-border bg-transparent uppercase tracking-wide text-muted-foreground ${sizes(big).badge}`}
    >
      {text}
    </Badge>
  );
}

/**
 * A todo: its kind, or an ask's or a trust todo's hold, or a milestone's Flag
 * (AFK-1825, AFK-3404), grey beside its epic's pill as the row draws it; its
 * place; and its fourth line.
 *
 * The pill is inert here, where the row's opens the epic: the whole card is
 * one link to the todo, and a second door inside it is not valid HTML.
 */
function TodoFace({ todo, big }: { todo: TodoPreview; big: boolean }) {
  return (
    <>
      <Band
        kind={{ names: "todo", kind: todo.kind, hold: todo.hold, milestone: todo.milestone, ...(todo.clickOp ? { clickOp: true } : {}), ...(todo.amends ? { amends: todo.amends } : {}), ...(todo.agreement ? { agreement: true } : {}), restricted: todo.restricted, productId: todo.productId }}
        refId={todo.ref}
        muted={Boolean(todo.epic)}
        where={todo}
        big={big}
      />
      <Title big={big}>{todo.title}</Title>
      <Line>
        <IncidentBadge todo={todo} />
        <PlaceBadge todo={todo} big={big} />
      </Line>
      <TodoContext todo={todo} big={big} />
    </>
  );
}

/** A todo's fourth line: its epic's pill; a milestone's figures; what a trust todo unblocks. */
function TodoContext({ todo, big }: { todo: TodoPreview; big: boolean }) {
  const s = sizes(big);
  const milestone = todo.milestone && todo.state === "open";
  const trust = todo.hold === "trust" && todo.state === "open";
  return (
    <>
      {todo.epic && (
        <Line>
          <EpicPill refId={todo.epic.ref} label={todo.epic.label} colour={todo.epic.colour} title={todo.epic.title} />
        </Line>
      )}
      {milestone && <MilestoneFigures todo={todo} className={s.small} />}
      {trust && <Unblocks todoRef={todo.ref} className={s.small} />}
    </>
  );
}

/** "first", "second" … "tenth", then "11th": a milestone's place on Plan. */
const ORDINAL_WORDS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
function ordinalWord(n: number): string {
  return ORDINAL_WORDS[n - 1] ?? `${n}th`;
}

/**
 * A milestone's line: what is left, its place on Plan where it is placed, and
 * its date, from the Plan strip's own remembered read (AFK-2752), so the card
 * and the milestone's page can't disagree: "3 left · first on Plan · Thu 30 Oct".
 */
function MilestoneFigures({ todo, className }: { todo: TodoPreview; className: string }) {
  const read = useLaterRead<{ milestones: MilestoneLine[] }>(
    `/api/products/${encodeURIComponent(todo.productId)}/plan?milestones`,
  );
  const line = read?.milestones.find((m) => m.ref === todo.ref);
  if (!line) return null;
  const parts = [
    `${line.left} left`,
    todo.planPlace ? `${ordinalWord(todo.planPlace)} on Plan` : null,
    dateHead(line.date),
  ].filter(Boolean);
  return <span className={`${className} text-muted-foreground`}>{parts.join(" · ")}</span>;
}

/** What a trust todo unblocks: the open todos that need it, as chips, from its needs read. */
function Unblocks({ todoRef, className }: { todoRef: string; className: string }) {
  const read = useLaterRead<{ needs: TodoNeeds }>(`/api/todos/${encodeURIComponent(todoRef)}/needs`);
  const open = (read?.needs.neededBy ?? []).filter((n) => !n.hidden && n.state === "open");
  if (open.length === 0) return null;
  return (
    <Line>
      <span className={`${className} text-muted-foreground`}>Unblocks</span>
      {open.map((n) => (
        <RefChip key={n.ref} refId={n.ref} className={className} />
      ))}
    </Line>
  );
}

/**
 * An epic (AFK-205, AFK-208): its tile and ref, its title, its progress as
 * its pane weights it, then its pill and who drew it (AFK-1318) — by the
 * drawing session's ref where one session drew it and the reader can see it,
 * else by how many did.
 */
function EpicFace({ epic, big }: { epic: EpicPreview; big: boolean }) {
  const s = sizes(big);
  const parts = epicProgressParts(epic.progress);
  const count = drawnByPart(epic.drawnBy);
  return (
    <>
      <Band kind={{ names: "epic", colour: epic.colour, productId: epic.productId }} refId={epic.ref} where={epic} big={big} />
      <Title big={big}>{epic.title}</Title>
      <Line>
        <span className={`${s.small} font-medium text-foreground`}>{parts.done}</span>
        {parts.inFlight && <span className={`${s.small} text-primary`}>{parts.inFlight}</span>}
      </Line>
      <Line>
        <EpicPill refId={epic.ref} label={epic.label} colour={epic.colour} title={epic.title} />
        {epic.drawer && !epic.drawer.hidden ? (
          <span className={`${s.small} text-muted-foreground`}>
            drawn by <FilerMark session={epic.drawer} />
          </span>
        ) : (
          count && <span className={`${s.small} text-muted-foreground`}>{count}</span>
        )}
      </Line>
    </>
  );
}

/**
 * A session with a ref — an exploration, a pass or a manager's (AFK-174,
 * AFK-1825): what it is in words (Exploration, UX pass, Tech lead), its
 * title, its word, and what it has filed.
 */
function SessionFace({ session, big }: { session: ExplorationPreview; big: boolean }) {
  const s = sizes(big);
  const live = isLiveStatus(session.status);
  const rest = session.status === "idle" ? session.rest : null;
  const word = needsYou(session.status, rest, session.asks)
    ? { text: "needs you", className: "text-warning" }
    : session.status === "error"
      ? { text: "error", className: "text-destructive" }
      : rest
        ? // Why it came to rest, where the classifier has said (AFK-266): a
          // card that read nothing here would be the only surface still
          // painting an exploration's rest as plain liveness.
          {
            text: REST_WORD[rest.state],
            className: rest.state === "finished" ? "text-success" : "text-muted-foreground",
          }
        : live
          ? null
          : { text: "ended", className: "text-muted-foreground" };
  const yielded = [
    session.epics > 0 && `${session.epics} ${session.epics === 1 ? "epic" : "epics"}`,
    session.filed > 0 && `${session.filed} ${session.filed === 1 ? "todo" : "todos"} filed`,
  ].filter(Boolean);
  return (
    <>
      <Band
        kind={sessionKind(session)}
        refId={session.ref}
        where={{ productId: session.where.id, productName: session.where.name }}
        big={big}
      />
      <Title big={big}>{session.title}</Title>
      {word && (
        <Line>
          <span className={`${s.small} ${word.className}`}>{word.text}</span>
        </Line>
      )}
      {yielded.length > 0 && <span className={`${s.small} text-muted-foreground`}>↳ {yielded.join(" · ")}</span>}
    </>
  );
}

/**
 * A journey (AFK-1850), as the ref pages design's hover board draws it
 * (AFK-3411): the Route mark and Journey, its title, where it stands and
 * what that means for its test, then its roles, each a quiet badge.
 */
function JourneyFace({ journey, big }: { journey: JourneyPreview; big: boolean }) {
  const s = sizes(big);
  return (
    <>
      <Band kind={{ names: "journey", productId: journey.productId }} refId={journey.ref} where={journey} big={big} />
      <Title big={big}>{journey.title}</Title>
      <Line>
        <PlaceWord text={JOURNEY_STATE_LABEL[journey.state]} big={big} />
        <span className={`${s.small} text-muted-foreground`}>{JOURNEY_STATE_NOTE[journey.state]}</span>
      </Line>
      {journey.roles.length > 0 && (
        <Line>
          {journey.roles.map((role) => (
            <Badge key={role} className={`shrink-0 border border-border bg-transparent text-muted-foreground ${s.badge}`}>
              {role}
            </Badge>
          ))}
        </Line>
      )}
    </>
  );
}

/** What a session's ref names, for its icon and word: the compass, or the person for a pass or a manager. */
function sessionKind(session: ExplorationPreview): RefKind {
  const scope = { kind: session.where.altitude, id: session.where.id };
  if (session.role) return { names: "role", role: session.role, scope };
  if (session.pass) return { names: "pass", pass: session.pass, scope };
  return { names: "exploration", scope };
}

/** What each place off Activity reads, and what hovering the badge says of it. */
const PLACE_BADGE: Record<
  Exclude<TodoPlace["on"], "activity" | "scheduled" | "waiting" | "ask" | "trust">,
  { text: string; title: string }
> = {
  iced: { text: "Icebox", title: "Iced — not work now, and nothing starts it" },
  ready: { text: "In your Plan", title: "In the product's Plan — a Do starts it when it reaches the top and a slot is free" },
  backlog: { text: "Not placed yet", title: "In no item of the Plan, nor in upkeep's order — nothing starts it until it is placed" },
  issue: { text: "With its team", title: "A linked todo: an issue afk filed in another team's tracker — no Do picks it up" },
  request: { text: "With the team", title: "A request: what work needs from another team — no Do picks it up" },
};

/** What a todo waiting off Activity reads (AFK-2011), by what it waits on. */
const WAITING_BADGE: Record<Extract<TodoPlace, { on: "waiting" }>["why"], { text: string; title: string }> = {
  stopped: { text: "Stopped", title: stoppedTitle(null) },
  awaiting: { text: "Waiting", title: "Waiting on a condition before it is work" },
  needs: { text: "Waiting", title: "Waiting for the todos it needs to close" },
  checking: { text: "In your Plan", title: "In the product's Plan — a Do starts it once the readiness check passes" },
};

/**
 * Where the todo is, as one outlined badge in the slot `Closed` always had
 * (AFK-563), and what follows it: on Activity, the card's own word in its
 * colour — none for working or needs you, which the card's ground says —
 * and a scheduled todo's day. A hold says what it is once, in the band, so
 * an ask's or a trust todo's badge says only where it is: in your Inbox, or
 * sent back (AFK-3455).
 */
function PlaceBadge({ todo, big }: { todo: TodoPreview; big: boolean }) {
  const s = sizes(big);
  const badge = (text: string, title: string) => <PlaceWord text={text} title={title} big={big} />;
  const place = todo.place;
  if (todo.state === "closed" || !place) {
    return todo.outcome === "wont_do"
      ? badge("Won't do", "Closed without delivering — the body gives the reason")
      : badge("Closed", "Closed — delivered");
  }
  if (place.on === "activity") {
    const word = place.word && ACTIVITY_WORD[place.word];
    return (
      <>
        {badge(ACTIVITY_COLUMN_LABEL[place.column], `On Activity, in ${ACTIVITY_COLUMN_LABEL[place.column]}`)}
        {word && <span className={`shrink-0 ${s.small} ${word.className}`}>{word.text}</span>}
      </>
    );
  }
  if (place.on === "scheduled") {
    return (
      <>
        {badge("Scheduled", "Scheduled — not work until the day shown")}
        <span className={`shrink-0 ${s.small} text-muted-foreground`}>{formatDay(place.day)}</span>
      </>
    );
  }
  // A stop's title names who stopped it (AFK-5674).
  if (place.on === "waiting") return badge(WAITING_BADGE[place.why].text, place.why === "stopped" ? stoppedTitle(place.by) : WAITING_BADGE[place.why].title);
  if (place.on === "ask" || place.on === "trust") {
    if ("sentBack" in place && place.sentBack) {
      return badge("Sent back", "Sent back to whoever asked — it returns to your Inbox once they rewrite it");
    }
    // A trust todo's names the document its amendment edits (AFK-2064).
    const what =
      place.on === "ask"
        ? "Something only you can do"
        : "amends" in place && place.amends
          ? (() => {
              const amendment = trustAmendment(place.amends, "agreement" in place && place.agreement === true);
              return `${amendment[0].toUpperCase()}${amendment.slice(1)} for you to accept`;
            })()
          : "An Ops policy amendment for you to accept";
    return badge("In your Inbox", `${what} — no Do picks it up`);
  }
  // In its product's Up next (AFK-3593): what Activity's first column shows next.
  if (place.on === "ready" && "upNext" in place && place.upNext) {
    return badge("Up next", "At the head of the Plan it is in — a Do starts it as a slot frees");
  }
  const { text, title } = PLACE_BADGE[place.on];
  return badge(text, title);
}

/**
 * Whether this thing's board is worth naming — true unless the page is in
 * that product's scope.
 *
 * Taken from the chrome's scope (`useScope`), which a product's pages take
 * from their path and a todo's own page holds for its product: a ref renders
 * in a client's documents and in session transcripts at every altitude, and
 * in those places the board is exactly what you cannot infer. A page of the
 * product's own is the one place it is redundant.
 */
function useForeignProduct(todo: Pick<TodoPreview, "productId" | "productName">): boolean {
  const { scope } = useScope();
  if (!todo.productName) return false;
  return scope.kind !== "product" || scope.id !== todo.productId;
}
