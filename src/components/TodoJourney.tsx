"use client";

import { createContext, Fragment, useCallback, useContext, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { ChipIcon, INLINE_ICON } from "./RefChip";
import { Check, ChevronDown, ChevronRight, Circle, Clock, Hand } from "lucide-react";
import type { TodoReading } from "@/lib/domain/activity";
import type { JourneyVerifyRound } from "@/lib/domain/sessions";
import type { JourneyThing, TodoJourney as Journey, TodoJourneyReleased } from "@/lib/domain/todo-journey";
import type { Todo } from "@/lib/domain/todos";
import { useDetail } from "@/lib/client-data";
import { inPaneSession, journeySteps, journeyWhen, journeyWho, verifyRoundWords, whoseOfWait, type JourneyStep, type JourneyTone, type JourneyWho } from "@/lib/journey-steps";
import { inboxItemFor, useInbox } from "./InboxProvider";
import { useYou } from "./you-context";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useJourneyHold } from "./journey-hold";
import Loading, { ReadFailed, readFailedLine } from "./Loading";
import { useReadAgainAt } from "./ReadingWords";
import { aheadWords, localMoments } from "@/lib/moment-words";
import { useAppStatus } from "./StatusProvider";
import { useStatusFailure } from "./useStatusFailure";
import { roomHoldRead, type RoomRead } from "@/lib/plan-rows";

/**
 * A todo's journey from filing to production (AFK-1663), in place of the
 * "filed by … closed …" byline, so its detail gains no height: Filed, what
 * it waited for, its Do, its Verify, Landed, then how far its change has
 * got (`journey-steps.ts` says which). Each step links to what owns it.
 *
 * On a desk it is one line of steps. Where the change touched more than one
 * thing released, the last step opens a list of each with its places, and
 * its Verify's step opens its rounds, each linking to its session
 * (AFK-1747). On a
 * phone it is a short list of rows, each a link 44 px tall.
 *
 * The todo and its reading say who filed it at once; the rest comes from
 * `/api/todos/[id]/journey`, and the release step from
 * `/journey/released` once it has landed, since Releases can take seconds
 * on a chained product. Both are `useDetail`s, so a turn's end or a
 * landing moves them. After an act on the pane, the waits step is held
 * until a journey read after it lands (`journey-hold.ts`, AFK-3494).
 */
export default function TodoJourney({
  todo,
  reading,
  filedAtOnly = false,
  now = false,
}: {
  todo: Todo;
  reading: Reading;
  filedAtOnly?: boolean;
  /** Only the step it is at, as the Path row of its phone summary says it (AFK-3454). */
  now?: boolean;
}) {
  const { data, failure, refresh } = useDetail<Journey>(`/api/todos/${encodeURIComponent(todo.id)}/journey`);
  const held = useJourneyHold(todo.id, data ?? null, refresh);
  // Its product's next start held for room, off the chrome's status, as Plan's rows read it (AFK-7962): undefined until the status answers (AFK-4708).
  const room = roomHoldRead(useAppStatus()?.queue, todo.productId);
  const statusFailure = useStatusFailure();
  const who = useJourneyWho(todo, data);
  // Where its change has got to is a read of its own, made only once it has landed.
  if (data && (data.landings ?? []).length > 0) return <Landed todo={todo} reading={reading} journey={data} held={held} room={room} statusFailure={statusFailure} filedAtOnly={filedAtOnly} now={now} who={who} />;
  // The Path row, until the journey answers, would say Filed is where it is,
  // running or closed alike: Loading… there (AFK-8506). Once its first read
  // fails the shared line stands under the row, outside its link, and the
  // row's value is left out (`useJourneyFailure`, AFK-9161).
  if (now && !data) return failure ? null : <Loading inline />;
  const steps = roomFailed(filedAt(journeySteps(todo, { ...reading, who }, data ?? null, [], Date.now(), held, room), todo, filedAtOnly), room, statusFailure);
  // Elsewhere Filed stands alone, as only the filing is known for sure, and
  // the line beside the steps says why no more come (AFK-9161).
  return now ? <Now steps={steps} /> : <Line todo={todo} steps={steps} failure={data ? null : failure} />;
}

/**
 * On the todo's own page the byline above names the filer (AFK-3451), so
 * the Filed step says only when, as the design's board draws it. Its link
 * and its title stay.
 */
function filedAt(steps: JourneyStep[], todo: Todo, only: boolean): JourneyStep[] {
  if (!only) return steps;
  return steps.map((s) => (s.key === "filed" ? { ...s, words: journeyWhen(todo.createdAt), ref: undefined } : s));
}

type Reading = Pick<TodoReading, "filedBy" | "needs" | "session" | "placing">;

/**
 * Where the status's first read failed, the Plan step a held room leaves at
 * Loading… says so instead, as the Released step does (AFK-8508).
 */
function roomFailed(steps: JourneyStep[], room: RoomRead, failure: string | null): JourneyStep[] {
  if (room !== undefined || !failure) return steps;
  return steps.map((s) => (s.key === "waits" && s.words === "Loading…" ? { ...s, words: "couldn't be read", title: readFailedLine(failure, "afk's status") } : s));
}

/** A landed todo's line: up to Landed at once, and the release step once its read arrives. */
function Landed({ todo, reading, journey, held, room, statusFailure, filedAtOnly, now, who }: { todo: Todo; reading: Reading; journey: Journey; held: boolean; room: RoomRead; statusFailure: string | null; filedAtOnly: boolean; now: boolean; who: JourneyWho }) {
  const { data, failure, refresh } = useDetail<TodoJourneyReleased>(`/api/todos/${encodeURIComponent(todo.id)}/journey/released`);
  const retryAt = data?.retryAt ?? null;
  useReadAgainAt(retryAt, refresh);
  const read = roomFailed(filedAt(journeySteps(todo, { ...reading, who }, journey, data?.released ?? null, Date.now(), held, room), todo, filedAtOnly), room, statusFailure);
  // A first read that failed says so in the step, in AFK-4652's words, rather than Loading… for good; so does Releases' first reading that failed (AFK-8806).
  const failedTitle = retryAt ? `Releases couldn't be read. afk reads it again at ${aheadWords(retryAt)}, and it shows here once it's in.` : !data && failure ? readFailedLine(failure, "The release") : null;
  const steps = failedTitle ? read.map((s) => (s.key === "released" ? { ...s, words: "couldn't be read", title: failedTitle } : s)) : read;
  return now ? <Now steps={steps} /> : <Line todo={todo} steps={steps} />;
}

/**
 * Whom the todo's person's act waits on, as this reader reads it
 * (AFK-13961): from the journey's `whom`, and the reader's own Inbox, which
 * makes it theirs where it holds its item, and a hold's or an amendment's
 * where nobody else was assigned it. Revive's title reads it too, off the
 * same read, so it fetches nothing more.
 */
export function useJourneyWho(todo: Todo, journey: Journey | null | undefined): JourneyWho {
  const you = useYou();
  const { inbox } = useInbox();
  const wait = todo.waitOn;
  const waitRef = todo.hold ? todo.ref : wait?.kind === "todo" ? wait.ref : wait?.kind === "guardrail" ? (wait.amendment?.ref ?? null) : null;
  const item = inboxItemFor(inbox, todo.ref, waitRef);
  const assigned = item?.to?.assigned?.person;
  return journeyWho(journey?.whom, you, Boolean(item) && (!assigned || assigned.id === you?.id));
}

/**
 * The journey's read, the same the line makes, as a todo's pane takes it
 * beside the line (AFK-1747), with the words before whose act its Do's wait
 * names as this reader reads them, for Revive's title (AFK-13961).
 */
export function useJourneyRead(todo: Todo): { journey: Journey | null | undefined; whose: string | undefined } {
  const journey = useDetail<Journey>(`/api/todos/${encodeURIComponent(todo.id)}/journey`).data;
  return { journey, whose: whoseOfWait(todo.waitOn, useJourneyWho(todo, journey)) };
}

/**
 * Why the journey's first read failed, until one answers: the phone
 * summary's Path row draws it under the row, outside its link (AFK-9161).
 * The same read as the journey's, so it fetches nothing more.
 */
export function useJourneyFailure(todoId: string): string | null {
  return useDetail<Journey>(`/api/todos/${encodeURIComponent(todoId)}/journey`).failure;
}

/**
 * Where a step's link leads, where the path sits beside a session pane
 * (AFK-10697): `?session=` set to what it opens. Null, the default, leaves
 * every step a link to its own page.
 */
const PaneHref = createContext<((session: string) => string) | null>(null);

/**
 * The path's steps inside open what they name in the session pane beside
 * them (AFK-10697): Activity's, through `TodoDetail`'s `sessionBeside`.
 * Started and Do open the Do, a round its Verify, Landing and Landed their
 * landing, each a real link to this page with `session` set, so ⌘-click
 * still opens a tab and below `lg` the pane opens full screen. Filed and
 * Released keep their own pages.
 */
export function JourneyInPane({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? "";
  const search = useSearchParams()?.toString() ?? "";
  const href = useCallback(
    (session: string) => {
      const params = new URLSearchParams(search);
      params.set("session", session);
      return `${pathname}?${params.toString()}`;
    },
    [pathname, search],
  );
  return <PaneHref.Provider value={href}>{children}</PaneHref.Provider>;
}

/** Each step's link as the path beside a pane draws it: what `inPaneSession` names, opened there. */
function useInPane(steps: JourneyStep[]): JourneyStep[] {
  const pane = useContext(PaneHref);
  if (!pane) return steps;
  return steps.map((s) => {
    const session = inPaneSession(s.key, s.href);
    return session === null ? s : { ...s, href: pane(session) };
  });
}

/** A Verify round's link: its session's page, or the pane beside it. */
function useRoundHref(sessionId: string): string {
  const pane = useContext(PaneHref);
  const href = `/sessions/${encodeURIComponent(sessionId)}`;
  return pane ? pane(sessionId) : href;
}

/**
 * The step it is at (AFK-3454): the first that is neither done nor still to
 * come, else the last one done, as the Path row's value on a phone.
 */
export function stepNow(steps: JourneyStep[]): JourneyStep | null {
  return steps.find((s) => s.tone !== "done" && s.tone !== "later") ?? steps.filter((s) => s.tone === "done").at(-1) ?? null;
}

function Now({ steps }: { steps: JourneyStep[] }) {
  const step = stepNow(steps);
  if (!step) return null;
  const tone = step.tone === "done" ? "text-muted-foreground" : TONE[step.tone].split(" ").find((c) => c.startsWith("text-"));
  return (
    <span className={`flex min-w-0 items-center gap-1.5 ${tone ?? ""}`}>
      <Mark tone={step.tone} className="size-3.5 shrink-0" />
      <NowWords step={step} />
    </span>
  );
}

/** The ref a step's line names: its own, else the one heading the row's name in its words, as the step carries it (AFK-13320). */
function refOf(step: Pick<JourneyStep, "ref" | "rowRef">): string | undefined {
  return step.ref ?? step.rowRef;
}

/**
 * The Path row's one line (AFK-13313), which never cuts inside a ref. Where
 * the step carries the ref heading a row's name in its words (`rowRef`,
 * AFK-13320: *Not placed yet · AFK-n Title*),
 * the label stays whole, the title gives way first, and the ref with its
 * *·* sits in a box one line tall after an empty first item a line tall, so
 * it wraps out of sight whole where it can't fit beside the label. Elsewhere, as where
 * the ref is the label's own object (*With milestone AFK-n*), what follows
 * the ref gives way first, then the words before it, never the ref. The
 * Path row sits inside its row's link, so its hidden words come after all
 * it shows.
 */
export function NowWords({ step }: { step: JourneyStep }) {
  const line = step.words ? `${step.label} · ${step.words}` : step.label;
  const ref = refOf(step);
  const at = ref ? line.indexOf(ref) : -1;
  if (!ref || at < 0) {
    return (
      <span className="min-w-0 truncate">
        {line}
        <StateAfter step={step} />
      </span>
    );
  }
  const after = line.slice(at + ref.length);
  if (step.words && at === step.label.length + 3) {
    return (
      <span data-now="row" className="flex min-w-0 flex-1 items-center">
        <span className="shrink-0 whitespace-pre">{step.label}</span>
        <span className="flex h-[1lh] min-w-0 flex-1 flex-wrap overflow-hidden">
          <span aria-hidden className="h-[1lh] w-0" />
          <span data-ref-whole className="shrink-0 whitespace-pre">
            {" · "}
            <RefWords refId={ref} />
            {/* A todo's own row reads *AFK-n, filed by hand*: no space before its comma. */}
            {after.startsWith(",") ? null : " "}
          </span>
          <span className="min-w-0 grow basis-0 truncate">
            {after.trimStart()}
            <StateAfter step={step} />
          </span>
        </span>
      </span>
    );
  }
  return (
    <span data-now="object" className="flex min-w-0 items-center">
      <span className="min-w-0 overflow-hidden text-ellipsis whitespace-pre">{line.slice(0, at)}</span>
      <span data-ref-whole className="shrink-0 whitespace-nowrap">
        <RefWords refId={ref} />
      </span>
      <span className="min-w-0 shrink-[100] overflow-hidden text-ellipsis whitespace-pre">
        {after}
        <StateAfter step={step} />
      </span>
    </span>
  );
}

/** A ref led by the icon for what it names, in mono (AFK-1838). */
function RefWords({ refId }: { refId: string }) {
  return (
    <span className="whitespace-nowrap font-mono">
      <ChipIcon refId={refId} className={INLINE_ICON} />
      {refId}
    </span>
  );
}

function Line({ todo, steps: read, failure = null }: { todo: Todo; steps: JourneyStep[]; failure?: string | null }) {
  const label = `Where ${todo.ref} is`;
  const steps = useInPane(read);
  return (
    <>
      <nav aria-label={label} className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 max-lg:hidden">
        <ol className="flex min-w-0 max-w-full flex-wrap items-center gap-x-0.5 gap-y-1 text-2xs">
          {steps.map((s, i) => (
            <Fragment key={s.key}>
              {i > 0 && (
                <li aria-hidden className="text-muted-foreground">
                  <ChevronRight className="size-3" />
                </li>
              )}
              <li className="min-w-0">
                <DeskStep step={s} />
              </li>
            </Fragment>
          ))}
        </ol>
        {failure !== null && <ReadFailed inline className="text-2xs" failure={failure} name="The path" />}
      </nav>
      <nav aria-label={label} className="mt-2 overflow-hidden rounded-lg border border-border lg:hidden">
        {steps.map((s) => (
          <PhoneStep key={s.key} step={s} />
        ))}
      </nav>
      {failure !== null && <ReadFailed className="mt-2 lg:hidden" failure={failure} name="The path" />}
    </>
  );
}

const TONE: Record<JourneyTone, string> = {
  done: "text-muted-foreground",
  info: "bg-info-soft text-info",
  working: "bg-primary-soft text-primary",
  you: "bg-warning-soft text-warning",
  later: "text-muted-foreground",
  late: "bg-warning-soft text-warning",
};

/**
 * What each tone's mark says, in hidden words for a screen reader, since the
 * mark itself is hidden (AFK-10668), as `RUNG_STATE_WORDS` says a rung's.
 */
export const STEP_STATE_WORDS: Record<JourneyTone, string> = {
  done: "done",
  info: "under way",
  working: "under way",
  you: "waits on you",
  later: "not yet",
  late: "stalled",
};

/**
 * The state a step's hidden words add, or null where what it shows already
 * says it (AFK-10668, as the UX manager answered it): a done step whose label
 * is past tense ("Filed", "Landed") or whose words say since when; a step
 * waiting on you whose label or words name you; a step under way, whose words
 * always say what is under way; a Verifying step, whose words say how its
 * round went; and a step still to come whose words say it is being read,
 * since its change may already have got there (AFK-4708).
 */
export function stepState(step: Pick<JourneyStep, "tone" | "label" | "words" | "rounds">): string | null {
  const shown = `${step.label} ${step.words ?? ""}`;
  switch (step.tone) {
    case "done":
      return /^(Filed|Started|Waited|Landed|Verified|Closed)\b/.test(step.label) || /^since /.test(step.words ?? "") ? null : STEP_STATE_WORDS.done;
    case "you":
      return /\byou(rs)?\b/i.test(shown) ? null : STEP_STATE_WORDS.you;
    case "info":
    case "working":
      return null;
    case "later":
      return step.rounds || step.words === "Loading…" || step.words === "couldn't be read" ? null : STEP_STATE_WORDS.later;
    case "late":
      return STEP_STATE_WORDS.late;
  }
}

/** A plain step's state, right after its name: "Closed, not yet, changes no code,". */
function StateAfterName({ step }: { step: Pick<JourneyStep, "tone" | "label" | "words" | "rounds"> }) {
  const state = stepState(step);
  return state ? <span className="sr-only">, {state},</span> : null;
}

/**
 * The end of a step's hidden words: on a link or a button its state, after
 * every word it shows, as a control's name begins with what it shows
 * ("Released, not yet,"); on plain text, whose state followed its name, only
 * the comma that makes the line read as a list.
 */
function StateAfter({ step, plain = false }: { step: Pick<JourneyStep, "tone" | "label" | "words" | "rounds">; plain?: boolean }) {
  const state = stepState(step);
  if (plain) return state && !step.words ? null : <span className="sr-only">,</span>;
  return <span className="sr-only">{state ? `, ${state},` : ","}</span>;
}

function Mark({ tone, className = "size-3 shrink-0" }: { tone: JourneyTone; className?: string }) {
  if (tone === "done") return <Check aria-hidden className={className} />;
  if (tone === "later") return <Circle aria-hidden className={className} />;
  if (tone === "you") return <Hand aria-hidden className={className} />;
  if (tone === "working") return <span aria-hidden className="inline-block size-2 shrink-0 animate-pulse rounded-full bg-primary" />;
  return <Clock aria-hidden className={className} />;
}

/** A step's mark, name and words, with its hidden state: after the name where it is plain text, else after the words. */
function Words({ step, plain }: { step: JourneyStep; plain: boolean }) {
  return (
    <>
      <Mark tone={step.tone} />
      <b className={`shrink-0 font-medium ${step.tone === "done" ? "text-foreground/80" : ""}`}>
        {withRef(step.label, step.ref)}
        {plain && <StateAfterName step={step} />}
      </b>
      {step.words && (
        <span className="min-w-0 truncate">
          {withRef(step.words, step.ref)}
          <StateAfter step={step} plain={plain} />
        </span>
      )}
      {!step.words && <StateAfter step={step} plain={plain} />}
    </>
  );
}

/**
 * A step's text with the ref it names led by the icon for what that names
 * (AFK-1838): "Waits for [icon]AFK-7", "11:16 · [icon]AFK-1824". Inline, so
 * the words still truncate.
 */
function withRef(text: string, ref: string | undefined): ReactNode {
  if (!ref) return text;
  const at = text.indexOf(ref);
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <RefWords refId={ref} />
      {text.slice(at + ref.length)}
    </>
  );
}

function DeskStep({ step }: { step: JourneyStep }) {
  const [open, setOpen] = useState(false);
  const now = step.tone !== "done" && step.tone !== "later";
  const shape = `inline-flex max-w-full min-w-0 items-center gap-1 rounded px-1.5 py-0.5 ${TONE[step.tone]}`;
  if (step.things || step.rounds) {
    return (
      // A link inside that opens in the pane beside leaves the page where it is, so the popover closes on it (AFK-10697).
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className={`${shape} ${now ? "ring-1 ring-current/40" : ""} cursor-pointer hover:brightness-110 aria-expanded:bg-muted`}
              title={step.title ?? undefined}
            />
          }
        >
          <Words step={step} plain={false} />
          <ChevronDown aria-hidden className="size-3 shrink-0" />
        </PopoverTrigger>
        {step.things ? (
          <PopoverContent align="end" className="w-[min(26rem,var(--available-width))] gap-0 p-3">
            <ThingsList things={step.things} href={step.href} />
          </PopoverContent>
        ) : (
          <PopoverContent align="start" className="w-[min(20rem,var(--available-width))] gap-0 p-3" onClick={(e) => (e.target as Element).closest("a") && setOpen(false)}>
            <RoundsList rounds={step.rounds!} />
          </PopoverContent>
        )}
      </Popover>
    );
  }
  if (step.href) {
    return (
      <Link href={step.href} title={step.title ?? undefined} className={`${shape} hover:text-foreground hover:underline decoration-dotted underline-offset-2`}>
        <Words step={step} plain={false} />
      </Link>
    );
  }
  return (
    <span className={shape} title={step.title ?? undefined}>
      <Words step={step} plain />
    </span>
  );
}

/** A step of the full path on a phone, whose words wrap, each ref whole with its icon, since a person reads the step whole there (AFK-13313). */
function PhoneStep({ step }: { step: JourneyStep }) {
  const plain = !step.href;
  const ref = refOf(step);
  const inner: ReactNode = (
    <>
      <Mark tone={step.tone} className="size-3.5 shrink-0" />
      <span className="min-w-0">
        <b className={`font-medium ${step.tone === "done" ? "text-foreground" : ""}`}>
          {withRef(step.label, step.ref)}
          {plain && <StateAfterName step={step} />}
        </b>
        {step.words && <> · {withRef(step.words, ref)}</>}
        <StateAfter step={step} plain={plain} />
      </span>
      {step.href && <ChevronRight aria-hidden className="ml-auto size-4 shrink-0" />}
    </>
  );
  const shape = `flex min-h-11 items-center gap-2.5 border-b border-border px-3 py-2 text-sm last:border-b-0 ${TONE[step.tone]}`;
  return step.href ? (
    <Link href={step.href} className={shape} title={step.title ?? undefined}>
      {inner}
    </Link>
  ) : (
    <div className={shape} title={step.title ?? undefined}>
      {inner}
    </div>
  );
}

/** Its Verify's rounds (AFK-1747), oldest first, each a link to that round's session where it had one. */
export function RoundsList({ rounds }: { rounds: JourneyVerifyRound[] }) {
  return (
    <div className="flex flex-col text-xs">
      <p className="pb-1.5 text-2xs font-medium uppercase tracking-wide text-muted-foreground">Verify</p>
      <ul className="flex flex-col">
        {rounds.map((r, i) => {
          const row = (
            <>
              <span className="shrink-0 font-medium">Round {r.round}</span>
              <span className={`min-w-0 truncate ${r.state === "passed" ? "text-success" : r.state === "lapsed" ? "text-muted-foreground" : ""}`}>
                {verifyRoundWords(r)}
              </span>
              <small className="ml-auto shrink-0 text-muted-foreground">{journeyWhen(r.at)}</small>
            </>
          );
          const shape = "grid grid-cols-[4.5rem_minmax(0,1fr)_auto] items-center gap-2 border-t border-border py-1.5";
          return <li key={i}>{r.sessionId ? <RoundLink sessionId={r.sessionId} className={`${shape} hover:underline decoration-dotted underline-offset-2`}>{row}</RoundLink> : <div className={shape}>{row}</div>}</li>;
        })}
      </ul>
    </div>
  );
}

function RoundLink({ sessionId, className, children }: { sessionId: string; className: string; children: ReactNode }) {
  return (
    <Link href={useRoundHref(sessionId)} className={className}>
      {children}
    </Link>
  );
}

/** Each thing released its change touched, with its places past the workshop, and a way to Releases. */
export function ThingsList({ things, href }: { things: JourneyThing[]; href: string | null }) {
  return (
    <div className="flex flex-col gap-2 text-xs">
      <p className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
        Released · the {things.length} things the change touched
      </p>
      {things.map((t) => (
        <div key={`${t.repo}:${t.name}`} className="grid grid-cols-[7rem_1fr] gap-2 border-t border-border pt-2">
          <b className="min-w-0 truncate font-medium">{t.name}</b>
          <ul className="flex min-w-0 flex-col gap-1">
            {t.places
              .filter((p, i) => i > 0 || !p.reached)
              .map((p) => {
                const tone: JourneyTone = p.reached ? "done" : p.next?.you ? "you" : p.next?.underWay ? "info" : "later";
                const words = p.reached ? (p.at ? `since ${journeyWhen(p.at)}` : null) : p.next?.words ? localMoments(p.next.words) : null;
                return (
                  <li key={p.label} className={`flex min-w-0 items-baseline gap-1.5 ${tone === "later" ? "text-muted-foreground" : tone === "done" ? "" : tone === "you" ? "text-warning" : "text-info"}`}>
                    <Mark tone={tone} className="size-3 shrink-0 self-center" />
                    <span className="shrink-0">
                      {p.label}
                      <StateAfterName step={{ tone, label: p.label, words }} />
                    </span>
                    {words && <small className="min-w-0 truncate text-muted-foreground">{words}</small>}
                    {(words || !stepState({ tone, label: p.label, words })) && <span className="sr-only">,</span>}
                  </li>
                );
              })}
          </ul>
        </div>
      ))}
      {href && (
        <div className="border-t border-border pt-2">
          <Link href={href} className="inline-flex items-center gap-0.5 text-primary hover:underline">
            Open in Releases
            <ChevronRight aria-hidden className="size-3" />
          </Link>
        </div>
      )}
    </div>
  );
}
