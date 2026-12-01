/* ---------- todos ---------- */

import type { AskWall } from "../walls";
import type { EpicColour } from "../epic-colour";
import type { AmendedDocument } from "./amendments";
import type { CredentialJob } from "./credentials";
import type { Actor, ReviewerRole, RoleJob, RoleScope, SessionJob } from "./jobs";

/**
 * How a closed todo ended: delivered, or decided against. Recorded because a
 * bare "closed" reads as delivered to whoever finds it later, and the todo
 * list is searched most often to ask "was this already done — or already
 * ruled out?". The *why* still goes in the body; this only says which.
 */
export type TodoOutcome = "done" | "wont_do";

/**
 * Who filed a todo. Two registers, and they file different work: an agent
 * files what it tripped over on the way to something else, a human files what
 * they want built. It is the strongest predictor on the board — 58% of
 * agent-filed todos are still open against 11% of human-filed ones — and it
 * is the first cut anyone makes when they look at the list.
 *
 * Written at the moment of creation by whichever surface did it, never
 * guessed afterwards: `null` means the row predates the record, not that
 * nobody knows how to work it out.
 */
export type TodoCreator = "agent" | "human";

/**
 * The part of afk that filed a todo with no session behind it (AFK-3213):
 * the lander's flaky-test fixes, the release train's changes asked on a
 * release, release proof's todo, and the journey recorder's fix for a
 * journey whose recording fails (AFK-1861), and afk's rollback's incident
 * where a rollback needs a person (AFK-5511), and the release gate's
 * incident for a red whole run of a check (AFK-11878). Its creator is `agent`, so a release
 * that predates this record still reads the row; without the part, a
 * sessionless agent row is one filed before afk recorded who filed.
 */
export type TodoFilingPart = "lander" | "release_train" | "release_proof" | "journey_recorder" | "still_taker" | "rollback" | "delivery" | "release_gate";

/** A filing part as a byline names it: "filed by the lander". */
export const FILING_PART_LABEL: Record<TodoFilingPart, string> = {
  lander: "the lander",
  release_train: "the release train",
  release_proof: "release proof",
  journey_recorder: "the journey recorder",
  still_taker: "the still taker",
  rollback: "afk's rollback",
  delivery: "a delivery",
  release_gate: "the release gate",
};

/**
 * Who is filing, handed to `createTodo` by the surface taking the call. The
 * session id rides along whenever there is one — every in-app session has it;
 * an outside session reaching the MCP front door over HTTP has not, because
 * that server is stateless by design.
 */
export interface TodoFiledBy {
  creator: TodoCreator;
  sessionId?: string | null;
  /** The person filing it by hand (AFK-1036), with their name then. */
  person?: Actor | null;
  /** The part of afk filing it, where no session does (AFK-3213). */
  part?: TodoFilingPart | null;
  /**
   * Whose it is (AFK-1040): unsaid, a todo filed by hand is its filer's and
   * any other is unowned. `createTodo` in `store/bound/todo-writes.ts` says it for a session's
   * filing, which takes that session's owner.
   */
  owner?: Actor | null;
}

/**
 * Who added a need (AFK-2904): the session that wrote the edge, or the
 * person, recorded once when the edge is made. An edge with neither was
 * made before AFK-2904, or by a seed.
 */
export interface NeedAdder {
  sessionId?: string | null;
  person?: Actor | null;
}

/**
 * Who changes a todo, as its history records it (AFK-3142): a session, a
 * person, or afk itself. Every store writer of a field the history keeps
 * takes one first, so a caller that says nobody does not compile; null is a
 * caller saying it cannot tell, which the history keeps as unattributed.
 * Who a person is comes from `actorOf` and `actorFrom` alone.
 */
export type TodoActor =
  | { kind: "session"; sessionId: string }
  | { kind: "person"; person: Actor }
  | { kind: "platform" };

/** afk's own writes: a sweep, the lander, a seed. */
export const BY_PLATFORM: TodoActor = { kind: "platform" };

export const bySession = (sessionId: string): TodoActor => ({ kind: "session", sessionId });
export const byPerson = (person: Actor): TodoActor => ({ kind: "person", person });
/** The person `actorFrom` named, or nobody known where it named none (a runner, a test calling a route). */
export const byPersonIf = (person: Actor | null | undefined): TodoActor | null => (person ? byPerson(person) : null);
/** A session where one is named, else a person, else nobody known. */
export function bySessionOr(sessionId: string | null | undefined, person?: Actor | null): TodoActor | null {
  return sessionId ? bySession(sessionId) : byPersonIf(person);
}

/** A field a todo's history keeps (AFK-3142), and `filed`, the entry it begins with. */
export type TodoHistoryField =
  | "filed" | "title" | "body" | "acceptance" | "state" | "surfaces_on" | "awaits" | "wait_on"
  | "iced_at" | "stopped_at" | "needs" | "order" | "epic_id" | "incident" | "milestone_at" | "owner";

/** One change to a todo (AFK-3142), as `todo_history` keeps it. */
export interface TodoHistoryEntry {
  id: number;
  field: TodoHistoryField;
  before: unknown;
  after: unknown;
  at: string;
  /** Who made it; null where the write named nobody. */
  by: { kind: "session"; sessionId: string } | { kind: "person"; id: string; name: string | null } | { kind: "platform" } | null;
}

/**
 * The people a todo's acts record (AFK-1036): who filed it by hand, closed
 * it and handed it back, each with their name then. Null
 * where no person did, or before the record.
 */
export interface TodoPeople {
  creator: Actor | null;
  closedBy: Actor | null;
  handedBackBy: Actor | null;
}

/** The board's own hand on the keyboard. */
export const BY_HUMAN: TodoFiledBy = { creator: "human" };

/**
 * What a todo *is*, in one word, read by afk from its text (AFK-3404, from
 * AFK-3379's plan). Nobody sets it: the picker and its pin went, since only
 * two kinds had ever been pinned by hand.
 *
 * - **feature:** a new intent. The product does something, or looks some
 *   way, that nobody had asked of it before.
 * - **defect:** something failing or wrong is put right, including something
 *   broken for somebody, such as an accessibility failure.
 * - **debt:** something that works but falls short of a standard it should
 *   already meet: the code's own conventions, a document that should be
 *   true, the UX standard or the design system.
 * - **proof:** the whole deliverable is proving work that landed under
 *   another todo. A change that proves itself keeps its own kind; its proof
 *   is the Proving step on its path.
 * - **research:** a spike, an eval, a measurement or a decision.
 *
 * The five replaced AFK-69's feature, bug, ops, debt and investigation:
 * `bug` became `defect`, `debt` widened from tech debt to any standard, and
 * `ops` and `investigation` retired, their todos read again. Against a
 * judge reading what each todo turned out to be, the reader agreed on 88.4%
 * of the kinds the old set could be scored on (AFK-3403's record).
 *
 * An ask, a trust todo and a milestone are todos underneath, but on screen
 * each wears its own mark, never a kind: an ask or a trust todo is never
 * read, and a milestone is read like any todo but wears the Flag.
 */
export type TodoKind = "feature" | "defect" | "debt" | "proof" | "research";

/** The five, in the order they are written and drawn everywhere. */
export const TODO_KINDS = [
  "feature",
  "defect",
  "debt",
  "proof",
  "research",
] as const satisfies readonly TodoKind[];

/** How each kind reads on a chip and in a filter — lowercase; the UI cases it. */
export const TODO_KIND_LABEL: Record<TodoKind, string> = {
  feature: "feature",
  defect: "defect",
  debt: "debt",
  proof: "proof",
  research: "research",
};

/** What each kind covers, in the reader's own words (AFK-3403's prompt). */
export const TODO_KIND_MEANING: Record<TodoKind, string> = {
  feature: "a new intent. The product does something, or looks some way, that nobody had asked of it before.",
  defect: "something failing or wrong is put right. That includes something broken for somebody, such as an accessibility failure.",
  debt: "something that works but falls short of a standard it should already meet. That might be the code's own conventions, a document that should be true, the UX standard or the design system.",
  proof: "the whole deliverable is proving work that landed under another todo. A change that proves itself keeps its own kind.",
  research: "a spike, an eval, a measurement or a decision.",
};

/**
 * How big afk reads a todo's work to be (AFK-3404): afk's estimate for the
 * schedule, read from its text, never a budget or a time limit. T-shirt
 * sizes rather than points; each is roughly double the one before in Do
 * time (AFK-3403's record).
 */
export type TodoSize = "S" | "M" | "L" | "XL";

export const TODO_SIZES = ["S", "M", "L", "XL"] as const satisfies readonly TodoSize[];

/** Narrow a string from a column or a model to a size. */
export function toTodoSize(value: unknown): TodoSize | null {
  return TODO_SIZES.includes(value as TodoSize) ? (value as TodoSize) : null;
}

/** What the reader answered: kind, size, whether it lands a change, and its line. */
export interface TodoKindAnswer {
  kind: TodoKind;
  size: TodoSize | null;
  /** Whether the work lands a change in a repo; null where it said nothing parseable. */
  landsCode: boolean | null;
  /** One line. Null when the model declared its answers and said nothing else. */
  reason: string | null;
  /** Which model said so, named for a reader. */
  model: string;
}

/**
 * Narrow a string that came out of a column, a URL or a model to a kind.
 * `bug` is `defect`'s old name, as a saved filter URL still carries it;
 * `ops`, `investigation` and any value a later release writes read as no
 * kind.
 */
export function toTodoKind(value: unknown): TodoKind | null {
  if (value === "bug") return "defect";
  return TODO_KINDS.includes(value as TodoKind) ? (value as TodoKind) : null;
}

/** The longest incident line a filer may write (AFK-1181): one line, not a report. */
export const INCIDENT_MAX = 300;

/** Why `line` cannot be an incident's line, or null where it can: one line, not too long. */
export function incidentProblem(line: string): string | null {
  if (/[\r\n]/.test(line.trim())) return "an incident is one line saying what is live and broken now";
  if (line.length > INCIDENT_MAX) return `an incident is one line of at most ${INCIDENT_MAX} characters`;
  return null;
}

/**
 * A product's unit of unfinished intent, and the only unit a session is
 * started on. Flat and ranked: no board state, no claim, no needs-edges, and
 * no sub-todos — a list at product scale does not need a hierarchy.
 *
 * No PR state either. While a session holds an open pull request the todo is
 * simply open, and that session is the only thing that knows: it stays alive,
 * rebases when main moves under it, merges it once its checks pass where the
 * Ops policy allows it (asking its ops manager where it does not), and closes
 * the todo once the PR has merged.
 */
export interface Todo {
  id: string;
  /** Durable human ref, e.g. `TODO-31`. Immutable for life — see refs.ts. */
  ref: string;
  productId: string;
  title: string;
  /** Optional markdown detail — one line is the norm. */
  body: string;
  state: "open" | "closed";
  /** Which outcome it closed as — null exactly when it is open. */
  outcome: TodoOutcome | null;
  /**
   * Who filed it — null only for rows created before session events began,
   * which is the one thing that cannot be recovered. Never inferred from how
   * a body reads: a guessed creator that looks measured is worse than a blank
   * one.
   */
  creator: TodoCreator | null;
  /** The session that filed it, where one did and the row still exists. */
  creatorSessionId: string | null;
  /**
   * The part of afk that filed it, where no session did (AFK-3213).
   * Required, so every read that sorts todos into rows selects it.
   */
  filerPart: TodoFilingPart | null;
  /**
   * What it is, in one word, read by afk from its title and body (AFK-3404).
   * Null means no answer yet: just filed, never read, an ask or a trust
   * todo (never read), or a failed call. The board draws that as `no kind`.
   */
  kind: TodoKind | null;
  /** How big afk reads its work to be, read in the same call; null where unread. */
  size: TodoSize | null;
  /**
   * Whether afk reads its work as landing a change in a repo, read in the
   * same call (AFK-3404). The path draws Verified, Landed and Released only
   * where it isn't false; null (unread, or closed, whose path shows what
   * happened) draws them as before.
   */
  landsCode: boolean | null;
  /** When afk last read its kind, size and lands-code answer. */
  kindAt: string | null;
  /**
   * The one line the reader gave for its answers, or null where it gave none.
   * Post-hoc narration rather than a cause — a model can be wrong
   * about its own reasoning — but it is the only record of which rule it
   * thought it was applying, which is what a prompt is refined from.
   */
  kindReason: string | null;
  /**
   * Which model answered, named for a reader. Stored per row rather than read from whatever is configured now,
   * because the tier has already changed once and a line naming today's model
   * would misreport every row an earlier one classified.
   */
  kindModel: string | null;
  /**
   * What a model read of the waits its proof will have once it lands
   * (AFK-3166), from its title and body, on create and each settled edit;
   * null until read. The schedule forecasts its wake from it, and read_todo
   * says it (AFK-3406), as a person sees its dates; no briefing does.
   */
  waitReading?: WaitReading | null;
  /** When it was last read. */
  waitReadAt?: string | null;
  createdAt: string;
  /**
   * When the title or body last changed — equal to createdAt (exactly, by
   * construction) until the first edit, and that strict equality is what
   * every surface reads as "never edited". Kind and state writes
   * deliberately never move it:
   * the classifier records its own kind_at, and closed_at says when a close
   * happened. Non-null because the write paths hold it so — no fallback
   * mapping that would hide a broken one.
   */
  updatedAt: string;
  /**
   * When a human last placed it — a move, filing, reopening, a thaw, Surface
   * now, or coming back off Activity (AFK-220, ADR 0027). Backlog's age is
   * time since the later of this and `updatedAt`. A renumber never moves it.
   */
  rankedAt: string;
  closedAt: string | null;
  /**
   * When a human put it on Activity, or null — it is not on Activity.
   *
   * The whole of Activity's durable state, and deliberately not a status: a
   * todo is still `open` or `closed` and nothing else, and which of Activity's
   * columns a card sits in is derived from what has run on it. Cleared by
   * reopening, by `end_session({ stop: true })`, and by the sweep that retires
   * a Done card (ADR 0002, ADR 0004).
   */
  onActivityAt: string | null;
  /**
   * When the platform revives this todo's resting Do, or null — nothing is
   * resting on the clock (AFK-407). A Do writes it with `rest_until`, which
   * ends its process; the ready sweep revives the newest Do on the todo once
   * it has passed, and clears it.
   */
  restAt: string | null;
  /**
   * The Do's one line on what it is waiting for, beside `restAt`. With
   * `restAt` null it is a revive that could not happen, rewritten to say
   * so. A start or a message on the todo clears both.
   */
  restWhy: string | null;
  /**
   * What a clock rest waits on, beside `restAt` (AFK-575): `proving` —
   * the work proving itself (`verifying` until AFK-1747 gave that word to a
   * Verify), a run count or an assembly to read — or
   * `blocked`, the outside world. `rest_until` requires it, and Activity
   * reads it for the card's column. Null with no rest, on a missed rest, and
   * on every rest written before it existed, which the board reads as
   * blocked. Cleared with the rest.
   */
  restFor: RestPurpose | null;
  /**
   * The event this todo's parked Do is waiting on, or null (AFK-472). A Do
   * writes it with `wait_for`, which ends its process like `rest_until`;
   * `restWhy` carries its why. The ready sweep revives the Do once the wait
   * is met — the todo closed, or `waitMetAt` stamped — and a peer's message
   * revives it at once. Cleared with the rest.
   */
  waitOn: TodoWait | null;
  /** When the park sweep saw a tier wait met, or null — not yet, or no tier wait. */
  waitMetAt: string | null;
  /**
   * When a Do parked here past a day was put to the session that filed the
   * todo (AFK-472), or null. Once per park: a start, a revive or a close
   * clears it, so the next park is judged afresh.
   */
  parkSurfacedAt: string | null;
  /**
   * The day this open todo becomes work, `YYYY-MM-DD`, or null — it already
   * is (AFK-153).
   *
   * Like the mark above, not a status: the todo is still `open`, and
   * `isScheduled` in `scheduled.ts` is the one reading of this beside
   * `state`. Cleared on its day by the surface sweep, which leaves the todo
   * in its filing place; early by Surface now or Start; and by closing, so a
   * closed todo never carries one.
   */
  surfacesOn: string | null;
  /**
   * What this open todo waits on before it is work, or null (AFK-1180, P1
   * of the Roadmap plan): an install carrying a commit, a fixed check
   * passing, a delivery, or a condition written in prose. A stored wait on
   * Colima's restart lifts at once, since Colima is gone (AFK-2282). Not
   * the Do's own wait, `waitOn`, which parks a session that has started:
   * this one holds a todo nobody is on outside the order, and the await
   * sweep (`await-sweep.ts`) lifts it when its condition is met. A
   * written condition is lifted only by hand. `awaits.ts` is the one
   * reading of it. Cleared by lifting, by Start and by closing.
   */
  awaits: TodoAwait | null;
  /**
   * When the wait standing on this todo was set, or null — none stands, or
   * it was set before this was kept (AFK-1537). Read only while `awaits`
   * stands: the Delivery lead's stuck list counts a wait's age from it.
   */
  awaitSetAt: string | null;
  /**
   * The day, `YYYY-MM-DD`, its filer said the standing wait should be
   * re-checked by, or null — none given (AFK-1537). Once it has passed, the
   * Delivery lead asks the filer about it; a written wait with none is
   * asked about at once, since nothing lifts it by itself.
   */
  awaitRecheckOn: string | null;
  /** When the last wait on this todo lifted, or null — none has (AFK-1180). */
  awaitLiftedAt: string | null;
  /** What lifted it, as one line the todo page shows: "An install carrying b42c2dd: the board runs 4ac7251." */
  awaitLifted: string | null;
  /**
   * When a human put this open todo in the icebox, or null — it is not iced
   * (AFK-201).
   *
   * A mark like the two above, not a status: `isIced` in `icebox.ts` is the
   * one reading of it. Iced means not work now, with no day to come back on,
   * so it never sits beside a schedule or on Activity. Cleared by Thaw, by
   * Start, by scheduling and by closing.
   */
  icedAt: string | null;
  /**
   * When a person stopped this open todo's Do (Stop on its card, or
   * `end_session({ stop: true })`) or reopened it, or null (AFK-1184). It
   * holds the todo out of the order until a person starts it: with the
   * Ready mark gone, nothing else would keep a stopped todo in a placed row
   * from starting again within a tick. A failed spawn writes none. Cleared
   * by any Start, since the sweep never starts a stopped todo, and by
   * closing.
   */
  stoppedAt: string | null;
  /**
   * The person who stopped or reopened it, as named then (AFK-1271), or
   * null: nobody signed in did, or the hold is from before it was recorded.
   * Written and cleared with `stoppedAt`.
   */
  stoppedBy: Actor | null;
  /**
   * Where this todo sits in its product's upkeep order, or null — it is not
   * in it (AFK-1184). Read only of a todo in upkeep (`order.ts`): work
   * nobody placed by hand, outside any epic. Only what is in the order
   * starts, so upkeep starts nothing nobody chose. Written by Place on an
   * upkeep todo, by the Delivery lead (AFK-1189), and by a placing that
   * brings an upkeep need along.
   */
  upkeepPosition: number | null;
  /**
   * The filer's one line on what is live and broken now, or null — it is not
   * an incident (AFK-1181, P2 of AFK-1179). An incident is the line itself, a
   * product's production, or a CRITICAL finding the Security lead judges
   * real. While open, the ready sweep starts it whether or not it is Ready,
   * ahead of every Ready todo: the one case owned work starts without a
   * person placing it. Set by `add_todo` and `update_todo`; a close leaves
   * it as the record of what the todo was.
   */
  incident: string | null;
  /** When the incident was marked, beside `incident`; null exactly when it is. */
  incidentAt: string | null;
  /**
   * When this todo was marked a milestone (AFK-2676, AFK-3599): a final act,
   * whose needs are what must close first. Null on every other todo. Its
   * place is its row's in the order (AFK-3591). Closing keeps the mark.
   */
  milestoneAt: string | null;
  /**
   * The epic this todo is a member of, or null (AFK-205, ADR 0025). At most
   * one, on any product: membership is a column, not an edge, and the epic
   * going leaves the todo ungrouped rather than gone. Not provenance —
   * `creatorSessionId` still says who filed it, and routing reads that.
   */
  epicId: string | null;
  /**
   * What done looks like, written by the product manager (`set_acceptance`),
   * or null (AFK-375). A contract with implementers, not for the user's
   * review: a Do reads it as what this todo closes against, and rewrites are
   * expected — a wrong one is found at a demo or by a Do's own question, not
   * signed off in advance. A member of an epic with none of its own falls
   * back to the epic's, which is why every reader of this field goes through
   * a helper rather than the column alone.
   */
  acceptance: string | null;
  /**
   * Whether this todo is a hold rather than work (AFK-525): `ask`, a todo
   * whose next step is the narrow act one of the four walls leaves the user
   * (AFK-464, `walls.ts`), or `trust`, a todo carrying one Ops policy
   * amendment. Null on every todo a Do works. A mark like `icedAt`, set once
   * at filing by the ops manager (`file_ask`, `file_trust`), never beside
   * a place in the order; an ask handed back as work loses it for good (`handedBackAt`). The work it holds `needs` it, so
   * the ready sweep holds that work until it closes done; nothing ever
   * starts a Do on a hold, and Start refuses one. `holds.ts` reads it.
   */
  hold: TodoHold | null;
  /**
   * An ask's one action, from before asks were steps (AFK-525): an ask filed
   * then reads it as its one step (`askStepsOf`) until the ops manager
   * rewrites it with `show_ask_working`, which clears it. Null on every ask
   * filed since, and on a trust todo.
   */
  holdAction: string | null;
  /**
   * An ask's steps (AFK-684): 1 to 8 acts the user follows in their own
   * browser, terminal or hand, each with every value written in, the last
   * of them perhaps a paste slot. Null on an ask filed before, and on every
   * todo that is not an ask. Read through `askStepsOf`, which falls back.
   */
  askSteps: AskStep[] | null;
  /** When an ask lapses, where the ops manager knows (an invitation, a renewal) (AFK-684); the Inbox orders by it. */
  askDue: string | null;
  /** How an ask lifts itself, where something can check it (`AskCheck`); null where only the user's own Done can. */
  holdCheck: AskCheck | null;
  /** The issue a linked todo stands for (AFK-2655); null on every other todo, an ask and a trust todo included. */
  issue: LinkedIssue | null;
  /**
   * An ask's working (AFK-464): which of the four walls stopped the act, on
   * which platform, the fact that makes it that wall, and what routes 1–3
   * of the sourcing order found. `file_ask` refuses without it; null on an
   * ask filed before the gate, until `show_ask_working` gives it one. Kept
   * after a hand-back, so Metrics still counts the ask by its wall.
   */
  askWorking: AskWorking | null;
  /**
   * When an ask was handed back as work — "an agent can do this" — and by
   * whom (AFK-464, Decided 5). Its hold came off then, and the store refuses
   * it another: where the ops manager disagrees, it says so at the sitting.
   */
  handedBackAt: string | null;
  handedBackBy: AskHandBackBy | null;
  /**
   * When the user last sent an open ask back — "Can't do this…" — and their
   * reason (AFK-864). The ask stays an ask, and open, and its work stays
   * held; it leaves Needs you until the ops manager raises it again with
   * `show_ask_working`, which stamps `askRaisedAt`. It reads as sent back
   * only while `sentBackAt` is the later (`isSentBack`), so the last
   * send-back is kept for Metrics and History. The reason is free text, so
   * a list row leaves it out.
   */
  sentBackAt: string | null;
  sentBackReason: string | null;
  /**
   * The step, numbered from 1, the user named when they last sent the ask
   * back, and who sent it (AFK-10869): the sent-back lines name both, and a
   * rewrite's info line says who sent it back and when. Null on a
   * send-back from before either was kept. What the command printed, where
   * they gave it, is kept apart (`ask_sent_back_outputs`), redacted.
   */
  sentBackStep: number | null;
  sentBackBy: Actor | null;
  /** When the ops manager last raised a sent-back ask again (AFK-864): `isSentBack` compares it. */
  askRaisedAt: string | null;
  /**
   * An open ask's ticks (AFK-10866): which steps a person has marked done,
   * who and when, each with the step's words as they stood then, so a
   * rewrite can tell which ticks still stand. Null where no step was ever
   * ticked. Kept after a close, a hand-back or a decline; a tick wakes no
   * session. Written through `tickAskStep`, and cut back by `setAskSteps`.
   */
  askTicks: AskTick[] | null;
  /**
   * What the last rewrite of the steps did to their ticks (AFK-10866): the
   * pane's info line. Written by a rewrite that changes a step's words
   * while a step is ticked; null before one, and once a rewrite finds no
   * tick standing.
   */
  askTicksRewrite: AskTicksRewrite | null;
  /**
   * The click op an ask carries (AFK-10219, decision 10 of the click ops
   * plan): an act afk does once a person in the group it needs approves it,
   * stated by its effect first. Null on every other ask and every todo that
   * is not one. Its steps are the ask's own (`askSteps`), which Do it myself
   * opens, and its check the ask's (`holdCheck`).
   */
  clickOp: ClickOp | null;
  /**
   * The readiness check (AFK-527): on a product that holds a sitting and has
   * an ops manager, its stamp says the ops manager has read this todo's
   * Setup line and criteria and filed whatever asks and trust todos it
   * needs. The ready sweep starts nothing readied without it
   * (`readiness.ts`). Cleared when its criteria are rewritten, since a new
   * Setup line may need something new.
   */
  readinessCheckedAt: string | null;
  /** When the product manager asked for this todo's check before placing its epic (`check_readiness`). */
  readinessAskedAt: string | null;
  /** When the platform last sent the ops manager this todo's check, so a wake that came to nothing is retried rather than repeated. */
  readinessWokenAt: string | null;
  /**
   * When a session on this todo last failed to come up, or null (AFK-548):
   * a Do's spec or spawn threw, or the filer a stale park was put to
   * could not be woken. Whatever that start would have used up was put
   * back; this is what is left of it. Cleared when a Do on it comes up, or
   * a human starts or readies it.
   */
  startFailedAt: string | null;
  /** What the card says about that failure: who did not come up, and why. */
  startFailedWhy: string | null;
  /** Failures since the last clear — the count the retry backoff doubles on (`start-failure.ts`). */
  startFailures: number;
  /**
   * The person accountable for this todo, who gets its questions and settles a
   * disagreement, or null: unowned, until the first person to answer one of its
   * questions takes it (AFK-1040, P5 of the multi-user plan). Filed by hand,
   * it is the filer's; filed from a session, that session's owner's. An Admin
   * of its scope reassigns it.
   */
  owner: Actor | null;
  /**
   * The account its Do runs on, outside every pool (AFK-7264), or null for
   * its product's pool. Its Do and each revive skip the pick and wait for
   * this account, never another; its Verify keeps its own pool. Only an
   * Admin at All clients sets it (`/api/todos/[id]/account`).
   */
  accountId: string | null;
  /**
   * The Kiro model its Do runs on as the seat names it, where its pin is a
   * Kiro seat (AFK-8575), or null for the one its dials give. A whole todo's
   * read carries it and a list row leaves it out.
   */
  accountModel?: string | null;
  /** The person who filed it by hand (AFK-1036), named on its byline (AFK-1040); null for a session's filing. */
  filer: Actor | null;
}

/**
 * A todo as a list carries it (AFK-724): every field but those that grow
 * with what was written, `body`, `acceptance` and a sent-back ask's reason
 * (AFK-864). A list's screens show none of them on a row, and the selected row's detail comes from `GET
 * /api/todos/[id]`. `kindReason` stays, since every row's kind glyph shows
 * it on hover. A whole `Todo` is a `ListedTodo` too, so anything that reads
 * a row takes this.
 */
/**
 * The waits a todo's proof will have after it lands, as a model reads them
 * from its text (AFK-3166, D2 of AFK-3141's plan): an anchor (an install of
 * the board, or a delivery to one of the product's targets, carrying its
 * change), then a window after it or the next occurrence of an event with a
 * cadence, and the todos whose landing its proof waits for though its work
 * can start now. Every field empty is a reading of no wait.
 */
export interface WaitReading {
  anchor: { kind: "install" } | { kind: "delivery"; target: string } | null;
  /** Hours after the anchor's arrival, or after landing where there is none. */
  windowHours: number | null;
  /** Or the next occurrence of an event with a cadence (`WAIT_EVENTS`). */
  event: WaitEvent | null;
  /** Refs of the todos whose landing its proof waits for. */
  provesAfter: string[];
}

/**
 * The events with a cadence a todo's proof can wait for (AFK-3166): the
 * product's three passes, each on a schedule the product stores, and a
 * session of a standing role or a Do on the product, timed by the record.
 * These are what the reader is offered and what it may answer.
 */
export const WAIT_EVENTS = [
  "architecture-pass",
  "ux-pass",
  "security-pass",
  "tech-lead",
  "ux-manager",
  "security-lead",
  "ops-manager",
  "delivery-lead",
  "do",
] as const;

/**
 * Events a stored reading may still name though nothing offers them: the
 * deck assembly, retired with the recurring deck by AFK-1955 (AFK-3576).
 * Nothing times one, so a forecast naming it keeps its class's rest.
 */
export const RETIRED_WAIT_EVENTS = ["deck"] as const;
export type WaitEvent = (typeof WAIT_EVENTS)[number] | (typeof RETIRED_WAIT_EVENTS)[number];

export type ListedTodo = Omit<Todo, "body" | "acceptance" | "sentBackReason" | "accountModel">;

/** A need's end as the Do's words read it. */
export type NeedEnd = Pick<ListedTodo, "ref" | "title" | "productId" | "state" | "outcome">;

/** The fields a list leaves out: what `ListedTodo` is a `Todo` without. */
export const UNLISTED_TODO_FIELDS = ["body", "acceptance", "sentBackReason", "accountModel"] as const satisfies readonly (keyof Todo)[];

/** The fields of a list row that may be null. */
type NullableListedField = { [K in keyof ListedTodo]-?: null extends ListedTodo[K] ? K : never }[keyof ListedTodo];

/**
 * A list row as the Todos tab's open half sends it (AFK-2160): its null
 * fields left off, which were some 40% of a row's bytes on the real board.
 * A whole `ListedTodo` is one too. `listedFromWire` puts the nulls back.
 */
export type ListedTodoOnWire = Omit<ListedTodo, NullableListedField> & { [K in NullableListedField]?: ListedTodo[K] };

/** Every field `listedOnWire` may leave off, held complete by the compiler. */
const NULLABLE_LISTED_FIELDS = Object.keys({
  outcome: 1, creator: 1, creatorSessionId: 1, filerPart: 1, kind: 1, size: 1, landsCode: 1, kindAt: 1, kindReason: 1, kindModel: 1, waitReading: 1, waitReadAt: 1, closedAt: 1,
  onActivityAt: 1, restAt: 1, restWhy: 1, restFor: 1, waitOn: 1, waitMetAt: 1, parkSurfacedAt: 1, surfacesOn: 1,
  awaits: 1, awaitSetAt: 1, awaitRecheckOn: 1, awaitLiftedAt: 1, awaitLifted: 1, icedAt: 1, stoppedAt: 1,
  stoppedBy: 1, upkeepPosition: 1, incident: 1, incidentAt: 1, milestoneAt: 1, accountId: 1, epicId: 1, hold: 1, holdAction: 1, askSteps: 1,
  askDue: 1, holdCheck: 1, issue: 1, askWorking: 1, handedBackAt: 1, handedBackBy: 1, sentBackAt: 1, sentBackStep: 1, sentBackBy: 1, askRaisedAt: 1, askTicks: 1, askTicksRewrite: 1, clickOp: 1,
  readinessCheckedAt: 1, readinessAskedAt: 1, readinessWokenAt: 1, startFailedAt: 1, startFailedWhy: 1,
  owner: 1, filer: 1,
} satisfies Record<NullableListedField, 1>) as NullableListedField[];

/** A list row with its null fields left off, as the open half sends it. */
export function listedOnWire(todo: ListedTodoOnWire): ListedTodoOnWire {
  const out: Record<string, unknown> = { ...todo };
  for (const k of NULLABLE_LISTED_FIELDS) if (out[k] === null) delete out[k];
  return out as ListedTodoOnWire;
}

/** A row as `listedOnWire` sent it, its null fields put back. */
export function listedFromWire(todo: ListedTodoOnWire): ListedTodo {
  const out: Record<string, unknown> = { ...todo };
  for (const k of NULLABLE_LISTED_FIELDS) if (out[k] === undefined) out[k] = null;
  return out as ListedTodo;
}

/**
 * What narrows a product's closed half (AFK-724): the board's kind and
 * creator cuts, applied in SQL. `none` is the rows no kind has been given.
 * Empty means not narrowed.
 */
export interface ClosedTodoFilter {
  kinds: (TodoKind | "none")[];
  /** Who filed them (AFK-1132): person ids, `session` for a session's filing, `unnamed` for a hand filing from before filers were kept. */
  by?: string[];
  /** Whose they are (AFK-1132): person ids, or `none` for the unowned. */
  owners?: string[];
  /** Epic refs, or `none` for the rows in no epic (AFK-833). */
  epics?: string[];
  /** The search box's words, every one somewhere in the ref, title or body (AFK-833). */
  words?: string[];
}

/** Where a page of closed todos left off: the last row's close time and id. */
export interface ClosedTodoCursor {
  closedAt: string | null;
  id: string;
}

/**
 * What the closed half counts, over every closed row (AFK-724): `matching`
 * under the filter, and the filter panel's counts by kind and by creator,
 * which ignore the filter as the panel's own numbers always have.
 */
export interface ClosedTodoCounts {
  matching: number;
  kinds: Record<TodoKind | "none", number>;
  /** By `?by=`'s words (AFK-1132): each filer's person id, `session` and `unnamed`. */
  by: Record<string, number>;
  /** By `?owner=`'s words: each owner's person id, and `none`. */
  owners: Record<string, number>;
  /** The name each person id in the two above was recorded with. */
  names: Record<string, string>;
  /** By epic ref, and `none` for the rows in no epic (AFK-833). */
  epics: Record<string, number>;
}

/**
 * Which sessions a paged list holds (AFK-724): one todo's, one standing
 * role's on a product, or the explorations at
 * every active place — narrowed to some places where `products` or
 * `clients` names any, and never a standing role's.
 */
export type SessionScope =
  | { kind: "todo"; todoId: string }
  | { kind: "role"; productId: string; job: RoleJob }
  | { kind: "explorations"; products: string[]; clients: string[] };

/** Where a page of sessions left off, newest first: the last row's birth and id. */
export interface SessionCursor {
  createdAt: string;
  id: string;
}

/** A parked Do's whole wait, as one value a revive can put back (AFK-548). */
export type TodoWaitState = Pick<Todo, "restAt" | "restWhy" | "restFor" | "waitOn" | "waitMetAt" | "parkSurfacedAt">;

/** What a clock rest waits on (AFK-575): the work proving itself, or the outside world. */
export type RestPurpose = "proving" | "blocked";

export const REST_PURPOSES = ["proving", "blocked"] as const satisfies readonly RestPurpose[];

/**
 * What `rest_until`'s `for` takes (AFK-1747): `REST_PURPOSES`, and
 * `verifying`, its old word for `proving`, for a release (ADR 0065) — a
 * session that loaded the tool before keeps the old enum. Stored as `proving`.
 */
export const REST_PURPOSE_INPUTS = ["proving", "blocked", "verifying"] as const;

/**
 * What a hold todo is (AFK-525): the user's own act, an Ops policy
 * amendment, or an issue afk filed in an unmanaged product's tracker, which
 * waits on that product's team (AFK-2655).
 */
export type TodoHold = "ask" | "trust" | "issue";

export const TODO_HOLDS = ["ask", "trust", "issue"] as const satisfies readonly TodoHold[];

/**
 * The issue a linked todo stands for (AFK-2655): what afk filed in an
 * unmanaged product's tracker, as the tracker names it, with the
 * connection it went through. The linked todo has an afk ref of its own,
 * and the issue's key sits beside it (Decided 6 of AFK-2418's plan), since a
 * key can clash across clients, match a prefix afk mints under, or change
 * when the issue moves.
 */
export interface LinkedIssue {
  /** PAY-1482, or a GitHub issue's number. */
  key: string;
  url: string;
  /** The tracker connection it was filed through, its tool and its place. */
  connectionId: string;
  tool: string;
  place: string;
  /** Filed by the tracker's confidential route: its ref wears a Shield rather than a Ticket. */
  restricted: boolean;
  /** The ref of the managed work it was filed for, or null where the filing named none. */
  forRef: string | null;
  /**
   * What the issue sweep last read of it (AFK-2656): the tracker's own word
   * for its state, and when it last moved there. Absent until the sweep
   * first sees it move.
   */
  raw?: string;
  movedAt?: string;
  /** Why afk can't follow it any more, deleted or moved out of the connection's reach, and when afk found so. The park sweep marks a wait on it impossible. */
  gone?: { why: string; at: string };
  /** When afk last looked it up by its key, for a deletion or a move, which no list of changes shows. */
  lookedAt?: string;
  /** When afk commented once, after the agreement's days without a reply. */
  nudgedAt?: string;
  /** When afk told the owner of the work that its one comment drew no reply either, after which it says nothing more upstream. */
  ownerToldAt?: string;
  /** The cards that told the owners of the work needing it that the team paused afk, withdrawn once the team resumes it. */
  pauseCards?: string[];
  /**
   * When afk asked the tracker to close it as won't do, for `close_todo`
   * (AFK-9058): the sweep's next read of it as won't do is afk's own close,
   * and wakes nobody. Any other move the sweep reads clears it (null), so it
   * never hides what the team did.
   */
  closedByAfkAt?: string | null;
}

/**
 * An ask's done-check (AFK-525, the plan's Decided 9). A check is code, never
 * a stored command. Two are fixed, run by the platform with no agent, at
 * every ask-check sweep and whenever the ask is closed done:
 * `key_vault_secret`, whether the secret exists in the vault, never its
 * value; and `credential` (AFK-684), whether a variable is on the product's
 * or its client's Credentials card — and, where it names a `probe`
 * (AFK-920), whether its provider takes the key. `assembly` is anything else, a line the
 * ops manager reads and checks about once a day (AFK-1906; at each
 * assembly before), and Done closes it as one
 * with no check.
 */
export type AskCheck =
  | { kind: "key_vault_secret"; vault: string; secret: string }
  | { kind: "credential"; scope: CredentialScope; name: string; probe?: CredentialProbe }
  | { kind: "assembly"; check: string };

/**
 * A credential check's probe (AFK-920): the provider the key is for, from a
 * fixed set whose endpoint and request are afk's own code
 * (`credential-probe.ts`). With one, the check passes only once the key is
 * on its card and the provider takes it in one cheap call: a one-token
 * Messages call for the Claude API, a one-token InvokeModel in `region` for
 * a Bedrock API key or AWS IAM credentials (`{"Credentials":{…}}`, signed
 * with SigV4).
 */
export type CredentialProbe =
  | { provider: "anthropic" }
  | { provider: "bedrock_api_key"; region: string }
  | { provider: "aws_iam"; region: string };

export type ProbeProvider = CredentialProbe["provider"];

export const PROBE_PROVIDERS = ["anthropic", "bedrock_api_key", "aws_iam"] as const satisfies readonly ProbeProvider[];

/** Which Credentials card a credential check reads, and a paste slot writes: the ask's product's, or its client's. */
export type CredentialScope = "product" | "client";

export const CREDENTIAL_SCOPES = ["product", "client"] as const satisfies readonly CredentialScope[];

/**
 * A step's paste slot (AFK-684, the plan's Decided 18): the key the step
 * ends in, typed into the pane and saved straight to the Credentials card as
 * `name`, reaching `jobs`. The value goes from the browser to afk's store
 * and never through a session. An ask carries one only where its check is
 * that same credential, so saving it closes the ask. Or a plain value the
 * step ends in, which is no key (AFK-1173).
 */
export type AskPaste = AskKeyPaste | AskPlainPaste;

/** A slot for a key: saved to the Credentials card, reaching its jobs, and only the Dos of `todos` where it names any (AFK-1780). */
export interface AskKeyPaste {
  name: string;
  scope: CredentialScope;
  jobs: CredentialJob[];
  /** Todo refs, on the ask's product: the key reaches their Dos and those Dos' Verifies alone from the moment it is saved. */
  todos?: string[];
  plain?: never;
}

/**
 * A slot for a plain value (AFK-1173): a figure read off a dashboard, a
 * project id — one line, never a credential. Saving it closes the ask, and
 * its closing line records `name` and the value, so the work that needs the
 * ask reads it there. Its ask takes no fixed check.
 */
export interface AskPlainPaste {
  name: string;
  plain: true;
  /** A regular expression the value must match, where its shape is known: a Customer ID starts with C. */
  pattern?: string;
}

/**
 * A field on an ask's step (AFK-10867, decision 3 of AFK-10789's plan): an
 * answer the person gives on the step where they see what it records, saved
 * when they tick the step and sent together by Done. `name` is what the
 * closing line records it under, `label` what the pane shows over it.
 */
export type AskField = AskChoiceField | AskTextField | AskOutputField;

/**
 * A choice of 2 to 5 options, known in advance: the pane draws 2 or 3 as a
 * segmented control, 4 or 5 as a list of radios. `then` (AFK-11610) gives
 * an option a short text box of its own, by option: picking it shows one
 * line under the choice, which the answer needs, so "Differs" comes with
 * what differs.
 */
export interface AskChoiceField {
  kind: "choice";
  name: string;
  label: string;
  options: string[];
  then?: Record<string, AskThen>;
}

/** The words an option of a choice asks for once it is picked (AFK-11610): one line, as a text field takes, under its own label. */
export interface AskThen {
  label: string;
  pattern?: string;
  example?: string;
}

/**
 * One line of text, at most 200 characters, matching `pattern` where the
 * value's shape is known. `example` is the placeholder, and what a refusal
 * says the value should look like.
 */
export interface AskTextField {
  kind: "text";
  name: string;
  label: string;
  pattern?: string;
  example?: string;
}

/**
 * A box for what a command printed (AFK-10868): many lines, at most 64 KB
 * with the rest of its tick (`ASK_TICK_BODY_MAX`). afk's redaction rules
 * take each secret out before it is written, and again as it is read, so
 * the ask keeps it with typed placeholders in place. The tick keeps only
 * its line count (`outputMark`); the text sits in `ask_outputs`, read whole
 * only by the ask's pane, the tick's answer and read_todo.
 */
export interface AskOutputField {
  kind: "output";
  name: string;
  label: string;
}

/** What a command printed on one step's output field (AFK-10868), as the store reads it back: redacted with the rules of that read. */
export interface AskOutput {
  step: number;
  name: string;
  text: string;
}

/** One of an ask's steps (AFK-684): one act, imperative, with every value written in, and the answers it takes (AFK-10867). */
export interface AskStep {
  text: string;
  paste?: AskPaste;
  fields?: AskField[];
}

/**
 * One step of an ask marked done (AFK-10866): its number from 1, its words
 * as they stood then, who and when. Where the step takes answers
 * (AFK-10867), the tick keeps its fields as they stood and the answers it
 * saved, by field name, so a rewrite that keeps the step keeps them.
 */
export interface AskTick {
  step: number;
  text: string;
  by: Actor | null;
  at: string;
  fields?: AskField[];
  answers?: Record<string, string>;
}

/** A rewrite of a ticked ask's steps (AFK-10866): when, the first step whose words changed, and the steps that kept their ticks. */
export interface AskTicksRewrite {
  at: string;
  from: number;
  kept: number[];
  /**
   * Where the rewrite brought the ask back from a send-back (AFK-10869):
   * when it was sent back, and who sent it, for the line's *after you sent
   * it back at 14:11*. Such a rewrite writes the line whether or not a step
   * was ticked.
   */
  sentBack?: { at: string; by: Actor | null };
  /** Set where no step was ticked when the steps were rewritten, so the line says nothing of ticks. */
  noTicks?: true;
}

/** An ask's working (AFK-464): its wall and the facts behind it, as `file_ask` requires them. */
export interface AskWorking {
  wall: AskWall;
  /** The platform the wall stands on. */
  platform: string;
  /** The fact that makes it that wall: "Stripe issues a restricted key only to an account administrator". */
  why: string;
  /** What routes 1–3 found: the policy, the vaults, the keys held, the platform's machine identities. */
  tried: string;
}

/**
 * Where an AWS click op's run signs in (AFK-10227): its IAM Identity Center
 * start URL and region, and the account and permission set its script acts
 * in, each shown before Approve.
 */
export interface ClickOpAws {
  startUrl: string;
  region: string;
  accountId: string;
  role: string;
}

/**
 * How a click op signs in (AFK-10219, decision 8): `none` where afk already
 * holds a key of its own for the platform, `device_code` from the named
 * provider for a run (part 6, AFK-10223), `screen` for the person signing in
 * on afk's browser (part 3). Approve takes `CLICK_OP_SIGN_INS_TAKEN` alone:
 * no todo has lifted `none` (AFK-10225 closed without it), and afk itself
 * writes it only on a click op on its own Settings, which needs no sign-in.
 */
export type ClickOpSignIn = { kind: "none" } | { kind: "device_code"; provider: string; aws?: ClickOpAws } | { kind: "screen" };

export const CLICK_OP_SIGN_INS = ["none", "device_code", "screen"] as const satisfies readonly ClickOpSignIn["kind"][];

/**
 * The sign-ins Approve starts a click op on (AFK-11239): `device_code`'s run
 * (AFK-10223) and `screen`'s driver. The ops manager's brief and file_ask's
 * words offer these alone, and file_ask, show_ask_working and Approve refuse
 * a click op in afk's browser signed in another way.
 */
export const CLICK_OP_SIGN_INS_TAKEN = ["device_code", "screen"] as const satisfies readonly ClickOpSignIn["kind"][];

/** Whether Approve starts a click op signed in this way. */
export function signInTaken(kind: ClickOpSignIn["kind"]): kind is (typeof CLICK_OP_SIGN_INS_TAKEN)[number] {
  return (CLICK_OP_SIGN_INS_TAKEN as readonly string[]).includes(kind);
}

/**
 * The writes on afk's own Settings a click op may carry (AFK-10224, part 9
 * of the click ops plan): a product key's reach (the todos whose Dos alone
 * it reaches), a key's jobs, a key's removal, a client's cell, a model
 * account's models, a cell's resume, ending a session, and one job's model
 * or effort at a level (AFK-12463). The kill switch, record retention and
 * the SIEM sink are never on it (decision 32): they stay a person's presses
 * on Settings.
 */
export const SETTINGS_WRITES = ["key_reach", "key_jobs", "key_removal", "client_cell", "account_models", "cell_resume", "session_end", "job_dial"] as const;

export type SettingsWriteKind = (typeof SETTINGS_WRITES)[number];

/**
 * One write on afk's own Settings, as a click op carries it (AFK-10224): what
 * it changes, by id, and the value it writes. Approve sends it from the
 * approver's own browser (`settings-call.ts`), and afk's code words its
 * effect from it and from the store (`settings-click-op.ts`), never from the
 * filer's words.
 */
export type SettingsWrite =
  | { write: "key_reach"; productId: string; credentialId: string; envVar: string; todos: string[] }
  | { write: "key_jobs"; scope: "product" | "client"; ownerId: string; credentialId: string; envVar: string; jobs: CredentialJob[] }
  | { write: "key_removal"; scope: "product" | "client"; ownerId: string; credentialId: string; envVar: string }
  | { write: "client_cell"; clientId: string; cellId: string | null }
  | { write: "account_models"; accountId: string; modelMap: Record<string, string> }
  | { write: "cell_resume"; cellId: string }
  | { write: "session_end"; sessionId: string }
  // One dial of one job's row on Settings › Models, at All clients, a client or a product; null clears it, so the level inherits again.
  | { write: "job_dial"; dial: "model" | "effort"; job: SessionJob; level: RoleScope; value: string | null };

/** What a click op on afk's own Settings says it does (AFK-10224, the design's desk-settings board), worded by `settings-click-op.ts`. */
export interface SettingsWords {
  /** What is true once it is done. */
  effect: string;
  /** The heading over before and after: "Who can use AWS_KEY". */
  diffLabel: string;
  rows: { text: string; change: "kept" | "added" | "removed" }[];
  /** Where on Settings it changes: "afk's Settings › Credentials › AWS_KEY". */
  changes: string;
  undo: string;
  /** The ask's one step, which afk words itself. */
  step: string;
}

/** The approver group a click op's Approve needs (decision 29): Production approvers, or Guardrail approvers for a held setting. */
export type ClickOpApprovers = "production" | "guardrail";

export const CLICK_OP_APPROVERS = ["production", "guardrail"] as const satisfies readonly ClickOpApprovers[];

/**
 * The script a device-code click op's run executes once signed in
 * (AFK-10223, part 6): a file of one of its product's repos at a commit on
 * that repo's main, which the hub reads and the run's pod mounts read-only.
 */
export interface ClickOpRunScript {
  repo: string;
  commit: string;
  path: string;
}

/**
 * The delivery a device-code click op carries out (AFK-10226, part 7a of
 * the click ops plan): a terraform-job target whose root signs in by device
 * code, its root's directory and pinned list of changes, and the delivery
 * whose execute filed it and waits on its run. The run's `path` is the
 * root's directory.
 */
export interface ClickOpTerraform {
  target: string;
  directory: string;
  /** The pinned list, a file in the root, as the target names it. */
  expected: string;
  delivery: string;
}

/** Who approved a click op, and when: written once its gate has the approvals its group needs. */
export interface ClickOpApproval {
  at: string;
  by: { id: string; name: string };
  /** The platform's digest as the pane drew it at Approve, a declared one's (AFK-11816) or a built-in's (AFK-12280), on a click op in afk's browser: a driver starts only while the platform still reads so. */
  platform?: string;
}

/**
 * A click op (AFK-10219, part 1 of the click ops plan): what the ops manager
 * files with `file_ask`, held in the ask's `click_op` column. The pane leads
 * with `effect`, then the account it acts as, what it reaches, its undo and
 * the hosts afk's browser goes to, each by name (the Security lead's
 * decision 23), before Approve.
 */
export interface ClickOp {
  /** What is true once it is done, worded for the person deciding. */
  effect: string;
  /** What it touches. */
  reach: string;
  /** Whether and how it can be undone, or that it can't. */
  undo: string;
  /** Where it acts: "GitHub". */
  platform: string;
  /** As whom: "acme-bot". */
  account: string;
  /** The exact hosts afk's browser may reach, the platform's sign-in hosts included. */
  hosts: string[];
  signIn: ClickOpSignIn;
  /** The credential slots afk may fill from a page (part 5), each shaped as a paste slot. */
  keeps: AskKeyPaste[];
  /** The credentials afk may type into a page (part 5). */
  uses: string[];
  /** What a device-code click op's run executes (AFK-10223): absent on any other. */
  run?: ClickOpRunScript;
  /** The Terraform delivery its run carries out (AFK-10226): absent on any other. */
  terraform?: ClickOpTerraform;
  approvers: ClickOpApprovers;
  /**
   * The one write on afk's own Settings it carries (AFK-10224), or null for
   * an act afk's browser or a run does. With one, Approve sends it from the
   * approver's browser, no driver starts, and the pane offers no Do it myself.
   */
  settings?: SettingsWrite | null;
  /** Null until its gate has the approvals it needs. */
  approved: ClickOpApproval | null;
  /**
   * The click op as the store holds it, with the ask's steps and check, as
   * a hash the server works out on each read and never stores. Approve
   * sends the one its pane drew, and the route refuses it once the click op
   * has changed since; it keys the approval gate, so a rewrite starts a
   * fresh one.
   */
  hash: string;
}

/** A click op as its column holds it (AFK-10219): everything but the hash, which each read works out. */
export type StoredClickOp = Omit<ClickOp, "hash">;

/**
 * Where a click op's driver run has got to (AFK-10220): starting, waiting
 * for the approver's sign-in, doing the act, and how it ended. `unchecked`
 * finished but its check didn't pass; `away` saw nobody sign in; `refused`
 * never started, for a reason a Try again would meet again; `lost` had its
 * session or pod end under it, or, for a device-code run, waited out its
 * bound for room in its cell and never started (AFK-11330). A device-code
 * run still `starting` with a `why` is waiting for its cell.
 */
export type ClickOpRunState = "starting" | "signing_in" | "doing" | "done" | "unchecked" | "away" | "stopped" | "refused" | "lost";

export const CLICK_OP_RUN_STATES = ["starting", "signing_in", "doing", "done", "unchecked", "away", "stopped", "refused", "lost"] as const satisfies readonly ClickOpRunState[];

/** The states a run is still going in: it has a driver, or is about to. */
export const CLICK_OP_LIVE_STATES: readonly ClickOpRunState[] = ["starting", "signing_in", "doing"];

/** One line a run shows (AFK-10220): the sign-in, or a press worded by afk's code, with the still afk took after it. */
export interface ClickOpPress {
  id: string;
  at: string;
  /**
   * `check`: afk refused a press on a check a person must pass and handed the
   * approver the screen (AFK-11816), the line naming the check's host;
   * `checked`: they handed it back, still signed in as the line's account.
   */
  kind: "signed_in" | "press" | "check" | "checked";
  /** The browser tool the line was worded from; null on the sign-in's line. */
  tool: string | null;
  line: string;
  /** The still, an asset on the click op; null where none was taken. */
  assetId: string | null;
  /** afk's judge's verdict on a press (AFK-10222, decision 27); null on the sign-in's line and on a press from before the judge. */
  verdict: "allowed" | "refused" | null;
  /** Why the judge, or afk's code before it, said so; null where it gave no verdict. */
  reason: string | null;
  /** The page the press was on as afk read it before it ran; null where afk read none. */
  pageUrl: string | null;
  pageTitle: string | null;
}

/**
 * One driver run of a click op (AFK-10220, decision 27): who pressed for it,
 * its session, where it got to, what afk's code read and did, and each line.
 */
export interface ClickOpRun {
  id: string;
  todoId: string;
  sessionId: string | null;
  state: ClickOpRunState;
  /** Who or what stopped it: a person's Stop, the account afk read, a press afk's judge refused (AFK-10222), or a plan that didn't match its pin (AFK-10226). */
  stopped: ClickOpStop | null;
  stoppedBy: { id: string | null; name: string } | null;
  /** Whoever pressed Approve, Open the sign-in or Try again for it: its sign-in is theirs. */
  approver: { id: string | null; name: string };
  startedAt: string;
  /** When `await_sign_in` stops waiting, while it waits. */
  signInUntil: string | null;
  /** The account afk's code read on the platform after the sign-in, or null before then or where none could be read. */
  accountFound: string | null;
  /** The driver's closing line. */
  result: string | null;
  /** Why it ended as it did, in afk's words: a refusal, a failed check, the account found. */
  why: string | null;
  /** Whether afk signed out of the platform before the driver ended; null until it tried, or where nothing was signed in. */
  signedOut: boolean | null;
  endedAt: string | null;
  presses: ClickOpPress[];
  /** A device-code run's sign-in (AFK-10223): null on a driver's run, and on a run before its code is read. */
  device: ClickOpDeviceSignIn | null;
  /** Whether afk ended the run but couldn't reach its cell to remove its pod (AFK-11329): sent again until the cell takes it. */
  stopUnsent: boolean;
  /**
   * A device-code run's script output (AFK-10227): the last of the lines the
   * script printed, at most `RUN_OUTPUT_CHARS`, redacted before it was
   * kept. Null on a driver's run, and before the script prints anything.
   */
  output: string | null;
  /** A Terraform run's steps as afk read them (AFK-10226): null on any other run, and on one before it signed in. */
  plan: ClickOpPlanReading | null;
  /** The host a check came from while the approver holds the screen to pass it (AFK-11816); null otherwise. */
  check?: string | null;
}

/** Who or what stopped a run. */
export type ClickOpStop = "you" | "account" | "press" | "plan";

/**
 * A Terraform run's steps (AFK-10226, the design's desk-run and
 * desk-stopped-plan boards), each stamped as afk read it: signed in, the
 * plan's changes as `<actions> <address>` lines, each marked where the
 * pinned list names it, the match, the apply, and a fresh plan after it.
 * Names and actions alone, as the pinned list holds them: never a value.
 */
export interface ClickOpPlanReading {
  signedIn: string | null;
  planned: { at: string; lines: { line: string; pinned: boolean }[]; missing: string[] } | null;
  matched: { at: string; match: boolean } | null;
  applying: string | null;
  applied: string | null;
  /** The fresh plan after the apply: clean where it changes nothing. */
  verified: { at: string; clean: boolean } | null;
}

/**
 * What afk keeps of a device-code run (AFK-10223, criterion 9): the user
 * code and the link it read from the run's output, until when the code
 * works, and the script's exit status once it ended. Never a token, and
 * never the script's output.
 */
export interface ClickOpDeviceSignIn {
  /** The code the person enters at the link; null on a code-back sign-in, whose page hands a code back instead (AFK-11666). */
  code: string | null;
  link: string;
  until: string | null;
  exit: number | null;
  /**
   * When the approver's pasted code went to the run, on a code-back sign-in
   * (AFK-11666): absent until then. The code itself is never kept.
   */
  codeSentAt?: string;
}

/** Who handed an ask back: the user from its pane, or the ops manager on its own re-check. */
export type AskHandBackBy = "user" | "ops_manager";

/**
 * An epic (AFK-205, ADR 0025): a group of todos under one piece of intent,
 * with a heading, a pill and a body. Not a todo and not a session — it has no
 * filing place, no state, no transcript, and nothing starts on it.
 */
export interface Epic {
  id: string;
  /**
   * Minted on its home product's prefix from the counter todos and
   * explorations share, so it is unique across the store whichever of the
   * three a ref names, and immutable for life.
   */
  ref: string;
  /**
   * Its home: the product that minted the ref, and whose Todos tab the ref
   * resolves to. Members may sit on any product.
   */
  productId: string;
  /** The container's heading and the pane's — a todo title's length. */
  title: string;
  /** The words its pill says, up to `EXPLORATION_LABEL_MAX`, or null where the pill reads the ref. */
  label: string | null;
  /**
   * The colour its pill wears (AFK-617, ADR 0053): one of the ring's twelve,
   * picked by `pickEpicColour` when it was made and changed only by a person
   * recolouring it. It never moves when another epic opens or closes.
   */
  colour: EpicColour;
  /** Markdown saying what the group is for, or null. */
  body: string | null;
  /**
   * The session that made it, where one did — provenance, with no foreign
   * key, as a todo's `creatorSessionId` is, and read as provenance alone. A
   * Do's questions never reach it: a Do asks the session that filed its todo.
   * Nor does the review of finished work, which is keyed on whoever filed
   * each todo and not on whoever made the group (AFK-305).
   */
  creatorSessionId: string | null;
  createdAt: string;
  /** When the title, label, colour or body last changed; equal to createdAt until then. */
  updatedAt: string;
  /** What done looks like for every member with none of its own — see `Todo.acceptance`. */
  acceptance: string | null;
}

/**
 * An epic's member as its progress counts it (AFK-2107): which todo, and
 * whether it is open. Overview reads only this of a product's live epics.
 */
export type EpicMember = Pick<ListedTodo, "id" | "ref" | "state">;

/**
 * What an epic has come to, counted at every read rather than stored: there
 * is no state column, and an epic is open exactly while `open` is above zero.
 * The same counts wherever the progress line is drawn.
 */
export interface EpicProgress {
  /** Every member, on whatever product. */
  members: number;
  open: number;
  /**
   * Every closed member, won't do included and never named — the numerator
   * of `2 of 5 done`, as an exploration's yield counts (ADR 0020), so a
   * finished epic reads `5 of 5`.
   */
  done: number;
  /** Open members a session is live on right now, in the manager's sense. */
  inFlight: number;
}

/**
 * An epic as a product's payload carries it: itself, its home named, the
 * refs of its members in both states, and its progress — and what its pane
 * draws (AFK-208): who made it, every member as a yield row, and its
 * documents.
 */
export interface ProductEpic extends Epic {
  /** The home product, named — the pane says it where that is not this product. */
  productName: string;
  /** Member refs, each half in list order. */
  members: { open: string[]; closed: string[] };
  progress: EpicProgress;
  /** The session that made it, named and linked as a todo's filer is; null where none did or its row has gone. */
  createdBy: TodoFiledBySession | null;
  /** Every member, open first newest filed first and then closed, as the pane's Todos rows draw them. */
  todos: ExplorationYield[];
  /**
   * What the pane's `Place N +M` presses (AFK-256; AFK-1773): `epicReadyPlan`
   * over the members' whole placings, read once on the server so the pane
   * carries the union of their closures rather than each member's own. Each
   * step names a member by ref, and each need appears once across them.
   */
  place: EpicPlace;
  /** How many members are on products the reader holds no role on (AFK-1131), cut from `members` and `todos`. */
  hiddenTodos?: number;
  /**
   * Each session that filed a member, with the plans and designs it drew
   * (AFK-1318, ADR 0089): an epic owns no documents, so this is where its
   * plans are. Oldest filer first, as the members are listed.
   */
  drawnBy: EpicDrawer[];
  /**
   * The other live epics homed on its product (AFK-617), oldest first — what
   * the recolour swatches name as already wearing a colour.
   */
  neighbours: { ref: string; label: string | null; colour: EpicColour }[];
}

/** An epic's `Place N +M` (AFK-1773): what `epicReadyPlan` reads, by ref. */
export interface EpicPlace {
  /** The N: every member the press puts in the order. */
  count: number;
  /** One press per member, oldest filed first, each with the refs it places along. */
  steps: { ref: string; with: string[] }[];
  /** The needs outside the epic the press places too: the `+M`. */
  extra: TodoNeed[];
  /** The needs that take a decision first, which refuse the press. */
  blockedBy: TodoPlacing["blockedBy"];
}

/**
 * One session that filed a member of an epic, as the epic pane's *Drawn by*
 * lists it (AFK-1318): named and linked as a todo's filer is, with the plans
 * it made, which open in place, and the designs it made plans.
 */
export interface EpicDrawer extends TodoFiledBySession {
  plans: { id: string; title: string }[];
  designs: DesignCard[];
}

/**
 * The epic a todo is in, as a row wears it — the sibling of
 * `TodoFiledBySession`. `href` is its container on its home product.
 */
export interface TodoEpic {
  ref: string;
  title: string;
  /** Its home product (AFK-1131): an epic homed where the reader holds no role is cut from what they're sent. */
  productId: string;
  label: string | null;
  colour: EpicColour;
  href: string;
  /**
   * How far it has come, as `N of M done` — the todo pane's Epic row says it
   * (AFK-215). Counted as `EpicProgress` counts, without its in-flight half.
   */
  members: number;
  done: number;
  /** The epic's own acceptance criteria, where it has any — what a member with none of its own falls back to. */
  acceptance: string | null;
}

/**
 * One end of a needs edge, as a surface draws it (AFK-170, ADR 0019): the todo
 * it names, with just enough to say it beside a ref — and the product it is on,
 * because an edge may cross products.
 *
 * Whether it is met is `isMet` in `needs.ts`, read off `state` and `outcome`
 * here. Nothing on a payload carries the answer, so it cannot go stale.
 */
export interface TodoNeed {
  ref: string;
  id: string;
  title: string;
  state: Todo["state"];
  outcome: TodoOutcome | null;
  productId: string;
  productName: string;
  /** A linked todo's issue, as the todo pane's *Needs* draws it (AFK-2656); absent on every other need. */
  issue?: NeedIssue;
  /**
   * On a product the reader holds no role on (AFK-1131): the ref, title and
   * product are blank and `id` is an opaque key, stable within a server's
   * life, so the reader is told only that it is there and whether it is met.
   * Drawn as a count ("1 item on a product you can't see"), never as a row.
   */
  hidden?: true;
}

/**
 * The issue a need on a linked todo stands for, as board 5 of AFK-2418's
 * design draws it: its key in the tracker, where, its state there and when
 * it last moved, and the replies on it, oldest first.
 */
export interface NeedIssue {
  key: string;
  /** Where it is in the tracker; null on a restricted issue, whose linked todo keeps only where it went. */
  url: string | null;
  /** The tracker as a person names it: Jira, GitHub Issues. */
  tool: string;
  /** The tracker's own word for its state, where the sweep has read one. */
  raw: string | null;
  movedAt: string | null;
  restricted: boolean;
  gone: string | null;
  replies: IssueReply[];
}

/** One reply on afk's issue: the team's under its author's name, or afk's own, posted for a piece of work. */
export interface IssueReply {
  author: string;
  body: string;
  at: string;
  byAfk: boolean;
  /** The work afk's reply was posted for, where it was. */
  forRef: string | null;
}

/** A Roadmap row's state as a todo's placing says it (AFK-1184): upkeep is no row. */
export type PlacingState = "placed" | "held" | "iced" | "upkeep" | "upkeep_unordered";

/**
 * Where an open todo stands in its product's order, and what a press of
 * Place on it meets (AFK-1184, ADR 0084), derived at every read. Place puts
 * the todo's row in the hand order, or the todo in upkeep's, and the rows of
 * the needs in `marks` with it; a non-empty `blockedBy` refuses the press.
 */
export interface TodoPlacing {
  /**
   * Its row: its key, its name, and its state; null for a todo outside every
   * order (a hold). `owner` is where what names the row is (AFK-2033): the
   * product of the epic or the milestone it is named by, set only where that
   * is not the todo's own product, so a reader's cut needs no lookup.
   */
  row: { key: string; name: string; state: PlacingState; place: number | null; owner?: RoleScope } | null;
  /** In the order now: its row placed, or in upkeep's order. */
  queued: boolean;
  /** A person stopped or reopened it, and it waits for their Start (`stoppedAt`). */
  stopped: boolean;
  /** The milestone whose lane pulled it (AFK-2903), by ref: it starts with that milestone, ahead of every row. */
  milestone?: string | null;
  /** Unmet needs, transitively, open, outside the order and not started — oldest filed first. The +N. */
  marks: TodoNeed[];
  /** Needs in that closure that take a human's decision, each with its word — oldest filed first. */
  blockedBy: (TodoNeed & { why: "iced" | "scheduled" | "stopped" | "parked" | "won't do" })[];
  /** Queued, and something in the closure will not finish by itself. */
  stalled: boolean;
}

/**
 * A placing as a list's row carries it (AFK-1769): where its row stands,
 * without the closure Place meets. The closure is a todo's whole chain of
 * unmet needs, so a list carrying it for every row grows as the square of
 * a chain; the pane reads it whole from `GET /api/todos/[id]`.
 */
export type ListedPlacing = Omit<TodoPlacing, "marks" | "blockedBy">;

/** A todo's needs edges, both ways, each list oldest edge first. */
export interface TodoNeeds {
  /** What this todo needs done before it can be started. */
  needs: TodoNeed[];
  /** The todos that need this one. */
  neededBy: TodoNeed[];
  /** On a failed release Verify's open fix: the targets it holds, with what waits on each (AFK-2246). Absent where it holds none. */
  holds?: TargetHold[];
}

/**
 * A delivery target a failed release Verify's open fixes hold (AFK-2246),
 * as a fix todo's pane lists it under *Needed by*: the target, and the open
 * todos whose delivery wait or await names it. Read, never stored: a later
 * review that passes ends it.
 */
export interface TargetHold {
  target: string;
  productId: string;
  productSlug: string;
  /** The failed review whose fixes hold it. */
  reviewId: string;
  waiting: TodoNeed[];
}

/** A todo matched by search_todos, with the match shown in context. */
export interface TodoSearchHit extends Todo {
  /** One line of the title+body, «match» marked, ellipsed at both ends. */
  snippet: string;
}

/**
 * Which of Activity's seven columns a card sits in (AFK-573), worked out from
 * who it waits on and never stored: `activity.ts`'s `columnFor` is the rule.
 *
 * Building → Verifying → Landing → Proving → Done is progress, read left to
 * right: Verifying is a change in its Verify's hands before it lands, Landing
 * a change queued or running on its repo's lander while its Do sleeps
 * (AFK-2290), and Proving landed work waiting on proof (AFK-1747, which gave
 * Verifying's old meaning to Proving). Needs you and
 * Blocked are holds, set to the left and read first: a held card steps out of
 * the flow and rejoins it when the hold lifts. Refine, Design and Implement,
 * the stages a Do once said it had reached (`set_stage`, retired by AFK-574),
 * are all Building now.
 */
export type ActivityColumn = "needs_you" | "blocked" | "building" | "verifying" | "landing" | "proving" | "done";

/** The columns an open todo's card can be in — every one but Done. */
export type OpenActivityColumn = Exclude<ActivityColumn, "done">;

/**
 * What a card says about itself.
 *
 * Three channels that never cross (the design): the ground says whether
 * anything is live, the word at the band's end says whether it needs your
 * hand, and the border says whether it is selected. This is the first two.
 *
 * `parked` is the one worth knowing: on Activity, open, and nothing running
 * on it. It is peach because nothing will move it without you.
 *
 * Three of these are a rest verdict read out (AFK-266). `waiting` is alive
 * and will wake itself, so it keeps the working ground and says the word;
 * `stalled` is peach, because a session that stopped without finishing or
 * asking wants a human; `finished` is a session that delivered and has not
 * been read, which is the one card here painted for *news* rather than for
 * work. Read it and it drops back to `parked` or `done`, because for you that
 * is what it has become.
 */
export type ActivityCardState =
  | "working"
  | "needs_you"
  | "waiting"
  | "stalled"
  | "finished"
  | "parked"
  | "done";

/**
 * The one word a card on Activity says at its band's end (AFK-563), where it
 * says one — and every other surface that reads a todo's place on the board
 * says the same word: the ref's hover card and an epic's member rows.
 *
 * Mostly the card's state read out. Three are not states at all but finer
 * readings of one: `resting` is a parked Do that will move without you,
 * because it rests on the clock or waits on an event it named (AFK-407,
 * AFK-472) — which since AFK-573 is exactly a parked card in Blocked,
 * Landing or Proving. `queued` is a parked Do whose wait is over and which
 * resumes by itself once a slot frees (AFK-4932, the standing's `resumes`),
 * in whichever column it resumes into, Verifying included. A card in
 * Verifying otherwise says its round instead (AFK-1747, `verifyWord`). A parked card in Needs you says `parked`, whatever it waits
 * on: the sitting, an ask, a park put to its filer. `compacting` is
 * a working session whose turn is a compaction (AFK-480), which can run for
 * minutes with nothing new in the transcript.
 *
 * `working` and `needs_you` have none: the card's ground says those.
 */
export type ActivityWord =
  | "waiting"
  | "stalled"
  | "finished"
  | "parked"
  | "resting"
  | "queued"
  | "compacting";

/**
 * Where an open todo is (AFK-563) — the one state its ref's hover card names.
 *
 * It words `standingOf`'s answer (`todoPlace`, `standing.ts`, AFK-2011), so
 * its precedence is the standing's: on Activity, its column and the card's
 * word; else stopped, iced, scheduled with its day, a hold (AFK-525),
 * awaiting or its needs; in its product's order (`ready`, its key since it
 * was the Ready mark; AFK-1184), or waiting on its readiness check there;
 * else the backlog. A sent-back ask says so (AFK-864).
 */
export type TodoPlace =
  | { on: "activity"; column: OpenActivityColumn; word: ActivityWord | null }
  | { on: "scheduled"; day: string }
  | { on: "iced" }
  | { on: TodoHold; sentBack?: true; amends?: AmendedDocument; agreement?: true }
  /** In the order and yet to start: `upNext` while it is in its product's Up next (AFK-3593). */
  | { on: "ready"; upNext?: true }
  /**
   * Off Activity and waiting before anything starts it (AFK-2011): stopped, on a condition, on its needs, or on its readiness check.
   * `by`: a stop's person, where one was recorded (AFK-5674).
   */
  | { on: "waiting"; why: "stopped" | "awaiting" | "needs" | "checking"; by?: string }
  | { on: "backlog" };

/**
 * What a todo nobody is on waits on before it is work (AFK-1180): an event
 * inside afk, a fixed check, or a written condition. Beside it, as before,
 * a need waits on another todo and `surfacesOn` on a date. The parked Do's
 * own wait is `TodoWait`, below.
 */
export type TodoAwait =
  /** The board running a release that carries `commit`, or one descended from it; `impossible` says why it never will, where the await sweep found the commit on no main of afk's (AFK-11130). */
  | { kind: "install"; commit: string; impossible?: string }
  /** Colima's VM booting after `after`: retired with Colima (AFK-2282), read from the store only and met at once. */
  | { kind: "colima_restart"; after: string }
  /** One of asks' fixed checks passing (`ask-check-sweep.ts`): a Key Vault secret, or a credential on a card. */
  | { kind: "check"; check: Exclude<AskCheck, { kind: "assembly" }> }
  /** Anything no check can read: a person or the filer lifts it, and its filer is asked about it once its re-check date passes, or at once without one (AFK-1537). */
  | { kind: "written"; condition: string }
  /** A delivery target of the todo's product carrying a commit (AFK-1650): `delivery-wait.ts` reads it. */
  | ({ kind: "delivery" } & DeliveryWaitSpec)
  /**
   * An occurrence afk records coming after `after`, when the wait was written (AFK-11122): `occurrence-wait.ts` reads it.
   * `impossible` says why it never will, where the await sweep found what it names gone (AFK-11802).
   */
  | ({ kind: "occurrence"; impossible?: string } & OccurrenceWaitSpec);

/** The delivery states an occurrence wait's `judgement` can name: the ones a delivery ends or is held in. */
export const JUDGEMENT_STATES = ["refused", "declined", "delivered", "failed", "interrupted"] as const;
export type JudgementState = (typeof JUDGEMENT_STATES)[number];

/**
 * An occurrence afk records (AFK-11122), each read from its own record:
 * - `serves`: a probe of one of the product's delivery targets answering a
 *   version that carries `repo` at `commit` (`place_readings`);
 * - `alert`: one of the product's alert groups, from a source of `source`'s
 *   kind (and `label`, where given), going bad (`alert_group_states`);
 * - `judgement`: a delivery to `target` judged into `state`, its judgement
 *   holding `words` where given, as a refused fence rollback is (`deliveries`);
 * - `route`: a reading of afk's own route, by `method` where given (`route_readings`);
 * - `export`: an Admin's export of the product's record of changes (`audit_decisions`).
 */
export type Occurrence =
  | { on: "serves"; target: string; repo: string; commit: string }
  | { on: "alert"; source: string; label?: string }
  | { on: "judgement"; target: string; state: JudgementState; words?: string }
  | { on: "route"; route: string; method?: string }
  | { on: "export" };

/** What an occurrence wait names: the occurrence, and the moment it was written, after which one must come. */
export interface OccurrenceWaitSpec {
  occurrence: Occurrence;
  after: string;
}

/**
 * What a delivery wait names (AFK-1650): met once the newest delivered
 * delivery to `target` runs `repo` at `commit` (its full sha) or a commit
 * descended from it. `by` is the todo whose work delivers it, by its ref:
 * who makes it happen, for the wait's line. `own` is stamped where the
 * commit is one the waiting todo's own landing landed (AFK-2356): its work
 * is through and the delivery is its proof, so the card sits in Proving.
 * The platform computes it when the wait is written, never from a tool's
 * input.
 */
export interface DeliveryWaitSpec {
  target: string;
  repo: string;
  commit: string;
  by?: string;
  own?: true;
}

/** A Do's sandbox copies a `copy` wait can name (AFK-10914): its full copy, its second, its kind copy. */
export const COPY_WAIT_NAMES = ["copy", "copy2", "kind"] as const;
export type CopyWaitName = (typeof COPY_WAIT_NAMES)[number];

/**
 * What a parked Do waits on, named in a form the platform can act on
 * (AFK-472): a todo closing, whatever its outcome; a named session's
 * message, which the platform delivers by reviving the Do; or a tier's
 * `/health` reporting a commit, or one descended from it. A clock is
 * `rest_until`'s, on `restAt`.
 *
 * A wait on an answer, a delivery, a health URL, an install, an occurrence
 * whose subject is gone, or a todo or needs reaching an issue afk can no
 * longer follow, may carry `impossible`: the park sweep found nothing can
 * meet it any more (AFK-1924, AFK-2733, AFK-2656, AFK-11130, AFK-11802),
 * wrote why, and stamped it met so its Do is revived to hear that.
 */
export type TodoWait =
  | { kind: "todo"; todoId: string; ref: string; impossible?: string }
  | { kind: "session"; name: string }
  | { kind: "health"; url: string; commit: string; impossible?: string }
  /**
   * The questions this Do deferred to the sitting (AFK-528): revived, with
   * the answer, when the user answers one on the stage.
   */
  | { kind: "sitting"; impossible?: string }
  /**
   * The questions this Do stored for a user who was not in its turn, on a
   * product with no sitting (AFK-588): the sitting wait's twin, revived with
   * the answer when the user answers its stored card.
   */
  | { kind: "card"; impossible?: string }
  /**
   * The questions held for a role that couldn't be reached (AFK-555):
   * revived when the role answers or forwards them. `role` is what the role
   * is called, e.g. "ops manager".
   */
  | { kind: "role"; role: string; impossible?: string }
  /**
   * The questions held for the session they were routed to (AFK-589): out
   * with an origin that is not a role for `ROUTE_PARK_MS` unanswered, so the
   * Do gave its slot back. Revived when that session answers or forwards
   * them, or rests without settling them. `name` is how the board names it,
   * its ref where it has one.
   */
  | { kind: "origin"; sessionId: string; name: string; impossible?: string }
  /**
   * A change of this Do's held for the Security lead's verdict (AFK-2863):
   * a landing `land` held, or an allow-list change `set_egress` held.
   * Revived with the verdict. `amendment` is the trust todo a widening waits
   * on, while the user's answer to it is what the change waits on. `draft`
   * is the trust todo carrying the Security standard's first draft, while a
   * person accepting it is what the change waits on, since nothing is judged
   * before then (AFK-5356).
   */
  | { kind: "guardrail"; holdId: string; amendment?: { ref: string; title: string }; draft?: { ref: string; title: string }; impossible?: string }
  /**
   * The reviewing roles' verdicts on a repo's commits (AFK-1588): revived
   * when every commit in the reviewed range up to `through` has a pass from
   * each role in `roles`, or at once on a fail there, which the park sweep
   * writes into `failed` (the gate's own line, quoted back on revival).
   */
  | { kind: "verdicts"; repo: string; through: string; roles: ReviewerRole[]; failed?: string }
  /**
   * The Do's Verify (AFK-1746): a round queued on its branch head, revived
   * once the Verify records its verdict, which `outcome` then says, with
   * `said`, the verdict as the Do hears it. A `lapsed` round ended without
   * recording one, and counts for nothing.
   */
  | { kind: "verify"; verificationId: string; repo: string; branch: string; round: number; outcome?: VerificationOutcome; said?: string }
  /**
   * The Do's own landing (AFK-2290): `land`'s confirming call parks the Do
   * on it rather than holding the call. The lander writes `landed`, the
   * commit it pushed, at the push, and meets the wait once the landing ends:
   * at the restart's end where the repo has runs to restart, at the push
   * where it has none, and at every other end. `outcome` is how it ended and
   * `said` what the Do hears of it, as a verify wait's are.
   */
  | { kind: "landing"; landingId: string; repo: string; branch: string; landed?: string; outcome?: LandingWaitOutcome; said?: string }
  /**
   * The Accepts its todo's journeys and still owe before it lands (AFK-5505):
   * recorded at `head` of the branch, revived once every one is accepted, or
   * one is redirected, fails or changed. `outcome` says which, and `lines`
   * where each journey and still stood then, which the revival words.
   */
  | { kind: "accepted"; repo: string; branch: string; head: string; outcome?: "accepted" | "needs_you"; lines?: string[] }
  /**
   * Its turn for room in its cell for a pinned copy or its own environment
   * (AFK-5080), once a call was refused for room: the place `holder`
   * (`session:<id>`) held in `cellId`'s line, from its first ask at `since`,
   * for `need` (disks on the environments pool, or one place in a cell
   * admitted by its budget). Revived once the room fits it and every need
   * ahead of it.
   */
  | { kind: "room"; cellId: string; holder: string; since: string; need: number; local?: { cpuMillis: number; memoryBytes: number; diskBytes: number } }
  /**
   * Its own full or kind copy in the sandbox (AFK-10914), while it is queued
   * or being made: `group` the copy's, `name` the one `pinned_copy`'s `end`
   * takes. The park sweep writes the copy's `state` and its `place` in the
   * sandbox's queue onto it where they change, and meets it once the copy is
   * ready, has failed or is gone, which `outcome` says. While a Do waits on
   * it, its full copies' holder is not read as resting.
   */
  | { kind: "copy"; group: string; name: CopyWaitName; state?: "queued" | "making" | "installing"; place?: number | null; outcome?: "ready" | "failed" | "gone" }
  /** A delivery target carrying a commit (AFK-1650), as a todo's own wait names it. */
  | ({ kind: "delivery"; impossible?: string } & DeliveryWaitSpec)
  /**
   * What a Backlog todo can wait on (`TodoAwait`), for a parked Do
   * (AFK-2247): the same five, met as the await sweep meets them, a written
   * condition never by itself. `recheckOn` is the day by which someone
   * should look at it again, as `todos.await_recheck_on` is a Backlog
   * wait's: it goes with the wait, and a written one carries it.
   */
  | ({ kind: "install"; commit: string; impossible?: string } & RecheckOn)
  | ({ kind: "colima_restart"; after: string } & RecheckOn)
  | ({ kind: "check"; check: Exclude<AskCheck, { kind: "assembly" }> } & RecheckOn)
  | ({ kind: "written"; condition: string } & RecheckOn)
  | ({ kind: "occurrence"; impossible?: string } & OccurrenceWaitSpec & RecheckOn)
  /**
   * The todo's own needs (AFK-1921): met once every need written since its
   * card last went on Activity has closed, which `listDueRests` reads. A Do
   * parks on one by adding a need to its own todo, or by `wait_for` on a
   * todo, which writes the same need; a need anyone adds while it is parked
   * joins it, and one closed as won't do revives it to re-plan.
   */
  | { kind: "needs"; impossible?: string };

/** A parked Do's re-check date on a wait it shares with the Backlog (AFK-2247): `YYYY-MM-DD`. */
export interface RecheckOn {
  recheckOn?: string;
}

/**
 * `held`: it changes a guardrail file and waits for the Security lead's
 * verdict (AFK-1004, AFK-2863); `declined`: exactly that change was declined.
 * On a repo that lands through pull requests (AFK-10411), `in_review`: its
 * gates passed and its pull request is open on GitHub, still in flight but
 * out of the repo's queue; `merged`: a merge on GitHub put something on
 * main other than exactly what afk checked, so none of it is afk's landing.
 */
export type LandingState = "queued" | "running" | "in_review" | "landed" | "opened" | "nothing" | "conflict" | "failed" | "interrupted" | "held" | "declined" | "merged";

/**
 * How a landing a Do waited on ended (AFK-2290): its own end, or `gone`
 * where its row went without the lander writing an end. A wait met before
 * AFK-10549 may read `restarted`, `restart_held` or `restart_failed`, how
 * integration's restart after the push ended: `landedOutcome` reads each as
 * `landed`.
 */
export type LandingWaitOutcome = Exclude<LandingState, "queued" | "running" | "in_review" | "landed"> | "landed" | "gone";

/** A stored landing wait's outcome, with one met at integration's restart (AFK-2280) read as `landed`. */
export function landedOutcome(outcome: string | undefined): LandingWaitOutcome | undefined {
  return outcome === "restarted" || outcome === "restart_held" || outcome === "restart_failed" ? "landed" : (outcome as LandingWaitOutcome | undefined);
}

export type VerificationOutcome = Extract<VerificationState, "passed" | "sent_back" | "lapsed">;

/**
 * Whether a Do on this todo starting now is new work (AFK-4037): no
 * incident, and no start of it has failed, since a retried start is admitted
 * as a revive is. A cell's hand-over reads it for its placement, and the
 * ready sweep for the promise of room it makes a start (AFK-8991).
 */
export function freshTodo(todo: Pick<Todo, "incidentAt" | "startFailures">): boolean {
  return todo.incidentAt === null && todo.startFailures === 0;
}

/**
 * Whether a todo's wait is a change Verify's round met by its verdict, a pass
 * or a send-back (AFK-6071, AFK-6072): the Do it revives comes back into the
 * room its round held. A lapsed round hands nothing on.
 */
export function metByVerdict(wait: TodoWait | null | undefined): boolean {
  return wait?.kind === "verify" && (wait.outcome === "passed" || wait.outcome === "sent_back");
}

/**
 * The session that filed a todo, named and linked — its ref beside its title
 * where it is an exploration minted one (AFK-174), and null for a todo session
 * or an exploration from before refs, which reads by its title alone.
 */
export interface TodoFiledBySession {
  ref: string | null;
  /**
   * The ref of the todo a Do or a Chat is on (AFK-1836): a session at a todo
   * mints no ref of its own, so a byline names it by its todo's. Absent for a
   * session at a product or a client.
   */
  todoRef?: string | null;
  /** Its id — what Activity selects its card by, where a pill opens it in place (AFK-187). */
  sessionId: string;
  title: string;
  href: string | null;
  /** The scope it is at (AFK-1131): what a reader's sight is checked against; null where it has gone. */
  scope?: RoleScope | null;
  /**
   * A session on a product the reader holds no role on (AFK-1131): its ref,
   * title, link and id are blank, and it is said as "a session on a product
   * you can't see".
   */
  hidden?: true;
}

/**
 * One todo and where it is now — a row of an epic's Todos in its pane
 * (AFK-208). The name is from when it was a row of an exploration's yield on
 * Activity, which AFK-216 took off the board.
 */
export interface ExplorationYield {
  todo: ListedTodo;
  /** Its product, named; null where the product has gone. */
  product: { id: string; name: string } | null;
  /** Where the todo lives: its product's Todos tab, with it selected. */
  href: string | null;
  /**
   * Its card on Activity — the column and what the card says — or null where it has none: never put on Activity, or gone
   * from Done.
   */
  line: { column: ActivityColumn; state: ActivityCardState; word: ActivityWord | null } | null;
  /** A session is live on it, whatever the job — what stops a second start. */
  live: boolean;
  /** What it needs done first — what holds its Start back, as the pane's is (AFK-172). */
  needs: TodoNeed[];
  /**
   * Its placing (AFK-1184): where its row stands, and how much a press of its
   * Place brings along, counted rather than named (AFK-1773). The row's Place
   * reads what that is from `GET /api/todos/[id]` when it is used.
   */
  placing: YieldPlacing;
}

/**
 * A yield row's placing (AFK-1773): a list's, with what its Place button
 * draws before it is used. The closure Place meets is a todo's whole chain of
 * unmet needs, so a list naming it for every row grows as the square of a
 * chain; this counts it instead.
 */
export interface YieldPlacing extends ListedPlacing {
  /** How many needs the closure holds, placed along or refusing: the button's `+N`. */
  comes: number;
  /** A need in the closure takes a decision first, so a press is refused. */
  blocked: boolean;
  /** Where its row is stalled: the refs of its own needs in the closure, which its needs mark names first. */
  stalledOn?: string[];
}

/**
 * A Verify round (AFK-1746): a session of its own that reviews a Do's pushed
 * branch against the todo, its plan and design, the product's policies and
 * the Do's proof, before `land` lets it through. It names the todo without
 * being a session on it, so a todo keeps one Do.
 */
export type VerificationState = "queued" | "running" | "passed" | "sent_back" | "lapsed";

/**
 * What a design looks like wherever it is listed or linked (AFK-846): its
 * title, the version shown, one board, that board's still where it has one,
 * and where it opens. The `design:` card in markdown, a todo's and an epic's
 * pane, and an exploration's details pane all draw this one shape.
 */
export interface DesignCard {
  id: string;
  title: string;
  version: number;
  latest: number;
  /** Pinned by the link rather than following the latest. */
  pinned: boolean;
  board: { file: string; title: string; w: number; h: number } | null;
  boards: number;
  still: string | null;
  href: string;
  updatedAt: string;
}
