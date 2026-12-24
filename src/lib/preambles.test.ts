import { COMMAND_RULES } from "./walls";
import { describe, expect, it } from "vitest";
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
  PRODUCT_MANAGER_INBOX_CLAUSE,
  ON_ACTIVITY_RULE,
  PLAN_RULE,
  ORIGIN_ANSWER_RULE,
  ROUTED_RECOMMEND_RULE,
  STANDARD_SETTLES_RULE,
  originClause,
  draftClause,
  roleProductClause,
  proofPlaceClause,
  ACCEPTANCE_ROLE_CLAUSE,
  goalsInUseClause,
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
  clientDocsPreamble,
  FRONT_DOOR_PREAMBLE,
  INTENT_ON_TODOS_RULE,
  HANDED_ON_ELSEWHERE_RULE,
  productPreamble,
  rolePreamble,
  todoPreamble,
  unmetNeedsClause,
} from "@/lib/preambles";
import { TODO_SESSION_MODES } from "@/lib/domain/jobs";
import { type TodoSessionMode } from "@/lib/domain/sessions";
import { paragraphs, CONTEXT, productBase } from "./preambles-testing";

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
