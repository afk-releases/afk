/* ---------- jobs, roles and who acts ---------- */

/**
 * The model's lowest slice (AFK-5216): the jobs a session runs, the standing
 * roles, and who an act names, which every other slice takes, so it takes
 * nothing from them.
 */

/** The roles that record verdicts, each in a fresh session (AFK-988's plan, decision 9). */
export const REVIEWER_ROLES = ["tech_lead", "security_lead"] as const;

export type ReviewerRole = (typeof REVIEWER_ROLES)[number];

/**
 * Who did something, as an act records it (AFK-1036): the person's id, and
 * their display name as it was then, so a record still reads after a rename.
 */
export interface Actor {
  id: string;
  name: string;
}

/**
 * Whom a wait on a person's act waits on, as the server reads it
 * (AFK-13961): a person, or a group by its Inbox label, plural and with
 * "the", as "the Admins", with `you` where the reader it was read for is
 * among those it reaches. A reader's own words come from `whomName` in
 * `waiting-on.ts`.
 */
export type Whom = { person: Actor } | { group: string; you?: true };

/**
 * When a write of an owner holds (AFK-13841): always (false), only while
 * nobody owns the work (true, how a first answer takes it), or only while
 * the owner is still `from`, by id, or nobody for null (an assign made on
 * what its press saw).
 */
export type OwnerIf = boolean | { from: string | null };

/** The owner an `OwnerIf` writes over, by id, null for nobody; undefined where it writes whoever owns it. */
export function ownerFrom(onlyIf: OwnerIf): string | null | undefined {
  if (onlyIf === false) return undefined;
  return onlyIf === true ? null : onlyIf.from;
}

/** All clients, a client or a product. A role held at one reaches everything under it. */
export type RoleScope = { kind: "all" } | { kind: "client"; id: string } | { kind: "product"; id: string };

/**
 * The job a session on a todo is started for: `do`, which grills, implements,
 * lands and closes it in one sitting — what **Start** runs.
 *
 * One, where there were six. Refine, Design, Architect and Implement were the
 * line, four sittings a todo was put through one after another, and AFK-154
 * retired them (ADR 0014); Chat, a todo loaded as context with its
 * instructions typed, went with them in AFK-661. Their sessions are still
 * stored, and still read as what they were (`TodoSession.mode`), but nothing
 * starts or revives one: a todo session whose mode is not `do` is history.
 *
 * Kept as a one-member vocabulary rather than dropped, because the store and
 * the wire still name the job (`POST /api/todos/<id>/sessions {"mode":"do"}`).
 */
export const TODO_SESSION_MODES = ["do"] as const;

/**
 * The jobs a session above a todo can be doing, each with a rung of its own
 * on Settings beside the two above (AFK-149). Nothing at a product or client
 * altitude is pressed — every session there starts from a prompt — so these
 * say what a start was rather than which button began it:
 *
 * - `explore`: whatever is typed into Explorations, on a product or a client.
 * - `architecture`: what a product's Codebase pass button starts, which
 *   runs `afk:improve-codebase-architecture`.
 * - `ux`: what a product's UX pass button starts where `ux_manager` is off
 *   (AFK-393), which runs `afk:improve-ux` — the codebase pass's twin, so
 *   neither pass needs its role on to be run by hand.
 * - `product_manager`, `ux_manager`, `tech_lead`, `ops_manager`,
 *   `security_lead`: a standing
 *   role (AFK-335, AFK-336) — an exploration that persists, answering from a
 *   document set of its own rather than from a plan it drew this turn. Each
 *   is on only where `ROLE_JOBS` says the product has switched it on
 *   (`rolesOn`); off a product, nothing here changes. A wake is still by
 *   hand: nothing routes a question or a schedule to one yet.
 *
 * Every job above `explore` is written on its session row, because the row is
 * all a revival has to go on and nothing else tells one from an exploration.
 */
export const ALTITUDE_JOBS = [
  "explore",
  "architecture",
  "ux",
  // A Verify (AFK-1746): a session of its own that names the todo it
  // verifies, at product altitude so a todo keeps one Do.
  "verify",
  "product_manager",
  "ux_manager",
  "tech_lead",
  "ops_manager",
  "security_lead",
  "delivery_lead",
  "architect",
  // A click op's driver (AFK-10220): a session afk's server starts on a
  // person's Approve, which does the approved act in its own browser and ends.
  "click_op",
  // The go-ahead check (AFK-10942): a short session afk's server starts on a
  // Do's plan go-ahead, which answers the batch or passes it on, and ends.
  "go_ahead",
  // A filed conversation's reader (AFK-14297): a short session at client
  // altitude, the only job there but `explore`, that afk's server starts when
  // a person files a conversation's transcript, which records what it gave
  // and ends with its turn.
  "conversation",
] as const;

/**
 * Every job with a rung of its own on Settings, in the order the page draws
 * them: the jobs above a todo, then the client altitude's own, then the two
 * on one. The model and effort defaults hang off these.
 */
export const SESSION_JOBS = [...ALTITUDE_JOBS, ...TODO_SESSION_MODES] as const;

export type SessionJob = (typeof SESSION_JOBS)[number];

/**
 * Whether a job plans into epics (AFK-2929): an exploration, at product or
 * client altitude, and the product manager, whose accepted proposals are
 * built into one. Every other job is a finder, whose found work goes to
 * upkeep. The one fact `mayJoinEpics`, the surface that serves `create_epic`
 * and the claim sweep's SQL all read (AFK-2567).
 */
export function plansEpics(job: string | null | undefined): boolean {
  return job === "explore" || job === "product_manager";
}

/**
 * The five standing roles (AFK-335; the security lead since AFK-992): a session job at product altitude, on
 * only where the product's `rolesOn` setting names it, each accountable for
 * one thing and answering from its own documents, owned by the role rather
 * than filed in the product's tree (`ROLE_DOCS`, AFK-374). A fifth,
 * `commercial`, stood at client altitude until AFK-661 took it out unused.
 */
export const ROLE_JOBS = ["product_manager", "ux_manager", "tech_lead", "ops_manager", "security_lead", "delivery_lead", "architect"] as const;

export type RoleJob = (typeof ROLE_JOBS)[number];

/** What each role is called, wherever the app names one outside its prose briefing. */
export const ROLE_LABEL: Record<RoleJob, string> = {
  product_manager: "Product manager",
  ux_manager: "UX manager",
  tech_lead: "Tech lead",
  ops_manager: "Ops manager",
  security_lead: "Security lead",
  delivery_lead: "Delivery lead",
  architect: "Architect",
};

/** A job as a line names it: Do, Verify, exploration, ops manager. */
export function jobWords(job: string): string {
  const words: Record<string, string> = { do: "Do", explore: "exploration", verify: "Verify", architecture: "codebase pass", ux: "UX pass" };
  return words[job] ?? roleWords(job) ?? job;
}

/** Sessions of a job, said in the plural: Dos, Verifies, explorations, ops manager sessions. */
export function jobsWords(job: string): string {
  const words: Record<string, string> = { do: "Dos", explore: "explorations", verify: "Verifies", architecture: "codebase passes", ux: "UX passes" };
  return words[job] ?? `${roleWords(job) ?? job} sessions`;
}

/** A role's job as a line names it, in lower case but UX: tech lead, UX manager; null for a job that is no role. */
export function roleWords(job: string): string | null {
  const label = (ROLE_LABEL as Record<string, string | undefined>)[job];
  return label ? label.toLowerCase().replace(/^ux /, "UX ") : null;
}

/**
 * Whose questions name their subject and expire with it (AFK-1231), on a
 * product whose product manager is on: the architecture and UX passes, run
 * by hand or as the tech lead and the UX manager, those two roles, and the
 * product manager. Their questions hold no work, so asked while the user is
 * away each names what it is about, and its Inbox card is withdrawn once
 * that moves on. Until AFK-1905 the same list also staged their questions
 * for the sitting (AFK-687); every stored question is an Inbox card now.
 */
export const SUBJECT_ASKER_JOBS: readonly SessionJob[] = ["architecture", "ux", "tech_lead", "ux_manager", "product_manager"];

/**
 * The jobs whose spend serves the round a session claimed (`spendsOnRound`,
 * AFK-1748), as `sessions.mode` holds them. The store reads it here rather
 * than from `sessions.ts`, which the suite's setup would then load
 * (AFK-14389); `job-profiles.test.ts` holds it to the profiles' flag.
 */
export const ROUND_JOBS: readonly SessionJob[] = ["verify"];

export function isSessionJob(value: unknown): value is SessionJob {
  return SESSION_JOBS.includes(value as SessionJob);
}
