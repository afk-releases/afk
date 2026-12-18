import { type SessionJob } from "./domain/jobs";

// Which jobs plan into epics, kept in the domain so the store's claim sweep reads it (AFK-2567).
export { plansEpics } from "./domain/jobs";
import { PASS_LABEL, architecturePassTitle, wakeTitle } from "./domain/sessions";

// What the store reads of a job, kept in the domain so the store loads no profile (AFK-5227).
export { OFF_EXPLORATIONS, productJobOf } from "./domain/sessions";

/**
 * Each session job's wiring, stated once (AFK-1103, S7 of the 16 Oct
 * architecture review): what family it is, what a reader calls one, which
 * skills it may run, and the title the platform gives a start that names
 * no prompt of its own.
 *
 * Product altitude went from one job to eight in seven weeks, and each was
 * wired by ternaries and copies the compiler never pointed at: "is this a
 * hand-run pass" was written six times, a job's noun four, and the skill
 * lists twice. AFK-341 woke the UX manager to "use the afk:improve-ux skill"
 * for 34 hours before AFK-393 found the skill had never been on its
 * allowlist. A `Record<SessionJob, …>` makes a new job a row the compiler
 * asks for.
 *
 * Wiring only. What a session is told stays in `preambles.ts` and the spec
 * builders (`session-manager.ts`, behind `JOB_SPEC`), and the labels the app
 * draws stay in their own Records (`ROLE_LABEL`, `PASS_LABEL`). Pure, and
 * importing nothing but the domain's slices, so the store, the Inbox and the routes
 * read it without the manager.
 */

/**
 * Which half of the peer protocol a job speaks, and the segment its session
 * name carries (`session-name.ts`, AFK-416): `do` builds, `verify` reviews
 * what a Do built (AFK-1746), `driver` does a click op a person approved
 * (AFK-10220), `check` answers a Do's plan go-ahead (AFK-10942), `reader`
 * records what a filed conversation gave (AFK-14297), and the rest design.
 */
export type JobFamily = "do" | "explore" | "pass" | "role" | "verify" | "driver" | "check" | "reader";

export type JobProfile = {
  family: JobFamily;
  /** What a card, a route's message or an Inbox row calls one: "codebase pass", "UX manager". */
  noun: string;
  /**
   * The skills its session may run. The CLI's allowlist is the enforcement:
   * an unlisted skill is hidden from the model and refused by the Skill tool,
   * so a wake naming one fails silently (`skillsMissing`).
   */
  skills: readonly string[];
  /**
   * The title the platform writes for a start of this job, where it is never
   * asked to rename itself and its prompt would name every one alike
   * (AFK-191). Absent: the prompt's opening is the title.
   */
  title?: () => string;
  /**
   * It answers for nothing it files (AFK-1892): a Verify files a failed
   * range's fix todos (AFK-1749) but asks nothing, holds no
   * answer_questions and ends at its verdict (AFK-1746). Absent: it does.
   */
  answersNothing?: true;
  /**
   * It is minted no ref of its own (AFK-1746): a Verify goes by the ref of
   * what it verifies. Absent: a product session is minted one at birth.
   */
  mintsNoRef?: true;
  /**
   * It is not listed among Explorations (AFK-1746): a Verify belongs to what
   * it verifies. A standing role is off that list by its family, onto its
   * own tab (AFK-701). Absent: it is listed.
   */
  offExplorations?: true;
  /**
   * Why a person can't start one from the explorations route, where nobody
   * may: a Verify starts when what it verifies asks for it. Absent: it may
   * be started by hand, as its role's switch allows.
   */
  notByHand?: string;
  /**
   * The only tools it is served, by name, after every grant's are built
   * (AFK-1746): a Verify reviews read only and records its verdict. Each
   * name must be one some grant serves (`job-profiles.test.ts`). Absent:
   * every tool its grants serve.
   */
  surface?: ReadonlySet<string>;
  /**
   * Its spend serves the round it claimed rather than its own altitude
   * (AFK-1748): a Verify of a Do's change spends on that todo, and Spend
   * names each kind's row (`KIND_SPEND`). Absent: a product session spends
   * on its product, as an exploration.
   */
  spendsOnRound?: true;
  /**
   * It is spawned with no memory folder and the CLI's auto memory off
   * (AFK-8820): a Verify's lessons belong in the Verification standard and
   * the documents it reads, and loading its product's index cost every round
   * about 8.3k tokens that few read. Absent: it reads and writes its
   * product's or client's memory (AFK-657).
   */
  keepsNoMemory?: true;
};

/**
 * What a Verify may call (AFK-1746): it reviews read only, in its own clone,
 * so its surface is the reads, the Mac service's builds and simulators for a
 * product that needs them, and `record_verify`, its one write. Everything
 * else every session holds — filing, closing, landing, delivering, writing a
 * document, asking — is left off: a Verify decides alone and returns.
 */
export const VERIFY_SURFACE: ReadonlySet<string> = new Set([
  "get_context",
  "list_deliveries",
  "list_docs",
  "list_egress",
  "list_products",
  "list_todos",
  "list_tools",
  "query_history",
  "read_asset",
  // Who was asked about a change touching a relationship (AFK-2429), which AFK-2430's reading of a landing reads.
  "read_consultations",
  "read_design",
  "read_doc",
  // The versions a todo's sessions wrote, each read as a diff (AFK-1971): how rule 2.11's edits are read back.
  "doc_history",
  "read_session",
  "read_todo",
  "search_docs",
  "search_todos",
  "mac_build",
  "mac_test",
  "mac_job",
  "install_app",
  "open_simulator",
  "simulator",
  "close_simulator",
  // A copy of the change at its commit, as its Do proved on (AFK-1851): its own, ended by its clock with the round.
  "pinned_copy",
  "record_verify",
]);

/**
 * What a click op's driver may call (AFK-10220, the Security standard's
 * *Click ops*): beside its browser, only the wait for the approver's
 * sign-in, the two that move a key between a page and the Credentials card
 * without it seeing the key (AFK-10225), and its closing line. afk's server
 * records each press itself, so there is nothing for the driver to report.
 */
export const CLICK_OP_SURFACE: ReadonlySet<string> = new Set(["await_sign_in", "keep_from_page", "fill_from_credential", "finish_click_op"]);

/**
 * What afk's go-ahead check may call (AFK-10942, Decided 19 of AFK-10876's
 * plan): the reads within the Do's reach that its prompt names, and its two
 * answers, `answer_questions` and `pass_on`. No write, no history and no
 * web: beside these it holds only `Read`, `Grep` and `Glob` over its
 * read-only clone (`GO_AHEAD_BUILT_INS`).
 */
export const GO_AHEAD_SURFACE: ReadonlySet<string> = new Set([
  "read_todo",
  "search_todos",
  "read_doc",
  "search_docs",
  "list_docs",
  "read_design",
  "answer_questions",
  "pass_on",
]);

/**
 * What a filed conversation's reader may call (AFK-14297): the conversation
 * it was started on, read once, and its one write, which records what the
 * conversation gave. Nothing else: no asking, no documents,
 * no filing, and no CLI tool of its own.
 */
export const CONVERSATION_SURFACE: ReadonlySet<string> = new Set(["read_conversation", "record_conversation"]);

/**
 * What the same job may call in its tidying mode (AFK-14298): the team's
 * open requests and the client's answered ones, read; the client's
 * documents, searched and read, where a request may have been answered
 * since; and its one write, the tidy. No asking, no filing, no message.
 */
export const TIDYING_SURFACE: ReadonlySet<string> = new Set(["read_team_requests", "tidy_requests", "search_docs", "read_doc"]);

/**
 * What the same job may call in its filing mode (AFK-14300): the client's
 * documents, searched and read, for what is already known; and its one
 * write, the request it files for the Ask it was started on. No asking, no
 * other filing, no message.
 */
export const FILING_SURFACE: ReadonlySet<string> = new Set(["file_request", "search_docs", "read_doc"]);

/** The client's own tools the filing mode is served beside its `file_request`: the two document reads. */
export const FILING_READS: ReadonlySet<string> = new Set(["search_docs", "read_doc"]);

/** The CLI's own tools the go-ahead check holds (AFK-10942): reads over its clone, and nothing that runs or writes. */
export const GO_AHEAD_BUILT_INS = ["Read", "Grep", "Glob"] as const;

export const PLATFORM_SKILLS = {
  grilling: "afk:grilling",
  domainModeling: "afk:domain-modeling",
  grillWithDocs: "afk:grill-with-docs",
  improveArchitecture: "afk:improve-codebase-architecture",
  improveUx: "afk:improve-ux",
  securityPass: "afk:security-pass",
  operationsPass: "afk:operations-pass",
  transcriptReview: "afk:transcript-review",
  verify: "afk:verify",
  verifyRange: "afk:verify-range",
  verifyPlan: "afk:verify-plan",
  doTodo: "afk:do-todo",
  design: "afk:design",
} as const;

/**
 * Thinking-partner skills vendored from Matt Pocock's mattpocock-skills
 * plugin (MIT — LICENSE sits in each skill dir). Vendored rather than
 * referenced because the platform can't depend on the operator's personal
 * plugin cache, and the allowlist would filter an un-namespaced copy out
 * anyway. The vendored copies are adapted to afk: grill-with-docs is
 * model-invocable (there are no slash commands in the app chat), and
 * domain-modeling writes its glossary/ADRs through the session's doc tools
 * instead of repo files.
 *
 * They travel as a trio: grill-with-docs composes the other two via the
 * Skill tool, so allowlisting it without them would break it at invocation.
 * Every session whose job is to ask gets them.
 */
const GRILL_SKILLS = [PLATFORM_SKILLS.grilling, PLATFORM_SKILLS.domainModeling, PLATFORM_SKILLS.grillWithDocs];

/**
 * What every session on a product above a todo may run: any pass, drawing,
 * and the grilling trio. A session draws with afk's own `afk:design`
 * (AFK-847), so a role and a pass (a UX pass draws its candidates) have it
 * too. A skill whose steps call tools only one seat is served is that seat's
 * alone (AFK-2019): `afk:do-todo` rests and asks for a Verify, which only a
 * Do can, and `afk:transcript-review` reads what only the Security lead is
 * served.
 */
const PRODUCT_SKILLS = [
  PLATFORM_SKILLS.improveArchitecture,
  PLATFORM_SKILLS.improveUx,
  PLATFORM_SKILLS.securityPass,
  PLATFORM_SKILLS.design,
  ...GRILL_SKILLS,
];

/** A hand-run pass's noun, as its briefing names it (`architecturePreamble`'s `kind`). */
export const PASS_NOUN = { architecture: "codebase pass", ux: "UX pass" } as const;

const role = (noun: string, skills: readonly string[] = PRODUCT_SKILLS): JobProfile => ({ family: "role", noun, skills });

/**
 * A filed conversation's reader (AFK-14297): afk's server starts it when a
 * person files a conversation, and it reads the transcript, records what it
 * gave and ends with its turn. In its tidying mode (AFK-14298) afk starts it
 * a day before a team's next conversation, and it tidies the team's open
 * requests and ends. In its filing mode (AFK-14300) afk starts it when a
 * person sets an Ask Blocked on another team with words, and it files one
 * request from them and ends. It asks nobody anything, files nothing else
 * and keeps no memory; its title is the wake's (`conversationTitle`,
 * `tidyTitle`, `filingTitle`), and its surface every mode's tools, each spec
 * serving its own.
 */
const CONVERSATION_PROFILE: JobProfile = {
  family: "reader",
  noun: "conversation reader",
  skills: [],
  answersNothing: true,
  mintsNoRef: true,
  offExplorations: true,
  notByHand: "afk reads a conversation when someone files it on a team's record, tidies a team's requests the day before its next conversation, and writes a request when someone sets an Ask blocked on a team, not as an exploration",
  surface: new Set([...CONVERSATION_SURFACE, ...TIDYING_SURFACE, ...FILING_SURFACE]),
  keepsNoMemory: true,
};

/**
 * Every job's profile on a product or a todo. A client's jobs are
 * `CLIENT_JOB_PROFILE`'s: its exploration shares `explore`'s name, not its
 * wiring.
 */
export const JOB_PROFILE: Record<SessionJob, JobProfile> = {
  explore: { family: "explore", noun: "exploration", skills: PRODUCT_SKILLS },
  architecture: { family: "pass", noun: PASS_NOUN.architecture, skills: PRODUCT_SKILLS, title: () => architecturePassTitle() },
  ux: { family: "pass", noun: PASS_NOUN.ux, skills: PRODUCT_SKILLS, title: () => wakeTitle(PASS_LABEL.ux) },
  product_manager: role("product manager"),
  ux_manager: role("UX manager"),
  tech_lead: role("tech lead"),
  // The operations pass reads what only the ops manager is served (`read_alerts`), so it is that role's alone (AFK-2878).
  ops_manager: role("ops manager", [...PRODUCT_SKILLS, PLATFORM_SKILLS.operationsPass]),
  security_lead: role("security lead", [...PRODUCT_SKILLS, PLATFORM_SKILLS.transcriptReview]),
  delivery_lead: role("delivery lead"),
  architect: role("architect"),
  // A Verify (AFK-1746) runs its one skill: it reviews, and draws, grills
  // and files nothing, so it is offered nothing else to drift into. These
  // are every kind's; its spec narrows them to its kind's one, which its
  // adapter names (`verify-kinds.ts`, AFK-2008).
  verify: {
    family: "verify",
    noun: "Verify",
    skills: [PLATFORM_SKILLS.verify, PLATFORM_SKILLS.verifyRange, PLATFORM_SKILLS.verifyPlan],
    answersNothing: true,
    mintsNoRef: true,
    offExplorations: true,
    notByHand: "a Verify starts when a pushed change, draft plan or delivery needs one, not as an exploration",
    surface: VERIFY_SURFACE,
    spendsOnRound: true,
    keepsNoMemory: true,
  },
  // A click op's driver (AFK-10220) runs no skill: its spec, its browser and
  // its two tools are fixed by afk's server at spawn, and its prompt is the
  // click op as the store holds it.
  click_op: {
    family: "driver",
    noun: "click op driver",
    skills: [],
    answersNothing: true,
    mintsNoRef: true,
    offExplorations: true,
    notByHand: "a click op's driver starts when a person approves the click op, not as an exploration",
    surface: CLICK_OP_SURFACE,
    keepsNoMemory: true,
  },
  // afk's go-ahead check (AFK-10942) runs no skill: its prompt, its clone
  // and its tools are fixed by afk's server at spawn, and its first message
  // is the batch it answers or passes on. Its turns are charged to the Do's
  // todo by the wake that names it, as a manager's answer is.
  go_ahead: {
    family: "check",
    noun: "go-ahead check",
    skills: [],
    answersNothing: true,
    mintsNoRef: true,
    offExplorations: true,
    notByHand: "the go-ahead check starts on a Do's plan go-ahead, not as an exploration",
    surface: GO_AHEAD_SURFACE,
    keepsNoMemory: true,
  },
  // A filed conversation's reader (AFK-14297) runs at a client only
  // (`CLIENT_JOB_PROFILE`); this row is what a product's tables read of the
  // job, which no product session runs.
  conversation: CONVERSATION_PROFILE,
  // The skill list narrows to do-todo: a Do has one job, and offering an
  // codebase pass beside it is an invitation to drift. `afk:design` sits
  // beside it for do-todo's own design gate (AFK-120).
  do: { family: "do", noun: "Do", skills: [PLATFORM_SKILLS.doTodo, PLATFORM_SKILLS.design, ...GRILL_SKILLS] },
};

/** The jobs a session at a client runs: an exploration, or a filed conversation's reader (AFK-14297). */
export type ClientJob = "explore" | "conversation";

/** A client's exploration, the portfolio surface, which grills and draws nothing; and a filed conversation's reader (AFK-14297). */
export const CLIENT_JOB_PROFILE: Record<ClientJob, JobProfile> = {
  explore: { family: "explore", noun: "exploration", skills: GRILL_SKILLS },
  conversation: CONVERSATION_PROFILE,
};

/** A session's profile, by the altitude it stands at and its job: at a client, an exploration unless its row marks a conversation. */
export function profileOf(session: { altitude: "product" | "client" | "todo"; job: SessionJob }): JobProfile {
  return session.altitude === "client" ? CLIENT_JOB_PROFILE[session.job === "conversation" ? "conversation" : "explore"] : JOB_PROFILE[session.job];
}

/**
 * Whether a session answers for the todos it filed (AFK-1892): every wake a
 * filer gets passes one that doesn't by, so a question falls to the next
 * rung, while `creatorSessionId` still says who filed them.
 */
export function answersAsFiler(session: { altitude: "product" | "client" | "todo"; job: SessionJob }): boolean {
  return !profileOf(session).answersNothing;
}

/**
 * The role that hears a filer's questions in its place (AFK-11253): the
 * tech lead for a Verify, which answers nothing (AFK-1892) but files the fix
 * todos for what it found in a change, which the tech lead is accountable
 * for. Null for every other filer, which hears them itself or not at all.
 */
export function filerStandIn(session: { job: SessionJob }): "tech_lead" | null {
  return session.job === "verify" ? "tech_lead" : null;
}

/** Whether a job is a pass run by hand: an architecture or a UX pass, not the role that runs one on a schedule. */
export function isPassJob(job: SessionJob | null | undefined): job is "architecture" | "ux" {
  return !!job && JOB_PROFILE[job].family === "pass";
}

/** The `afk:` skills a platform task names, as "Use the afk:X skill…" does. */
export function skillsNamed(task: string): string[] {
  return [...new Set(task.match(/\bafk:[a-z][a-z-]*/g) ?? [])];
}

/** The skills a task names that a profile does not hold: a wake that would run blind (AFK-393). */
export function skillsMissing(profile: JobProfile, task: string): string[] {
  return skillsNamed(task).filter((s) => !profile.skills.includes(s));
}

/**
 * Whether a seat of this job is served the client's wiki tools (AFK-9816):
 * every job but one whose profile narrows its surface without them, as a
 * Verify's does. A briefing names the tools only to a seat that holds them.
 */
export function servesWikiTools(job: SessionJob | null): boolean {
  const surface = job ? JOB_PROFILE[job].surface : undefined;
  return !surface || surface.has("search_wiki");
}
