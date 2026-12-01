import { JUDGEMENT_STATES, type AskCheck, type DeliveryWaitSpec, type JudgementState, type ListedTodo, type Occurrence, type OccurrenceWaitSpec, type Todo, type TodoAwait, type TodoWait } from "./domain/todos";
import { KEY_VAULT_REFUSAL, readAskCheck } from "./holds";
import { sourceKindName } from "./source-words";

/**
 * Waits (AFK-1180, P1 of the Roadmap plan): what an open todo nobody is on
 * waits on before it is work, beside a need (another todo) and a schedule (a
 * date).
 *
 * The rules every surface reads the same way — the tools, the todo page,
 * Backlog's pane, the ready sweep — so this module is pure, as
 * `scheduled.ts` is. The column is `todos.awaits`; the writes are
 * `setTodoAwait` and `liftTodoAwait`; the clock that lifts them is
 * `await-sweep.ts`.
 *
 * A parked Do waits on the same six kinds (AFK-2247, AFK-11122), so each kind's rules
 * are one record here, `CONDITIONS` (AFK-2556), which both holders read.
 * Which of a todo's two waits is the live one is `live-condition.ts`'s
 * `conditionOf` (AFK-2599).
 */

/** Whether this todo waits on something now — open, with a wait set. */
export function isAwaiting(todo: Pick<ListedTodo, "state" | "awaits">): boolean {
  return todo.state === "open" && todo.awaits !== null;
}

/** A commit as a wait names it: 7 to 40 hex digits. */
const COMMIT = /^[0-9a-f]{7,40}$/;

/** The longest written condition: a line or two, as a title is, not a body. */
export const MAX_WRITTEN_CONDITION = 500;

function sayTime(at: string): string {
  return `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function sayCheck(check: Exclude<AskCheck, { kind: "assembly" }>): string {
  if (check.kind === "key_vault_secret") return `The secret ${check.secret} in Key Vault ${check.vault}`;
  const card = check.scope === "client" ? "the client's" : "the product's";
  return `${check.name} on ${card} Credentials card${check.probe ? ", and its provider accepting it" : ""}`;
}

/** A delivery wait as every surface names it (AFK-1650): `hub carrying afk d7b2a2e, which AFK-1384 delivers`. */
export function deliveryWaitWords(wait: DeliveryWaitSpec): string {
  return `${wait.target} carrying ${wait.repo} ${wait.commit.slice(0, 7)}${wait.by ? `, which ${wait.by} delivers` : ""}`;
}

/** An occurrence wait as every surface names it (AFK-11122): `A delivery to hub refused, after 2026-11-29 10:00 UTC`. */
export function occurrenceWaitWords(wait: OccurrenceWaitSpec): string {
  return `${sayOccurrence(wait.occurrence)}, after ${sayTime(wait.after)}`;
}

/** The same mid-sentence: `a delivery to hub refused, after …`. */
export function occurrenceWaitPhrase(wait: OccurrenceWaitSpec): string {
  return occurrenceWaitWords(wait).replace(/^An? /, (a) => a.toLowerCase());
}

/** `a` or `an` before a word, by its first letter: `an afk`, `an UptimeRobot`, `a Grafana`. */
function article(word: string): string {
  return /^[aeiou]/i.test(word) ? "an" : "a";
}

/** An alert's source as a line names it (AFK-11832): `Grafana`, `afk`, and `watched` where a cut wait names none. */
function alertSource(o: Extract<Occurrence, { on: "alert" }>): string {
  return o.source ? sourceKindName(o.source) : "watched";
}

/** Each occurrence's words, by its kind; a cut one names no target, source or route. */
const OCCURRENCE_WORDS: { [K in Occurrence["on"]]: (o: Extract<Occurrence, { on: K }>) => string } = {
  serves: (o) => `${o.target || "A target"} serving ${o.repo} ${o.commit.slice(0, 7)}`.trim(),
  alert: (o) => {
    const source = alertSource(o);
    return `${article(source) === "an" ? "An" : "A"} ${source} alert${o.label ? ` from ${o.label}` : ""} going bad`;
  },
  judgement: (o) => `A delivery to ${o.target || "a target"} ${o.state}${o.words ? `, saying "${o.words}"` : ""}`,
  route: (o) => `A reading of ${o.method ? `${o.method} ` : ""}${o.route || "a route"}`,
  export: () => "An export of the record of changes",
};

function sayOccurrence(o: Occurrence): string {
  return (OCCURRENCE_WORDS[o.on] as (o: Occurrence) => string)(o);
}

/** What a delivery judged into each state did, as a line says it (AFK-11832): `a delivery to hub failed`, never `was failed`. */
export const JUDGED: Record<JudgementState, string> = {
  refused: "was refused",
  declined: "was declined",
  interrupted: "was interrupted",
  failed: "failed",
  delivered: "succeeded",
};

/**
 * The most characters a met occurrence wait's lead holds (AFK-11832): a
 * queued card's Line 3 (`LINE3_CHARS`, 62, in `answers-queued.ts`) less
 * the 30 of ` · resumes when a slot is free` beside it.
 */
export const OCCURRENCE_LEAD_CHARS = 32;

/**
 * What a met occurrence wait's lead says afk recorded (AFK-11832), from the
 * most it names to the least: each rung that fits, else the last, which
 * names nothing of the product and so reads for the cut wait too.
 */
const OCCURRENCE_LEADS: { [K in Occurrence["on"]]: (o: Extract<Occurrence, { on: K }>) => (string | null)[] } = {
  serves: (o) => [o.target && o.repo ? `${o.target} served ${o.repo} ${o.commit.slice(0, 7)}` : null, o.target ? `${o.target} served the commit` : null, "a target served the commit"],
  alert: (o) => {
    const source = alertSource(o);
    return [`${article(source)} ${source} alert went bad`, "a watched alert went bad"];
  },
  judgement: (o) => [o.target ? `a delivery to ${o.target} ${JUDGED[o.state]}` : null, `a delivery ${JUDGED[o.state]}`],
  route: (o) => [o.route ? `${o.method ? `${o.method} ` : ""}${o.route} was read` : null, "the route was read"],
  export: () => ["an Admin exported the record"],
};

/** A met occurrence wait's lead: `hub served afk d7b2a2e`, `a delivery to hub was refused`. */
export function occurrenceLead(o: Occurrence): string {
  const rungs = (OCCURRENCE_LEADS[o.on] as (o: Occurrence) => (string | null)[])(o).filter((r): r is string => r !== null);
  return rungs.find((r) => r.length <= OCCURRENCE_LEAD_CHARS) ?? rungs.at(-1)!;
}

/**
 * Whether afk keeps the record that meets this wait by the hour (AFK-11832):
 * a target's probes, and a route's readings, so the wait can lift up to an
 * hour after the thing happens, however often the await sweep reads it.
 */
function recordedByTheHour(wait: TodoAwait): boolean {
  return wait.kind === "occurrence" && (wait.occurrence.on === "serves" || wait.occurrence.on === "route");
}

/** What a todo's wait line says lifts its wait (AFK-11832): within five minutes, up to an hour later, or a person. */
export function whatLiftsIt(wait: TodoAwait): string {
  if (recordedByTheHour(wait)) return "Nothing starts it until this happens. afk records this by the hour, so the wait can lift up to an hour later.";
  if (liftsItself(wait)) return "Nothing starts it until this happens. afk checks every five minutes and lifts it then.";
  return "Nothing starts it until someone lifts this, once the condition is met.";
}

/** "An install carrying b42c2dd" — what a wait is called after "Waits on". */
export function sayAwait(wait: TodoAwait): string {
  switch (wait.kind) {
    case "install":
      return `An install carrying ${wait.commit.slice(0, 7)}`;
    case "colima_restart":
      return `Colima's VM restarting after ${sayTime(wait.after)}`;
    case "check":
      return sayCheck(wait.check);
    case "written":
      return wait.condition;
    case "delivery":
      return deliveryWaitWords(wait);
    case "occurrence":
      return occurrenceWaitWords(wait);
  }
}

/** Whether the platform can lift this wait itself, or only a person can (a written condition). */
export function liftsItself(wait: TodoAwait): boolean {
  return wait.kind !== "written";
}

/** A wait as a tool was handed it: exactly one of these. */
export interface AwaitInput {
  install?: string;
  /** Refused (AFK-4533), and served only so a caller hears why. */
  key_vault?: { vault: string; secret: string };
  credential?: { scope: string; name: string; probe?: { provider: string; region?: string } | null };
  written?: string;
  /** A delivery target carrying a commit (AFK-1650); the tool checks it against the product before it is written. */
  delivery?: { target: string; repo: string; commit: string; by?: string };
  /** An occurrence afk records (AFK-11122), exactly one of its fields; the tool checks a target against the product before it is written. */
  occurrence?: OccurrenceInput;
  /** The day, `YYYY-MM-DD`, the wait should be re-checked by (AFK-1537): beside one of the above, or alone to re-date the wait standing. */
  recheck_on?: string;
}

/** An occurrence as a tool is handed it (AFK-11122): exactly one field. */
export interface OccurrenceInput {
  serves?: { target: string; repo: string; commit: string };
  alert?: { source: string; label?: string };
  judgement?: { target: string; state: string; words?: string };
  route?: { route: string; method?: string };
  export?: boolean;
}

/** The longest words a judgement wait looks for: a phrase of the judgement, not the whole of it. */
export const MAX_JUDGEMENT_WORDS = 200;

type OccurrenceRead = { occurrence: Occurrence } | { error: string };

function readServes(raw: NonNullable<OccurrenceInput["serves"]>): OccurrenceRead {
  const commit = raw.commit.trim().toLowerCase();
  if (!COMMIT.test(commit)) return { error: `"${raw.commit}" is not a commit — name it by its sha, 7 to 40 hex digits` };
  const [target, repo] = [raw.target.trim(), raw.repo.trim()];
  if (!target || !repo) return { error: "a serves occurrence names a target and a repo" };
  return { occurrence: { on: "serves", target, repo, commit } };
}

function readAlert(raw: NonNullable<OccurrenceInput["alert"]>): OccurrenceRead {
  const source = raw.source.trim();
  if (!source) return { error: "an alert occurrence names the kind of its source" };
  const label = raw.label?.trim();
  return { occurrence: { on: "alert", source, ...(label ? { label } : {}) } };
}

function readJudgement(raw: NonNullable<OccurrenceInput["judgement"]>): OccurrenceRead {
  const target = raw.target.trim();
  if (!target) return { error: "a judgement occurrence names a target" };
  const state = raw.state.trim() as JudgementState;
  if (!JUDGEMENT_STATES.includes(state)) return { error: `"${raw.state}" is not a state a delivery is judged into — name one of ${JUDGEMENT_STATES.join(", ")}` };
  const words = raw.words?.trim();
  if (words && words.length > MAX_JUDGEMENT_WORDS) return { error: `a judgement's words are at most ${MAX_JUDGEMENT_WORDS} characters — a phrase of it, not the whole` };
  return { occurrence: { on: "judgement", target, state, ...(words ? { words } : {}) } };
}

/** The methods a route reading names (AFK-11802): afk's routes take no other. */
export const ROUTE_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

/**
 * A route occurrence's route and method (AFK-11802): a path, and one of
 * `ROUTE_METHODS` where a method is given. Whether afk serves the route is
 * `occurrenceProblem`'s, beside the manifest, which the browser never loads.
 */
function readRoute(raw: NonNullable<OccurrenceInput["route"]>): OccurrenceRead {
  const route = raw.route.trim();
  if (!route.startsWith("/")) return { error: `"${raw.route}" is not a route — name it as afk's route readings do, like /api/todos/[id]` };
  const method = raw.method?.trim().toUpperCase();
  if (method && !(ROUTE_METHODS as readonly string[]).includes(method)) {
    return { error: `"${raw.method}" is not a method a route reading names — name one of ${ROUTE_METHODS.join(", ")}` };
  }
  return { occurrence: { on: "route", route, ...(method ? { method } : {}) } };
}

/** Each field of an occurrence input, read into the occurrence it names or its refusal: the list every surface naming the five is held to (AFK-11802). */
export const OCCURRENCE_INPUTS: { [K in keyof OccurrenceInput]-?: (raw: NonNullable<OccurrenceInput[K]>) => OccurrenceRead } = {
  serves: readServes,
  alert: readAlert,
  judgement: readJudgement,
  route: readRoute,
  export: () => ({ occurrence: { on: "export" } }),
};

/** An occurrence input as the occurrence it names, or the refusal. */
function readOccurrence(raw: OccurrenceInput): OccurrenceRead {
  const given = (Object.keys(OCCURRENCE_INPUTS) as (keyof OccurrenceInput)[]).filter((k) => raw[k] !== undefined && raw[k] !== null && raw[k] !== false);
  if (given.length !== 1) {
    return { error: `an occurrence names one thing: serves, alert, judgement, route or export${given.length ? `, not ${given.join(" and ")}` : ""}` };
  }
  const [field] = given;
  return (OCCURRENCE_INPUTS[field] as (v: unknown) => OccurrenceRead)(raw[field]);
}

/** An occurrence input as its wait, written at `now`, or the refusal. */
function readOccurrenceWait(raw: OccurrenceInput, now: Date): { wait: TodoAwait } | { error: string } {
  const read = readOccurrence(raw);
  return "error" in read ? read : { wait: { kind: "occurrence", occurrence: read.occurrence, after: now.toISOString() } };
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Why `value` cannot be a wait's re-check date, or null when it can
 * (AFK-1537): a real day after `today`, since a date already come would
 * have the Delivery lead ask about the wait at once.
 */
export function recheckOnProblem(value: string, today: string): string | null {
  const real = DAY.test(value) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
  if (!real) return `"${value}" is not a day — write recheck_on YYYY-MM-DD, like 2027-08-11`;
  if (value <= today) return `recheck_on ${value} is not after today (${today}) — give the day by which someone should look at this wait again`;
  return null;
}

/** A tool's `wait` as a `TodoAwait`, or the refusal it can act on. An occurrence counts only after `now`, when it is written. */
export function readAwait(raw: AwaitInput, now: Date = new Date()): { wait: TodoAwait } | { error: string } {
  if (raw.key_vault) return { error: KEY_VAULT_REFUSAL };
  const given = (["install", "credential", "written", "delivery", "occurrence"] as const).filter(
    (k) => raw[k] !== undefined && raw[k] !== null,
  );
  if (given.length !== 1) {
    return {
      error:
        given.length === 0
          ? "a wait names one thing: install, credential, delivery, occurrence or written"
          : `a wait names one thing, not ${given.join(" and ")} — put the rest in written, or as needs`,
    };
  }
  if (raw.occurrence !== undefined) return readOccurrenceWait(raw.occurrence, now);
  if (raw.install !== undefined) {
    const commit = raw.install.trim().toLowerCase();
    if (!COMMIT.test(commit)) return { error: `"${raw.install}" is not a commit — name it by its sha, 7 to 40 hex digits` };
    return { wait: { kind: "install", commit } };
  }
  if (raw.delivery !== undefined) {
    const { target, repo, by } = raw.delivery;
    const commit = raw.delivery.commit.trim().toLowerCase();
    if (!COMMIT.test(commit)) return { error: `"${raw.delivery.commit}" is not a commit — name it by its sha, 7 to 40 hex digits` };
    return { wait: { kind: "delivery", target: target.trim(), repo: repo.trim(), commit, ...(by?.trim() ? { by: by.trim() } : {}) } };
  }
  if (raw.written !== undefined) {
    const condition = raw.written.trim();
    if (!condition) return { error: "a written condition says what the todo waits on" };
    if (condition.length > MAX_WRITTEN_CONDITION) {
      return { error: `a written condition is at most ${MAX_WRITTEN_CONDITION} characters — the rest belongs in the body` };
    }
    return { wait: { kind: "written", condition } };
  }
  const read = readAskCheck({ credential: raw.credential });
  if ("error" in read) return read;
  if (!read.check || read.check.kind === "assembly") return { error: "a check wait names a credential" };
  return { wait: { kind: "check", check: read.check } };
}

/** What a parked Do may wait on that a Backlog todo can (AFK-2247): `wait_for`'s fields for them. */
export type DoAwaitInput = Pick<AwaitInput, "install" | "credential" | "written" | "occurrence" | "recheck_on">;

/** Whether `wait_for` was handed one of the Backlog's kinds, or a re-check date (AFK-2247). */
export function namesDoAwait(raw: DoAwaitInput): boolean {
  return (["install", "credential", "written", "occurrence", "recheck_on"] as const).some(
    (k) => raw[k] !== undefined && raw[k] !== null,
  );
}

/**
 * `wait_for`'s install, credential, occurrence or written
 * as a parked Do's wait (AFK-2247), read exactly as `update_todo`'s `wait`
 * reads them, with its `recheck_on` carried on the wait: a written one must
 * have it, and it must be a day after `today`.
 */
export function readDoAwait(raw: DoAwaitInput, today: string, now: Date = new Date()): { wait: TodoWait } | { error: string } {
  const { recheck_on, ...condition } = raw;
  const recheckOn = recheck_on?.trim() || null;
  if (recheckOn !== null) {
    const problem = recheckOnProblem(recheckOn, today);
    if (problem) return { error: problem };
  }
  const read = readAwait(condition, now);
  if ("error" in read) return read;
  if (read.wait.kind === "delivery") return { error: "a delivery wait is wait_for's `delivery`" };
  if (CONDITIONS[read.wait.kind].needsRecheckOn && recheckOn === null) {
    return {
      error:
        "a written wait carries recheck_on, the day by which someone should look at it again: nothing lifts a written condition by itself, so name the day to judge it by",
    };
  }
  return { wait: recheckOn === null ? read.wait : { ...read.wait, recheckOn } };
}

/** The line a wait lifted by hand writes: who, when, and what it waited on. */
export function liftedByHandLine(wait: TodoAwait, by: string, at: Date = new Date()): string {
  return `Lifted by ${by}, ${sayTime(at.toISOString())}: it waited on ${lower(sayAwait(wait))}.`;
}

/** The line the await sweep writes: what it found, and when. */
export function liftedLine(wait: TodoAwait, found: string, at: Date = new Date()): string {
  return `${sayAwait(wait)}: ${found.replace(/\.$/, "")}. Lifted by afk, ${sayTime(at.toISOString())}.`;
}

function lower(s: string): string {
  return s.length > 1 && /^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s;
}

/** A kind of wait a Backlog todo and a parked Do share (AFK-2556). */
export type ConditionKind = TodoAwait["kind"];

/** One shared kind's wait, as either holder carries it: a parked Do's also carries `recheckOn`, and may carry `impossible`. */
export type ConditionOf<K extends ConditionKind> = Extract<TodoAwait, { kind: K }>;

/** What a met rule reads of the world beyond the store. Each sweep gives its own, and the suite scripts it. */
export interface ConditionWorld {
  /** The commit this server runs, or null where it can't say. */
  runningCommit: () => Promise<string | null>;
  /** Whether afk running `running` carries `awaited`: an install wait's commit, read in afk's own history whatever product `todo` is on. */
  carries: (running: string, awaited: string, todo: Todo) => Promise<boolean>;
  /** A delivery wait (AFK-1650): the delivery that carries it, or null while none does. */
  delivered: (todo: Todo, wait: ConditionOf<"delivery">) => Promise<{ version: string } | null>;
  /** One of asks' fixed checks: passed, or why not. */
  check: (todo: Todo, wait: ConditionOf<"check">) => Promise<{ passed: boolean; error?: string }>;
  /** An occurrence wait (AFK-11122): what its record shows came after the wait was written, or null while nothing has. */
  occurred: (todo: Todo, wait: ConditionOf<"occurrence">) => Promise<string | null>;
}

/**
 * How long a wait with no re-check date stands before it counts as stuck:
 * at once where nothing lifts it by itself, with the stuck check's why, or
 * a week where a machine route does. The Delivery lead's `stuckCondition`
 * applies it.
 */
export type UndatedStuck = { atOnce: string } | "week";

export interface Condition<K extends ConditionKind> {
  /**
   * Whether it is met now: what was found, for the line its lift writes, or
   * null while it isn't. Null in place of a rule where nothing meets it by
   * itself. A read that fails throws, and the sweep logs it as not met.
   */
  met: ((wait: ConditionOf<K>, todo: Todo, world: ConditionWorld) => Promise<string | null>) | null;
  /** How long it stands, undated, before it counts as stuck. */
  undated: UndatedStuck;
  /** Whether a wait of this kind must carry a re-check date when it is written, on either holder: nothing would ever judge it otherwise. */
  needsRecheckOn: boolean;
  /** Why a parked Do's wait of this kind is never stuck by its age, where it isn't: then only its re-check date counts. */
  parkedNotByAge?: string;
  /** Whether it waits on a person's act, which only a person lifts (AFK-1923): `WAIT_KINDS` words it, and the stuck check routes it to the ops manager. */
  personsAct: boolean;
}

function short(sha: string): string {
  return sha.slice(0, 7);
}

/**
 * Each kind a Backlog todo and a parked Do share, as one record (AFK-2556):
 * what meets it, when it is stuck, and whether it is a person's act. The
 * await sweep, the park sweep, both stuck rules (`stuckWait`, `stuckPark`)
 * and `WAIT_KINDS` read it. What each is called stays with its words:
 * `sayAwait` here, `WAIT_KINDS`, and the revival's in `wakes.ts`. What a
 * reader outside its product may see of one stays `ref-sight.ts`'s, as
 * guardrail code (Verification standard 2.13).
 */
export const CONDITIONS: { [K in ConditionKind]: Condition<K> } = {
  // The commit this server runs, its release's or else its checkout's, is the awaited one or descends from it.
  install: {
    met: async (wait, todo, world) => {
      const running = await world.runningCommit();
      return running && (await world.carries(running, wait.commit, todo)) ? `afk runs ${short(running)}, which carries it` : null;
    },
    undated: "week",
    needsRecheckOn: false,
    personsAct: true,
  },
  // Retired with Colima (AFK-2282): a stored one is met at once, and no input writes a new one.
  colima_restart: {
    met: async () => "Colima is gone (AFK-2282), so nothing waits on its restart",
    undated: "week",
    needsRecheckOn: false,
    personsAct: false,
  },
  // Asks' fixed checks, run as the ask-check sweep runs them.
  check: {
    met: async (wait, todo, world) => {
      const result = await world.check(todo, wait);
      if (result.error) throw new Error(`its check could not run (${result.error})`);
      return result.passed ? "the platform's check passed" : null;
    },
    undated: "week",
    needsRecheckOn: false,
    personsAct: false,
  },
  // Nothing meets it: a person or the filer lifts it on a Backlog todo, and a Start or a message revives a parked Do.
  written: {
    met: null,
    undated: { atOnce: "it waits on a condition written in prose, with no re-check date, and nothing lifts that by itself" },
    needsRecheckOn: true,
    personsAct: false,
  },
  // The target's newest delivered delivery carries the commit (AFK-1650, `delivery-wait.ts`).
  delivery: {
    met: async (wait, todo, world) => {
      const delivered = await world.delivered(todo, wait);
      return delivered ? `${wait.target} runs ${short(delivered.version)}, which carries it` : null;
    },
    undated: "week",
    needsRecheckOn: false,
    parkedNotByAge:
      "a parked Do's delivery is often its own landed commit proving, which a release meets in its own time, and one nothing can meet any more is met as impossible by the park sweep",
    personsAct: false,
  },
  // A record of the occurrence written after the wait was (AFK-11122, `occurrence-wait.ts`).
  occurrence: {
    met: async (wait, todo, world) => await world.occurred(todo, wait),
    undated: "week",
    needsRecheckOn: false,
    personsAct: false,
  },
};

/** The record for a shared wait of whichever kind, typed for that wait. */
export function conditionRules<W extends TodoAwait>(wait: W): Condition<W["kind"]> {
  return CONDITIONS[wait.kind] as unknown as Condition<W["kind"]>;
}
