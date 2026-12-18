import { verifyWaitWords } from "./domain/chrome-status";
import { ROLE_LABEL, type ReviewerRole } from "./domain/jobs";
import { type WaitChain } from "./domain/route-contracts";
import { waitOnAskWords } from "./domain/person-state";
import { landedOutcome, type ActivityColumn, type LandingWaitOutcome, type Todo, type TodoAwait, type TodoHold, type TodoWait, type VerificationOutcome } from "./domain/todos";
import { CONDITIONS, deliveryWaitWords, occurrenceLead, occurrenceWaitPhrase, sayAwait, type ConditionKind } from "./awaits";

export { deliveryWaitWords };

/**
 * Each kind of `TodoWait` as one entry (AFK-2017): what a card calls it,
 * what a queued card leads with once it is over, its Activity column, which
 * of `waitHoldRefusal`'s families it is in, and whether a stale park on it is
 * put to its filer. Keyed by the union, so a new kind fails tsc until it says
 * all of them, and nothing that reads it has a default to fall into.
 *
 * Three kinds of wait arrived in three days, each a case in five switches,
 * two of which fell through to "Blocked" and "The wait is over" for a kind
 * they left out. What the revival tells a Do stays in `wakes.ts`, keyed by the
 * same kinds, where the prose checks read it; what meets a wait is the park
 * sweep's `PARK_READERS`, which for the five kinds a Backlog todo shares
 * read their records in `awaits.ts`'s `CONDITIONS`, as their person's-act
 * mark here does (AFK-2556); and what a reader may not see of one is
 * `ref-sight.ts`'s, as guardrail code.
 *
 * Pure and store-free: the board card reads it in the browser.
 */

/** Every `TodoWait` kind, in one list the suite holds the records to. */
export const TODO_WAIT_KINDS = [
  "todo",
  "session",
  "health",
  "sitting",
  "card",
  "role",
  "origin",
  "guardrail",
  "verdicts",
  "verify",
  "landing",
  "accepted",
  "room",
  "copy",
  "delivery",
  "install",
  "colima_restart",
  "check",
  "written",
  "occurrence",
  "needs",
] as const;

export type TodoWaitKind = TodoWait["kind"];

// The list and the union are the same set, both ways.
type Missing = Exclude<TodoWaitKind, (typeof TODO_WAIT_KINDS)[number]>;
type Extra = Exclude<(typeof TODO_WAIT_KINDS)[number], TodoWaitKind>;
const listIsTheUnion: [Missing, Extra] extends [never, never] ? true : never = true;
void listIsTheUnion;

/** One kind's wait. */
export type WaitOf<K extends TodoWaitKind> = Extract<TodoWait, { kind: K }>;

/**
 * Which of `waitHoldRefusal`'s answers a wait gets on a todo that others
 * need (AFK-939, AFK-1163): none (`never`, the Verify that is part of landing
 * the work), the todo one, the proof one (move the proof into a todo of its
 * own), or the answer one (send a file-only loose end as a draft).
 */
export type WaitHoldFamily = "never" | "todo" | "proof" | "answer";

export interface WaitKind<W extends TodoWait> {
  /**
   * What a card says it is waiting on: `SHOP-12 closing`. A person's act
   * reads `whose` before it (AFK-13961): "your", "Bo Lind's", or "an" where
   * nobody is named; "your" unless the caller says whose.
   */
  label: (wait: W, whose?: string) => string;
  /** What a queued card leads with once it is over: `SHOP-12 closed`. */
  lead: (wait: W) => string;
  /** Its Activity column while it waits (`columnFor`). */
  column: ActivityColumn;
  /** Its column instead where its chain ends at a person's act (`waitChainsFor`, AFK-1923). */
  columnWhenHeld?: ActivityColumn;
  /** Its column instead while a widening's amendment, or the standard's first draft, waits on the user (a `guardrail` wait with `amendment`, AFK-2863, or `draft`, AFK-5356). */
  columnWhenWidening?: ActivityColumn;
  /** Its column instead where the wait is on the todo's own landed commit (a `delivery` wait stamped `own`, AFK-2356): landed, and its delivery the proof. */
  columnWhenOwn?: ActivityColumn;
  /**
   * The column its card sits in once the wait is met and its Do is queued
   * for a slot (AFK-4932): the step the Do resumes into, from what met it.
   * Required, so a new kind says where its queued card goes or fails tsc.
   */
  resumesInto: (wait: W) => QueuedColumn;
  /**
   * Present exactly where a Do parked on it waits on a person's act, which
   * only a person lifts (AFK-1923): what a card behind it says it is behind,
   * `your answer on AFK-809`, with `whose` as `label` takes it (AFK-13961).
   * Activity's chain ends there, and the stuck check reads the same fact.
   */
  personsAct?: (ref: string, whose?: string) => string;
  holds: WaitHoldFamily;
  /** What a hold refusal says it waits on: `word from afk/do/AFK-9`. */
  heldOn: (wait: W) => string;
  /**
   * Whether a park on it past a day is put to the todo's filer (AFK-472).
   * Not where the filer can do nothing about it: the user's own answer, a
   * role the platform keeps trying, or the filer itself (AFK-528, AFK-588,
   * AFK-555, AFK-589).
   */
  surfacesToFiler: boolean;
  /** Retired, and by what: nothing meets one, so the park sweep meets a stored one at once and its revival says why. */
  retired?: string;
}

/** Whose verdicts a verdicts wait waits on (AFK-1588): "Security lead's", "Tech lead's and Security lead's". */
export function rolesWords(roles: readonly ReviewerRole[]): string {
  return roles.length ? roles.map((r) => `${ROLE_LABEL[r]}'s`).join(" and ") : "the reviewers'";
}

/** How a landing a Do waited on ended, as a queued card leads with it (AFK-2290): `landed afk 9d41c7b`, `its landing failed`. */
function landingLead(w: WaitOf<"landing">): string {
  switch (landedOutcome(w.outcome)) {
    case "landed":
      return w.landed ? `landed ${w.repo} ${w.landed.slice(0, 7)}` : `landed on ${w.repo}`;
    case "nothing":
      return `${w.repo}'s main already had it`;
    case "conflict":
      return "the landing met a conflict";
    case "held":
      return "the landing is held for the Security lead's verdict";
    case "declined":
      return "the landing was declined";
    case "failed":
      return "the landing failed";
    default:
      return "the landing ended";
  }
}

function healthLabel(wait: WaitOf<"health">): string {
  let host = wait.url;
  try {
    host = new URL(wait.url).host;
  } catch {}
  return `${host} at ${wait.commit.slice(0, 7)}`;
}

function verdictsLabel(wait: WaitOf<"verdicts">): string {
  return `${rolesWords(wait.roles)} verdicts on ${wait.repo} up to ${wait.through.slice(0, 7)}`;
}

/** A check wait as a card names it (AFK-2247): `the secret X in Key Vault Y`, `X on the product's Credentials card`. */
function checkLabel(wait: WaitOf<"check">): string {
  const check = wait.check;
  // Cut for a reader outside its product (`ref-sight.ts`): it names nothing.
  if (check.kind === "credential" && !check.name) return "a credential check";
  if (check.kind === "key_vault_secret") return `the secret ${check.secret} in Key Vault ${check.vault}`;
  return `${check.name} on ${check.scope === "client" ? "the client's" : "the product's"} Credentials card`;
}

/** A copy wait as a card names it (AFK-10914): `a kind copy, 2nd in the sandbox's queue`. */
function copyWaitWords(wait: WaitOf<"copy">): string {
  const which = wait.name === "kind" ? "a kind copy" : wait.name === "copy2" ? "a second full copy" : "a full copy";
  if (wait.state === "queued" && wait.place) return `${which}, ${ordinal(wait.place)} in the sandbox's queue`;
  if (wait.state === "making") return `${which} in the sandbox, while afk makes the cluster`;
  if (wait.state === "installing") return `${which} in the sandbox, being installed`;
  return `${which} in the sandbox`;
}

/** 1st, 2nd, 3rd, 4th … 11th, 12th, 13th, 21st. */
function ordinal(n: number): string {
  const teen = n % 100 >= 11 && n % 100 <= 13;
  const suffix = teen ? "th" : n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th";
  return `${n}${suffix}`;
}

const USERS_ANSWER = "the user's answer";

/** A shared kind's `personsAct` words, present exactly where its record in `CONDITIONS` marks it a person's act (AFK-2556). */
function personsActOf(kind: ConditionKind, words: (ref: string) => string): ((ref: string) => string) | undefined {
  return CONDITIONS[kind].personsAct ? words : undefined;
}

/** The columns a queued card sits in (AFK-4932): the steps a Do resumes into. Never Blocked, nor Waiting on people. */
export type QueuedColumn = Extract<ActivityColumn, "building" | "verifying" | "landing" | "proving">;

/** Where a Do queued after its Verify resumes (AFK-4932): landing a pass, fixing what came back, asking again after a lapse. */
const VERIFY_RESUMES: Record<VerificationOutcome, QueuedColumn> = {
  passed: "landing",
  sent_back: "building",
  lapsed: "verifying",
};

/** Where a Do queued after its landing resumes (AFK-4932): proving what landed, waiting on a held one's verdict, else fixing it. */
const LANDING_RESUMES: Record<LandingWaitOutcome, QueuedColumn> = {
  landed: "proving",
  nothing: "proving",
  // A merge on GitHub afk didn't check as its landing (AFK-10411): the change is on main there all the same.
  merged: "proving",
  held: "landing",
  conflict: "building",
  failed: "building",
  declined: "building",
  gone: "building",
  opened: "building",
  interrupted: "building",
};

/** A met wait the park sweep found could never be met (AFK-1924): its Do resumes to re-plan. */
function impossibleOr(column: QueuedColumn): (wait: { impossible?: string }) => QueuedColumn {
  return (wait) => (wait.impossible ? "building" : column);
}

const BUILDING = (): QueuedColumn => "building";

/** What a queued card leads with where the park sweep found its wait can't be met (AFK-1924). */
const CANNOT_HAPPEN = "The wait can no longer be met";

/**
 * What a Backlog todo's Waits-on line adds where the await sweep found its
 * install's commit is on no main of afk's (AFK-11130). Fixed: the why, with
 * what to wait on instead, reaches agents alone.
 */
export const CANT_LIFT = "which can never lift, since no install of afk will carry it";

/** What the Waits-on line adds where the await sweep found what an occurrence wait names gone (AFK-11802): fixed, as `CANT_LIFT` is. */
export const CANT_OCCUR = "which can never lift, since what it names is gone";

/** A Backlog todo's wait as a screen's Waits-on line says it: `sayAwait`'s words, and that it can never lift where the await sweep found so. */
export function waitsOnWords(wait: TodoAwait): string {
  if (wait.kind === "install" && wait.impossible) return `${sayAwait(wait)}, ${CANT_LIFT}`;
  if (wait.kind === "occurrence" && wait.impossible) return `${sayAwait(wait)}, ${CANT_OCCUR}`;
  return sayAwait(wait);
}

export const WAIT_KINDS: { [K in TodoWaitKind]: WaitKind<WaitOf<K>> } = {
  todo: {
    label: (w) => `${w.ref} closing`,
    lead: (w) => (w.impossible ? CANNOT_HAPPEN : `${w.ref} closed`),
    column: "blocked",
    resumesInto: BUILDING,
    columnWhenHeld: "needs_you",
    holds: "todo",
    heldOn: (w) => w.ref,
    surfacesToFiler: true,
  },
  session: {
    label: (w) => `a message from ${w.name}`,
    lead: (w) => `${w.name} has written`,
    column: "blocked",
    resumesInto: BUILDING,
    columnWhenHeld: "needs_you",
    holds: "proof",
    heldOn: (w) => `word from ${w.name}`,
    surfacesToFiler: true,
  },
  health: {
    label: healthLabel,
    lead: (w) => (w.impossible ? CANNOT_HAPPEN : `${w.commit.slice(0, 7)} is live`),
    column: "proving",
    resumesInto: impossibleOr("proving"),
    holds: "proof",
    heldOn: (w) => `${w.url} reaching ${w.commit.slice(0, 7)}`,
    surfacesToFiler: true,
  },
  sitting: {
    label: () => "the sitting's answers",
    lead: (w) => (w.impossible ? CANNOT_HAPPEN : "Answers saved"),
    column: "needs_you",
    resumesInto: BUILDING,
    holds: "answer",
    heldOn: () => USERS_ANSWER,
    surfacesToFiler: false,
    personsAct: (ref, whose = "your") => `${whose} answer on ${ref}`,
  },
  card: {
    label: (_, whose = "your") => `${whose} answer in the Inbox`,
    lead: (w) => (w.impossible ? CANNOT_HAPPEN : "Answers saved"),
    column: "needs_you",
    resumesInto: BUILDING,
    holds: "answer",
    heldOn: () => USERS_ANSWER,
    surfacesToFiler: false,
    personsAct: (ref, whose = "your") => `${whose} answer on ${ref}`,
  },
  role: {
    label: (w) => `the ${w.role}'s answers`,
    lead: (w) => (w.impossible ? CANNOT_HAPPEN : `the ${w.role} has answered`),
    column: "blocked",
    resumesInto: BUILDING,
    holds: "answer",
    heldOn: (w) => `the ${w.role}'s answer`,
    surfacesToFiler: false,
  },
  origin: {
    label: (w) => `${w.name}'s answer`,
    lead: (w) => (w.impossible ? CANNOT_HAPPEN : `${w.name} has answered`),
    column: "blocked",
    resumesInto: BUILDING,
    holds: "answer",
    heldOn: (w) => `${w.name}'s answer`,
    surfacesToFiler: false,
  },
  guardrail: {
    label: (w, whose = "your") =>
      w.amendment
        ? `${whose} answer to the Security standard amendment ${w.amendment.ref}: ${w.amendment.title}`
        : w.draft
          ? `a person accepting the Security standard's first draft ${w.draft.ref}: ${w.draft.title}`
          : "the Security lead's verdict on the held change",
    lead: (w) => (w.impossible ? CANNOT_HAPPEN : "the Security lead's verdict is in"),
    column: "blocked",
    resumesInto: BUILDING,
    columnWhenWidening: "needs_you",
    holds: "answer",
    heldOn: (w) => (w.amendment ? `the user's answer to ${w.amendment.ref}` : w.draft ? `a person accepting ${w.draft.ref}` : "the Security lead's verdict"),
    surfacesToFiler: false,
  },
  verdicts: {
    label: verdictsLabel,
    lead: (w) => (w.failed ? `a commit up to ${w.through.slice(0, 7)} failed review` : `${w.through.slice(0, 7)} passed review`),
    column: "blocked",
    resumesInto: BUILDING,
    holds: "proof",
    heldOn: verdictsLabel,
    surfacesToFiler: true,
    retired: "AFK-1751 retired per-commit review",
  },
  verify: {
    label: (w) => verifyWaitWords(w.round),
    lead: (w) => (w.outcome === "passed" ? "the Verify passed" : w.outcome === "sent_back" ? "the Verify sent it back" : "the Verify ended"),
    column: "verifying",
    resumesInto: (w) => (w.outcome ? (VERIFY_RESUMES[w.outcome] ?? "verifying") : "verifying"),
    holds: "never",
    heldOn: (w) => verifyWaitWords(w.round),
    surfacesToFiler: true,
  },
  // AFK-2290: the confirming `land` call parks a Do on its landing, as its Verify does.
  landing: {
    label: (w) => `the landing on ${w.repo}`,
    lead: landingLead,
    column: "landing",
    resumesInto: (w) => LANDING_RESUMES[landedOutcome(w.outcome) ?? "gone"] ?? "building",
    holds: "never",
    heldOn: (w) => `the landing on ${w.repo}`,
    surfacesToFiler: true,
  },
  // AFK-5505: a Do whose todo names journeys or a still parks on their Accepts before it lands.
  accepted: {
    // An Accept is every steerer's own (AFK-13961): only a line naming nobody, a missed revive's, says otherwise.
    label: (w, whose) => `${whose === "an" ? "an" : "your"} Accept of the journeys and still on ${w.repo}`,
    lead: (w) => (w.outcome === "accepted" ? "the journeys and still are accepted" : "a journey or still needs the Do"),
    column: "needs_you",
    resumesInto: BUILDING,
    holds: "never",
    heldOn: (w) => `the Accept of the journeys and still on ${w.repo}`,
    surfacesToFiler: false,
    personsAct: (ref) => `your Accept of ${ref}'s journeys in your Inbox`,
  },
  // AFK-5080: a Do refused a copy for room in its cell parks on its turn in the cell's line.
  room: {
    label: () => "room in the cell for a copy",
    lead: () => "the cell has room for the copy",
    column: "blocked",
    resumesInto: BUILDING,
    holds: "never",
    heldOn: () => "room in the cell for a copy",
    surfacesToFiler: false,
  },
  // AFK-10914: a Do parks on its own sandbox copy while it queues or is being made, and keeps it.
  copy: {
    label: copyWaitWords,
    lead: (w) => (w.outcome === "failed" ? "the sandbox copy failed" : w.outcome === "gone" ? "the sandbox copy has ended" : "the sandbox copy is ready"),
    column: "blocked",
    resumesInto: BUILDING,
    holds: "never",
    heldOn: copyWaitWords,
    surfacesToFiler: false,
  },
  delivery: {
    label: deliveryWaitWords,
    lead: (w) => (w.impossible ? CANNOT_HAPPEN : `${w.target} carries ${w.repo} ${w.commit.slice(0, 7)}`),
    column: "blocked",
    resumesInto: (w) => (w.impossible ? "building" : w.own ? "proving" : "building"),
    columnWhenHeld: "needs_you",
    columnWhenOwn: "proving",
    holds: "proof",
    heldOn: deliveryWaitWords,
    surfacesToFiler: true,
    personsAct: personsActOf("delivery", (ref) => `a delivery on ${ref}`),
  },
  // What a Backlog todo can wait on, for a parked Do (AFK-2247). The one
  // that is the user's press (`CONDITIONS`' `personsAct`) sits in Needs you;
  // a park past a day on any of them still goes to the filer, who has the
  // ops manager place the card.
  install: {
    label: (w) => `an install carrying ${w.commit.slice(0, 7)}`,
    lead: (w) => (w.impossible ? CANNOT_HAPPEN : `${w.commit.slice(0, 7)} is installed`),
    column: "needs_you",
    resumesInto: BUILDING,
    holds: "proof",
    heldOn: (w) => `an install carrying ${w.commit.slice(0, 7)}`,
    surfacesToFiler: true,
    personsAct: personsActOf("install", (ref) => `an install on ${ref}`),
  },
  colima_restart: {
    label: () => "Colima's VM restarting",
    lead: () => "Colima is gone",
    column: "blocked",
    resumesInto: BUILDING,
    holds: "proof",
    heldOn: () => "Colima's VM restarting",
    surfacesToFiler: true,
    retired: "AFK-2282 retired Colima",
  },
  check: {
    personsAct: personsActOf("check", (ref) => `a check on ${ref}`),
    label: checkLabel,
    lead: () => "the check has passed",
    column: "blocked",
    resumesInto: BUILDING,
    holds: "proof",
    heldOn: checkLabel,
    surfacesToFiler: true,
  },
  written: {
    personsAct: personsActOf("written", (ref) => `a condition on ${ref}`),
    label: (w) => w.condition,
    lead: () => "the condition is met",
    column: "blocked",
    resumesInto: BUILDING,
    holds: "proof",
    heldOn: (w) => w.condition,
    surfacesToFiler: true,
  },
  // An occurrence afk records (AFK-11122), met by its record as the await sweep meets it.
  occurrence: {
    personsAct: personsActOf("occurrence", (ref) => `an occurrence on ${ref}`),
    label: (w) => occurrenceWaitPhrase(w),
    lead: (w) => (w.impossible ? CANNOT_HAPPEN : occurrenceLead(w.occurrence)),
    column: "blocked",
    resumesInto: BUILDING,
    holds: "proof",
    heldOn: (w) => occurrenceWaitPhrase(w),
    surfacesToFiler: true,
  },
  // Which needs, and whether any chain from them ends at a person's act, is `waitChainsFor`'s (AFK-1923).
  needs: {
    label: () => "the todos it needs closing",
    lead: (w) => (w.impossible ? CANNOT_HAPPEN : "What it needs has closed"),
    column: "blocked",
    resumesInto: BUILDING,
    columnWhenHeld: "needs_you",
    holds: "todo",
    heldOn: () => "the todos it needs",
    surfacesToFiler: true,
  },
};

/**
 * What a stored wait reads as where its kind is not one this release knows:
 * one a later release wrote, read during an install's roll or after a
 * rollback (Verification standard 2.3). Not a default for a kind, which tsc
 * still asks of every entry, but for a value from the store: it reads as the
 * switches read one before AFK-2017, Blocked and "The wait is over", with no
 * reader, so the sweep neither meets it nor stops on it.
 */
export const UNKNOWN_WAIT_KIND: WaitKind<TodoWait> = {
  label: () => "a wait this release can't read",
  lead: () => "The wait is over",
  column: "blocked",
  resumesInto: BUILDING,
  holds: "proof",
  heldOn: () => "a wait this release can't read",
  surfacesToFiler: true,
};

/** What a card behind a hold says it is behind (AFK-1923): `the ask AFK-1502`. */
export const HOLD_BEHIND: Record<TodoHold, (ref: string) => string> = {
  ask: (ref) => `the ask ${ref}`,
  trust: (ref) => `the trust ${ref}`,
  issue: (ref) => `the linked todo ${ref}`,
  request: (ref) => `the request ${ref}`,
};

/** An ask carrying a click op, as a card behind it says it (AFK-10219): `the click op on AFK-1502`. */
export const CLICK_OP_BEHIND = (ref: string): string => `the click op on ${ref}`;

/** Whether a stored kind is one this release knows. */
export function isKnownWaitKind(kind: string): kind is TodoWaitKind {
  return Object.hasOwn(WAIT_KINDS, kind);
}

/** The entry for a wait of whichever kind, typed for that wait; `UNKNOWN_WAIT_KIND` for a kind a later release wrote. */
export function waitKind<W extends TodoWait>(wait: W): WaitKind<W> {
  return isKnownWaitKind(wait.kind) ? (WAIT_KINDS[wait.kind] as unknown as WaitKind<W>) : UNKNOWN_WAIT_KIND;
}

/** What a card says a Do is waiting on: `SHOP-12 closing`, `a message from afk/role/AFK-9`, `stg.example.com at 3e43ff2`. */
export function waitLabel(wait: TodoWait, whose?: string): string {
  return waitKind(wait).label(wait, whose);
}

/** A chain's end as a card's line names it (AFK-1923): `the ask AFK-1502`, `your answer on AFK-809`. */
function behindWords(act: NonNullable<WaitChain["behind"]>["act"], ref: string, whose?: string): string {
  if (act === "click_op") return CLICK_OP_BEHIND(ref);
  if (act === "ask" || act === "trust" || act === "issue" || act === "request") return HOLD_BEHIND[act](ref);
  return WAIT_KINDS[act]?.personsAct?.(ref, whose) ?? `a person's act on ${ref}`;
}

/** How many fix refs a line names before `+N`, so line-clamp-2 never cuts the line. */
const FIXES_NAMED = 3;

/**
 * What a parked card's line says it waits on (AFK-1923): its wait's label,
 * then where its chain ends — the person's act behind it, or a held
 * target's open fixes — and, on a Do parked on its needs, that Start resumes
 * it (AFK-2300). Where the end is the todo the wait names, it is named once:
 * `the ask AFK-1502 closing`.
 */
export function waitLine(
  wait: TodoWait,
  chain: WaitChain | null,
  /** Whose act its own wait is, as its reader sees it (`waitWhose`, AFK-13958). */
  whose?: string,
  /** Whose act the person's act its chain ends at is, read the same way (AFK-13961). */
  behindWhose?: string,
): string {
  const label = waitLabel(wait, whose);
  const behind = chain?.behind ?? null;
  const fixes = chain?.fixes ?? [];
  let line = label;
  if (behind?.hidden) line = `${label} · behind a person's act on a product you can't see`;
  else if (behind?.direct && wait.kind === "todo" && (behind.act === "ask" || behind.act === "trust")) line = `${HOLD_BEHIND[behind.act](behind.ref)} closing`;
  else if (behind?.direct && wait.kind === "todo" && behind.act === "click_op") line = `${CLICK_OP_BEHIND(behind.ref)} closing`;
  else if (behind) line = `${label} · behind ${behindWords(behind.act, behind.direct ? "it" : behind.ref, behindWhose)}`;
  else if (chain?.upstream) line = `${label} · behind ${chain.upstream.ref}, ${chain.upstream.key} in ${chain.upstream.where}`;
  else if (fixes.length > 0) {
    const named = fixes.slice(0, FIXES_NAMED).map((f) => f.ref).join(", ");
    line = `${label} · held by the fixes ${named}${fixes.length > FIXES_NAMED ? ` +${fixes.length - FIXES_NAMED}` : ""}`;
  }
  line = withStands(line, behind);
  return wait.kind === "needs" ? `${line} · Start resumes it` : line;
}

/** A wait's line with where the person on the Ask its chain ends at stands (AFK-14300): "… · Jo Bell · on it since Mon"; as it was at any other end, or a hidden one. */
function withStands(line: string, behind: WaitChain["behind"]): string {
  const stands = behind?.hidden ? null : waitOnAskWords(behind?.person);
  return stands ? `${line} · ${stands}` : line;
}

/**
 * The column a parked Do's card rests in, from its wait or its rest alone
 * (`columnFor`'s rules 5 to 7): its wait's kind's `column`, its
 * `columnWhenHeld` where its chain of waits ends behind a person's act
 * (`held`, AFK-1923), its `columnWhenOwn` on a delivery wait for the todo's own landed commit
 * (AFK-2356); with no wait, Proving for a rest `for: proving`, else Blocked.
 * A person's act still comes first, so `held` is read before `own`.
 */
export function restingColumn(todo: Pick<Todo, "waitOn" | "restFor">, held = false): ActivityColumn {
  if (!todo.waitOn) return todo.restFor === "proving" ? "proving" : "blocked";
  const kind = waitKind(todo.waitOn);
  if (held && kind.columnWhenHeld) return kind.columnWhenHeld;
  if (kind.columnWhenOwn && todo.waitOn.kind === "delivery" && todo.waitOn.own) return kind.columnWhenOwn;
  if (kind.columnWhenWidening && todo.waitOn.kind === "guardrail" && (todo.waitOn.amendment || todo.waitOn.draft)) return kind.columnWhenWidening;
  return kind.column;
}

/**
 * The column a queued card sits in (AFK-4932, `columnFor`'s rules 3a and
 * 3b): its wait is met, or its rest's hour has passed, or its answers are
 * saved, and its Do resumes by itself once a slot frees. That is the step
 * the Do resumes into, read from what met the wait — its kind's
 * `resumesInto` — and with no wait, Proving for a rest `for: proving`, else
 * Building. Never Blocked: nothing but a slot holds it.
 */
export function queuedColumn(todo: Pick<Todo, "waitOn" | "restFor">): QueuedColumn {
  if (!todo.waitOn) return todo.restFor === "proving" ? "proving" : "building";
  return waitKind(todo.waitOn).resumesInto(todo.waitOn);
}

/** The flow columns a parked Do's change moves through on its way to Done. */
export type FlowColumn = Extract<ActivityColumn, "verifying" | "landing" | "proving">;

/**
 * Which flow column a todo on Activity whose Do is asleep rests in, or null
 * (AFK-2292): what Backlog's Starts cell and the Roadmap's row state name, as
 * the card does, read off what the todo carries with no read of its own. A
 * wait that is met (`waitMetAt`) is a queued card's, whose column is
 * `queuedColumn`'s and needs the board's read of which rests are over, so
 * this names none.
 */
export function flowColumn(todo: Pick<Todo, "waitOn" | "waitMetAt" | "restAt" | "restFor">): FlowColumn | null {
  if (todo.waitMetAt) return null;
  if (!todo.waitOn && !todo.restAt) return null;
  const column = restingColumn(todo);
  return column === "verifying" || column === "landing" || column === "proving" ? column : null;
}
