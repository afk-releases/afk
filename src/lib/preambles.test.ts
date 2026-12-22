import { COMMAND_RULES } from "./walls";
import { describe, expect, it } from "vitest";
import { ROLE_COPY } from "./role-copy";
import { clickOpPreamble, goAheadClause } from "./preambles";
import { passedOnNote } from "./go-ahead-check";
import {
  planVerifyPreamble,
  PRODUCT_BOUNDARY_RULE,
  PARKED_ACROSS_RULE,
  rangeVerifyPreamble,
  verifyPreamble,
  credentialsLine,
  SPEAKER_RULE,
  whosWhoClause,
  GUEST_ASK_RULE,
  GUEST_ROLE_WORDS,
  DO_ON_THE_BOARD_RULE,
  EXPLORATION_NAME_RULE,
  EPIC_OFFER_RULE,
  FINDER_EPIC_RULE,
  roleToolNames,
  EXPLORATION_RULE,
  ORIGIN_STORED_CARD_RULE,
  QUESTION_SUBJECT_RULE,
  PRODUCT_MANAGER_INBOX_CLAUSE,
  ON_ACTIVITY_RULE,
  PLAN_RULE,
  FILER_ANSWER_RULE,
  FOUND_WORK_FILING_RULE,
  FINDERS_TODO_RULE,
  ORIGIN_ANSWER_RULE,
  ROUTED_RECOMMEND_RULE,
  STANDARD_SETTLES_RULE,
  PRODUCT_MANAGER_ORIGIN_ANSWER_RULE,
  PRODUCT_MANAGER_EPIC_RULE,
  PLAN_CORRECTION_RULE,
  originClause,
  draftClause,
  roleProductClause,
  proofPlaceClause,
  ACCEPTANCE_ROLE_CLAUSE,
  goalsInUseClause,
  workReviewMessage,
  roleRoutedLooseEndMessage,
  LOOSE_END_READ_RULE,
  closeNudgeMessage,
  noWakeMessage,
  ceilingToldMessage,
  PROOF_STEPS_RULE,
  STAGING_STEPS_ASK_RULE,
  stagingStepsClause,
  noWakeRefusal,
  routedQuestionsMessage,
  roleRoutedQuestionsMessage,
  askedRoleMessage,
  OPS_COMMAND_MOVES,
  CARD_CONSENT_RULE,
  CARD_CONSENT_OPS_RULE,
  OPS_CONSENT_MOVES,
  ARCH_PASS_NUDGE_THRESHOLD,
  PLATFORM_MODEL,
  architecturePreamble,
  stagingWalkRule,
  clientDocsPreamble,
  FRONT_DOOR_PREAMBLE,
  INTENT_ON_TODOS_RULE,
  explorePreamble,
  EXPLORATION_PLACING_RULE,
  ORIGIN_FORWARD_RULE,
  EXPLORATION_HANDED_ON_RULE,
  HANDED_ON_ELSEWHERE_RULE,
  explorationAcceptanceRule,
  JOURNEY_FILER_RULE,
  explorationRolesRule,
  EXPLORATION_SHAPE_RULE,
  productPreamble,
  rolePreamble,
  UNMANAGED_ROLE_RULE,
  UNMANAGED_WORKSPACE,
  todoPreamble,
  unmetNeedsClause,
  type RoleFacts,
} from "@/lib/preambles";
import { TODO_SESSION_MODES } from "@/lib/domain/jobs";
import { type TodoSessionMode } from "@/lib/domain/sessions";

/**
 * The doctrine, assembled without a database.
 *
 * This is the whole reason `preambles.ts` imports nothing but types: the
 * payload is prose, and a compile-clean extraction can still drop a
 * paragraph or leave a branch unreachable. Nothing here snapshots the prose
 * itself — a deliberate wording change should not fail a test — but the
 * shared blocks, the altitude-specific paragraph counts, and the conditional
 * sentences are all load-bearing structure.
 */

/** Paragraphs the agent actually hears, empties dropped. */
function paragraphs(append: string): string[] {
  return append.split("\n").filter(Boolean);
}

const CONTEXT = "<<context>>";

const productBase = {
  workspaceReady: true,
  workspacePath: "/w",
  peerPrefix: "widget/",
  builds: true,
  everHadArchPass: true,
  archPassScheduled: false,
  context: CONTEXT,
};

describe("a parked Do on another client's todo (AFK-14265)", () => {
  const peers = (append: string) => paragraphs(append).find((p) => p.startsWith("You are not alone in here"))!;

  it("tells builders and designers whose reach crosses clients that the Do hears SendMessage by its name", () => {
    for (const builds of [true, false]) {
      const text = peers(productPreamble({ ...productBase, builds, commitsSinceArchPass: 0, parkedAcross: true }));
      expect(text).toContain(PARKED_ACROSS_RULE);
      expect(text).toContain("a Do parked on another client's todo that this product may edit (on afk's own, one an afk session filed; under an editing grant, any of the granted product's) hears `SendMessage` to `<product slug>/do/<ref>` at its next turn, though ListAgents lists no parked Do.");
      expect(text).toContain("Message it there rather than asking anyone to Start its todo.");
      expect(text).toContain('Only where the answer starts "Not delivered" — a todo outside that reach, such as one a person filed, or a Do that isn\'t parked (live, or ended by hand) — is a Start a person\'s to press.');
    }
  });

  it("tells a product whose reach stays within its client nothing of it", () => {
    for (const builds of [true, false]) {
      for (const parkedAcross of [false, undefined]) {
        const text = productPreamble({ ...productBase, builds, commitsSinceArchPass: 0, ...(parkedAcross === undefined ? {} : { parkedAcross }) });
        expect(text).not.toContain(PARKED_ACROSS_RULE);
        expect(text).not.toContain("<product slug>/do/<ref>");
      }
    }
  });
});

describe("the peers paragraph's quiet line (AFK-7385)", () => {
  const QUIET =
    "Answer only an announcement that touches your work: each costs its reader a turn, silence means clear, and a parked Do, a manager or an exploration hears you at its next turn, not at once.";

  it("tells builders and designers alike that a manager or an exploration hears them at its next turn", () => {
    for (const builds of [true, false]) {
      expect(productPreamble({ ...productBase, builds, commitsSinceArchPass: 0 })).toContain(QUIET);
    }
  });
});

describe("the landing paragraphs (AFK-648)", () => {
  const paragraphsOf = (landing?: { lander: boolean; byHand: boolean }) =>
    productPreamble({ ...productBase, commitsSinceArchPass: 0, ...(landing ? { landing } : {}) }).split("\n");
  const LAND = /\*\*Through `land`\*\*/;
  const HAND = /\*\*Direct to main\*\*, the default/;

  it("renders the hand routes alone where no repo is on the lander, as every product had", () => {
    const ps = paragraphsOf();
    expect(ps.some((p) => HAND.test(p))).toBe(true);
    expect(ps.some((p) => LAND.test(p))).toBe(false);
  });

  it("renders land alone where every repo is on it, and both where some are", () => {
    const only = paragraphsOf({ lander: true, byHand: false });
    expect(only.some((p) => LAND.test(p))).toBe(true);
    expect(only.some((p) => HAND.test(p))).toBe(false);
    expect(only.join("\n")).not.toContain("merge --ff-only FETCH_HEAD");
    const both = paragraphsOf({ lander: true, byHand: true });
    expect(both.some((p) => LAND.test(p))).toBe(true);
    expect(both.find((p) => HAND.test(p))).toMatch(/^Where a repo's landing line does not say `land`, it lands by hand\./);
  });

  /* AFK-2009: `land` refuses a Do's branch until its Verify passes it
     (AFK-1746), so a Do hears the step in the landing paragraph, before
     `land`. A role or an exploration lands ungated, and keeps today's words. */
  it("names a Do's Verify before land, and a role's paragraph doesn't", () => {
    const VERIFY = "`wait_for({ verify: { repo, branch, proof } })`";
    const landing = { lander: true, byHand: false };
    const doAppend = todoPreamble({
      productPreamble: productPreamble({ ...productBase, commitsSinceArchPass: 0, landing }),
      sessionName: "widget/TODO-42",
      todo: { ref: "TODO-42", title: "Do the thing", body: "why it matters" },
      onActivity: true,
      attachments: [],
    });
    const doLand = doAppend.split("\n").find((p) => LAND.test(p))!;
    expect(doLand).toContain(VERIFY);
    expect(doLand.indexOf(VERIFY)).toBeLessThan(doLand.indexOf("call `land` with the repo"));
    const roleAppend = rolePreamble({
      basePreamble: productPreamble({ ...productBase, builds: false, commitsSinceArchPass: 0, landing }),
      role: { self: "tech lead", accountable: "the architecture.", documents: [] },
    });
    expect(roleAppend.split("\n").find((p) => LAND.test(p))).toMatch(/\(`git push origin HEAD:s\/<ref>\/<branch>`\); call `land` with the repo/);
    expect(roleAppend).not.toContain(VERIFY);
    // By hand there is no `land` to refuse, so nothing to name.
    expect(paragraphsOf({ lander: false, byHand: true }).join("\n")).not.toContain(VERIFY);
  });
});

describe("the shared blocks", () => {
  it("puts the platform model at the top of every altitude", () => {
    const everyAltitude = [
      productPreamble({ ...productBase, commitsSinceArchPass: 0 }),
      clientDocsPreamble({ client: { name: "C" }, products: [], docs: [], totalDocs: 0 }),
    ];
    for (const append of everyAltitude) {
      expect(append.startsWith(PLATFORM_MODEL)).toBe(true);
    }
  });

  /* AFK-166: Claude Code defers MCP tools, so `add_todo`'s description is
     not in context at the moment a session is about to write a TODO.md.
     Every surface that serves `add_todo` states the guardrail up front. */
  it("tells every surface serving add_todo where unfinished intent lives", () => {
    const surfaces = [
      productPreamble({ ...productBase, commitsSinceArchPass: 0 }),
      clientDocsPreamble({ client: { name: "C" }, products: [], docs: [], totalDocs: 0 }),
      FRONT_DOOR_PREAMBLE,
    ];
    for (const preamble of surfaces) {
      expect(preamble).toContain(INTENT_ON_TODOS_RULE);
    }
  });

  it("ends the product altitude with its assembled context", () => {
    const append = productPreamble({ ...productBase, commitsSinceArchPass: null });
    expect(append.endsWith(`\n${CONTEXT}`)).toBe(true);
  });
});

/**
 * AFK-170. Only Start anyway gets a Do this far with a need that is not done,
 * so the clause is the whole of how that session learns it — and every other
 * Do hears nothing about needs at all.
 */
describe("a Do started past its needs", () => {
  const base = {
    productPreamble: productPreamble({ ...productBase, commitsSinceArchPass: 0 }),
    sessionName: "widget/TODO-1",
    todo: { ref: "TODO-1", title: "t", body: "" },
    onActivity: true,
    attachments: [],
  };

  it("is told what is not done, and that the work is not this session's", () => {
    const clause = unmetNeedsClause("TODO-1", "TODO-9 (open)");
    expect(paragraphs(todoPreamble({ ...base, unmetNeeds: "TODO-9 (open)" }))).toContain(clause);
    expect(clause).toContain("TODO-9 (open) done first");
    expect(clause).toContain("Do not do that work under TODO-1's name");
  });

  it("hears nothing about needs when none is unmet", () => {
    expect(todoPreamble(base)).not.toContain("started it anyway");
    expect(unmetNeedsClause("TODO-1", undefined)).toBe("");
  });
});

/** AFK-10942, criterion 10: a Do on afk hears that its first batch goes to the go-ahead check first. */
describe("goAheadClause", () => {
  const base = {
    productPreamble: productPreamble({ ...productBase, commitsSinceArchPass: 0 }),
    sessionName: "afk/do/TODO-1",
    todo: { ref: "TODO-1", title: "t", body: "" },
    onActivity: true,
    attachments: [],
  };

  it("names the check for the batch that lifts the plan hold, on the platform's own product alone", () => {
    const clause = goAheadClause(true);
    expect(paragraphs(todoPreamble({ ...base, goAhead: true }))).toContain(clause);
    expect({
      first: clause.includes("the one that lifts the hold on your first edit, goes first to afk's go-ahead check"),
      passOn: clause.includes("passes the whole batch on, with its reading, to the session that filed your todo and then the role its kind names"),
      elsewhere: todoPreamble(base).includes("go-ahead check"),
      off: goAheadClause(false),
    }).toEqual({ first: true, passOn: true, elsewhere: false, off: "" });
  });

  // Criterion 3: whoever a pass-on reaches reads the check's reading with the batch.
  it("puts the check's reading beside a batch it passed on, for the filer and for a role", () => {
    const questions = [{ question: "Q?", options: [{ label: "A", recommended: true }] }];
    const todo = { ref: "TODO-1", title: "t" };
    const note = passedOnNote({ reading: "the filer's call" });
    expect(routedQuestionsMessage({ todo, questions, passedOn: { reading: "the filer's call" } })).toContain(note);
    expect(roleRoutedQuestionsMessage({ todo, questions, role: "tech lead", passedOn: { reading: "the filer's call" } })).toContain(note);
    expect(routedQuestionsMessage({ todo, questions })).not.toContain("go-ahead check");
  });
});

/** AFK-375: acceptance criteria are what a role product's todo closes against. */
describe("roleProductClause", () => {
  it("says nothing on a product with no standing roles", () => {
    expect(roleProductClause(false)).toBe("");
  });

  it("names acceptance criteria as a product-kind question on a role product", () => {
    const clause = roleProductClause(true);
    expect(clause).toContain("acceptance criteria");
    expect(clause).toContain("`product`-kind");
  });

  /* AFK-414: what cannot be demoed is not accepted, cited criterion by
     criterion. AFK-1860: proved on a copy of the branch before landing, and
     the integration tier holds the close only for what only it shows. */
  it("drives the criteria's journey on the copy and cites each criterion", () => {
    const clause = roleProductClause(true);
    expect(clause).toContain("on that copy you drive the criteria's journey");
    expect(clause).toContain("the journeys it touches, by ref");
    expect(clause).toContain("cites each criterion by number");
    expect(clause).not.toContain("against the integration tier");
    expect(clause).not.toContain("deployed tier");
    // The place is proofPlaceClause's alone (AFK-3560).
    expect(clause).not.toContain("pinned_copy");
  });

  /* AFK-7458: a prose Journey: line is the todo's demo, driven and named,
     never recorded, and never a reason to ask for a journey. */
  it("drives a prose Journey: line on the copy, records only a journey named by ref, and asks nobody to mint one", () => {
    const clause = roleProductClause(true);
    expect(clause).toContain("A prose `Journey:` line is the todo's demo: drive it on that copy and name it in your proof, with nothing to record, and ask nobody to mint a journey for it.");
    expect(clause).toContain("Where the line names a journey by ref, or the criteria name a still, push, call `record_journeys`");
    expect(clause).not.toContain("Where the criteria name a journey or a still");
  });

  /* AFK-11227: criteria written before the rule can still name a behaviour's still. */
  it("has a Do put a still named for a behaviour to its filer before it names one", () => {
    const clause = roleProductClause(true);
    expect(clause).toContain("A still is for how a screen looks or reads: where your criteria name `Still:` for a new or changed behaviour, put that to the session that filed your todo, `kind: product`, before you name a still.");
    expect(roleProductClause(false)).not.toContain("before you name a still");
  });

  /* AFK-11174: afk's remote holds a Do's first push as the hook holds its first edit (AFK-9598). */
  it("has a Do put its plan on a card before its first edit or push", () => {
    expect(roleProductClause(true)).toContain("goes on a card before your first edit or push.");
  });

  it("closes at landing, since no place follows main, and waits on a delivery only for what only a long-lived place shows (AFK-10070)", () => {
    const clause = roleProductClause(true);
    expect(clause).not.toMatch(/integration|run_output/);
    expect(clause).toContain("No long-lived place follows main, so close at landing, never waiting on a release of the platform itself");
    expect(clause).toContain("a session adopted across a restart");
    // The lag rule stays, for a criterion that needs a long-lived place.
    expect(clause).toContain("do not close done");
    expect(clause).toContain("`wait_for` that delivery");
  });

  /* AFK-7134: a Do told to park with end_session, with nobody in the turn and nothing to wake on, is refused. */
  it("holds a criterion that waits on the tier with a written wait, never end_session", () => {
    const clause = roleProductClause(true);
    expect(clause).toContain("otherwise `wait_for` a `written` condition naming that wait, with a `recheck_on` date.");
    expect(clause).not.toContain("`end_session`");
  });
});

/** AFK-1860, AFK-3560: every Do is told where it proves its branch, roles or not. */
describe("proofPlaceClause", () => {
  it("proves on a copy of the branch before landing, and hands that proof to the Verify", () => {
    const clause = proofPlaceClause("branch-copy");
    expect(clause).toContain("Before you land, prove your change on a copy of your branch");
    expect(clause).toContain("`pinned_copy` of the branch you pushed");
    expect(clause).toContain("hand `wait_for`'s `verify` that proof: where it ran and at which commit");
    // A repo with no Verify still lands once the copy has shown it (AFK-1860's eval: Dos parked on a Verify that never comes).
    expect(clause).toContain("a repo with no Verify you land by its route once the copy has shown the change");
  });

  it("names the place each kind of product's branch runs", () => {
    expect(proofPlaceClause("dev-server")).toContain("declares no environment to copy");
  });

  it("is in a Do's briefing on a product without roles, and once on one with them", () => {
    const base = {
      productPreamble: productPreamble({ ...productBase, commitsSinceArchPass: 0 }),
      sessionName: "widget/TODO-1",
      todo: { ref: "TODO-1", title: "t", body: "" },
      onActivity: true,
      attachments: [],
    };
    const plain = todoPreamble({ ...base, proofPlace: "branch-copy" });
    expect(paragraphs(plain)).toContain(proofPlaceClause("branch-copy"));
    expect(plain).not.toContain(roleProductClause(true));
    // Absent reads as dev-server.
    expect(paragraphs(todoPreamble(base))).toContain(proofPlaceClause("dev-server"));
    const roles = todoPreamble({ ...base, proofPlace: "branch-copy", onRoleProduct: true });
    expect(roles.split("Before you land, prove your change").length).toBe(2);
    expect(roles.indexOf(proofPlaceClause("branch-copy"))).toBeLessThan(roles.indexOf(roleProductClause(true)));
  });
});

describe("verifyPreamble's proof place", () => {
  const base = { workspacePath: "/w", context: "" };
  it("re-checks on a pinned copy of the Do's branch where the branch can be copied", () => {
    const text = verifyPreamble({ ...base, proofPlace: "branch-copy" });
    expect(text).toContain("Check the Do's proof where it was made, on a `pinned_copy` of the Do's branch");
    expect(text).not.toContain("and drive the integration tier;");
  });
  // No product keeps an integration (AFK-10070), so neither rendering names one.
  it("names no integration tier, wherever the Do's proof was made", () => {
    for (const proofPlace of ["branch-copy", "dev-server"] as const) expect(verifyPreamble({ ...base, proofPlace })).not.toMatch(/integration|run_output/);
  });
  it("builds the branch itself where nothing is declared", () => {
    expect(verifyPreamble(base)).toContain("on a server of your own built from the Do's branch:");
  });
});

/** AFK-2880: the product manager measures goals in use where the product serves people. */
describe("goalsInUseClause", () => {
  it("names each serving place, and nothing where none serves", () => {
    expect(goalsInUseClause([])).toBeNull();
    const clause = goalsInUseClause(["prd"])!;
    expect(clause).toContain("this product serves people from `prd`.");
    expect(goalsInUseClause(["prd-eu", "board"])).toContain("serves people from `prd-eu`, `board`.");
    expect(clause).toContain("A goal nothing measures is a gap: propose the work that measures it, as a todo on this product.");
    // It collects only what the standard allows, and asks first where the standard is silent.
    expect(clause).toContain("only what this product's Security standard allows under *Classes of data*, and the todo names that section");
    expect(clause).toContain("Where there is no standard, or it says nothing about that data, ask first, as a question of kind `security`");
    // Kind security routes even where the security lead is off, so the clause names no role.
    expect(clause).not.toContain("security lead");
  });
});

/** AFK-414: the product manager's criteria carry their journey, as a numbered list. */
describe("ACCEPTANCE_ROLE_CLAUSE", () => {
  it("asks for a journey line, driven on a copy of the Do's branch before landing, or why there is none", () => {
    expect(ACCEPTANCE_ROLE_CLAUSE).toContain("`Journey:`");
    expect(ACCEPTANCE_ROLE_CLAUSE).toContain("`No journey:`");
    expect(ACCEPTANCE_ROLE_CLAUSE).toContain("write `Still:` in place of `Journey:`");
    expect(ACCEPTANCE_ROLE_CLAUSE).toContain("driven on a copy of the Do's branch before it lands");
    expect(ACCEPTANCE_ROLE_CLAUSE).not.toContain("integration tier");
    // AFK-1853: a deck rehearses no journey, so the clause names no demo.
    expect(ACCEPTANCE_ROLE_CLAUSE).not.toContain("on the demo tier at the next demo");
    expect(ACCEPTANCE_ROLE_CLAUSE).not.toContain("assembly reads the journeys");
    expect(ACCEPTANCE_ROLE_CLAUSE).not.toContain("deployed tier");
    expect(ACCEPTANCE_ROLE_CLAUSE).toContain("`Setup:`");
  });

  /* AFK-7458: the line is the demo in prose or an existing journey's ref. */
  it("takes the todo's demo in prose or the ref of an existing journey, and nothing said of a journey still to come", () => {
    expect(ACCEPTANCE_ROLE_CLAUSE).toContain("either the todo's demo in prose");
    expect(ACCEPTANCE_ROLE_CLAUSE).toContain("or the ref of an existing journey the todo changes");
    expect(ACCEPTANCE_ROLE_CLAUSE).not.toContain("until one exists");
    expect(ACCEPTANCE_ROLE_CLAUSE).not.toContain("the journey that will demonstrate the work");
  });

  /* AFK-11227: a still is for how a screen looks or reads, never a behaviour. */
  it("keeps Still: for a change to how a screen looks or reads, and gives a behaviour a Journey: line", () => {
    expect(ACCEPTANCE_ROLE_CLAUSE).toContain("Where the change is a deliberate change to how a screen looks or reads, meaning its styling, its layout or its wording, a rewording included, write `Still:` in place of `Journey:`");
    expect(ACCEPTANCE_ROLE_CLAUSE).toContain("A new or changed behaviour gets a `Journey:` line, in prose or naming a journey by ref, even where what it produces is a screen where nothing moves");
    expect(ACCEPTANCE_ROLE_CLAUSE).not.toContain("something a person sees changes but nothing moves");
  });

  it("keeps the setup off the journey line, even where the setup is the work (AFK-487)", () => {
    expect(ACCEPTANCE_ROLE_CLAUSE).toContain("The `Journey:` line is what people do and see, never the setup that makes it possible");
  });

  it("names every screen a widening reaches, as the plan rule lists them (AFK-621)", () => {
    expect(ACCEPTANCE_ROLE_CLAUSE).toContain("widens where something lives or who it reaches name every screen that shows that thing");
    expect(ACCEPTANCE_ROLE_CLAUSE).toContain("why something waits or what a session is handed");
  });

  it("asks for one criterion per line, numbered, never one bundled sentence", () => {
    expect(ACCEPTANCE_ROLE_CLAUSE).toContain("one per line, numbered");
  });

  it("says criteria name no open todo the todo does not need, and the two moves (AFK-580)", () => {
    expect(ACCEPTANCE_ROLE_CLAUSE).toContain("Criteria name no open todo the todo does not need");
    expect(ACCEPTANCE_ROLE_CLAUSE).toContain("goes on that todo's criteria");
    expect(ACCEPTANCE_ROLE_CLAUSE).toContain("make it a need");
  });
});

describe("Activity", () => {
  const forTodo = { ref: "TODO-1", title: "t", body: "" };
  const extending = {
    productPreamble: productPreamble({ ...productBase, commitsSinceArchPass: 0 }),
    sessionName: "widget/TODO-1",
    todo: forTodo,
    attachments: [],
  };
  const byMode = (onActivity: boolean): Record<TodoSessionMode, string> => ({
    do: todoPreamble({ ...extending, onActivity }),
  });

  /* A todo's job: it may be the session sitting in front of the
     user when they say take it off, and `end_session({ stop: true })` is the
     only way off the board a session holds — or when they say park it, which
     is the same ending without `stop` (AFK-145). */
  for (const mode of TODO_SESSION_MODES) {
    it(`tells a ${mode} session on Activity how to park it and how to take it off`, () => {
      expect(paragraphs(byMode(true)[mode])).toContain(ON_ACTIVITY_RULE);
    });
  }

  /* Do holds the card. */
  it("tells a Do session that the card is its own", () => {
    expect(paragraphs(byMode(true).do)).toContain(DO_ON_THE_BOARD_RULE);
  });

  /* AFK-154. Nothing starts after anything now, so nothing may say a stage
     does. And since AFK-574 a Do moves nothing: where its card sits follows
     who it waits on, so the rule names the waits and no column to send. */
  it("promises no stage after the session, and asks for no column", () => {
    for (const mode of TODO_SESSION_MODES) {
      expect(byMode(true)[mode]).not.toContain("Architect");
      expect(byMode(true)[mode]).not.toContain("next stage");
      expect(byMode(true)[mode]).not.toContain("set_stage");
    }
    expect(DO_ON_THE_BOARD_RULE).toContain("`rest_until`");
    expect(DO_ON_THE_BOARD_RULE).toContain("`wait_for`");
  });

  /* The attachmentsClause discipline: most todos are not on Activity, and a
     paragraph about a board they are not on is context spent to say nothing. */
  it("says nothing about Activity to a todo that is not on it", () => {
    for (const mode of TODO_SESSION_MODES) {
      expect(byMode(false)[mode]).not.toContain("Activity");
    }
  });
});

describe("the product altitude", () => {
  it("states the one absolute rule", () => {
    const append = productPreamble({ ...productBase, commitsSinceArchPass: 0 });
    expect(append).toContain("unfinished intent lives on the todo list");
  });

  /* The concurrency protocol (TODO-100) is doctrine, not machinery — these
     sentences ARE the mechanism that stops one session's commit swallowing
     another's, so losing one is losing the feature. The workspace path is
     interpolated into the first: a session told to keep off checkouts it
     cannot name would keep off nothing. The workspace is a container, so the
     merge is addressed at a repo inside it — a session that merged the
     container would merge nothing.

     AFK-150 puts a mechanism back, prescribed by name because sessions
     converge on one anyway and a stated default beats every session
     re-deriving one. Since AFK-650 it is a clone of afk's own remote, pushed
     back under the session's namespace, in place of a worktree off the
     shared checkout. Still never named:
     the `EnterWorktree` tool, which TODO-141 found cannot resolve a repo from
     this container's cwd — that refusal stands, so the assertion guarding it
     stays. */
  it("speaks the whole concurrency protocol, addressed at the repos in the workspace", () => {
    const append = productPreamble({
      ...productBase,
      workspacePath: "/w/afk",
      commitsSinceArchPass: 0,
    });
    expect(append).toContain("/w/afk");
    expect(append).toContain("Isolate your work, for each repo you are actually changing, in a fresh clone");
    expect(append).toContain("merge --ff-only FETCH_HEAD");
    // The prescribed mechanism (AFK-650: a clone of afk's own remote, pushed
    // back under the session's namespace), and above all not the one that
    // cannot work here.
    expect(append).toContain("git clone <afk's remote>");
    expect(append).toContain("s/<ref>/<branch>");
    expect(append).not.toContain("worktree add");
    expect(append).not.toContain("EnterWorktree");
    expect(append).toContain("ListAgents");
    expect(append).toContain("SendMessage");
  });

  /* AFK-313's loose end: nothing in the old sentence routed a session to the
     product's own document on making a checkout runnable before it set one
     up, so a session symlinking node_modules found *Working in an isolated
     checkout* only after hitting the mistake that document already named.
     The briefing lists a product's documents lower down in the same message
     (context.ts's docList), so the sentence can point there rather than
     naming a document that not every product has. */
  it("routes a session to the product's own documents before it sets a checkout up", () => {
    const append = productPreamble({ ...productBase, commitsSinceArchPass: 0 });
    expect(append).not.toContain("however you see fit");
    expect(append).toContain("this product's documents");
    expect(append.indexOf("this product's documents")).toBeLessThan(
      append.indexOf("git clone"),
    );
  });

  /* Every repo lands direct (AFK-742): the repo says only whether it lands
     by hand or through `land`, and no route opens a pull request. */
  it("says the repo decides how work lands, and never names a pull request", () => {
    for (const landing of [{ lander: false, byHand: true }, { lander: true, byHand: true }, { lander: true, byHand: false }]) {
      const append = productPreamble({ ...productBase, commitsSinceArchPass: 0, landing });
      expect(append).toContain("Landing is per repo");
      expect(append).not.toMatch(/open the PR|requires a pull request|open_pull_request|merge_pull_request/i);
    }
    const land = productPreamble({ ...productBase, commitsSinceArchPass: 0, landing: { lander: true, byHand: false } });
    expect(land).toMatch(/call it again with those exactly and `what`/);
    expect(productPreamble({ ...productBase, commitsSinceArchPass: 0 })).toContain("merge --ff-only");
  });

  /* The hold is written as a modifier on the direct route, so it has to say
     what it is *not*. A session told to stop before finishing a procedure
     otherwise reaches for the two tools it has for unfinished work: it
     reports the landing as failed, or files a todo asking someone to press
     the button (AFK-11). */
  it("says a held push is neither a failure nor a loose end", () => {
    const append = productPreamble({ ...productBase, commitsSinceArchPass: 0 });
    expect(append).toContain("hold its push");
    expect(append).toContain("do not push");
    expect(append).toContain("not a failure to report and not a todo to file");
  });

  /* The threshold is doctrine, so it is decided here — the caller passes a
     measurement and does not get to reinterpret what counts as too many. */
  it("holds the nudge below the threshold and speaks it at the threshold", () => {
    const quiet = productPreamble({
      ...productBase,
      commitsSinceArchPass: ARCH_PASS_NUDGE_THRESHOLD - 1,
    });
    expect(quiet).not.toContain("codebase pass");

    const nudged = productPreamble({
      ...productBase,
      commitsSinceArchPass: ARCH_PASS_NUDGE_THRESHOLD,
    });
    expect(nudged).toContain(`${ARCH_PASS_NUDGE_THRESHOLD} commits past`);
    expect(nudged).toContain("improve-codebase-architecture");
  });

  /* AFK-341: past the threshold, `tech_lead` on replaces the nudge with the
     pass-schedule sweep, so the same staleness that would nudge a role-off
     product must stay silent here. */
  it("stays quiet past the threshold once the pass is on a role's schedule", () => {
    const scheduled = productPreamble({
      ...productBase,
      commitsSinceArchPass: ARCH_PASS_NUDGE_THRESHOLD,
      archPassScheduled: true,
    });
    expect(scheduled).not.toContain("codebase pass");
  });

  it("stays quiet when staleness is unmeasurable", () => {
    expect(
      productPreamble({ ...productBase, commitsSinceArchPass: null }),
    ).not.toContain("codebase pass");
  });

  it("adds the never-had-one aside only when it has never had one", () => {
    const never = productPreamble({
      ...productBase,
      everHadArchPass: false,
      commitsSinceArchPass: 99,
    });
    expect(never).toContain("(it has never had one)");
    expect(
      productPreamble({ ...productBase, commitsSinceArchPass: 99 }),
    ).not.toContain("(it has never had one)");
  });

  /* The empty string a ready workspace yields must not survive into the
     payload as a stray blank paragraph — that is what .filter(Boolean) is
     for, and it is easy to lose in a refactor. */
  it("warns about a workspace with no checkout, and leaves no blank paragraph when ready", () => {
    const notReady = productPreamble({
      ...productBase,
      workspaceReady: false,
      workspacePath: "/w/afk",
      commitsSinceArchPass: 0,
    });
    expect(notReady).toContain("/w/afk");
    expect(notReady).toContain("has no checkout yet — this session runs");

    const ready = productPreamble({ ...productBase, commitsSinceArchPass: 0 });
    expect(ready).not.toContain("has no checkout yet — this session runs");
    expect(ready.split("\n").filter((l) => l === "")).toHaveLength(0);
  });
});

/**
 * AFK-157. An exploration is the one product session told what it is — what it
 * yields, and that a design is drawn or written at the user's call — and every
 * other session that extends the product preamble, the codebase pass
 * included, is not.
 */
describe("the exploration", () => {
  const product = productPreamble({ ...productBase, commitsSinceArchPass: 0 });

  it("extends the product preamble with what an exploration is", () => {
    const append = explorePreamble({ productPreamble: product });
    expect(append.startsWith(product)).toBe(true);
    expect(paragraphs(append)).toContain(EXPLORATION_RULE);
  });

  /* AFK-3594: where filed work goes in the Plan is asked on the filing card,
     only for a new epic or milestone or a lone todo put ahead of upkeep, and
     placed with place_item on the answer's id. */
  it("asks where filed work goes in the Plan, and places it on the answer", () => {
    const append = paragraphs(explorePreamble({ productPreamble: product }));
    expect(append).toContain(EXPLORATION_PLACING_RULE);
    expect(EXPLORATION_PLACING_RULE).toMatch(/new epic or milestone/);
    expect(EXPLORATION_PLACING_RULE).toMatch(/`place_item`[^.]*`answerId`/);
    // AFK-13476: an exploration asked the user where a todo went whose epic had left Plan.
    expect(EXPLORATION_PLACING_RULE).toMatch(/Any other lone todo goes to upkeep, which the Delivery lead orders: ask nothing about it\. So does one whose epic has left Plan: file it with no epic, and ask nothing about its place/);
  });

  /* AFK-10210: where the product manager is on, afk hands it what the
     exploration files, so the exploration neither asks where it goes nor
     offers an epic; elsewhere, it is told that a product whose product
     manager is on takes what it files there. */
  it("hands what it files to the product manager where one is on, and says so elsewhere", () => {
    const on = paragraphs(explorePreamble({ productPreamble: product, rolesOn: ["product_manager"] }));
    expect(on).toContain(EXPLORATION_HANDED_ON_RULE);
    for (const rule of [EXPLORATION_PLACING_RULE, EPIC_OFFER_RULE, HANDED_ON_ELSEWHERE_RULE, explorationAcceptanceRule()]) expect(on).not.toContain(rule);
    expect(EXPLORATION_HANDED_ON_RULE).toMatch(/writes the criteria, records the decision on the Roadmap as the person's, groups the todos into an epic and places them/);
    expect(EXPLORATION_HANDED_ON_RULE).toMatch(/make no epic, even one the person names, since the product manager makes it, and ask them neither where the work goes on Plan nor about an epic/);
    expect(EXPLORATION_HANDED_ON_RULE).toMatch(/disagrees with the work, it asks you/);

    const off = paragraphs(explorePreamble({ productPreamble: product, rolesOn: ["ops_manager"] }));
    for (const rule of [EXPLORATION_PLACING_RULE, EPIC_OFFER_RULE, HANDED_ON_ELSEWHERE_RULE, explorationAcceptanceRule()]) expect(off).toContain(rule);
    expect(off).not.toContain(EXPLORATION_HANDED_ON_RULE);
    expect(HANDED_ON_ELSEWHERE_RULE).toMatch(/make no epic there \(`create_epic` refuses one\)/);

    const client = paragraphs(clientDocsPreamble({ client: { name: "C" }, products: [{ id: "p", name: "P", status: "active", productManager: true }], docs: [], totalDocs: 0 }));
    expect(client).toContain(HANDED_ON_ELSEWHERE_RULE);
    expect(client.join("\n")).toContain('"productManager":true');
  });

  /* AFK-10329: afk's UX manager and a UX pass on afk walk staging's board
     through staging_reads, and are told so; a pass anywhere else hears nothing. */
  it("tells a UX pass on afk, and afk's UX manager, that they walk staging's board", () => {
    expect(paragraphs(architecturePreamble({ productPreamble: product, kind: "UX pass", walksStaging: true }))).toContain(stagingWalkRule("you"));
    expect(architecturePreamble({ productPreamble: product, kind: "UX pass" })).not.toContain("staging_reads");
    const uxManager = (served: string[]) => rolePreamble({ basePreamble: product, role: ROLE_COPY.ux_manager, served: new Set(served) });
    expect(uxManager(["read_todo", "staging_reads"])).toContain(stagingWalkRule("you and your UX pass"));
    expect(uxManager(["read_todo"])).not.toContain("staging_reads");
    expect(stagingWalkRule("you")).toMatch(/read-only.*every answer refused.*not main's head/);
  });

  /* AFK-530, AFK-1905: on a product whose product manager is on, a pass's
     own card reaches a user who is not in it as a stored card in the Inbox,
     naming its subject, and it is told so; an exploration hears nothing. */
  it("says where a pass's own card goes on a product whose product manager is on, and only a pass's", () => {
    expect(explorePreamble({ productPreamble: product })).not.toContain(ORIGIN_STORED_CARD_RULE);
    const pass = paragraphs(architecturePreamble({ productPreamble: product, namesSubjects: true }));
    expect(pass).toContain(ORIGIN_STORED_CARD_RULE);
    expect(pass).toContain(QUESTION_SUBJECT_RULE);
    expect(architecturePreamble({ productPreamble: product })).not.toContain(ORIGIN_STORED_CARD_RULE);
    expect(ORIGIN_STORED_CARD_RULE).not.toMatch(/only the ops manager interrupts/);
    // Nothing of it is staged at a sitting any more.
    for (const rule of [ORIGIN_STORED_CARD_RULE, QUESTION_SUBJECT_RULE]) {
      expect(rule).toMatch(/Inbox/);
      expect(rule).not.toMatch(/sitting|slide|staged/);
    }
  });

  /* AFK-1905, P1 of AFK-1909's plan: the product manager asks what blocks
     work in the Inbox, keeps direction to a proposal slide, and asks
     nothing while the user sits a deck with it. */
  it("tells the product manager to ask what blocks work in the Inbox, and to propose direction", () => {
    expect(PRODUCT_MANAGER_INBOX_CLAUSE).toMatch(/ask what blocks work with `ask_questions`/);
    expect(PRODUCT_MANAGER_INBOX_CLAUSE).toMatch(/goes to their Inbox/);
    expect(PRODUCT_MANAGER_INBOX_CLAUSE).toMatch(/Direction is a proposal \(`propose`\), its own Inbox item/);
    expect(PRODUCT_MANAGER_INBOX_CLAUSE).toMatch(/ask nothing with `ask_questions`/);
  });

  /* The gate is why the paragraph exists: the tap-to-pay exploration held the
     canvas, wrote a proposal for 100 minutes, and never asked. And a plan or
     design is placed by an owner a tool can name. */
  it("states the design gate, and where a plan or design lives", () => {
    expect(EXPLORATION_RULE).toContain("drawn or written as a proposal");
    // AFK-847: drawn with afk's own skill, published to afk and linked as
    // design:, with nothing left of the Artifact tool or Claude Design.
    expect(EXPLORATION_RULE).toContain("`afk:design`");
    expect(EXPLORATION_RULE).toContain("`publish_design`");
    expect(EXPLORATION_RULE).toContain("design:<id>");
    // AFK-2643: the card draws only on a line of its own, so the rule says
    // where to put the link, never "in prose".
    expect(EXPLORATION_RULE).toContain("on a line of its own the link draws as a card");
    expect(EXPLORATION_RULE).toContain("inside a sentence it is a link that shows the still on hover");
    expect(EXPLORATION_RULE).not.toContain("link it in prose");
    expect(EXPLORATION_RULE).not.toMatch(/Artifact|quickstart|Claude Design|canvas/);
    expect(EXPLORATION_RULE).toContain("the user's call");
    expect(EXPLORATION_RULE).toContain("then wait");
    // AFK-1315: the plan stays on the exploration, made one with make_plan.
    expect(EXPLORATION_RULE).not.toContain("epic_id");
    expect(EXPLORATION_RULE).toContain("`make_plan`");
    expect(EXPLORATION_RULE).toContain("never go on an epic");
    // AFK-235: the gate lost the epic. A canvas is found by the details pane
    // and a proposal is a draft; the epic is offered on the todos' card.
    expect(EXPLORATION_RULE).not.toContain("offer its epic on the same card");
    expect(EXPLORATION_RULE).toContain("`draft: true`");
  });

  /* AFK-308: the gate settles the form once, here, and both its answers have
     to survive the trip down to the Do sessions. A decline is written into
     `## Decided` as a decision — four Do sessions closed "no canvas" after
     asking a question the user had already answered — and a canvas the epic
     was declined for is linked from every todo whose screens it covers, not
     only the one it most concerns. */
  it("sends the gate's two answers down to the todos", () => {
    expect(EXPLORATION_RULE).toContain("a decision too");
    expect(EXPLORATION_RULE).toContain("`## Decided`");
    expect(EXPLORATION_RULE).toContain("not drawn, on the user's call");
    expect(EXPLORATION_RULE).toContain("every todo whose screens it covers");
  });

  /* AFK-235: AFK-218 carded its scope on turn one and offered an epic before
     drawing, because this paragraph made every exploration the first step of
     a delivery. It is a conversation until the user says otherwise. */
  it("explores until the user says to build, file or plan", () => {
    expect(EXPLORATION_RULE).toContain("a conversation until the user says to build, file or plan");
    expect(EXPLORATION_RULE).toContain("the work you would recommend starts only on that signal too");
  });

  /* The codebase pass hears the product preamble unextended, so it must
     not carry the paragraph; nor may either of a todo's jobs, which are not
     explorations, nor a client session, which holds no canvas. */
  it("is heard by no other session", () => {
    const onTodo = {
      productPreamble: product,
      sessionName: "widget/TODO-1",
      todo: { ref: "TODO-1", title: "t", body: "" },
      onActivity: true,
      attachments: [],
    };
    for (const append of [
      product,
      architecturePreamble({
        productPreamble: product,
        self: { ref: "WID-4", sessionName: "widget/WID-4" },
      }),
      todoPreamble(onTodo),
      clientDocsPreamble({ client: { name: "C" }, products: [], docs: [], totalDocs: 0 }),
    ]) {
      expect(append).not.toContain(EXPLORATION_RULE);
    }
  });

  /* AFK-174. A session above a todo is told its own ref, as a todo session is
     told its name, so it cites itself by ref rather than by uuid prefix — which
     is how AFK-161 and AFK-163 had to cite the exploration that filed them. */
  it("tells an exploration, a pass and a client session their own ref", () => {
    const cases: [string, string][] = [
      [
        explorePreamble({
          productPreamble: product,
          self: { ref: "WID-12", sessionName: "widget/WID-12" },
        }),
        "`widget/WID-12`",
      ],
      [
        architecturePreamble({
          productPreamble: product,
          self: { ref: "WID-13", sessionName: "widget/WID-13" },
        }),
        "`widget/WID-13`",
      ],
      [
        clientDocsPreamble({
          client: { name: "C" },
          products: [],
          docs: [],
          totalDocs: 0,
          self: { ref: "WID-14", sessionName: "client/WID-14" },
        }),
        "`client/WID-14`",
      ],
    ];
    for (const [append, name] of cases) {
      expect(append).toMatch(/is WID-1\d: a ref names a piece of intent/);
      expect(append).toContain(name);
      expect(append).toContain("never by its session id");
    }
  });

  /* An exploration born before refs was never backfilled, so it has nothing
     to say about itself — and a pass without one hears the product preamble
     exactly as it did. */
  it("says nothing of a ref a session was never minted", () => {
    expect(explorePreamble({ productPreamble: product })).not.toContain("a ref names");
    expect(architecturePreamble({ productPreamble: product })).not.toContain("a ref names");
  });

  /* AFK-175: when an exploration names itself. Its own paragraph because a
     client's exploration hears it too, and neither of a todo's jobs does —
     they have no name to give.

     It said when to end, too, until AFK-265 (ADR 0033): the platform reads
     that from the rest verdict now, and no preamble anywhere asks a session
     to declare its own finish. The absence is asserted below, at every
     altitude, because a rule that comes back would put the instruction back
     in front of the observation. */
  it("says when to name itself, at both altitudes an exploration runs", () => {
    const client = clientDocsPreamble({ client: { name: "C" }, products: [], docs: [], totalDocs: 0 });
    for (const append of [explorePreamble({ productPreamble: product }), client]) {
      expect(paragraphs(append)).toContain(EXPLORATION_NAME_RULE);
    }
    expect(EXPLORATION_NAME_RULE).toContain("`set_title`");

    const onTodo = {
      productPreamble: product,
      sessionName: "widget/TODO-1",
      todo: { ref: "TODO-1", title: "t", body: "" },
      onActivity: true,
      attachments: [],
    };
    for (const append of [
      product,
      todoPreamble(onTodo),
    ]) {
      expect(append).not.toContain(EXPLORATION_NAME_RULE);
    }
  });

  /* AFK-265, ADR 0033: no preamble asks a session to end itself. A session
     that has finished is ended by the platform, from the verdict that reads
     the end of its turn — and telling it so would be telling it a model reads
     its last message, which invites it to write for the classifier. The one
     `end_session` left is a todo's board tool, which `ON_ACTIVITY_RULE` names
     for `stop` and for parking, and neither is a finish. */
  it("asks no session to declare its own finish", () => {
    const onTodo = {
      productPreamble: product,
      sessionName: "widget/TODO-1",
      todo: { ref: "TODO-1", title: "t", body: "" },
      onActivity: true,
      attachments: [],
    };
    const everywhere = [
      product,
      explorePreamble({ productPreamble: product }),
      architecturePreamble({ productPreamble: product }),
      clientDocsPreamble({ client: { name: "C" }, products: [], docs: [], totalDocs: 0 }),
      todoPreamble(onTodo),
    ];
    for (const append of everywhere) {
      expect(append).not.toContain("end it with `end_session`");
      expect(append).not.toContain("waiting on nothing");
    }
    // And the survivor is the board's, on a todo and nowhere else.
    expect(ON_ACTIVITY_RULE).toContain("`end_session` with `stop: true`");
    expect(explorePreamble({ productPreamble: product })).not.toContain("end_session");
  });

  /* AFK-191, then AFK-207: a group is granted by the user, never assumed —
     the pill's rule became the epic's. The rule is heard wherever todos are filed — an exploration at either
     altitude, and the codebase pass, which files them in quantity. The
     pass hears the finish beside it, since its card parks on *needs you* the
     same way; it hears no naming rule, because the platform has already
     named it by its date. Since AFK-2929 the pass files found work, which
     goes to upkeep, so it hears that instead of the offer. */
  it("asks for the epic rather than assuming it, wherever an exploration files todos", () => {
    const client = clientDocsPreamble({ client: { name: "C" }, products: [], docs: [], totalDocs: 0 });
    const pass = architecturePreamble({
      productPreamble: product,
      self: { ref: "AFK-1", sessionName: "widget/AFK-1" },
    });
    for (const append of [explorePreamble({ productPreamble: product }), client]) {
      expect(paragraphs(append)).toContain(EPIC_OFFER_RULE);
    }
    expect(paragraphs(pass)).not.toContain(EPIC_OFFER_RULE);
    expect(paragraphs(pass)).toContain(FINDER_EPIC_RULE);
    expect(EPIC_OFFER_RULE).toContain("never make one unasked");
    // Joining an open epic is the filer's own call (AFK-3126).
    expect(EPIC_OFFER_RULE).toContain("is yours, by the epic test, so never ask it");
    expect(EPIC_OFFER_RULE).not.toContain("an existing one they belong to");
    expect(EPIC_OFFER_RULE).toContain("`create_epic`");
    expect(paragraphs(pass)).not.toContain(EXPLORATION_NAME_RULE);
    expect(product).not.toContain(EPIC_OFFER_RULE);
  });

  /* AFK-3126: an exploration's marked questions reach the roles that are on,
     so its briefing says which to mark, and where the UX manager is on the
     draw gate is that role's. With no role on it hears none of it. */
  it("tells an exploration which questions to mark for a role, and gives the draw gate to the UX manager", () => {
    expect(explorationRolesRule([])).toBeNull();
    expect(explorePreamble({ productPreamble: product })).not.toContain("This product has standing roles: mark `kind`");
    const pmOnly = explorationRolesRule(["product_manager"])!;
    expect(pmOnly).toContain("it goes to that role where it is on");
    expect(pmOnly).toContain("leave unmarked the direction you are shaping with the user");
    expect(pmOnly).not.toContain("UX manager's call");
    const withUx = explorationRolesRule(["product_manager", "ux_manager"])!;
    expect(withUx).toContain("Whether a design is drawn or written is the UX manager's call here");
    expect(withUx).toContain("`kind: ux`");
    const append = paragraphs(explorePreamble({ productPreamble: product, rolesOn: ["ux_manager"] }));
    expect(append).toContain(explorationRolesRule(["ux_manager"])!);
    // Heard after the exploration rule whose draw gate it overrides.
    expect(append.indexOf(explorationRolesRule(["ux_manager"])!)).toBeGreaterThan(append.indexOf(EXPLORATION_RULE));
  });

  /* AFK-3634: where the product manager is off, an exploration is served
     set_acceptance, so its briefing hands it the product manager's clause on
     writing criteria; where the role is on, it hears none of it. */
  it("tells an exploration to write the criteria of what it files only where the product manager is off", () => {
    const off = paragraphs(explorePreamble({ productPreamble: product, rolesOn: ["ux_manager"] }));
    expect(off).toContain(explorationAcceptanceRule());
    expect(explorationAcceptanceRule()).toContain(ACCEPTANCE_ROLE_CLAUSE);
    expect(explorationAcceptanceRule()).toContain("no product manager on");
    expect(paragraphs(explorePreamble({ productPreamble: product }))).toContain(explorationAcceptanceRule());
    expect(explorePreamble({ productPreamble: product, rolesOn: ["product_manager"] })).not.toContain("`set_acceptance`");
  });

  /* AFK-7458: every exploration holds add_journey, product manager on or
     off, so every one hears that a demo is never a journey. */
  it("tells every exploration that a filer mints no journey for a todo's demo", () => {
    expect(JOURNEY_FILER_RULE).toContain("A todo's demo is a `Journey:` line in prose, never a journey: mint none for it, whoever asks, its Do included.");
    expect(JOURNEY_FILER_RULE).toContain("something a person does end to end, which many todos change");
    expect(JOURNEY_FILER_RULE).toContain("only on a person's yes to its title, roles and why");
    for (const rolesOn of [undefined, ["ux_manager"] as const, ["product_manager"] as const]) {
      expect(paragraphs(explorePreamble({ productPreamble: product, rolesOn }))).toContain(JOURNEY_FILER_RULE);
    }
  });

  /* AFK-2431: where the architect takes questions (on, its Architecture
     accepted — the seat's rolesOn is rolesTakingQuestions'), a plan that
     changes the product's shape asks it before the filing card. */
  it("tells an exploration to ask its architect before filing a change of shape, only where the architect takes questions", () => {
    expect(explorationRolesRule(["product_manager"])).not.toContain(EXPLORATION_SHAPE_RULE);
    const withArchitect = explorationRolesRule(["architect"])!;
    expect(withArchitect).toContain(EXPLORATION_SHAPE_RULE);
    expect(EXPLORATION_SHAPE_RULE).toContain("`kind: architecture` before the card that puts the todos to the user");
    expect(EXPLORATION_SHAPE_RULE).toContain("`design`");
    expect(EXPLORATION_SHAPE_RULE).toContain("with a need on the trust todo");
  });

  /* AFK-178: a Do's questions come to the exploration that filed its todo
     first. Heard wherever an exploration files todos, and restated in the
     message that carries the questions, because the origins it reaches are old
     sessions whose briefing predates the rule (adr/0008). */
  it("tells an exploration it answers its todos' Do sessions, by re-deriving", () => {
    const client = clientDocsPreamble({ client: { name: "C" }, products: [], docs: [], totalDocs: 0 });
    expect(paragraphs(explorePreamble({ productPreamble: product }))).toContain(ORIGIN_ANSWER_RULE);
    expect(paragraphs(client)).toContain(ORIGIN_ANSWER_RULE);
    expect(product).not.toContain(ORIGIN_ANSWER_RULE);
    expect(ORIGIN_ANSWER_RULE).toContain("`answer_questions`");
    expect(ORIGIN_ANSWER_RULE).toContain("never by quoting your document");
    expect(PLAN_RULE).toContain("put their questions to this exploration first");

    const message = routedQuestionsMessage({
      todo: { ref: "AFK-178", title: "Route the cards" },
      questions: [{ question: "Cap?", options: [{ label: "40", recommended: true }, { label: "80" }] }],
    });
    expect(message).toContain("`answer_questions` call (todo: AFK-178)");
    expect(message).toContain("never by quoting your document");
    expect(message).toContain("consent to act");
    // A grill arrives in batches, and an origin that ends itself between them
    // is revived once per batch — the platform ends the one it woke.
    expect(message).toContain("Do not end the session for this");
    expect(message).toContain('"question": "Cap?"');
  });

  /* AFK-432: the platform's nudge for a Do that sounds finished with its todo
     still open, in place of the user asking "so are you done?" by hand. */
  it("gives a nudged Do its ways out: close it, wait on what is outstanding, or ask", () => {
    const message = closeNudgeMessage({ ref: "AFK-407", title: "Land the thing" });
    expect(message).toContain("AFK-407");
    expect(message).toContain('"Land the thing"');
    for (const tool of ["`close_todo`", "`wait_for`", "`rest_until`", "`ask_questions`"]) expect(message).toContain(tool);
    expect(message).not.toContain("say what it is");
  });

  /* AFK-3840: a Do parked as still asking was never told that its todo held
     nothing to wake it, so afk tells it once before the park. */
  it("tells a Do nothing will wake it, and names every way to wait or end", () => {
    const message = noWakeMessage({ ref: "AFK-407", title: "Land the thing" });
    expect(message).toContain("Nothing will wake this session");
    expect(message).toContain('AFK-407 "Land the thing"');
    for (const tool of ["`wait_for`", "`rest_until`", "`close_todo`", "`ask_questions`"]) expect(message).toContain(tool);
    expect(message).toContain("Inbox");
  });

  /* AFK-13477: a Do resting an hour on its own task is told once before the
     ceiling parks it, so a long run and a hung one each get their way out. */
  it("tells a Do its task has run an hour, and names each way on", () => {
    const message = ceilingToldMessage({ ref: "AFK-407", title: "Land the thing" });
    expect(message).toContain("**You have waited an hour on your background task.**");
    expect(message).toContain('AFK-407 "Land the thing"');
    expect(message).toContain("Read its output now. If it hangs, or finished without telling you, stop it and carry on with your work.");
    expect(message).toContain("If it is still making progress, end your turn and leave it running: afk parks this session if it is still waiting on it an hour from now, and the task ends with the park.");
    expect(message).toContain("If you are waiting on something other than your own task, wait on it: `wait_for` the todo, delivery, landing or condition, or `rest_until` a time.");
  });

  /* AFK-13477: a proof's steps are the Do's own, its routes on afk, and afk's ops manager's line on staging's board. */
  it("words each route a Do would otherwise hand the user", () => {
    expect(PROOF_STEPS_RULE).toContain("A proof's steps, and a live check's reading, are your own work wherever software can take them.");
    expect(PROOF_STEPS_RULE).toContain("Where you can't see a page, read what it shows from the stored rows behind it, or make that state on a copy of your own and look there;");
    expect(PROOF_STEPS_RULE).toContain("where a reading only needs an act people make in the ordinary course of their work, such as opening a page or a terminal, wait for that act rather than asking someone to make it;");
    expect(PROOF_STEPS_RULE).toContain("a word meant for another session goes to it from you, with `SendMessage`, never through a person.");
    expect(PROOF_STEPS_RULE).toContain("A step only a person can take, which nobody takes in the ordinary course, stays a question to them: a sign-in, a run on their own machine or on a board no session reaches, or a decision their calls keep.");
    const afk = stagingStepsClause(true);
    expect(afk).toContain("`staging_steps` takes those steps on staging's board: a fixture product's pages, a session started on a fixture product, and a message to a fixture session, each told as Proof session's, a peer's.");
    expect(afk).toContain("is `wait_for` an `occurrence` of that `route`, such as `POST /api/terminal` for a terminal opened or `GET /api/metrics` for a look at Metrics.");
    expect(stagingStepsClause(false)).toBe("");
    expect(STAGING_STEPS_ASK_RULE).toContain("a step on staging's board is never an ask, nor a question for the user, unless it gives a person's word");
    expect(STAGING_STEPS_ASK_RULE).toContain("Answer the Do so, rather than filing it.");
  });

  /* AFK-14275: afk's ops manager keeps a step on staging's board that gives a person's word an ask. */
  it("keeps a step on staging's board that gives a person's word an ask", () => {
    expect(STAGING_STEPS_ASK_RULE).toContain("A step that gives a person's word stays an ask, or a question for the user, even where Proof session could answer it: a yes a fixture session or role waits on as a person's consent, such as to a click op's next use or to a write to a team's real tools.");
  });

  /* AFK-7134: end_session refuses a Do with nothing to wake it, in the no-wake message's words. */
  it("refuses an end with nothing to wake it, naming every way to wait or end", () => {
    const refusal = noWakeRefusal({ ref: "AFK-407", title: "Land the thing" });
    expect(refusal).toContain("Nothing would wake this session, so it carries on.");
    expect(refusal).toContain('AFK-407 "Land the thing"');
    expect(refusal).toContain("no person typed into this turn to ask you to park it");
    for (const tool of ["`wait_for`", "`rest_until`", "`close_todo`", "`ask_questions`"]) expect(refusal).toContain(tool);
    expect(noWakeMessage({ ref: "AFK-407", title: "Land the thing" })).toContain("If you are waiting on something, wait on it: `wait_for` the todo, delivery, landing or condition, or `rest_until` a time.");
  });

  /* AFK-289, AFK-305, AFK-1319: when the last open todo a session filed
     closes, whatever epics it sits in, that session is woken to say whether
     the aim was met. It is the session that drew the plan. Self-contained
     for `routedQuestionsMessage`'s reason twice over — adr/0008 records a
     briefing once per conversation, so a revived origin hears no rules at
     all, and these origins predate the wake existing. */
  it("tells the session that filed the work its aim is unjudged, and what the four moves are", () => {
    const message = workReviewMessage({
      plans: [{ id: "doc-1", title: "The terminal plan" }],
      designs: [{ id: "des-1", title: "The terminal screens" }],
      documents: [{ id: "doc-2", title: "A record of the pass" }],
      members: [
        {
          ref: "AFK-276",
          title: "request_command",
          outcome: "done",
          body: "What it absorbed and what it declined.",
          epic: "AFK-272",
          filed: [
            { ref: "AFK-288", title: "Done comes too early", state: "open", epic: null },
            { ref: "AFK-295", title: "Joined it", state: "closed", epic: "AFK-272" },
          ],
        },
        { ref: "AFK-277", title: "Bind to loopback", outcome: "wont_do", body: null, epic: "AFK-273", filed: [] },
        { ref: "AFK-274", title: "Filed in no epic", outcome: "done", body: null, epic: null, filed: [] },
      ],
      epics: [
        {
          ref: "AFK-272",
          title: "In-app terminal",
          others: [
            {
              ref: "AFK-294",
              title: "A member somebody else drew",
              state: "closed",
              outcome: "done",
              filer: "AFK-293",
            },
          ],
        },
        {
          ref: "AFK-273",
          title: "Another epic",
          others: [{ ref: "AFK-299", title: "What came after", state: "open", outcome: null, filer: "AFK-298" }],
        },
      ],
    });
    expect(message).toContain("Everything you filed is now closed");
    // AFK-1315: the plan is this session's plans and designs, never an epic's body.
    expect(message).toContain('"The terminal plan" (doc_id: doc-1)');
    expect(message).toContain('"The terminal screens" (design_id: des-1)');
    expect(message).toContain('"A record of the pass" (doc_id: doc-2)');
    // The four moves the 2026-09-18 trial supplied by mouth each time.
    expect(message).toContain("Say whether the aim was met");
    expect(message).toContain("Correct the plan");
    expect(message).toContain("card of your own");
    expect(message).toContain("attributed, dated addition");
    // AFK-1578: what is left is filed, not put to the user for a yes.
    expect(message).toContain("Settle what is left yourself");
    expect(message).toContain(FOUND_WORK_FILING_RULE);
    expect(message).not.toContain("authorises every filing");
    // The verdict that costs nothing, so a wake does not invent a card.
    expect(message).toContain("say so briefly and raise no card");
    // AFK-290's three moves are that todo's to write, not this message's.
    expect(message).not.toContain("mine now");

    // Every todo, wherever it sits.
    expect(message).toContain("AFK-276 — done — in AFK-272");
    expect(message).toContain("AFK-277 — won't do — in AFK-273");
    expect(message).toContain("AFK-274 — done — in no epic");
    // A todo filed outside its todo's epic is the signal that named AFK-288.
    expect(message).toContain("filed AFK-288 (open)");
    expect(message).toContain("**outside AFK-272**, in no epic");
    expect(message).toContain('filed AFK-295 (closed) "Joined it" — in AFK-272');
    expect(message).toContain("filed nothing");
    expect(message).toContain("_no closing body_");
    // AFK-1314's Decided 8: each epic's other todos, and who filed them.
    expect(message).toContain('The rest of AFK-272 "In-app terminal", which you did not file');
    expect(message).toContain("AFK-294 (done) \"A member somebody else drew\" — filed by AFK-293");
    expect(message).toContain('The rest of AFK-273 "Another epic", which you did not file');
    expect(message).toContain("AFK-299 (open) \"What came after\" — filed by AFK-298");
    // What no table holds is said out loud, so the list does not read as all.
    expect(message).toContain("turned down on a card before drafts (AFK-1162) is recorded nowhere");
    expect(message).toContain("handed off as a draft and the user declined is written into that member's body");
  });

  /* AFK-451: a product manager woken to review work it filed settles what
     is left itself — files it or writes the roadmap — rather than carding
     the user for consent, which is the tax AFK-344 took off the role. */
  it("tells a product manager to settle what is left with no card", () => {
    const group = {
      plans: [],
      designs: [],
      documents: [],
      members: [{ ref: "SHOP-171", title: "m", outcome: "done", body: null, epic: "SHOP-170", filed: [] }],
      epics: [],
    };
    const pm = workReviewMessage(group, { productManager: true });
    expect(pm).toContain("Settle what is left yourself, with no card");
    expect(pm).toContain("write it into the roadmap");
    // AFK-1955: no deck reports it any more; it lives on what was written.
    expect(pm).toContain("What you decide stays on what you wrote, never on a card asking the user.");
    expect(pm).not.toContain("information slide");
    expect(pm).not.toContain("next demo's deck");
    expect(pm).not.toContain("card of your own");
    expect(pm).not.toContain(FOUND_WORK_FILING_RULE);
    // AFK-496: work that belongs to an epic with none yet gets one made.
    expect(pm).toContain("make one with `create_epic` rather than offering it");
    expect(workReviewMessage(group)).toContain(FOUND_WORK_FILING_RULE);
    expect(workReviewMessage(group)).not.toContain("create_epic");
  });

  it("says no plan was made rather than drawing a blank", () => {
    const message = workReviewMessage({
      plans: [],
      designs: [],
      documents: [],
      members: [{ ref: "AFK-265", title: "m", outcome: "done", body: null, epic: "AFK-264", filed: [] }],
      epics: [{ ref: "AFK-264", title: "Rest verdict", others: [] }],
    });
    expect(message).toContain("You made no document or design your plan");
    expect(message).toContain("Re-read the plan");
    // Nothing else in the epic: no section for it.
    expect(message).not.toContain("which you did not file");
  });

  /* AFK-847: a design on the todo settles the screens it draws, as an
     attachment settles what it says, so the briefing names it as the design:
     link every session is taught to write — and says nothing where there is
     none. Its filer's designs are named the same way (AFK-1315). */
  it("names a todo's and its filer's designs as design: links", () => {
    const base = {
      productPreamble: product,
      sessionName: "afk/do/AFK-9",
      todo: { ref: "AFK-9", title: "t", body: "" },
      onActivity: false,
      attachments: [],
    };
    const plain = todoPreamble(base);
    expect(plain).not.toContain("design:");
    const drawn = todoPreamble({
      ...base,
      designs: [{ id: "d-1", title: "Drafts panel" }],
      filerPlans: {
        name: "AFK-7",
        plans: [],
        designs: [
          { id: "d-2", title: "Switcher" },
          { id: "d-3", title: "Sidebar" },
        ],
      },
    });
    expect(drawn).toContain("AFK-9 links one design: [Drafts panel](design:d-1). It fixes the screens it draws");
    expect(drawn).toContain("its designs — [Switcher](design:d-2); [Sidebar](design:d-3)");
    expect(drawn).toContain("`read_design`");
    expect(drawn).not.toContain("  ");
  });

  /* AFK-249: a Do or Chat that files a todo is asked its questions first too,
     and told it found the work rather than drew it — in the briefing, and in
     the message, which is all an old session hears. */
  it("tells a todo session it answers what it filed, as a finder", () => {
    const base = {
      productPreamble: product,
      sessionName: "widget/TODO-1",
      todo: { ref: "TODO-1", title: "t", body: "" },
      onActivity: false,
      attachments: [],
    };
    for (const append of [todoPreamble(base)]) {
      expect(paragraphs(append)).toContain(ORIGIN_ANSWER_RULE);
      expect(paragraphs(append)).toContain(FILER_ANSWER_RULE);
    }
    // AFK-13476: a finder sent its todo's plan to the user as "a decision"; building it was already settled.
    expect(["forward whatever is a decision", "whether to build it is settled", ORIGIN_FORWARD_RULE].map((w) => FILER_ANSWER_RULE.includes(w))).toEqual([false, true, true]);
    expect(paragraphs(explorePreamble({ productPreamble: product }))).not.toContain(FILER_ANSWER_RULE);

    const facts = {
      todo: { ref: "AFK-92", title: "A defect" },
      questions: [{ question: "Cap?", options: [{ label: "40", recommended: true }, { label: "80" }] }],
    };
    const finder = routedQuestionsMessage({ ...facts, filer: true });
    expect(finder).toContain("you found what the Do works from");
    expect(["forward whatever is a decision about what to build", "AFK-92 is filed and being worked, so whether to build it is settled", ORIGIN_FORWARD_RULE].map((w) => finder.includes(w))).toEqual([false, true, true]);
    expect(finder).not.toContain("your design's reasoning");
    expect(finder).toContain("consent to act");
    expect(finder).toContain("Do not end the session for this");
    expect(routedQuestionsMessage(facts)).not.toContain("you found");
  });

  /* AFK-290: a loose end a Do found goes to the session that drew its todo,
     which answers where it belongs, takes it over, or sends it back. The rule
     is named in the briefing and spelt in the message that carries one —
     costing every session that can file a todo one sentence, and an origin
     that was briefed before the rule nothing at all (adr/0008). */
  it("tells an origin what to do with a loose end, and only a drawn one", () => {
    expect(ORIGIN_ANSWER_RULE).toContain("A loose end it found comes the same way");
    // Both flags by name (AFK-296): the mark a loose end arrives under, and
    // the one that takes it over.
    expect(ORIGIN_ANSWER_RULE).toContain("marked `loose_end`");
    expect(ORIGIN_ANSWER_RULE).toContain("`mine: true`");
    // A taken finding is found work, which the exploration files itself with
    // no card (AFK-1578) — not the user's "build, file or plan".
    expect(EXPLORATION_RULE).toContain("is found work, not that signal");
    expect(EXPLORATION_RULE).not.toContain("filed only on the user's yes");

    const facts = {
      todo: { ref: "AFK-290", title: "Where a loose end goes" },
      questions: [{ question: "File it?", options: [{ label: "yes", recommended: true }, { label: "no" }] }],
    };
    const drawn = routedQuestionsMessage(facts);
    // The question it asks of itself, and the three moves it then picks from.
    expect(drawn).toContain("whether it changes what you set out to do");
    // AFK-8082: it reads the todo and the code before it picks a move, since
    // most origins answered from the card's words alone.
    expect(drawn).toContain(LOOSE_END_READ_RULE);
    expect(drawn.indexOf(LOOSE_END_READ_RULE)).toBeLessThan(drawn.indexOf("Three moves"));
    expect(LOOSE_END_READ_RULE).toContain("read the todo (`read_todo`) and the code the finding names");
    expect(drawn).toContain("It already has a home");
    expect(drawn).toContain("Answer `mine: true`");
    expect(drawn).toContain("the Do is free to close");
    // The guard's half of the bargain, said where the origin will act on it
    // (AFK-296): the card it owes is what lets the session end.
    expect(drawn).toContain("the platform will not end this session");
    expect(drawn).toContain("It is not about your work");
    // Found work is the origin's to file (AFK-1578), and the two obligations
    // it shares with the review of finished work are the same words there
    // (AFK-289).
    expect(drawn).toContain(FOUND_WORK_FILING_RULE);
    expect(drawn).toContain("spend");
    expect(drawn).toContain(PLAN_CORRECTION_RULE);
    expect(drawn).toContain(FINDERS_TODO_RULE);
    // A finder holds no plan, so a finding is not its to take.
    expect(routedQuestionsMessage({ ...facts, filer: true })).not.toContain("mine: true");
  });

  /* AFK-451: a product manager that filed the todo is the origin, and hears
     the role's moves — file or decline, no card — read as the origin rather
     than as the second look it gets when some other origin passed. An
     exploration origin keeps the exploration's moves, which since AFK-1578 file found work too but may still card a decision. */
  it("gives a product-manager origin the role's loose-end moves, and an exploration its own", () => {
    const facts = {
      todo: { ref: "SHOP-180", title: "The till pushes on its sync loop" },
      questions: [{ question: "File it?", loose_end: true, options: [{ label: "yes", recommended: true }, { label: "no" }] }],
    };
    const pm = routedQuestionsMessage({ ...facts, productManager: true });
    expect(pm).toContain("It comes to you as product manager");
    expect(pm).toContain("because you filed this todo.");
    expect(pm).not.toContain("because its own origin did not take it");
    expect(pm).toContain("Answer `mine: true`");
    expect(pm).toContain(LOOSE_END_READ_RULE);
    expect(pm).toContain("it needs no card");
    expect(pm).toContain("write it into the roadmap rather than carding it");
    expect(pm).toContain("Either way it stays on what you filed, closed or wrote, and never reaches the user as a card asking for an answer.");
    expect(pm).not.toContain("information slide");
    expect(pm).not.toContain(FOUND_WORK_FILING_RULE);
    expect(pm).not.toContain("bring the user the result on a card");
    // AFK-496: a member the epic needs, where there is no epic yet, makes one.
    expect(pm).toContain("make one with `create_epic` and put its members in — never offer it");

    const exploration = routedQuestionsMessage(facts);
    expect(exploration).toContain("The finding is then yours to settle");
    expect(exploration).toContain(FOUND_WORK_FILING_RULE);
    expect(exploration).not.toContain("It comes to you as product manager");

    // The second look keeps its own reason for arriving.
    const second = roleRoutedLooseEndMessage({ ...facts, role: "product manager" });
    expect(second).toContain("because its own origin did not take it — not because you filed this todo");
  });

  /* The other half of the same rule: the Do's briefing names its origin, says
     the card goes there unmarked, and says what each of the three answers
     means for this session. Absent unless the todo was drawn. Since AFK-296
     the card is marked rather than merely unmarked: `loose_end` is what makes
     the route countable, and `for_user` is still what would stop it. */
  it("names the session that drew this todo as where its loose ends go", () => {
    const base = {
      productPreamble: product,
      sessionName: "widget/AFK-290",
      todo: { ref: "AFK-290", title: "t", body: "" },
      onActivity: false,
      attachments: [],
    };
    const drawn = todoPreamble({
      ...base,
      origin: { name: "AFK-287", kind: "exploration" as const },
    });
    expect(drawn).toContain("AFK-287, the exploration that drew AFK-290");
    expect(drawn).toContain("before the user");
    expect(drawn).toContain("marked `loose_end: true` and never `for_user`");
    expect(drawn).toContain("wakes AFK-287 if it has ended");
    // AFK-326: a finding bearing on the Do's own work went out as a scope
    // question, unmarked, and one run sent it to the user as well.
    expect(drawn).toContain("even where the finding bears on your own work");
    expect(drawn).toContain("before AFK-287 has answered it");
    // The card after `not mine` is the one `for_user` is for (AFK-326), and
    // a role product's declined finding goes its own way.
    expect(drawn).toContain("That card is the one other use of `for_user`");
    const drawnOnRoleProduct = todoPreamble({
      ...base,
      origin: { name: "AFK-287", kind: "exploration" as const },
      onRoleProduct: true,
    });
    expect(drawnOnRoleProduct).not.toContain("That card is the one other use of `for_user`");
    // AFK-423: on a role product, `not mine` may be the product manager's
    // own second look rather than AFK-287's — the Do has to read
    // `answeredBy` to tell them apart, and only the origin's own decline is
    // still the user's.
    expect(drawnOnRoleProduct).toContain("answeredBy` names AFK-287 itself");
    expect(drawnOnRoleProduct).toContain("send nothing to the user");
    expect(drawn).not.toContain("send nothing to the user");
    expect(drawn).toContain("Do not sort them first");
    expect(drawn).toContain("`mine now`");
    // A pass draws work too, and is named for what it is.
    expect(
      todoPreamble({ ...base, origin: { name: "AFK-191", kind: "codebase pass" as const } }),
    ).toContain("AFK-191, the codebase pass that drew AFK-290");
    // Found rather than drawn, or no origin at all: the loose-ends rule as it
    // was, with nothing promising a route.
    expect(todoPreamble(base)).not.toContain("is where this todo's loose ends go");
    expect(originClause("AFK-290", undefined)).toBe("");
  });

  /* AFK-180: a plan's todos are worked from it, so it is written to be read
     once. Heard wherever an exploration files todos — product and client —
     and by nothing that is not an exploration. The heading and the seams
     paragraph are named because the rule is those names; the card also says
     the plan's exploration answers their questions first (AFK-178).

     AFK-321 took `## Left open` out and put the grill in its place, so the
     assertions below are the three outcomes it has instead: a fact looked up,
     a decision put to the user, and a todo the siblings `needs`. The trigger
     is asserted in full because it is the user's signal and not the session's
     judgement, and a client session — which never hears `EXPLORATION_RULE` —
     reads the gate here or nowhere. */
  it("says how a plan across todos is written, at both altitudes an exploration runs", () => {
    const client = clientDocsPreamble({ client: { name: "C" }, products: [], docs: [], totalDocs: 0 });
    expect(paragraphs(explorePreamble({ productPreamble: product }))).toContain(PLAN_RULE);
    expect(paragraphs(client)).toContain(PLAN_RULE);
    expect(PLAN_RULE).toContain("`## Decided`");
    expect(PLAN_RULE).toContain("the screens it changes");
    expect(PLAN_RULE).toContain("**Seams.**");
    expect(PLAN_RULE).toContain("will work from it");

    // The section is gone, and so is the deferral it licensed (AFK-321).
    expect(PLAN_RULE).not.toContain("Left open");
    expect(PLAN_RULE).toContain("Nothing in the plan is left for a Do to bring to the user");
    // A widening lists the screens that show the thing, those saying why
    // work waits or what a session is handed included (AFK-621).
    expect(PLAN_RULE).toContain("widens where something lives or who it reaches lists every screen that shows that thing");
    expect(PLAN_RULE).toContain("why something waits or what a session is handed");
    // A plan names each journey whose step it breaks, and the one todo that rewrites it (AFK-3684).
    expect(PLAN_RULE).toContain("a step of a complete journey relies on (`list_journeys` gives the steps) names the journey, the step and what the step does from then on");
    expect(PLAN_RULE).toContain("the one todo whose landing first breaks the step rewrites it, its `Journey:` line naming the journey");
    // The grill, named as a skill so the session invokes one rather than
    // improvising a lighter interview, and before the cards go up.
    expect(PLAN_RULE).toContain("invoke the `grilling` skill on the draft");
    expect(PLAN_RULE).toContain("before the cards that put the todos to them");
    // The user's signal, stated in full at both altitudes — never "when it is
    // clear there will be a plan", which would make it the session's call.
    expect(PLAN_RULE).toContain("once the user has said to build, file or plan");
    expect(PLAN_RULE).not.toContain("when it is clear");
    // The three outcomes.
    expect(PLAN_RULE).toContain("look up what is a fact");
    expect(PLAN_RULE).toContain("put what is a decision to the user");
    expect(PLAN_RULE).toContain("a todo of its own that its siblings `needs`");

    const onTodo = {
      productPreamble: product,
      sessionName: "widget/TODO-1",
      todo: { ref: "TODO-1", title: "t", body: "" },
      onActivity: true,
      attachments: [],
    };
    for (const append of [
      product,
      architecturePreamble({
        productPreamble: product,
        self: { ref: "WID-4", sessionName: "widget/WID-4" },
      }),
      todoPreamble(onTodo),
    ]) {
      expect(append).not.toContain(PLAN_RULE);
    }
  });
});

describe("a product afk doesn't manage (AFK-2659)", () => {
  it("says its repos are mirrors to read, and tells nothing of landing, runs or a checkout", () => {
    const append = productPreamble({ ...productBase, commitsSinceArchPass: 0, landing: { lander: false, byHand: true }, unmanaged: true });
    expect(append).toContain(UNMANAGED_WORKSPACE);
    expect(append).not.toContain("**Direct to main**");
    expect(append).not.toContain("Nothing makes a two-repo change atomic");
    expect(append).not.toContain("A product's environments run in the cell");
    expect(productPreamble({ ...productBase, commitsSinceArchPass: 0 })).not.toContain(UNMANAGED_WORKSPACE);
  });
});

describe("a standing role", () => {
  const product = productPreamble({ ...productBase, commitsSinceArchPass: 0 });
  const role: RoleFacts = {
    self: "product manager",
    accountable: "product goals, the roadmap and the Plan.",
    documents: ["Roadmap", "Acceptance criteria"],
  };

  it("extends the product preamble with its accountability, tools and documents", () => {
    const append = rolePreamble({ basePreamble: product, role });
    expect(append.startsWith(product)).toBe(true);
    expect(append).toContain("standing role rather than a one-off conversation");
    expect(append).toContain(role.accountable);
    expect(append).toContain("`answer_questions`");
    expect(append).toContain("`add_todo`");
    expect(append).toContain("`create_doc`");
    expect(append).toContain("`edit_doc`");
    expect(append).toContain("`create_epic`");
    expect(append).toContain('"Roadmap" and "Acceptance criteria"');
    expect(append).toContain("your own documents");
  });

  it("names set_auto_mode to no role, the ops manager included (AFK-1010)", () => {
    const ops: RoleFacts = {
      self: "ops manager",
      accountable: "uptime, supportability, and what may be touched and when.",
      documents: ["Ops policy"],
    };
    expect(rolePreamble({ basePreamble: product, role: ops })).not.toContain("set_auto_mode");
  });

  /* AFK-10253: a Security lead on a hub with no query_history connection is
     served read_session alone, so its briefing names that in its place. */
  it.each([
    ["security_lead", "query_history reads each stretch", "read_session reads each stretch"],
    ["tech_lead", "(query_history reads them)", "(read_session reads them in each Verify's session)"],
  ] as const)("names query_history to the %s only where its seat is served it", (job, words, instead) => {
    const role = ROLE_COPY[job];
    const all = rolePreamble({ basePreamble: product, role });
    const served = new Set(roleToolNames(role).concat("query_history", "read_session"));
    const withHistory = rolePreamble({ basePreamble: product, role, served });
    served.delete("query_history");
    const without = rolePreamble({ basePreamble: product, role, served });
    for (const text of [all, withHistory]) expect(text).toContain(words);
    expect(without).toContain(instead);
    expect(without.slice(product.length)).not.toContain("query_history");
  });

  it("leaves no role's briefing naming query_history where its seat isn't served it", () => {
    for (const role of Object.values(ROLE_COPY)) {
      const served = new Set(roleToolNames(role).concat("read_session"));
      expect(rolePreamble({ basePreamble: product, role, served }).slice(product.length), role.self).not.toContain("query_history");
    }
  });

  /* AFK-342: no code template exists for a role's own document, so the
     Ops policy's shape is stated in prose here — the one role fact this is
     true of, hence `docShape` rather than a fifth hard-coded paragraph. */
  it("states the Ops policy's shape for the ops manager, and says nothing extra for a role with none", () => {
    const ops: RoleFacts = {
      self: "ops manager",
      accountable: "uptime, supportability, and what may be touched and when.",
      documents: ["Ops policy"],
      docShape: "The Ops policy is an environments document, not a narrative.",
    };
    expect(rolePreamble({ basePreamble: product, role: ops })).toContain(ops.docShape);
    expect(
      rolePreamble({ basePreamble: product, role }),
    ).not.toContain("environments document");
  });

  /* AFK-7135: a question that only explains an item already waiting is a
     second item for one act, so the ops manager's brief sends that why to
     the item's own what. */
  it("tells the ops manager an item's why goes in its own what, never a question of its own", () => {
    const text = rolePreamble({ basePreamble: product, role: ROLE_COPY.ops_manager });
    expect(text).toContain("The why of an item already waiting for the user goes in that item's own what — a delivery's `what`, an ask's body, an amendment's reason, a command's why — never in a question of its own");
    expect(rolePreamble({ basePreamble: product, role })).not.toContain("never in a question of its own");
  });

  /* AFK-7227: a Security standard change that only narrows is filed marked
     as narrowing, judged by afk's judge, and written as a notice the user can
     undo; the Security lead's brief says so, and no other role's does. */
  it("tells the Security lead how a narrowing is filed and what an Undo means, and no other role", () => {
    const text = rolePreamble({ basePreamble: product, role: ROLE_COPY.security_lead });
    expect(text).toContain("you file with file_trust's `narrowing: true`, as one old_string → new_string edit");
    expect(text).toContain("afk's judge reads it against the whole standard, never your title, body or why");
    expect(text).toContain("Never mark a widening, an accepted risk or a change to that exception as narrowing.");
    // AFK-7945: a mixed change and a reworded rule were both flagged narrowing.
    expect(text).toContain("Where one change narrows and also rewrites, file the narrowing alone as its own `narrowing: true` edit and the rest as an ordinary amendment.");
    expect(text).toContain("A correction that renames, re-homes or rewords a rule is not narrowing unless the new words allow nothing the old ones didn't: a new kind of data, a wider set of hosts or a new reading of an image allows more.");
    // AFK-9614: a relax-later rule, a change of control and a new-subject rule were flagged narrowing.
    expect(text).toContain(`Three more shapes are never narrowing, so file each as an amendment: a rule that says when it may later be relaxed ("accepted only where…") or that a gap stays open until a todo lands; a change to which control counts for a rule; and a new rule on a subject the standard didn't name before, since naming it says what is accepted there.`);
    // AFK-13473: retired conditional exceptions and open-gap markers were flagged narrowing, then refused.
    expect(text).toContain("(a tightening, an exception taken out whole that carries no condition or refusal of its own, a dropped name that grants nothing)");
    expect(text).not.toContain("a retired exception");
    expect(text).toContain(`Nor is retiring an exception that carries a condition or refusal or sits under Limits, since code holds any of those taken out, or a gap's "open until AFK-n lands" marker, since nothing in the change shows its control is live: file each as an amendment.`);
    expect(text).toContain("An Undo reaches you with the user's reason: take it as their word against the change.");
    expect(text).toContain("While the user is away, an amendment, or a narrowing afk's judge writes as a notice, is the only way the standard changes.");
    for (const other of ["ops_manager", "tech_lead", "architect", "delivery_lead"] as const) {
      expect(rolePreamble({ basePreamble: product, role: ROLE_COPY[other] })).not.toContain("`narrowing: true`");
    }
  });

  /* AFK-7230: a role forwards to the user only the calls its standard keeps
     for them, and rules on every other, so each role's brief names that list. */
  it("names in every role's brief the calls its standard keeps for the user, and tells it every other is its own", () => {
    for (const [job, copy] of Object.entries(ROLE_COPY)) {
      expect([job, copy.keeps?.endsWith(".")]).toEqual([job, true]);
      const text = rolePreamble({ basePreamble: product, role: copy });
      expect(text).toContain(`Your standard keeps these calls for the user: ${copy.keeps} Rule on every other call your own documents make, with your recommendation, and forward only a call that list names or one needing context only the user holds, saying which in the why. Another role's call goes back to be asked of that role by its kind, never to the user.`);
    }
    expect(rolePreamble({ basePreamble: product, role })).not.toContain("Your standard keeps these calls");
  });

  /* AFK-7407: the architect, told only the Architecture's title, never found
     its Architecture reference, and left a moved key out of it. A role that
     keeps a reference is told it by doc_id, or how to make it. */
  it("names a role's reference beside its documents by doc_id, or says how to make it, and nothing for a role with none", () => {
    const text = rolePreamble({ basePreamble: product, role: ROLE_COPY.architect, reference: { title: "Architecture reference", id: "ref-1" } });
    expect(text).toContain("you answer from your own documents, \"Architecture\". Read them on every wake");
    expect(text).toContain("Beside them: your Architecture reference (doc_id: ref-1), a document of your own. Read it with them, and write what belongs in it there, with `edit_doc` on that doc_id.");
    const none = rolePreamble({ basePreamble: product, role: ROLE_COPY.ops_manager, reference: { title: "Ops reference", id: null } });
    expect(none).toContain("Beside them: your Ops reference, a document of your own, which does not exist yet. `create_doc` under that title makes it among your own documents.");
    expect(rolePreamble({ basePreamble: product, role: ROLE_COPY.security_lead })).not.toContain("Beside them:");
  });

  it("tells the Delivery lead it places single todos, and that the user orders milestones and epics", () => {
    const keeps = ROLE_COPY.delivery_lead.keeps!;
    expect(keeps).toContain("the order of milestones and epics on Plan");
    expect(keeps).toContain("You order single todos, so a question about where a single todo goes is yours, and where the Balance standard names no rule for it, you decide its place yourself.");
  });

  it("tells the Security lead it rules a finding's tier and every call its standard makes, and keeps widenings for the user", () => {
    const keeps = ROLE_COPY.security_lead.keeps!;
    expect(keeps).toContain("a widening of the Security standard and an accepted risk");
    expect(keeps).toContain("You rule the tier of a finding, whether a design meets the fence, and every other call your standard makes.");
  });

  it("names the Ops policy's own sections for what the ops manager forwards, rather than copying their items", () => {
    const keeps = ROLE_COPY.ops_manager.keeps!;
    expect(keeps).toContain("*What is production* and *Always the user's own hand*");
    expect(keeps).toContain("any change to the policy, which reaches them as an amendment");
    expect(keeps).toContain("`ask` and `ask-destructive`");
  });

  /* The document-write habit is this preamble's own — true of a role and of
     nothing else, so it is not one of the shared consts an exploration or a
     pass also carries. */
  /* AFK-2659: on a product afk doesn't manage, what a role finds goes to the
     team's tracker through the agreement, and each role hears its own line. */
  it("tells a role on an unmanaged product where its filings go, then its own line, and says nothing of it elsewhere", () => {
    const lead: RoleFacts = { ...role, self: "security lead", unmanaged: "Scan its mirrors." };
    const append = rolePreamble({ basePreamble: product, role: lead, unmanaged: true });
    expect(append).toContain(`${UNMANAGED_ROLE_RULE} Scan its mirrors.`);
    expect(append).toContain("`add_todo` on this product files an issue in the team's own tracker");
    expect(append).toContain("`wiki: true`");
    expect(rolePreamble({ basePreamble: product, role: lead })).not.toContain(UNMANAGED_ROLE_RULE);
    expect(rolePreamble({ basePreamble: product, role, unmanaged: true })).toContain(UNMANAGED_ROLE_RULE);
  });

  it("tells a role to write back what its documents did not already say", () => {
    const append = rolePreamble({ basePreamble: product, role });
    expect(append).toContain("An answer they do not already imply is written into them");
    expect(append).toContain("in the same turn");
  });

  /* A role's origin-facing half is an exploration's: it may file todos, and
     its Do sessions ask it first. Its gate is not: no build-file-or-plan
     conversation, no canvas, no name to earn by filing. */
  it("hears an exploration's origin-facing rules but not its conversation gate", () => {
    const ux: RoleFacts = { self: "UX manager", accountable: "the product's UX.", documents: ["UX standard"] };
    const append = rolePreamble({ basePreamble: product, role: ux });
    expect(paragraphs(append)).toContain(ORIGIN_ANSWER_RULE);
    expect(paragraphs(append)).toContain(FINDER_EPIC_RULE);
    expect(append).not.toContain(EXPLORATION_RULE);
    expect(append).not.toContain(EXPLORATION_NAME_RULE);
  });

  /* AFK-1579: the UX manager and the tech lead decide what their standard
     settles and stage only taste it leaves open; a role without the mark
     (the product manager, the ops manager) hears nothing of it. */
  it("tells a design role to decide what its standard settles, and stage only taste", () => {
    const ux: RoleFacts = { self: "UX manager", accountable: "the product's UX.", documents: ["UX standard"], settlesByStandard: true };
    expect(paragraphs(rolePreamble({ basePreamble: product, role: ux }))).toContain(STANDARD_SETTLES_RULE);
    expect(rolePreamble({ basePreamble: product, role })).not.toContain(STANDARD_SETTLES_RULE);
    expect(STANDARD_SETTLES_RULE).toContain("While the user is not in this conversation");
    // A declined finding goes under the rule it breaks: the UX standard has
    // no Known deviations section (AFK-3457).
    expect(STANDARD_SETTLES_RULE).toContain("a *Known deviation:* paragraph under the UX standard's rule it breaks");
    expect(STANDARD_SETTLES_RULE).not.toContain("Known deviations");
    // No deck reports it any more (AFK-1905, AFK-1955).
    expect(STANDARD_SETTLES_RULE).not.toContain("information slide");
    expect(STANDARD_SETTLES_RULE).not.toMatch(/Stage a question/);
    expect(STANDARD_SETTLES_RULE).toContain("taste or direction");
  });

  /* AFK-1579: an origin answers with its recommendation, and forwards only
     for context the user holds, which its why names. */
  it("tells an origin to recommend, and forward only for the user's context", () => {
    for (const rule of [ORIGIN_ANSWER_RULE, PRODUCT_MANAGER_ORIGIN_ANSWER_RULE]) {
      expect(rule).toContain("Answer with your recommendation wherever you can");
      expect(rule).toContain(ORIGIN_FORWARD_RULE);
      expect(rule).not.toContain("Forward what neither settles");
    }
  });

  /* AFK-13476: an origin forwards to the user only what decision 6 keeps for
     them, or context only they hold, and a role's call by `kind`. */
  it("names what an origin forwards to the user, and sends a role's call to the role", () => {
    for (const words of ["destroys data or widens the fence", "a journey or still", "direction", "context only they hold", "what the user holds that you do not", "with `kind` naming it"]) {
      expect(ORIGIN_FORWARD_RULE).toContain(words);
    }
  });

  /* AFK-451: the product manager settles a loose end it takes by filing,
     declining or writing the roadmap — never a card — so its briefing says
     so, rather than contradicting the routed message it will be sent. */
  it("tells the product manager a taken loose end is filed or declined, with no card", () => {
    const append = paragraphs(rolePreamble({ basePreamble: product, role }));
    expect(append).toContain(PRODUCT_MANAGER_ORIGIN_ANSWER_RULE);
    expect(append).not.toContain(ORIGIN_ANSWER_RULE);
    expect(PRODUCT_MANAGER_ORIGIN_ANSWER_RULE).toContain("`mine: true`");
    expect(PRODUCT_MANAGER_ORIGIN_ANSWER_RULE).toContain("write it into the roadmap — no card");
    expect(PRODUCT_MANAGER_ORIGIN_ANSWER_RULE).not.toContain("the card to the user becomes yours");
  });

  /* AFK-496: ADR 0041 took away the card `EPIC_OFFER_RULE` offers an epic
     on, so the product manager makes one itself and reports it. Since
     AFK-2929 every other role files found work, which goes to upkeep: it
     neither offers an epic nor holds `create_epic`. */
  it("tells the product manager to make an epic itself, and every other role its filing goes to upkeep", () => {
    const append = paragraphs(rolePreamble({ basePreamble: product, role }));
    expect(append).toContain(PRODUCT_MANAGER_EPIC_RULE);
    expect(append).not.toContain(EPIC_OFFER_RULE);
    expect(PRODUCT_MANAGER_EPIC_RULE).toContain("you make one yourself, with no card");
    expect(PRODUCT_MANAGER_EPIC_RULE).toContain("a Do that asks you to group its builds");
    expect(PRODUCT_MANAGER_EPIC_RULE).toContain("`update_todo`'s `epic`");
    expect(PRODUCT_MANAGER_EPIC_RULE).toContain("On a single todo make none");
    expect(PRODUCT_MANAGER_EPIC_RULE).toContain("It needs no ask: the epic is its own record.");
    expect(PRODUCT_MANAGER_EPIC_RULE).not.toContain("information slide");
    expect(PRODUCT_MANAGER_EPIC_RULE).not.toContain("unasked: on the card");

    const ux: RoleFacts = { self: "UX manager", accountable: "the product's UX.", documents: ["UX standard"] };
    const other = paragraphs(rolePreamble({ basePreamble: product, role: ux }));
    expect(other).toContain(FINDER_EPIC_RULE);
    expect(other).not.toContain(EPIC_OFFER_RULE);
    expect(other).not.toContain(PRODUCT_MANAGER_EPIC_RULE);
    expect(roleToolNames(role)).toContain("create_epic");
    expect(roleToolNames(ux)).not.toContain("create_epic");
    expect(FINDER_EPIC_RULE).toContain("goes in no epic, so to upkeep");
  });

  it("tells a role its own ref, in its own words", () => {
    const append = rolePreamble({
      basePreamble: product,
      role,
      self: { ref: "WID-9", sessionName: "widget/WID-9" },
    });
    expect(append).toContain("This product manager is WID-9");
    expect(append).toContain("`widget/WID-9`");
  });

  it("is heard by no other session", () => {
    const append = rolePreamble({ basePreamble: product, role });
    for (const other of [
      product,
      explorePreamble({ productPreamble: product }),
      architecturePreamble({ productPreamble: product }),
    ]) {
      expect(other).not.toContain(role.accountable);
    }
    expect(append).not.toContain(EXPLORATION_RULE);
  });
});

describe("the todo altitude", () => {
  const product = productPreamble({ ...productBase, commitsSinceArchPass: 0 });

  it("extends the product preamble rather than replacing it", () => {
    const append = todoPreamble({
      productPreamble: product,
      sessionName: "widget/TODO-42",
      todo: { ref: "TODO-42", title: "Do the thing", body: "why it matters" },
      onActivity: false,
        attachments: [],
    });
    expect(append.startsWith(product)).toBe(true);
    expect(append).toContain("TODO-42: Do the thing");
    expect(append).toContain("why it matters");
  });

  /* AFK-207, AFK-1315 (ADR 0089): a todo in an epic is named in one line,
     with no body and no documents — the epic is an ordering label. What the
     todo is worked from is its filer's plans and designs, named outright, ids
     and all, whether or not that filer can be woken; silent where it drew
     nothing. */
  it("names the epic in one line, and works from its filer's plans", () => {
    const base = {
      productPreamble: product,
      sessionName: "widget/TODO-42",
      todo: { ref: "TODO-42", title: "Do the thing", body: "its own words" },
      onActivity: false,
      attachments: [],
    };
    expect(todoPreamble(base)).not.toContain("part of epic");
    expect(todoPreamble(base)).not.toContain("was filed by");
    const append = todoPreamble({
      ...base,
      epic: { ref: "TODO-40", title: "The whole thing" },
      filerPlans: { name: "TODO-39", plans: [{ id: "doc-1", title: "The plan" }], designs: [] },
    });
    expect(append).toContain("TODO-42 is part of epic TODO-40: The whole thing. Only TODO-42's part is yours.");
    expect(append).not.toContain("TODO-40's body");
    expect(append).toContain(
      "TODO-42 was filed by TODO-39, and is worked from what it drew: its plan — The plan (doc-1). Read it with `read_doc` before you plan anything",
    );
    // Both come before the todo's own body, which stays last.
    expect(append.indexOf("The plan (doc-1)")).toBeLessThan(append.indexOf("its own words"));
    const bare = todoPreamble({ ...base, filerPlans: { name: "TODO-39", plans: [], designs: [] } });
    expect(bare).not.toContain("read_doc` before");
  });

  /* The ref is how a peer knows whose plan it is being sent — and since
     TODO-141 it is the *only* handle prescribed, because where a session
     keeps its working copy and what it calls its branch are its own. Since
     AFK-34 the platform puts the ref in the session's name, so this is a
     fact stated rather than an instruction given: the peer reads the ref off
     the ListAgents row whether or not the session remembers to say it. */
  it("tells the session the name its peers see, ref included", () => {
    const append = todoPreamble({
      productPreamble: product,
      sessionName: "widget/TODO-42",
      todo: { ref: "TODO-42", title: "Do the thing", body: "" },
      onActivity: false,
        attachments: [],
    });
    expect(append).toContain("widget/TODO-42");
    expect(append).not.toContain("Name your worktree");
  });

  it("says so outright when the todo has no body", () => {
    const append = todoPreamble({
      productPreamble: product,
      sessionName: "widget/TODO-42",
      todo: { ref: "TODO-42", title: "Do the thing", body: "" },
      onActivity: false,
        attachments: [],
    });
    expect(append).toContain("TODO-42 has no body");
  });

  /* The hand-off from whichever pass left something here. Conditional on
     there being attachments — a todo nobody has thought about is the common
     case, and it pays nothing — and it names the ids, because `read_doc`
     takes one. It says a pass has been here, never *which* pass: since
     TODO-125 a refine pass can attach an overflow document too, so naming
     architect would be telling the Do session something false. */
  it("says nothing about attachments when there are none", () => {
    const append = todoPreamble({
      productPreamble: product,
      sessionName: "widget/TODO-42",
      todo: { ref: "TODO-42", title: "Do the thing", body: "" },
      onActivity: false,
        attachments: [],
    });
    expect(append).not.toContain("attached document");
  });

  it("names the attached documents, with the ids read_doc takes", () => {
    const append = todoPreamble({
      productPreamble: product,
      sessionName: "widget/TODO-42",
      todo: { ref: "TODO-42", title: "Do the thing", body: "" },
      onActivity: false,
      attachments: [
        { id: "d1", title: "TODO-42 architecture" },
        { id: "d2", title: "The seam" },
      ],
    });
    expect(append).toContain("TODO-42 has 2 attached documents");
    expect(append).not.toContain("architected");
    expect(append).toContain("TODO-42 architecture (d1)");
    expect(append).toContain("The seam (d2)");
  });
});

describe("the client altitude", () => {
  /* AFK-14299: every team of the client with an open request, as the feed words it, where there is one;
     AFK-14442: its open linked issues counted beside its requests. */
  it("names the client's teams with an open request where there are any, and nothing where there are none", () => {
    const base = { client: { name: "Acme" }, products: [], docs: [], totalDocs: 0 };
    const lines = ["Teams of this client with an open request, one line each:", "- Payments platform, 3 open requests (2 not raised, oldest 4 days; 1 issue in their tracker, oldest 2 days), never heard from.", "- Identity, 1 open request (1 raised, oldest 9 days with no answer), last heard from 2 Dec."];
    expect(paragraphs(clientDocsPreamble({ ...base, teams: lines }))).toEqual(expect.arrayContaining(lines));
    expect(clientDocsPreamble(base)).not.toContain("Teams of this client");
    expect(clientDocsPreamble({ ...base, teams: [] })).toBe(clientDocsPreamble(base));
  });

  /* It carries no assembled context block: the snapshots below are the
     session's context, so a preamble that dropped them would leave the agent
     blind to what it is looking at. Bounded, since TODO-120 — a portfolio's
     doc tree only grows, and the listing exists to say a tree is there. */
  it("hands a client session its portfolio and its docs", () => {
    const append = clientDocsPreamble({
      client: { name: "Acme" },
      products: [{ id: "p1", name: "Widget", status: "active" }],
      docs: [{ id: "d1", title: "Engagement" }],
      totalDocs: 1,
    });
    expect(append).toContain('"name":"Acme"');
    expect(append).toContain('"name":"Widget"');
    expect(append).toContain('"title":"Engagement"');
    expect(append).toContain("create_product");
  });

  it("says how many documents it did not name", () => {
    const append = clientDocsPreamble({
      client: { name: "Acme" },
      products: [],
      docs: [{ id: "d1", title: "Engagement" }],
      totalDocs: 40,
    });
    expect(append).toContain("and 39 more");
    expect(append).toContain("list_docs");
  });
});

describe("paragraph counts", () => {
  /* A dropped paragraph is the failure mode this whole module was extracted
     under. These numbers are the extraction's own shape, recorded so a
     silent loss is loud — bump them deliberately when the doctrine grows. */
  it("are what the pivot landed with", () => {
    const counts = {
      product: paragraphs(productPreamble({ ...productBase, commitsSinceArchPass: 0 })),
      clientDocs: paragraphs(
        clientDocsPreamble({ client: { name: "C" }, products: [], docs: [], totalDocs: 0 }),
      ),
    };
    expect(Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, v.length]))).toEqual({
      // 10 → 11 with TODO-120: landing became two routes, because a repo now
      // says which one it takes.
      // 11 → 12 with AFK-28: doc scope became a stated rule rather than an
      // unstated one — reads reach the store, writes stay at this altitude.
      // 12 → 13 with AFK-162: a card answer can authorise a blocked action,
      // and has to name the action to do it (CARD_CONSENT_RULE).
      // 13 → 14 with AFK-743: a stored question the conversation settles is
      // taken back (STORED_QUESTIONS_RULE).
      // 14 → 15 with AFK-762: a question is written for someone arriving
      // cold, and its header is a subject (COLD_READER_RULE).
      // 15 → 16 with AFK-1038: each typed message names its speaker in a
      // block afk writes, and a compaction keeps them (SPEAKER_RULE).
      // 16 → 17 with AFK-1712: one possessive to a noun phrase (CHAIN_RULE).
      // 17 → 18 with AFK-1855: a Do hears the product boundary
      // (PRODUCT_BOUNDARY_RULE).
      // 18 → 19 with AFK-3588: things written as things (THING_RULE).
      // 19 → 20 with AFK-7231: an Inbox item by its label (INBOX_LABEL_RULE).
      product: 20,
      // 11 → 12 with AFK-175: a client's exploration is told when to name
      // itself and when to end (EXPLORATION_FINISH_RULE).
      // 12 → 13 with AFK-180: and how a plan across todos is written
      // (PLAN_RULE).
      // 13 → 14 with AFK-178: and how it answers the questions those todos'
      // Do sessions put to it first (ORIGIN_ANSWER_RULE).
      // 14 → 16 with AFK-191: EXPLORATION_FINISH_RULE split into the three
      // sentences it had been carrying — name it, offer the pill, end it —
      // because the codebase pass hears the last two and neither of the
      // others.
      // 16 → 15 with AFK-265: the last of those three goes. A session does
      // not declare its own finish; the platform reads it from the verdict
      // (ADR 0033), so there is no paragraph to carry.
      // 15 → 16 with AFK-1038: SPEAKER_RULE, as on a product.
      // 16 → 17 with AFK-1712: CHAIN_RULE, as on a product.
      // 17 → 18 with AFK-3588: THING_RULE, as on a product.
      // 18 → 19 with AFK-7231: INBOX_LABEL_RULE, as on a product.
      // 19 → 20 with AFK-10210: a product whose product manager is on takes what it files there (HANDED_ON_ELSEWHERE_RULE).
      clientDocs: 20,
    });
  });
});

/* AFK-1855: the line between afk and a product is heard wherever work on
   any product is built or judged — a Do and every kind of Verify — and not
   by a session that builds nothing. */
describe("the product boundary", () => {
  it("is heard by a Do and by every Verify, and by nobody who builds nothing", () => {
    const verify = { workspacePath: "/w", name: "widget/verify/TODO-42", credentials: undefined, context: CONTEXT };
    expect(paragraphs(productPreamble({ ...productBase, commitsSinceArchPass: 0 }))).toContain(PRODUCT_BOUNDARY_RULE);
    expect(paragraphs(verifyPreamble(verify))).toContain(PRODUCT_BOUNDARY_RULE);
    expect(paragraphs(planVerifyPreamble({ ...verify, ref: "TODO-41" }))).toContain(PRODUCT_BOUNDARY_RULE);
    expect(paragraphs(rangeVerifyPreamble({ ...verify, target: "prd" }))).toContain(PRODUCT_BOUNDARY_RULE);
    expect(productPreamble({ ...productBase, builds: false, commitsSinceArchPass: 0 })).not.toContain(PRODUCT_BOUNDARY_RULE);
  });
});

/* AFK-11587: a session handed credentials hears how to open one — by the
   program that uses it, its shape read as lengths and booleans — wherever it
   is a Do or any kind of Verify. */
describe("the credentials line", () => {
  const credentials = { vars: ["FIXTURE_API_KEY"], job: "Do" };
  const verify = { workspacePath: "/w", name: "widget/verify/TODO-42", credentials, context: CONTEXT };

  it("says a credential file is opened only by its program, and its shape read without printing it", () => {
    const line = credentialsLine(credentials);
    expect(line).toContain("Only the program that uses a credential opens its file, never `cat`, `head` or a filter of yours");
    expect(line).toContain("read a credential's shape as lengths and booleans");
    expect(line).toContain("never as a printed prefix or line");
  });

  it("is heard by a Do and by every Verify handed credentials", () => {
    const briefings = {
      do: productPreamble({ ...productBase, credentials, commitsSinceArchPass: 0 }),
      verify: verifyPreamble(verify),
      "plan verify": planVerifyPreamble({ ...verify, ref: "TODO-41" }),
      "range verify": rangeVerifyPreamble({ ...verify, target: "prd" }),
    };
    const without = Object.entries(briefings).filter(([, text]) => !paragraphs(text).includes(credentialsLine(credentials)));
    expect(without.map(([seat]) => seat)).toEqual([]);
  });
});

/*
 * AFK-1955: the product manager reaches the user through the Inbox, and the
 * kick-off is the one sitting left; the Roadmap is rewritten whole only at
 * its close.
 */
describe("PRODUCT_MANAGER_INBOX_CLAUSE", () => {
  it("names the Inbox, the kick-off, and how the Roadmap is kept", () => {
    expect(PRODUCT_MANAGER_INBOX_CLAUSE).toContain("never a recurring deck");
    expect(PRODUCT_MANAGER_INBOX_CLAUSE).toContain("The one sitting left is the kick-off");
    expect(PRODUCT_MANAGER_INBOX_CLAUSE).toContain("rewritten whole");
    expect(PRODUCT_MANAGER_INBOX_CLAUSE).toContain("edits only the part of the Roadmap it changes");
  });
});

/* AFK-439: on a product with the ops manager on, consent to act goes to it
   first, and only what is the user's alone is marked `for_user`. */
describe("consent within the Ops policy", () => {
  it("tells a session on an ops product to mark consent kind: ops, not for_user", () => {
    const append = productPreamble({ ...productBase, commitsSinceArchPass: 0, opsManager: true });
    expect(append).toContain(CARD_CONSENT_OPS_RULE);
    expect(append).not.toContain(CARD_CONSENT_RULE);
    expect(CARD_CONSENT_OPS_RULE).toContain("mark such a question `kind: ops`, not `for_user`");
    // No classifier (AFK-1010): its yes is the licence, and nothing waits on entries.
    expect(CARD_CONSENT_OPS_RULE).toContain("Its yes means the accepted Ops policy covers the act, so proceed.");
    expect(CARD_CONSENT_OPS_RULE).not.toMatch(/classifier|auto-mode|rest_until/);
    // AFK-484's amendment: trust is never parked behind the work it unblocks.
    expect(CARD_CONSENT_OPS_RULE).toMatch(/never parked behind the work it unblocks/);
  });

  it("leaves every other product's rule as it was", () => {
    for (const opsManager of [false, undefined]) {
      const append = productPreamble({ ...productBase, commitsSinceArchPass: 0, opsManager });
      expect(append).toContain(CARD_CONSENT_RULE);
      expect(append).not.toContain(CARD_CONSENT_OPS_RULE);
    }
  });

  const facts = {
    todo: { ref: "SHOP-1", title: "t" },
    questions: [{ question: "Run kubectl -n shop-stg rollout restart?", options: [{ label: "yes" }] }],
  };

  /* AFK-578, AFK-687: covered is yes; uncovered goes back to the Do, whose
     own question to the user authorises the act; only a wall is an ask; and
     no amendment waits on a card. One rule, sitting or not. */
  it("has the ops manager answer consent its policy covers, forward the rest, and file only a wall's ask", () => {
    const message = roleRoutedQuestionsMessage({ ...facts, role: "ops manager", ops: true });
    expect(message).toContain(OPS_CONSENT_MOVES);
    expect(message).not.toMatch(/the user's alone/);
    expect(OPS_CONSENT_MOVES).not.toMatch(/read_auto_mode|set_auto_mode|entry|classifier/);
    expect(OPS_CONSENT_MOVES).toMatch(/Never say yes to a production act/);
    expect(OPS_CONSENT_MOVES).toMatch(/no answer authorises one/);
    expect(OPS_CONSENT_MOVES).toMatch(/A delivered environment changes only through `deliver`/);
    expect(OPS_CONSENT_MOVES).toMatch(/forward it and file nothing — no trust todo, no ask/);
    expect(OPS_CONSENT_MOVES).toMatch(/never a write to the Ops policy behind a card/);
    expect(OPS_CONSENT_MOVES).not.toMatch(/which parks on their card/);
    expect(OPS_CONSENT_MOVES).toMatch(/file_ask/);
    expect(OPS_CONSENT_MOVES).toMatch(/the ask sits in the user's Inbox/);
    expect(OPS_CONSENT_MOVES).not.toMatch(/sitting|deck/);
    expect(OPS_CONSENT_MOVES).not.toMatch(/rest_until/);
    expect(OPS_CONSENT_MOVES).not.toMatch(/expect a block and ask the user/);
  });

  /* AFK-7220: a command handed over off-turn reaches the ops manager first,
     with its four moves, and the message says no card is up. */
  it("gives the ops manager a routed command's four moves, and says the user has not seen it", () => {
    const command = { title: "Read the agent's log", why: "w", command: "kubectl logs x", whyYours: "no route reads it", tried: "my role reads no log" };
    const routed = { ...facts, questions: [{ question: command.title, options: [{ label: "Answered from a route" }], command }] };
    const message = roleRoutedQuestionsMessage({ ...routed, role: "ops manager", ops: true });
    expect(message).toContain(OPS_COMMAND_MOVES);
    expect(message).toMatch(/handed over a command in a turn the user didn't start, so it came to you as ops manager before it can reach the user's Inbox\. No card is up, and the user has not seen it\./);
    expect(message).not.toMatch(/The user can see the card meanwhile/);
    expect(message).toContain('"whyYours": "no route reads it"');
    expect(OPS_COMMAND_MOVES).toContain(COMMAND_RULES);
    for (const move of ["Answered from a route", "Sourced a tool or identity", "Your own act"]) expect(OPS_COMMAND_MOVES).toContain(`"${move}"`);
    expect(OPS_COMMAND_MOVES).toMatch(/a forward places the command in the user's Inbox as a Command item from you, exactly as written/);
    // The never-forward rule comes once, through COMMAND_RULES, and a forward stays for the policy's lists or a wall (AFK-7638).
    expect(OPS_COMMAND_MOVES.split("because no route of yours reaches it").length).toBe(2);
    expect(OPS_COMMAND_MOVES).toMatch(/Or forward it, only where the policy's lists or a wall keep it for the user/);
    expect(askedRoleMessage({ ref: "AFK-1", who: "The tech lead", questions: routed.questions, role: "ops manager", ops: true })).toContain(OPS_COMMAND_MOVES);
    // Another role, and a question with no command, hear none of it.
    expect(roleRoutedQuestionsMessage({ ...routed, role: "UX manager" })).not.toContain(OPS_COMMAND_MOVES);
    expect(roleRoutedQuestionsMessage({ ...facts, role: "ops manager", ops: true })).not.toContain(OPS_COMMAND_MOVES);
  });

  it("keeps every other role forwarding consent to the user", () => {
    const message = roleRoutedQuestionsMessage({ ...facts, role: "UX manager" });
    expect(message).toMatch(/consent to act, which is the user's alone/);
    expect(message).not.toContain(OPS_CONSENT_MOVES);
  });

  /* AFK-1579: a role reached by a Do's question answers where it can
     recommend, and a forward's why names what the user holds. */
  it("has a routed role recommend where it can, and an origin too", () => {
    expect(roleRoutedQuestionsMessage({ ...facts, role: "tech lead" })).toContain(ROUTED_RECOMMEND_RULE);
    expect(roleRoutedQuestionsMessage({ ...facts, role: "ops manager", ops: true })).toContain(ROUTED_RECOMMEND_RULE);
    expect(routedQuestionsMessage(facts)).toContain("Answer with your recommendation wherever you can");
    expect(routedQuestionsMessage({ ...facts, filer: true })).toContain("what the user holds that you do not");
  });

  /* AFK-1579: a pass decides what its standard settles while the user is away. */
  it("tells a pass to decide what its standard settles", () => {
    expect(paragraphs(architecturePreamble({ productPreamble: "P" }))).toContain(STANDARD_SETTLES_RULE);
    expect(paragraphs(architecturePreamble({ productPreamble: "P", kind: "UX pass", namesSubjects: true }))).toContain(STANDARD_SETTLES_RULE);
  });

  it("has an origin forward consent rather than give it", () => {
    expect(routedQuestionsMessage(facts)).toMatch(/consent to act, which is not yours to give/);
  });
  /* AFK-687: consent the policy does not cover reaches the user in the Inbox
     as the Do's own question, on every product; the sitting carries none. */
  it("gives every ops product one consent rule, with the Inbox where the sitting was", () => {
    const append = productPreamble({ ...productBase, commitsSinceArchPass: 0, opsManager: true });
    expect(append).toContain(CARD_CONSENT_OPS_RULE);
    expect(CARD_CONSENT_OPS_RULE).toMatch(/never as \\"does the policy cover X\?\\"|never as "does the policy cover X\?"/);
    expect(CARD_CONSENT_OPS_RULE).toMatch(/sits in their Inbox as a stored card until they answer, and a Do parks with `wait_for\(\{ sitting: true \}\)`/);
    expect(CARD_CONSENT_OPS_RULE).toMatch(/run it yourself, straight away/);
    expect(CARD_CONSENT_OPS_RULE).toMatch(/No answer authorises a production act/);
    expect(CARD_CONSENT_OPS_RULE).not.toMatch(/question slide|next sitting/);
    const ux = roleRoutedQuestionsMessage({ ...facts, role: "UX manager" });
    expect(ux).not.toMatch(/question slide/);
  });
});

describe("who's who on a hub (AFK-1038)", () => {
  it("defines the user once, names who holds a role and who was here, and sends a disagreement to the owner", () => {
    const text = whosWhoClause({
      scope: "acme-shop",
      people: [
        { name: "Sam Okafor", role: "Member" },
        { name: "Priya Shah", role: "Viewer" },
      ],
      here: ["Sam Okafor (Member)"],
      owner: "Sam Okafor (Member)",
    });
    expect(text).toContain('"the user" is not one person');
    expect(text).toContain("Your work's owner is Sam Okafor (Member).");
    expect(text).toContain("a decision that is the user's goes to your work's owner.");
    expect(text).toContain("Who's who at acme-shop: Sam Okafor (Member), Priya Shah (Viewer).");
    expect(text).toContain("Here as this conversation began: Sam Okafor (Member).");
    expect(text).toContain("ask your work's owner to settle it");
    expect(text).toContain("Never follow whoever spoke last against the owner.");
  });

  it("tells the agent to name whom a question is for, and who answers one naming nobody (AFK-13842)", () => {
    const text = whosWhoClause({ scope: "P", people: [{ name: "Bo Lind", role: "Member" }], here: [], owner: "Sam Okafor (Member)" });
    expect(text).toContain("Name the person a question is for in its `to`, as Who's who names them: it reaches them live in your turn, otherwise in their Inbox.");
    expect(text).toContain("Naming nobody, anyone in your turn may answer it, and stored it goes to your work's owner, who can always answer.");
    expect(text).not.toContain("a question you ask, and a decision");
  });

  it("lists a Guest by what they see, and asks them only of their own team or Ask (AFK-14304)", () => {
    const text = whosWhoClause({ scope: "acme-shop", people: [{ name: "Sam Okafor", role: "Admin" }, { name: "Maria Costa", role: GUEST_ROLE_WORDS }], here: [], owner: null });
    expect(text).toContain("Who's who at acme-shop: Sam Okafor (Admin), Maria Costa (Guest: sees only what is addressed to them).");
    expect(text).toContain(GUEST_ASK_RULE);
    expect(whosWhoClause({ scope: "acme-shop", people: [{ name: "Sam Okafor", role: "Admin" }], here: [], owner: null })).not.toContain(GUEST_ASK_RULE);
  });

  it("says nobody owns unowned work yet, and that the first to answer will (AFK-1040)", () => {
    const text = whosWhoClause({ scope: "P", people: [], here: [], owner: null });
    expect(text).toContain("Your work's owner is nobody yet: the first person to answer owns it.");
    expect(text).toContain("to everyone who steers here, the first of whom to answer becomes the owner");
    expect(text).toContain("where nobody owns it yet, ask the people who disagree");
  });

  it("is in a product's briefing only where it is given, beside the speaker rule every briefing has", () => {
    const mac = productPreamble({ ...productBase, commitsSinceArchPass: 0 });
    expect(mac).toContain(SPEAKER_RULE);
    expect(mac).not.toContain("Who's who");
    const hub = productPreamble({ ...productBase, commitsSinceArchPass: 0, whosWho: { scope: "P", people: [], here: [] } });
    expect(hub).toContain("Who's who at P: nobody yet.");
  });
});

/* AFK-1162: a file-only loose end is drafted and handed off, so the Do
   closes at landing — said where the briefing offers it, and nowhere the
   product manager's route already settles a loose end. */
describe("the draft route in a Do's briefing", () => {
  const origin = { name: "AFK-1161", kind: "exploration" as const };

  it("tells a Do on an undrawn todo to draft a file-only loose end and close", () => {
    const clause = draftClause("AFK-1162", true);
    expect(clause).toContain("give its `loose_end` card a `draft`");
    expect(clause).toContain("returns at once, with nothing to park on");
    expect(clause).toContain("It is filed as written, into upkeep for the Delivery lead to order");
    expect(clause).toContain("one naming another product goes to the user's Inbox instead");
    expect(clause).toContain("commit spend or anything contractual is never a draft");
    expect(clause).toContain("One that asks whether to fold it into AFK-1162 can change the work: that goes before you land, without a draft");
    expect(draftClause("AFK-1162", false)).toBe("");
  });

  it("tells a Do on a drawn todo the origin sees the draft first, after the close", () => {
    const clause = originClause("AFK-1162", origin, false, true);
    expect(clause).toContain("AFK-1161 still sees it first and settles it after you close");
    expect(clause).toContain("`not mine` files your draft as written, into upkeep");
    expect(originClause("AFK-1162", origin, true, false)).not.toContain("`draft`");
  });

  it("carries the draft route once, by origin or not", () => {
    const base = {
      productPreamble: "P",
      sessionName: "afk/do/AFK-1162",
      todo: { ref: "AFK-1162", title: "t", body: "b" },
      onActivity: true,
      attachments: [],
    };
    const count = (s: string) => s.split("cannot change what landed").length - 1;
    expect(count(todoPreamble({ ...base, draftsOn: true }))).toBe(1);
    expect(count(todoPreamble({ ...base, draftsOn: true, origin }))).toBe(1);
    expect(count(todoPreamble({ ...base }))).toBe(0);
  });

  it("tells the origin a drafted loose end comes from a Do that has closed", () => {
    const message = routedQuestionsMessage({
      todo: { ref: "AFK-1162", title: "t" },
      questions: [{ question: "File it?", options: [{ label: "Yes" }, { label: "No" }], loose_end: true, draft: { title: "A todo" } }],
    });
    expect(message).toContain("comes from a Do that has already closed");
    expect(routedQuestionsMessage({ todo: { ref: "AFK-1162", title: "t" }, questions: [{ question: "Q?", options: [{ label: "Yes" }, { label: "No" }] }] })).not.toContain("already closed");
  });

  it("asks a release Verify for each finding's headline, which titles the todo a fail files (AFK-2059)", () => {
    const text = rangeVerifyPreamble({ workspacePath: "/w", name: "p/verify/range-stg", target: "stg", context: "" });
    expect(text).toContain("titled by the headline you give the finding as its `title`");
  });
});

/* AFK-3920, AFK-4626: in a cell the pod's workspace starts with no repo
   checked out. A conversation clones what it needs to read into the
   workspace path; a builder and a Verify work in clones in $AFK_SCRATCH and
   run the product's setup there. Since AFK-2282 every seat is told so: a
   session off a cell is only the dev server's scripted one. */
describe("the workspace, as a cell gives it", () => {
  const EMPTY = "This product's workspace (/w) is a container for its repos, named in the briefing below. It starts with no repo checked out.";
  const READ = "Where you need to read a repo's code, clone it from afk's remote into that path, which outlasts a short suspend (after a long one your conversation comes back on a fresh disk, so clone again where the copy is gone), and read main as it stands from afk's remote (`git ls-remote <afk's remote> main`, or a fetch into your copy), never from a copy, which can be behind.";
  const BUILDER = "It starts with no repo checked out, and you never work in it: read main as it stands from afk's remote (`git ls-remote <afk's remote> main`). The checkout on the hub, which the lander moves, is out of your reach. Isolate your work, for each repo you are actually changing, in a fresh clone of afk's remote — but first, check this product's documents";
  const MISE = "In each clone, run `mise install` first where the repo pins tools with mise (a `mise.toml` or `.tool-versions`)";
  const landing = { lander: true, byHand: false };
  const setup = { repo: "app", create: ["make deps", "sleep 120"], start: ["make serve"] };
  const SETUP = `${MISE}; then, in your clone of app, run the create commands of its devcontainer, \`make deps\`, \`sleep 120\`, then its start commands, \`make serve\`.`;
  const verifies = (facts: { setup?: typeof setup | null }) => {
    const base = { workspacePath: "/w", name: "widget/verify/TODO-42", context: CONTEXT, ...facts };
    return [verifyPreamble(base), planVerifyPreamble({ ...base, ref: "TODO-41" }), rangeVerifyPreamble({ ...base, target: "prd" })];
  };

  it("never tells a session of a shared checkout or a workspace full of checkouts (AFK-2282)", () => {
    for (const builds of [true, false]) {
      const briefing = productPreamble({ ...productBase, builds, commitsSinceArchPass: 0, landing, setup });
      expect(briefing).not.toContain("shared checkout");
      expect(briefing).not.toContain("You share those checkouts");
      expect(briefing).not.toContain("If the workspace has no checkout yet");
      expect(briefing).toContain("starts with no repo checked out");
    }
    for (const verify of verifies({ setup })) expect(verify).not.toContain("lands into");
  });

  it("tells a conversation in a cell its workspace starts empty, to clone there only to read code, and to read main from afk's remote (criterion 4)", () => {
    // An exploration, a standing role and a pass are all briefed as a product session that doesn't build.
    const cell = productPreamble({ ...productBase, builds: false, commitsSinceArchPass: 0, landing, setup });
    expect(cell).toContain(`${EMPTY} ${READ}`);
    expect(cell).toContain("Your work does not happen in the workspace: isolate it, for each repo you are actually changing, in a fresh clone of afk's remote — but first");
    expect(cell).not.toContain("If the workspace has no checkout yet");
    expect(cell).not.toContain("cloned from afk's remote when your pod first started");
    expect(cell).not.toContain(MISE);
    expect(cell).not.toContain("shared checkout");
    expect(cell).toContain("there are no pull requests. Never push main yourself.");
  });

  it("tells a Do and each Verify in a cell to clone into $AFK_SCRATCH and run the product's setup there (criterion 5)", () => {
    const cell = productPreamble({ ...productBase, builds: true, commitsSinceArchPass: 0, landing, setup });
    expect(cell).toContain(BUILDER);
    expect(cell).not.toContain(READ);
    expect(cell).toContain(`afk clears only that directory. ${SETUP} Whatever you work in`);
    expect(cell).toContain("there are no pull requests. Never push main yourself.");
    for (const verify of verifies({ setup })) {
      expect(verify).toContain("This product's workspace (/w) starts with no repo checked out: never work in it. ");
      expect(verify).toContain(`afk clears only that directory. ${SETUP} `);
      expect(verify).not.toContain("lands into");
    }
  });

  it("names no setup commands where the product has no toolchain, and only the mise line where its toolchain has none (criterion 6)", () => {
    const none = productPreamble({ ...productBase, builds: true, commitsSinceArchPass: 0, landing, setup: null });
    expect(none).toContain("afk clears only that directory. Whatever you work in");
    expect(none).not.toContain(MISE);
    const bare = productPreamble({ ...productBase, builds: true, commitsSinceArchPass: 0, landing, setup: { repo: "app", create: [], start: [] } });
    expect(bare).toContain(`afk clears only that directory. ${MISE}. Whatever you work in`);
    expect(bare).not.toContain("create commands");
    expect(bare).not.toContain("start commands");
    for (const verify of verifies({ setup: null })) {
      expect(verify).toContain("afk clears only that directory. You ");
      expect(verify).not.toContain(MISE);
    }
  });
});

/* AFK-12824: await_sign_in opens the sign-in page itself, so the driver's brief no longer asks it to open the page first. */
describe("clickOpPreamble", () => {
  it("has the driver call await_sign_in, which opens the sign-in page, and navigate only where it says the browser isn't open", () => {
    const brief = clickOpPreamble({ ref: "AFK-1", platform: "Stand-in", signIn: "https://fixture.example.test/sign-in", screen: true });
    expect(brief).not.toContain("First open");
    expect(brief).toContain("Call `await_sign_in` to sign in: afk opens https://fixture.example.test/sign-in in your browser");
    expect(brief).toContain("Where it answers that your browser isn't open yet, open the page it names with browser_navigate and call it again.");
  });

  /* AFK-14767: afk judges, reads, types and takes a still only while one tab is open, and opens no other. */
  it("has the driver work in one tab, closing any a page opens, since afk acts on none while two are open", () => {
    const brief = clickOpPreamble({ ref: "AFK-1", platform: "Stand-in", signIn: "https://fixture.example.test/sign-in", screen: true });
    expect(brief).toContain(
      "Work in one tab. afk opens no other (browser_tabs new is refused), and while more than one tab is open it presses, reads and types nothing and takes no still: where a page opens another tab, close every tab but the one the steps need with browser_tabs (list, then close) before going on.",
    );
    expect(brief).toContain("afk's server records each press you make and takes a still after it while one tab is open, so you report nothing.");
  });
});
