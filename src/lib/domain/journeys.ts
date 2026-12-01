/* ---------- journeys (AFK-1850, epic AFK-1847) ---------- */

import type { EpicColour } from "../epic-colour";
import type { AmendedDocument } from "./amendments";
import type { RoleJob, RoleScope } from "./jobs";
import type { SessionRest, SessionStatus, StoredTodoMode } from "./sessions";
import type { EpicProgress, TodoEpic, TodoFiledBySession, TodoHold, TodoKind, TodoOutcome, TodoPlace } from "./todos";

/**
 * Where a journey stands: being built while its test is switched off,
 * complete once it is switched on and passes on main, retired once a person
 * has retired it on its page. No session or tool writes it.
 */
export const JOURNEY_STATES = ["being_built", "complete", "retired"] as const;
export type JourneyState = (typeof JOURNEY_STATES)[number];

/** A journey's state as its badge reads it. */
export const JOURNEY_STATE_LABEL: Record<JourneyState, string> = {
  being_built: "Being built",
  complete: "Complete",
  retired: "Retired",
};

/** What follows the badge, saying what the state means for the journey's test. */
export const JOURNEY_STATE_NOTE: Record<JourneyState, string> = {
  being_built: "the test is off until it passes",
  complete: "the test gates landing",
  retired: "it no longer gates anything",
};

/** The longest role name: a short name such as Manager, Guest or On-call engineer. */
export const JOURNEY_ROLE_MAX = 30;
/** The most roles one journey names. */
export const JOURNEY_ROLES_MAX = 8;
/** Its why is one line. */
export const JOURNEY_WHY_MAX = 300;

/** "with Manager and Server": the roles after the one a journey starts with, as Journeys and a roadmap slide write them; moved from `JourneysView.tsx` (AFK-12525). Null where it has one role. */
export function rolesWith(roles: readonly string[]): string | null {
  const rest = roles.slice(1);
  if (rest.length === 0) return null;
  return `with ${rest.length === 1 ? rest[0] : `${rest.slice(0, -1).join(", ")} and ${rest[rest.length - 1]}`}`;
}

/** A journey's title as the store keeps it: trimmed, and never empty. Moved from `store/journeys.ts` (AFK-12525), so a roadmap slide's journeys are checked as the store checks them. */
export function journeyTitle(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("a journey needs a title");
  return trimmed;
}

/** A journey's why as the store keeps it: one line, at most `JOURNEY_WHY_MAX` characters. */
export function journeyWhy(raw: string): string {
  const line = raw.trim().replace(/\s+/g, " ");
  if (!line) throw new Error("a journey needs one line on why it matters");
  if (line.length > JOURNEY_WHY_MAX) throw new Error(`a journey's why is one line, at most ${JOURNEY_WHY_MAX} characters — got ${line.length}`);
  return line;
}

/**
 * Its roles, by short name, in the order given: trimmed, and a name given
 * twice in any case kept once. At least one, since every journey is done by
 * somebody (the plan's decision 22).
 */
export function journeyRoles(raw: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of raw) {
    const name = r.trim().replace(/\s+/g, " ");
    if (!name) continue;
    if (name.length > JOURNEY_ROLE_MAX) {
      throw new Error(`a role is a short name such as Manager or Guest, at most ${JOURNEY_ROLE_MAX} characters — "${name}" is ${name.length}`);
    }
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
  }
  if (out.length === 0) throw new Error("a journey names at least one role, such as Manager or Guest");
  if (out.length > JOURNEY_ROLES_MAX) throw new Error(`a journey names at most ${JOURNEY_ROLES_MAX} roles`);
  return out;
}

/**
 * Something a person does end to end (AFK-1850): a thing of its own, with a
 * ref from the counter todos share, which many todos change. Its test, how it
 * runs and what it runs on are in the product's `.afk/journeys.yaml`
 * (`journeys-spec.ts`), never here. Its acceptances are a person's alone
 * (AFK-1862), and nothing here carries one.
 */
export interface Journey {
  id: string;
  ref: string;
  productId: string;
  title: string;
  /** The roles it names, by short name, the one it starts with first. */
  roles: string[];
  /** One line on why it matters. */
  why: string;
  state: JourneyState;
  creatorSessionId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** The line a journey's recording fix todo names it by in its body (AFK-1861), which finds that todo again: `Journey:` criteria carry the ref too. */
export function recordingFixLine(ref: string): string {
  return `- **Journey recording:** ${ref}`;
}

/**
 * Where a journey stands on the Journeys pages (AFK-1856): its state, and for
 * a complete one what its acceptances say. `accepted` once a person has
 * accepted it and no todo naming it has landed since; `changed` once one has;
 * `complete` while nobody has accepted it yet; `waiting` while its newest
 * recording waits on a person's Accept or Redirect in the Inbox (AFK-1862),
 * dated by that recording. Failed on stg comes with AFK-1867.
 */
export type JourneyStanding =
  | { kind: "being_built" }
  | { kind: "complete" }
  | { kind: "waiting"; at: string }
  | { kind: "accepted"; at: string }
  | { kind: "changed"; since: string | null }
  | { kind: "retired"; at: string };

/** What a journey runs on and where its test is, as main's `.afk/journeys.yaml` declares it. */
export interface JourneyDeclared {
  repo: string;
  test: { file: string; name: string };
  /** Each surface by what a person calls it, with its kind. */
  surfaces: { kind: string; name: string }[];
}

/** A todo that changed a journey, or is changing it now. */
export interface JourneyChange {
  ref: string;
  title: string;
  /** Closed done, and when; null while it is open. */
  closedAt: string | null;
  /** Open and on Activity: being built, verified or landed now. */
  inFlight: boolean;
}

/** A journey's test at one landing (AFK-1852's `journey_runs`), as its page lists it. */
export interface JourneyRunLine {
  /** The todo the landing was for, where it named one. */
  todoRef: string | null;
  result: "passed" | "failed" | "flaky" | "skipped" | "absent" | "unread";
  /** The commit the landing's checks ran on. */
  sha: string;
  check: string;
  at: string;
  /** Whether the landing landed: a result is on main only where it did. */
  landed: boolean;
}

/** A replay's step, timed (AFK-4637): from its start to the next's, the last to the run's end, and whether the journey's `waiting:` names it. */
export interface ReplayStep {
  title: string;
  ms: number;
  waiting: boolean;
}

/** A journey's replay against a build being delivered (AFK-1867), as its page lists it among its runs. */
export interface JourneyReplayLine {
  /** Where it ran: "stg", "a copy pinned to 3f2a1c9". */
  place: string;
  /** The version it ran against. */
  sha: string;
  state: "running" | "passed" | "failed";
  /** The named step a failed replay failed in, numbered ("7. The till charges it"). */
  failedStep: string | null;
  error: string | null;
  /** A failed round's attempt the infrastructure lost, not the journey (AFK-5510): it runs again. */
  lost?: boolean;
  at: string;
  /** A passed replay's steps, timed, as its page lists them under it, slowest first where one is over the target (AFK-4637); null where it kept none. */
  steps: ReplayStepLine[] | null;
}

/** One timed step of a replay as a page shows it (AFK-4637): its numbered title and its time beside the target, in words. */
export interface ReplayStepLine {
  /** "6. The exploration files a todo". */
  step: string;
  /** "3.4 s, over the 2 s target", "0.8 s of 2 s", "12 s, waits on work". */
  time: string;
  over: boolean;
}

/** Where a journey's newest replay failed (AFK-1867): its place, and the number of the step, where it got that far. */
export interface JourneyReplayFailed {
  place: string;
  step: number | null;
}

/** A person's acceptance of a journey, against the version and recording it was made on. */
export interface JourneyAcceptance {
  version: string;
  recording: string | null;
  at: string;
  /** Who accepted it, by name; null where the person has since gone. */
  by: string | null;
}

/** One row of the Journeys page (AFK-1856). */
export interface JourneyRow {
  ref: string;
  title: string;
  roles: string[];
  standing: JourneyStanding;
  /** Open todos naming it on Activity now. */
  inFlight: number;
  /** Its newest result on main passed only on a retry (AFK-1852): a flaky test, whose fix todo AFK-3086 keeps. */
  retried: boolean;
  /** That fix todo's ref, while it is open (AFK-3504); null otherwise. */
  fix: string | null;
  /** The newest todo naming it: one in flight first, else the last to land. */
  lastChange: JourneyChange | null;
  /** What it runs on, by name; null until main's declaration has been read, empty where it declares none. */
  runsOn: string[] | null;
  /** Where its newest replay failed, where it did (AFK-1867); null otherwise. */
  replayFailed: JourneyReplayFailed | null;
}

/** GET /api/products/[id]/journeys: a product's journeys, by row. */
export interface JourneysPayload {
  productName: string;
  productSlug: string;
  journeys: JourneyRow[];
}

/** GET /api/products/[id]/journeys/[ref]: one journey's page. */
export interface JourneyPagePayload {
  /** How many of a journey's recordings keep their clips, beside every accepted one (`recordingsKept`, AFK-8998). */
  recordingsKept: number;
  productName: string;
  productSlug: string;
  ref: string;
  title: string;
  roles: string[];
  why: string;
  standing: JourneyStanding;
  /** Main's declaration of its test, null where main declares none, "reading" while it is being read. */
  declared: JourneyDeclared | null | "reading";
  /** Every todo naming it: those in flight, then those landed, newest first. */
  changes: JourneyChange[];
  acceptances: JourneyAcceptance[];
  /** Its newest runs at landing, newest first (AFK-1852). */
  runs: JourneyRunLine[];
  /** Its newest replays against a build being delivered, newest first (AFK-1867). */
  replays: JourneyReplayLine[];
  /** Where its newest replay failed, where it did (AFK-1867); null otherwise. */
  replayFailed: JourneyReplayFailed | null;
  /** Its newest result on main passed only on a retry. */
  retried: boolean;
  /** That flaky test's open fix todo (AFK-3504); null where none is open, or it didn't flake. */
  fix: string | null;
  /** Its test's named steps, read from the report of its newest run on main (AFK-3504); null until its test runs. */
  steps: string[] | null;
  /** Its newest recording with a clip to play (AFK-1861), null where it has none. */
  recording: JourneyRecordingLine | null;
  /** Its newest recording where that is not the one played: waiting, running, or failed. */
  pending: JourneyRecordingLine | null;
  /** The recording played, set against the one last accepted (AFK-1862); null where there is none to play. */
  review: JourneyReview | null;
  /** People's redirects of it, newest first (AFK-1862). */
  redirects: JourneyRedirectLine[];
  /** The todo whose recording this is, before it lands (AFK-5505), where the page was opened on one: its answer counts for that todo alone. */
  todo?: { ref: string; title: string } | null;
}

/**
 * A todo's taken still, as its Inbox pane shows it (AFK-1866): the todo and
 * its `Still:` line, the screenshot, the commit it was taken at, and how a
 * person answered it.
 */
export interface StillPanePayload {
  id: string;
  productName: string;
  todoRef: string;
  todoTitle: string;
  line: string | null;
  /** The landed commit it was taken at. */
  sha: string | null;
  takenAt: string | null;
  /** Where the screenshot is served, or null where it isn't taken. */
  image: string | null;
  /** How a person answered it; null while it waits on one. */
  answered: { how: "accepted" | "redirected"; at: string; by: string | null; words: string | null; sentTo: JourneyRedirectTo | null; session: { id: string; href: string | null } | null } | null;
  /** Where a Redirect of it goes. */
  redirectTo: JourneyRedirectTo;
}

/**
 * A Do's ask to let a failed recording or still through its todo's Accepts,
 * as its Inbox pane reads it (AFK-5870): what failed, where and how, the
 * Do's words, and a person's answer once given.
 */
export interface LetThroughPanePayload {
  id: string;
  kind: "journey" | "still";
  productName: string;
  todo: { ref: string; title: string };
  /** The journey, for a recording; null for a still. */
  journey: { ref: string; title: string; href: string } | null;
  /** A still's `Still:` line, where its criteria have one. */
  line: string | null;
  /** Whether a chain of the product gates production on `journeys-accepted`, which a let-through never meets. */
  gatesAccepted: boolean;
  /** The head the line failed at. */
  sha: string;
  /** Its numbered step where the failure names one. */
  failedStep: string | null;
  /** What it came to, in a line, as `land` and the Do's revival word it. */
  cause: string;
  /** The stored error whole, redacted as recorded. */
  error: string | null;
  endedAt: string | null;
  askedWords: string;
  askedAt: string;
  /** A person's answer; null while it waits on one. */
  answered: { how: "let_through" | "sent_back"; at: string; by: string | null; words: string } | null;
  /** When a newer recording or still ended the ask unanswered; null while it stands. */
  recordedAgainAt: string | null;
  /** Whether a person may still answer it: unanswered, its line still the newest and its todo open. */
  open: boolean;
}

/**
 * Where a Redirect's words go (AFK-1862): the product manager where it is on,
 * else an exploration started for them; or, for a todo's recording or still
 * before it lands, the Do on that todo (AFK-5505).
 */
export type JourneyRedirectTo = "product_manager" | "exploration" | "do";

/** What a step of a recording is against the recording last accepted (AFK-1862): null where it is as it was. */
export type JourneyStepMark = "changed" | "added" | null;

/** A journey's played recording as the Inbox puts it to a person (AFK-1862). */
export interface JourneyReview {
  /** The recording reviewed: the one `recording` plays. */
  recording: string;
  /** Each of its steps against the recording last accepted; all null where nothing was accepted yet. */
  marks: JourneyStepMark[];
  /** When it was last accepted, and by whom; null where nobody has yet. */
  accepted: { at: string; by: string | null } | null;
  /** The todos that landed naming it since it was last accepted, newest first. */
  since: JourneyChange[];
  /** How this recording was answered; null while it waits on a person. */
  answered: { how: "accepted" | "redirected"; at: string; by: string | null } | null;
  /** Where a Redirect of it goes. */
  redirectTo: JourneyRedirectTo;
}

/** A person's Redirect of a journey at a step, as its page lists it (AFK-1862). */
export interface JourneyRedirectLine {
  step: number;
  stepTitle: string;
  words: string;
  /** The commit of the recording they watched. */
  sha: string | null;
  sentTo: JourneyRedirectTo;
  /** The exploration it started, with where it opens. */
  session: { id: string; href: string | null } | null;
  at: string;
  by: string | null;
}

/** A recording of a journey, as its page shows it (AFK-1861). */
export interface JourneyRecordingLine {
  id: string;
  state: "waiting" | "recording" | "recorded" | "failed";
  /** What changed the journey since it was last recorded. */
  reasons: string[];
  /** The commit it ran at, once it started. */
  sha: string | null;
  /** When it ended, or else when the journey last changed. */
  at: string;
  durationMs: number | null;
  /** A chapter per named step of its test: where each starts in the clip. */
  steps: { title: string; offsetMs: number }[];
  /** The step a failed recording failed in, numbered. */
  failedStep: string | null;
  error: string | null;
  /** Where its clip is served, where it has one. */
  clip: string | null;
  /** Where its terminal's asciicast is served, where it has one (AFK-1865). */
  terminal: string | null;
  /** Where its HTTP exchanges are served as HAR, where it has them (AFK-1865). */
  http: string | null;
}

/** A journey, as its ref's hover card shows it: the Route mark, its title, where it stands and its roles. */
export interface JourneyPreview {
  names: "journey";
  ref: string;
  title: string;
  state: JourneyState;
  roles: string[];
  productId: string;
  productName: string;
}

/**
 * What a ref names, as the icon on it needs it (AFK-1835): a todo's kind and
 * hold, an epic's colour, or a session that is an exploration, a pass or a
 * manager. Each carries what the sight cut judges it by: a todo's or an
 * epic's product, a session's scope. `RefIcon` draws it; `/api/refs` reads it.
 */
export type RefKind =
  | {
      names: "todo";
      kind: TodoKind | null;
      hold: TodoHold | null;
      productId: string;
      /** A milestone (AFK-2676) wears the Roadmap's Flag rather than its kind (AFK-3404). Absent from a release before. */
      milestone?: boolean;
      /** A linked todo whose issue went by the confidential route (AFK-2655): it wears a Shield rather than a Ticket. */
      restricted?: boolean;
      /** An ask carrying a click op (AFK-10219) wears lucide's MousePointerClick rather than the ask's ListChecks. Absent from a release before. */
      clickOp?: boolean;
      /** A trust todo's: the document its amendment edits (AFK-11181), which its icon names. Absent from a release before, and where nothing says. */
      amends?: AmendedDocument;
      /** An ops manager's trust todo on an unmanaged product, whose document is its Working agreement (AFK-11181). */
      agreement?: true;
    }
  | { names: "epic"; colour: EpicColour; productId: string }
  | { names: "journey"; productId: string }
  | { names: "exploration"; scope: RoleScope }
  | { names: "pass"; pass: "architecture" | "ux"; scope: RoleScope }
  | { names: "role"; role: RoleJob; scope: RoleScope };

/** The most refs one `/api/refs` request takes; a larger batch is split (AFK-1835). */
export const REF_KINDS_MAX = 100;

/**
 * An epic, as its ref's hover card shows it (AFK-205): its pill, its heading,
 * its home, and what it has come to — the progress line, counted fresh.
 */
export interface EpicPreview {
  names: "epic";
  ref: string;
  title: string;
  /** What its pill says, or null where it reads the ref. */
  label: string | null;
  colour: EpicColour;
  /** Its home product — named on the card, since members may be elsewhere. */
  productId: string;
  productName: string;
  progress: EpicProgress;
  /** How many sessions filed its members (AFK-1318) — the progress line's last count. */
  drawnBy: number;
  /**
   * The one session that drew it, where exactly one did (AFK-3455), named by
   * its ref on the card's fourth line; blanked by `sessionFor` for a reader
   * who can't see its scope. Absent where none or several did, and from a
   * release before.
   */
  drawer?: TodoFiledBySession | null;
}

/**
 * A todo, as its ref's hover card shows it.
 *
 * What a ref hides is *which* todo it is and whether anything is happening to
 * it, so that is the whole payload: no body, deliberately (AFK-136). A body
 * excerpt would make the card a second reading surface, and prose that names
 * a ref is usually already saying what it is about.
 *
 * The in-flight half is why this is fetched fresh on every open rather than
 * cached for the page's life: a card that says `working` from a fetch four
 * minutes ago is lying about the one fact it was added for.
 */
export interface TodoPreview {
  names: "todo";
  ref: string;
  title: string;
  state: "open" | "closed";
  /** Which outcome it closed as — null exactly when it is open. */
  outcome: TodoOutcome | null;
  kind: TodoKind | null;
  /** Its hold, whose icon an ask or a trust todo wears in place of its kind's (AFK-1825). */
  hold: TodoHold | null;
  /** A milestone wears the Flag on the card (AFK-3404). Absent from a release before. */
  milestone?: boolean;
  /** A linked todo whose issue went by the confidential route wears a Shield (AFK-2655). */
  restricted?: boolean;
  /** An ask carrying a click op wears MousePointerClick (AFK-10219). Absent from a release before. */
  clickOp?: boolean;
  /** A trust todo's amended document, and whether that is a Working agreement, as `RefKind` carries them (AFK-11181). */
  amends?: AmendedDocument;
  agreement?: true;
  /** Its incident line where it is marked one, for the badge (AFK-4028). Absent from a release before. */
  incident?: string | null;
  /**
   * Which board it is on. Named on the card only when that is not the product
   * whose page you are reading — off a product page it is always named,
   * because there is nothing to read the ref against.
   */
  productId: string;
  productName: string;
  /**
   * The session on it right now, or null. Live in the sense the manager means
   * it, exactly as `ProductDetail.todoSessions` is — a stored status would
   * paint every todo ever started as forever in flight (TODO-56).
   */
  session: {
    status: SessionStatus;
    mode: StoredTodoMode;
  /**
   * Why it stopped, once the classifier has said (AFK-266) — null while it
   * works, and null for the seconds between a turn ending and the verdict
   * landing, which every surface reads as `needs you`.
   */
  rest: SessionRest | null;
  /** Its stored cards waiting for you (AFK-588), raised in a turn you didn't start. */
  asks: number;
  } | null;
  /**
   * The epic it is in, as the board sends it — the card wears its pill
   * (AFK-208). Null where it is in none.
   */
  epic: TodoEpic | null;
  /** In an epic homed on a product the reader holds no role on (AFK-1131): `epic` is cut, and the pane says only that. */
  epicHidden?: true;
  /** Where it is (AFK-563) — null exactly when it is closed, which `outcome` says. */
  place: TodoPlace | null;
  /**
   * An open milestone's place among its Plan's placed rows, from 1, for the
   * card's fourth line (AFK-3455); null where its row isn't placed. Absent on
   * every other todo, and from a release before.
   */
  planPlace?: number | null;
}

/**
 * A session with a ref — an exploration, a pass or a manager's (AFK-1825) — as
 * its ref's hover card shows it (AFK-174): which one, where
 * it runs, how it is, and how much it has yielded — the same answer to the
 * same two questions a todo's card gives, and no more.
 */
export interface ExplorationPreview {
  names: "exploration";
  ref: string;
  /** Its name, which is its title. */
  title: string;
  /** Where it runs — a product or a client — named; empty where that has gone. */
  where: { altitude: "product" | "client"; id: string; name: string };
  /** A pass run by hand — architecture, or UX (AFK-393), as `isPassJob` reads its job — which wears its badge as it does on Activity; null otherwise. */
  pass: "architecture" | "ux" | null;
  /**
   * A manager's session (AFK-1825), which every role's is minted a ref like an
   * exploration's: its card names the role, never "Exploration". Null otherwise.
   */
  role: RoleJob | null;
  /** The live map's status, as every session list reads it. */
  status: SessionStatus;
  /**
   * Why it stopped, once the classifier has said (AFK-266) — null while it
   * works, and null for the seconds between a turn ending and the verdict
   * landing, which every surface reads as `needs you`.
   */
  rest: SessionRest | null;
  /** Its stored cards waiting for you (AFK-588), which read Needs you whatever it rests on. */
  asks: number;
  /** How many epics it created (AFK-206). */
  epics: number;
  /** How many todos it filed, on whatever product. */
  filed: number;
}

/** A journey's test as one landing's run left it. `absent`: its check ran and its report names no such test; `unread`: its report couldn't be read. */
export type JourneyResult = "passed" | "failed" | "flaky" | "skipped" | "absent" | "unread";
