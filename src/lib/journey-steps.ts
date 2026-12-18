import { format } from "date-fns/format";
import { addDays } from "date-fns/addDays";
import { differenceInCalendarDays } from "date-fns/differenceInCalendarDays";
import { isSameDay } from "date-fns/isSameDay";
import { isSameYear } from "date-fns/isSameYear";
import { type Standing, type TodoReading } from "./domain/activity";
import { verifySentBackWords, verifyWaitWords } from "./domain/chrome-status";
import { needsYou, REST_WORD, type JourneyVerifyRound } from "./domain/sessions";
import { type JourneyLanding, type JourneyThing, type TodoJourney } from "./domain/todo-journey";
import { FILING_PART_LABEL, type Todo, type TodoNeed, type TodoWait } from "./domain/todos";
import { planWaitsWords, positionWords } from "./requests/signal";
import { holdClosedWhen } from "./holds";
import { isClickOp } from "./click-op";
import { outstandingNeeds } from "./needs";
import { waitingOf } from "./standing";
import { restAtLabel } from "./rest";
import { waitKind, waitLabel, waitsOnWords, type WaitOf } from "./wait-kinds";
import { formatDay } from "./scheduled";
import { stoppedTitle, stopperName } from "./stop-words";
import { momentWords } from "./moment-words";
import { landingSession, placeWords } from "./landing-words";
import { roomQueuedWords, type RoomRead } from "./plan-rows";
import { statusWordFor, waitWhom, whomName, whoseOf } from "./waiting-on";
import type { Actor, Whom } from "./domain/jobs";

/* ---------------------------------------------------------------------------
 * A todo's journey as steps (AFK-1663): Filed, what it waited for, its Do,
 * its Verify (Verifying, then Verified, AFK-1747), Landing while its Do
 * sleeps on its landing, Landed, Proving while it sleeps on through its
 * repo's restart (AFK-2292), then how far its change has got. Pure and
 * store-free, so the
 * line reads it in the browser from the todo, its pane's reading and
 * `/api/todos/[id]/journey`, and the release step from its own read
 * (`/journey/released`), which may come seconds later: until it does, a
 * landed todo's last step reads Released, faintly, as Loading… (AFK-4708).
 *
 * Past steps are `done`, muted with a tick. The current one wears its
 * state's colour: `info` (blue) under way, `working` (mauve) while its Do
 * works, `you` (peach) waiting on a person. Steps to come are `later`.
 *
 * The path follows what the todo is (AFK-1626's answer): a closed todo with
 * a landing ends at its release, one with none at Closed; an open one ends
 * at Closed where it is a hold or of kind ops or investigation, since
 * neither changes code, and otherwise at Landed and a release step. A hold
 * never has a Do (Start refuses one), so its path draws none, and its Closed
 * step says what closes it (AFK-1997).
 * ------------------------------------------------------------------------- */

/** `late`: waiting on another team past a stall figure (AFK-14299), amber as a wait on you is, but nobody's here to act on. */
export type JourneyTone = "done" | "info" | "working" | "you" | "later" | "late";

export interface JourneyStep {
  key: "filed" | "waits" | "do" | "verify" | "landing" | "landed" | "proving" | "released" | "closed";
  tone: JourneyTone;
  label: string;
  words: string | null;
  /** The whole reading, where the words leave some out. */
  title: string | null;
  href: string | null;
  /** The release step names more than one thing released: it opens the list. */
  things?: JourneyThing[];
  /** The Verifying or Verified step (AFK-1747): its rounds, which it opens, each linking to its session. */
  rounds?: JourneyVerifyRound[];
  /** The ref its label or words name — the Filed step's filer, the need it waits for — drawn with its icon (AFK-1838). */
  ref?: string;
  /** The ref heading the row's name its words give (AFK-13320), so a phone keeps it whole without reading it back out of the words. */
  rowRef?: string;
}

/** What the steps read of the todo's reading, and whom its person's act waits on as its reader reads it (`who`, AFK-13961): `YOURS` unless given. */
type Reading = Pick<TodoReading, "filedBy" | "needs" | "session" | "placing"> & { who?: JourneyWho };

/**
 * Whom its person's act waits on, as the reader reads it (AFK-13961):
 * `on`, "you", their name, or null where nobody is named or owns the work;
 * `whose`, the words before the act in a wait's label ("your", "Bo Lind's",
 * "an"), where the wait names whose; and `doWord`, its live Do's word while
 * that needs someone, as the session header says it (`statusWordFor`).
 */
export interface JourneyWho {
  on: string | null;
  whose?: string;
  doWord: string;
}

/**
 * The words before a wait's person's act, for a wait whose words name whose
 * (`waitWhom`): an Accept, say, stays every steerer's own, and reads as it did.
 */
export function whoseOfWait(wait: TodoWait | null, who: JourneyWho): string | undefined {
  return waitWhom(wait, {}) !== undefined ? who.whose : undefined;
}

/** Every step as it read before AFK-13961: the reader's own. */
export const YOURS: JourneyWho = { on: "you", doWord: "needs you" };

/**
 * `JourneyWho` from the journey's `whom` (`journeyWhom`): `forYou` where the
 * reader's own Inbox holds its item, and a hold's assigned to nobody else.
 * Where the journey names no whom, it reads as before.
 */
export function journeyWho(
  whom: Actor | Whom | null | undefined,
  reader: { id: string | null; signOut: string | null } | null,
  forYou = false,
): JourneyWho {
  if (whom === undefined) return YOURS;
  const person = whom && !("group" in whom) ? ("person" in whom ? whom.person : whom) : null;
  return { on: whomName(whom, reader, forYou), whose: whoseOf(whom, reader, forYou), doWord: statusWordFor("needs you", person, reader) };
}

/** A moment as a step says it: `11:16`, `07:30 tomorrow`, `Sat 11:16`, `12 Oct`, `12 Oct 2025`. */
export function journeyWhen(iso: string, now: number = Date.now()): string {
  const at = new Date(iso);
  if (isSameDay(at, now)) return format(at, "HH:mm");
  if (isSameDay(at, addDays(now, 1))) return `${format(at, "HH:mm")} tomorrow`;
  if (Math.abs(differenceInCalendarDays(at, now)) < 7) return format(at, "EEE HH:mm");
  return format(at, isSameYear(at, now) ? "d MMM" : "d MMM yyyy");
}

/** How long, as a step says it: `16 min`, `1 h 29 min`, `4 days`. */
export function journeySpan(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  if (min < 24 * 60) {
    const h = Math.floor(min / 60);
    const m = min % 60;
    return m ? `${h} h ${m} min` : `${h} h`;
  }
  const days = Math.floor(min / (24 * 60));
  return `${days} ${days === 1 ? "day" : "days"}`;
}

/**
 * Whether an open todo's path runs through Verified, Landed and Released:
 * not a hold, and not read by afk as landing nothing (AFK-3404). Until it is
 * read (just filed, or a failed read) it draws them, as it always has.
 */
export function changesCode(todo: Pick<Todo, "hold" | "landsCode">): boolean {
  return todo.hold === null && todo.landsCode !== false;
}

/** A landing's own page (AFK-4952). */
export const landingHref = (id: string) => `/landings/${encodeURIComponent(id)}`;
const sessionHref = (id: string) => `/sessions/${encodeURIComponent(id)}`;
const todoHref = (ref: string) => `/todos/${encodeURIComponent(ref)}`;

/** The steps that open in Activity's pane rather than leaving the page (AFK-10697): what ran on the todo. */
const IN_PANE: ReadonlySet<JourneyStep["key"]> = new Set(["waits", "do", "verify", "landing", "landed"]);

/**
 * What `?session=` names for a step's link on Activity (AFK-10697): a
 * session's id where it opens a session, `landing:<id>` where it opens a
 * landing, and null where it stays a link to a page of its own, as Filed and
 * Released do.
 */
export function inPaneSession(key: JourneyStep["key"] | "round", href: string | null): string | null {
  if (!href || (key !== "round" && !IN_PANE.has(key))) return null;
  const session = /^\/sessions\/([^/?#]+)$/.exec(href);
  if (session) return decodeURIComponent(session[1]);
  const landing = /^\/landings\/([^/?#]+)$/.exec(href);
  return landing ? landingSession(decodeURIComponent(landing[1])) : null;
}

export function journeySteps(
  todo: Todo,
  reading: Reading,
  journey: TodoJourney | null,
  /** Each thing released its change touched, or null until that read arrives. */
  released: JourneyThing[] | null = null,
  now: number = Date.now(),
  /** An act on the pane is newer than the journey's reading (AFK-3494): the waits step draws nothing the order gave. */
  held = false,
  /**
   * Its product's next start held for room in a cell (AFK-6585): a queued
   * todo says so in place of a start time (AFK-7962), or null where nothing
   * holds it. Left undefined until the chrome's status answers, when a queued
   * todo says Loading… (AFK-4708).
   */
  room?: RoomRead,
  /** What a queued todo says while `room` is undefined: Loading…, or why the status's first read failed (AFK-8508). */
  roomUnread = "Loading…",
): JourneyStep[] {
  const closed = todo.state === "closed";
  const dos = journey?.dos ?? null;
  const landings = journey?.landings ?? [];
  const steps: JourneyStep[] = [filedStep(todo, reading, now)];
  // Until the journey's read arrives, only the filing is known for sure: a
  // closed todo would otherwise read Closed before its landing shows.
  if (!journey) return steps;

  // What it waited for: a span once its Do is over, when it started while
  // the Do is open, and what holds it now before any Do.
  if (dos) {
    steps.push(
      closed
        ? {
            key: "waits",
            tone: "done",
            label: "Waited",
            words: journeySpan(Date.parse(dos.startedAt) - Date.parse(todo.createdAt)),
            title: `From filing to the first Do, ${momentWords(dos.startedAt)}`,
            href: null,
          }
        : { key: "waits", tone: "done", label: "Started", words: journeyWhen(dos.startedAt, now), title: momentWords(dos.startedAt), href: sessionHref(dos.firstId) },
    );
  } else if (!closed) {
    steps.push(waitsOrTeam([todo, reading, held ? heldJourney(todo, journey) : journey, now, room, roomUnread]));
  }

  // A Do asleep on its landing (AFK-2292): the Landing step says what it
  // waits for, so it has no step of its own. Once the landing has ended, at
  // its push or any other end, the wait is met and the Do step says how.
  const sleepsOnLanding = !closed && !reading.session && todo.waitOn?.kind === "landing" && !todo.waitMetAt ? todo.waitOn : null;

  // A landing that ended, its Do not yet woken: the Do's met wait follows its Verify, where the Landing step stood.
  const landingEnded = !closed && !reading.session && todo.waitOn?.kind === "landing" && todo.waitMetAt !== null;

  // Its Do.
  if (dos && (sleepsOnLanding || landingEnded)) {
    // Said by the Landing step, or after its Verify.
  } else if (dos) steps.push(closed ? doneDo(todo, dos) : doNow(todo, reading, dos, journey.standing ?? null, now));
  else if (!closed && todo.hold === null) steps.push({ key: "do", tone: "later", label: "Do", words: null, title: null, href: null });

  // Its Verify (AFK-1747): Verifying while its rounds run, Verified once one
  // passed, and still to come on an open todo that changes code.
  const landed = landings[0] ?? null;
  const verify = verifyStep(journey.verify ?? [], now);
  if (verify) steps.push(verify);
  else if (!closed && !landed && changesCode(todo)) steps.push({ key: "verify", tone: "later", label: "Verified", words: null, title: null, href: null });
  if (dos && landingEnded) steps.push(doNow(todo, reading, dos, journey.standing ?? null, now));

  // Landing, while it queues or runs: Released follows it, as Landed is its next word.
  if (sleepsOnLanding) {
    steps.push(landingStep(sleepsOnLanding, journey.landing ?? null, now));
    steps.push(releasedLater(journey));
    return steps;
  }

  // Landed, and how far its change has got; or Closed, where it changes no code.
  if (landed) {
    const repos = new Set(landings.map((l) => l.repo)).size;
    steps.push({
      key: "landed",
      tone: "done",
      label: "Landed",
      words: `${journeyWhen(landed.at, now)}${repos > 1 ? ` · ${repos} repos` : ""}${landed.pull ? " · merged on GitHub" : ""}`,
      title: landings.map((l) => `${l.repo} ${l.sha.slice(0, 7)}, ${momentWords(l.at)}${l.pull ? " · merged on GitHub" : ""}`).join("\n"),
      // The landing's own page (AFK-4952), which stays after its Do wakes.
      href: landingHref(landed.id),
    });
    const step = released === null ? releasedReading(journey) : releasedStep(released, journey, now);
    if (step) steps.push(step);
    else if (!closed) steps.push(closedLater(null));
  } else if (closed) {
    steps.push({
      key: "closed",
      tone: "done",
      label: todo.outcome === "wont_do" ? "Closed as won't do" : "Closed",
      words: todo.closedAt ? journeyWhen(todo.closedAt, now) : null,
      title: todo.closedAt ? momentWords(todo.closedAt) : null,
      href: null,
    });
  } else if (changesCode(todo)) {
    steps.push({ key: "landed", tone: "later", label: "Landed", words: null, title: null, href: null });
    steps.push(releasedLater(journey));
  } else {
    const hold = holdClosedWhen(todo);
    steps.push(hold ? { ...closedLater(hold.words), title: hold.title } : closedLater(dos ? null : "changes no code"));
  }
  return steps;
}

/**
 * The Verifying or Verified step (AFK-1747), off its rounds: Verified with
 * the round that passed and how many findings were fixed on the way;
 * otherwise Verifying with the newest round — its Verify reading, waiting for
 * a slot, sent back to the Do, or ended without a verdict. Null with none.
 */
export function verifyStep(rounds: JourneyVerifyRound[], now: number = Date.now()): JourneyStep | null {
  const last = rounds.at(-1);
  if (!last) return null;
  const fixed = rounds.filter((r) => r.state === "sent_back").reduce((n, r) => n + r.findings, 0);
  const href = last.sessionId ? sessionHref(last.sessionId) : null;
  const common = { key: "verify" as const, rounds, href };
  const title = rounds.map((r) => `Round ${r.round}: ${verifyRoundWords(r)}`).join("\n");
  if (last.state === "passed") {
    return { ...common, tone: "done", label: "Verified", words: `round ${last.round}${fixed ? ` · ${fixed} fixed` : ""}`, title };
  }
  const words =
    last.state === "running"
      ? `round ${last.round} · ${journeySpan(now - Date.parse(last.at))}`
      : last.state === "queued"
        ? `waiting for ${verifyWaitWords(last.round)}`
        : last.state === "sent_back"
          ? verifySentBackWords(last.round, last.findings)
          : `round ${last.round} · ended without a verdict`;
  return { ...common, tone: last.state === "running" ? "info" : "later", label: "Verifying", words, title };
}

/** One round as its popover row says it: "Sent back 3 findings", "Passed", "Reading". */
export function verifyRoundWords(r: JourneyVerifyRound): string {
  switch (r.state) {
    case "passed":
      return "Passed";
    case "sent_back":
      return `Sent back ${r.findings} ${r.findings === 1 ? "finding" : "findings"}`;
    case "running":
      return "Reading";
    case "queued":
      return "Waiting for a slot";
    case "lapsed":
      return "Ended without a verdict";
  }
}

/**
 * The Landing step (AFK-2292), while its Do sleeps on a landing that has not
 * pushed: its place in its repo's queue, or the step it is on and for how
 * long. It opens the landing's own page (AFK-4952).
 */
export function landingStep(wait: WaitOf<"landing">, landing: JourneyLanding | null, now: number = Date.now()): JourneyStep {
  const repo = landing?.repo ?? wait.repo;
  const words =
    landing?.state === "queued"
      ? placeWords(landing.ahead, repo)
      : landing?.state === "running"
        ? `${landing.step ?? "running"} · ${journeySpan(now - Date.parse(landing.since))}`
        : landing?.state === "in_review"
          ? `pull request #${landing.pull} open`
          : `on ${repo}`;
  return { key: "landing", tone: "info", label: "Landing", words, title: `The landing of ${wait.branch} on ${repo}`, href: landingHref(landing?.id ?? wait.landingId) };
}

const releasedLater = (journey: TodoJourney): JourneyStep => ({ key: "released", tone: "later", label: "Released", words: null, title: null, href: journey.releasesHref });

/** A landed todo's release step while `/journey/released` is still on its way (AFK-4708): being read, never not reached. */
const releasedReading = (journey: TodoJourney): JourneyStep => ({ ...releasedLater(journey), words: "Loading…" });
const closedLater = (words: string | null): JourneyStep => ({ key: "closed", tone: "later", label: "Closed", words, title: null, href: null });

/**
 * Who filed a todo, as its Filed step and its page's byline (AFK-3451) name
 * them: a person by name, a session by its ref (or its title where it has
 * none), a part of afk by its label, or nobody where the reader can't see it.
 * `ref` is set only for a session, whose ref is drawn with its icon.
 */
export function filerOf(todo: Todo, filedBy: TodoReading["filedBy"]): { by: string | null; ref: string | null; href: string | null } {
  // A Do or a Chat mints no ref of its own, so it is named by its todo's (AFK-1836).
  const ref = filedBy && !filedBy.hidden ? (filedBy.ref ?? filedBy.todoRef ?? null) : null;
  const by =
    todo.creator === "human"
      ? (todo.filer?.name ?? null)
      : filedBy && !filedBy.hidden
        ? (ref ?? filedBy.title)
        : todo.filerPart
          ? FILING_PART_LABEL[todo.filerPart]
          : null;
  return { by, ref: todo.creator !== "human" ? ref : null, href: filedBy && !filedBy.hidden ? filedBy.href : null };
}

function filedStep(todo: Todo, { filedBy }: Reading, now: number): JourneyStep {
  const { by, ref } = filerOf(todo, filedBy);
  // The title names a session's ref whoever filed through it.
  const sessionRef = filedBy && !filedBy.hidden ? (filedBy.ref ?? filedBy.todoRef ?? null) : null;
  return {
    key: "filed",
    tone: "done",
    label: "Filed",
    words: [journeyWhen(todo.createdAt, now), by].filter(Boolean).join(" · "),
    title: `Filed ${momentWords(todo.createdAt)}${filedBy && !filedBy.hidden ? ` by ${sessionRef ? `${sessionRef} · ` : ""}${filedBy.title}` : by ? ` by ${by}` : ""}`,
    href: filedBy && !filedBy.hidden ? filedBy.href : null,
    ...(ref ? { ref } : {}),
  };
}

/**
 * The journey as a line held after an act may draw it (AFK-3494): no start,
 * and a standing only where the todo itself decides it (stopped, iced,
 * scheduled, a hold, a wait) or it is on Activity, as the pane's own read of
 * the todo says; where the order decides it, `updating`.
 */
function heldJourney(todo: Todo, journey: TodoJourney): TodoJourney & { updating?: true } {
  const own = waitingOf(todo, 0);
  const standing = journey.standing ?? null;
  const kept =
    own === "held" ? (standing?.kind === "held" ? standing : null)
    : own ? ({ kind: "waiting", on: own } as const)
    : standing?.kind === "activity" && todo.onActivityAt !== null ? standing
    : null;
  return kept ? { ...journey, projectedStart: null, standing: kept } : { ...journey, projectedStart: null, standing: null, updating: true };
}

/**
 * `waitsNow`, but where the todo waits on its needs, or its parked Do waits
 * on a person, and an open request among them stands with another team,
 * where that request stands (AFK-14299).
 */
function waitsOrTeam(args: Parameters<typeof waitsNow>): JourneyStep {
  const [todo, reading, journey, now] = args;
  const standing = journey?.updating ? null : (journey?.standing ?? null);
  const onTeam = (standing?.kind === "waiting" && standing.on === "needs") || (standing?.kind === "activity" && standing.yours);
  return (onTeam ? requestStep(todo, reading.needs.needs, now) : null) ?? waitsNow(...args);
}

/** What holds an open todo nobody has started: its standing (AFK-2011), in the journey's words. */
function waitsNow(todo: Todo, { needs, placing, who = YOURS }: Reading, journey: (TodoJourney & { updating?: true }) | null, now: number, room: RoomRead, roomUnread: string): JourneyStep {
  const step = (tone: JourneyTone, label: string, words: string | null, href: string | null = null, title: string | null = null): JourneyStep => ({
    key: "waits",
    tone,
    label,
    words,
    title,
    href,
  });
  const updating = () => step("info", "Plan", "updating…", journey?.roadmapHref ?? null, "Reading where it stands in the Plan now");
  // Held after an act, until a reading after it comes (AFK-3494).
  if (journey?.updating) return updating();
  const standing = journey?.standing ?? null;
  switch (standing?.kind) {
    case "held":
      return heldStep(todo, standing, now, who);
    case "activity":
      return activityStep(standing, who);
    case "waiting":
      switch (standing.on) {
        case "stopped":
          // Said as Plan says it (AFK-1454), with the whole sentence in its title (AFK-5674).
          return step("you", "Stopped", stopperName(todo.stoppedBy?.name) ? `by ${stopperName(todo.stoppedBy?.name)}` : null, null, stoppedTitle(todo.stoppedBy?.name));
        case "iced":
          return step("you", "Iced", todo.icedAt ? journeyWhen(todo.icedAt, now) : null, null, "Not work now, until someone thaws it");
        // The reading can be older than the pane's own read of the todo (AFK-8006): Start lifts a wait, and
        // the todo's answer can come back before the journey's. A day or a wait the todo no longer carries is updating.
        case "scheduled":
          return todo.surfacesOn ? step("info", "Surfaces", formatDay(todo.surfacesOn)) : updating();
        case "awaiting":
          return todo.awaits ? step("info", "Waits on", waitsOnWords(todo.awaits)) : updating();
        case "needs": {
          const unmet = outstandingNeeds(todo, needs.needs);
          // The pane's needs read can be ahead of the journey's too: none unmet is updating, not work you can't see.
          if (unmet.length === 0) return updating();
          const seen = unmet.filter((n) => !n.hidden);
          const first = seen[0];
          const more = unmet.length - 1;
          return {
            ...step(
              "info",
              first ? `Waits for ${first.ref}` : "Waits for work you can't see",
              `to close${more > 0 ? `, and ${more} more` : ""}`,
              first ? todoHref(first.ref) : null,
              seen.map((n) => `${n.ref} ${n.title}`).join("\n") || null,
            ),
            ...(first ? { ref: first.ref } : {}),
          };
        }
      }
      break;
    case "checking":
      // A todo a milestone holds still says whose it is while its check is pending (AFK-2903, AFK-3591).
      if (placing.milestone)
        return {
          ...step("info", `With milestone ${placing.milestone}`, "waits for the readiness check", journey?.roadmapHref ?? null, "The sweep starts it only once the readiness check has run"),
          ref: placing.milestone,
        };
      return step("info", "Plan", "waits for the readiness check", journey?.roadmapHref ?? null, "The sweep starts it only once the readiness check has run");
    case "queued": {
      const start = journey?.projectedStart ?? null;
      // While its product's next start waits for room, the schedule's start counts no room queue: say what Plan's row says (AFK-7962).
      // Until the chrome's status answers, nobody knows whether room holds it (AFK-4708).
      const queued = room === undefined ? roomUnread : room ? roomQueuedWords(todo.ref, room) : null;
      // Held by a milestone (AFK-3591): it starts with that milestone, where it is placed in the Plan.
      if (placing.milestone)
        return {
          ...step(
            "info",
            `With milestone ${placing.milestone}`,
            queued ?? (start ? `starts ${journeyWhen(start, now)}` : "in your order"),
            journey?.roadmapHref ?? null,
            queued ?? `${placing.milestone} needs it, so it starts with that milestone in the Plan`,
          ),
          ref: placing.milestone,
        };
      const plan = step(
        "info",
        "Plan",
        queued ?? (start ? `starts ${journeyWhen(start, now)}` : (placing.row?.name ?? "in upkeep")),
        journey?.roadmapHref ?? null,
        queued ?? (placing.row ? `In ${placing.row.name}` : "In upkeep's order"),
      );
      // Only where its words are the row's name does the step carry the row's ref.
      return !queued && !start ? withRowRef(plan, placing.row) : plan;
    }
  }
  // Its own item iced on Plan leaves it out of the order (AFK-13320): that is no want of a place.
  if (placing.row?.state === "iced")
    return withRowRef(step("you", "Iced", placing.row.name, journey?.roadmapHref ?? null, "The row is iced in the Plan, so nothing starts it until someone thaws the row"), placing.row);
  return withRowRef(step("you", "Not placed yet", placing.row ? placing.row.name : null, journey?.roadmapHref ?? null, "Nothing starts it until it is placed in the Plan"), placing.row);
}

/** A Waits step with no link: a hold's or On Activity's, whose title is given where it has one. */
function waitsStep(tone: JourneyTone, label: string, words: string | null, title: string | null = null): JourneyStep {
  return { key: "waits", tone, label, words, title, href: null };
}

/** A hold's Waits step: sent back, a click op approved, or whom it waits on, as its Inbox item is addressed (AFK-13961). */
function heldStep(todo: Todo, standing: Extract<Standing, { kind: "held" }>, now: number, who: JourneyWho): JourneyStep {
  // Sent back, it waits on the ops manager to rewrite its steps (AFK-864), as the pane's line beneath says.
  if (standing.sentBack) return waitsStep("info", "Sent back", "to the ops manager", `It comes back to your Inbox once the ops manager rewrites the ${isClickOp(todo) ? "click op" : "steps"}`);
  // A click op waits on an Approve, and once approved says so (AFK-10219, the design's desk-todo-page).
  const approved = isClickOp(todo) ? todo.clickOp.approved : null;
  if (approved) return waitsStep("info", "Approved", journeyWhen(approved.at, now), `Approved by ${approved.by.name}`);
  const act = HOLD_ACT[isClickOp(todo) ? "click_op" : standing.hold];
  // You where it is yours, otherwise them by name.
  return who.on === "you" ? waitsStep("you", "Waits on you", act.yours) : waitsStep("info", `Waits on ${who.on ?? "a person"}`, act.theirs);
}

/**
 * Where the first open request among a todo's unmet needs stands, as Plan's
 * row says it (AFK-14299): "Waits on Payments platform · raised 12 days
 * ago", or "Waits on Jo Bell to raise it · 6 days", late past a stall
 * figure and naming how many more needs it has. Null where it waits on no
 * request the reader can see.
 */
function requestStep(todo: Todo, needs: TodoNeed[], now: number): JourneyStep | null {
  const unmet = outstandingNeeds(todo, needs);
  const first = unmet.find((n) => !n.hidden && n.request && n.state === "open");
  const said = first?.request ? planWaitsWords(first.request, new Date(now)) : null;
  if (!first || !said) return null;
  const [on, since] = said.split(" · ");
  const more = unmet.length - 1;
  return {
    key: "waits",
    tone: first.request!.stalled ? "late" : "info",
    label: on.charAt(0).toUpperCase() + on.slice(1),
    words: `${since}${more > 0 ? `, and ${more} more` : ""}`,
    title: `${first.ref} ${first.title}: ${positionWords(first.request!, new Date(now))}`,
    href: todoHref(first.ref),
    ref: first.ref,
  };
}

/** What a hold's step says it waits on, to whom it is for and to anyone else (AFK-13961). */
const HOLD_ACT: Record<"ask" | "trust" | "issue" | "request" | "click_op", { yours: string; theirs: string }> = {
  ask: { yours: "the steps are yours", theirs: "the steps are theirs" },
  click_op: { yours: "approve it", theirs: "their approval" },
  trust: { yours: "a change to trust", theirs: "a change to trust" },
  issue: { yours: "a change to trust", theirs: "a change to trust" },
  request: { yours: "raising it with the team", theirs: "raising it with the team" },
};

/** On Activity: waiting for a slot, or in Needs you on whom it waits on (AFK-13961). */
function activityStep(standing: Extract<Standing, { kind: "activity" }>, who: JourneyWho): JourneyStep {
  if (!standing.yours) return waitsStep("info", "On Activity", "waiting for a slot");
  return who.on === "you" ? waitsStep("you", "On Activity", "waiting on you") : waitsStep("info", "On Activity", `waiting on ${who.on ?? "a person"}`);
}

/** A step whose words are its row's name, with the ref heading that name. */
function withRowRef(step: JourneyStep, row: Reading["placing"]["row"]): JourneyStep {
  return row?.ref ? { ...step, rowRef: row.ref } : step;
}

function doneDo(todo: Todo, dos: NonNullable<TodoJourney["dos"]>): JourneyStep {
  const end = todo.closedAt ?? dos.lastAt ?? dos.startedAt;
  return {
    key: "do",
    tone: "done",
    label: "Do",
    words: journeySpan(Date.parse(end) - Date.parse(dos.startedAt)),
    title: `From the first start to the close, ${dos.count === 1 ? "1 session" : `${dos.count} sessions`}`,
    href: sessionHref(dos.lastId),
  };
}

/** Its Do while the todo is open: working, needing you, or resting on what it names, as its standing says (AFK-2011). */
function doNow(todo: Todo, { session, who = YOURS }: Reading, dos: NonNullable<TodoJourney["dos"]>, standing: TodoJourney["standing"], now: number): JourneyStep {
  const step = (tone: JourneyTone, words: string, title: string | null = todo.restWhy): JourneyStep => ({
    key: "do",
    tone,
    label: "Do",
    words,
    title,
    href: sessionHref(session?.id ?? dos.lastId),
  });
  if (session) {
    // Its word as the session header says it (AFK-13961): needs you to whom it waits on, and that person's name to anyone else.
    if (needsYou(session.status, session.rest, session.asks)) return step(toneOf(who.doWord === "needs you"), who.doWord, session.rest?.line ?? null);
    if (session.status === "idle" && session.rest) return step("info", REST_WORD[session.rest.state], session.rest.line ?? null);
    return step("working", "working", null);
  }
  // Its change is in its Verify's hands (AFK-1747): its Do has done its part
  // for now, and the Verifying step after it says the rest.
  if (todo.waitOn?.kind === "verify") {
    return { ...step("done", journeySpan(Date.parse(dos.lastAt ?? new Date(now).toISOString()) - Date.parse(dos.startedAt))), title: "Pushed, and waiting for the Verify" };
  }
  const onBoard = standing?.kind === "activity" ? standing : null;
  const yours = yoursNow(todo, onBoard, who);
  // Its wait over or its answers saved: queued in the column it resumes into until a slot frees (AFK-2292, AFK-2011, AFK-4932).
  if (onBoard?.resumes || (!onBoard && todo.waitOn && todo.waitMetAt)) {
    return step("info", todo.waitOn ? `${waitKind(todo.waitOn).lead(todo.waitOn)} · waiting for a slot` : "waiting for a slot");
  }
  // Met, but an open need written since its Start holds it (AFK-1921): its needs say the rest.
  if (todo.waitOn && todo.waitMetAt) return step(yours ? "you" : "info", `${waitKind(todo.waitOn).lead(todo.waitOn)} · held by open needs`);
  if (todo.waitOn) return step(yours ? "you" : "info", `waiting on ${waitLabel(todo.waitOn, whoseOfWait(todo.waitOn, who))}`);
  if (todo.restAt) return step("info", `resumes ${restAtLabel(todo.restAt, now)}`);
  if (todo.restWhy) return step("you", todo.restWhy);
  return step("you", "parked", "Nothing runs on it, and it waits for nothing it named");
}

/** Its warning tone where the words say you, and its under-way tone otherwise. */
function toneOf(you: boolean): JourneyTone {
  return you ? "you" : "info";
}

/** Whether a parked Do's step wears the warning tone: waiting on a person, and only where its words say you (AFK-13961). */
function yoursNow(todo: Todo, onBoard: Extract<Standing, { kind: "activity" }> | null, who: JourneyWho): boolean {
  if (who.on !== "you") return false;
  return onBoard ? onBoard.yours : todo.waitOn?.kind === "card" || todo.waitOn?.kind === "sitting";
}

/**
 * How far its change has got, read off the first thing released still on
 * its way (or the first, where all have arrived): the place it heads for and
 * what that waits on, or the last place it reached. Null where its landing
 * touched nothing Releases shows.
 */
function releasedStep(things: JourneyThing[], journey: TodoJourney, now: number): JourneyStep | null {
  if (things.length === 0) return null;
  const pending = (t: JourneyThing) => t.places.find((p) => !p.reached) ?? null;
  const lead = things.find((t) => pending(t)) ?? things[0];
  const others = things.filter((t) => t !== lead);
  const too = others.length === 1 ? ` · ${others[0].name} too` : others.length > 1 ? ` · ${others.length} more too` : "";
  const next = pending(lead);
  const common = { key: "released" as const, href: journey.releasesHref, things: things.length > 1 ? things : undefined };
  if (!next) {
    const last = lead.places.at(-1)!;
    return {
      ...common,
      tone: "done",
      label: last.label,
      words: `${last.at ? `since ${journeyWhen(last.at, now)}` : "there"}${too}`,
      title: `${lead.name} is at ${last.label}`,
    };
  }
  const n = next.next;
  return {
    ...common,
    tone: n?.you ? "you" : "info",
    label: next.label,
    words: `${n?.words ?? "to come"}${too}`,
    title: `${lead.name}: heading for ${next.label}${n ? `, ${n.words}` : ""}`,
  };
}
