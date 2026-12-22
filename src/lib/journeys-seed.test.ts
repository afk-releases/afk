import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONVERSATION_SCRIPTS, FILING_SCRIPTS, TIDYING_SCRIPTS, ensureJourneys, GO_AHEAD_SCRIPTS, HAND_ON_SCRIPTS, JOURNEYS_STANDARD, ONE_TURN_SCRIPTS, PASS_SCRIPTS, PRODUCT_MANAGER_SCRIPTS, SCRIPTED_ONE_TURN, STAND_IN_SCRIPTS } from "../../e2e/journeys-seed";
import { containedScript, fromResults } from "../../runner/scripted-cli.mts";
import { PASS_KINDS, SCHEDULED_PASS_KINDS } from "./domain/sessions";
import { SCHEDULED_PASS_TASK } from "./guardrails/scheduled-pass";
import { everyWakeTask, explorationsHandedOnTask, sittingAnswerMessage, sittingEndMessage, sittingPreface, prefaced, FIRST_STANDARD_PASS_TASK, HOLD_KICK_OFF_TASK, KICK_OFF_TASK, PASS_TASK, placeNextRedirectMessage, placeNextTask, proofSessionKickOff, rolledUp } from "./wakes";
import { adminKeyAsk, commandToOps, exploreAndFile, fencedCommandAsk, heldForRole, keyToAskingDo, soakVerify } from "../../e2e/stories";
import { openStore } from "./store";
import { roleRoutedQuestionsMessage } from "./preambles";
import { TEST_DB } from "./store/test-store";

describe("the journeys' product on a hub's fixture board (AFK-6584)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "journeys-seed-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  // One store for the file, since each open of TEST_DB makes a fresh schema (AFK-13405).
  let store: ReturnType<typeof openStore>;
  beforeAll(() => {
    store = openStore(TEST_DB);
  });
  const seeded = new Map<string, Promise<string>>();
  /** The scripts file under `dir/<name>`, written by ensureJourneys once for the file: a case's fixture, never what a case tests. */
  const scriptsAt = (name: string) => {
    const scripts = path.join(dir, name, "scripts.json");
    if (!seeded.has(scripts)) seeded.set(scripts, ensureJourneys(store, scripts).then(() => scripts));
    return seeded.get(scripts)!;
  };
  /**
   * A shell's env, with `bin` ahead on its PATH where given, and node's compile cache: each node it starts loads the read
   * recorder's preload, which the cache compiles once for the file rather than at every start (AFK-13405).
   */
  const shellEnv = (bin?: string) => ({ ...process.env, NODE_COMPILE_CACHE: path.join(dir, "compile-cache"), ...(bin ? { PATH: `${bin}:${process.env.PATH}` } : {}) });

  it("makes the product once, and writes the scripts at every boot", async () => {
    const scripts = path.join(dir, "scripted", "scripts.json");
    const count = async () => (await store.listProducts("active")).filter((p) => p.name === "Journeys").length;
    const before = await count();

    expect(await ensureJourneys(store, scripts)).toContain(before ? "kept" : "made");
    expect(await count()).toBe(1);
    writeFileSync(scripts, "{}");

    const clobbered = statSync(scripts).ino;
    expect(await ensureJourneys(store, scripts)).toContain("kept");
    expect(await count()).toBe(1);
    expect(JSON.parse(readFileSync(scripts, "utf8"))).toEqual({ [exploreAndFile.prompt]: exploreAndFile.script, ...ONE_TURN_SCRIPTS, ...commandToOps.scripts, ...adminKeyAsk.scripts, ...fencedCommandAsk.scripts, ...keyToAskingDo.scripts, ...heldForRole.scripts, ...soakVerify.scripts, ...PASS_SCRIPTS, ...HAND_ON_SCRIPTS, ...STAND_IN_SCRIPTS, ...GO_AHEAD_SCRIPTS, ...CONVERSATION_SCRIPTS, ...TIDYING_SCRIPTS, ...FILING_SCRIPTS, ...PRODUCT_MANAGER_SCRIPTS, ...SCRIPTED_ONE_TURN });
    // Replaced whole, by a rename, with nothing left beside it.
    const replaced = statSync(scripts);
    expect(replaced.ino).not.toBe(clobbered);
    expect(readdirSync(path.dirname(scripts))).toEqual(["scripts.json"]);

    // The same text is left as it is.
    await ensureJourneys(store, scripts);
    const kept = statSync(scripts);
    expect([kept.ino, kept.mtimeMs]).toEqual([replaced.ino, replaced.mtimeMs]);
  });

  // AFK-10210: the product manager's hand-on wake runs the fixture's scripted answer, and rests finished.
  it("runs the hand-on's first message as the scripted product manager's answer", async () => {
    const scripts = await scriptsAt("hand-on");
    const task = explorationsHandedOnTask({ exploration: "FIX-1", filed: [{ ref: "FIX-2", title: "Hand-on demo: a" }], changed: [], plans: [], designs: [] });
    const [turn] = containedScript(`${task}\n\nYou are unattended.`, scripts)!;
    expect(turn.some((step) => typeof (step as { shell?: unknown }).shell === "string")).toBe(true);
    expect(turn.at(-1)).toEqual({ rest: { state: "finished", line: "Scripted hand-on finished" } });
  });

  // AFK-11253: the tech lead in a Verify's place answers the head of a fixture Do's plan.
  it("runs the tech lead's message in a Verify's place as its scripted answer", async () => {
    const scripts = await scriptsAt("stand-in");
    const message = roleRoutedQuestionsMessage({
      todo: { ref: "FIX-2", title: "Verify F1" },
      questions: [{ question: "Build it?", header: "Plan", options: [{ label: "Yes, build that", recommended: true }] }],
      role: "tech lead",
      inPlaceOf: "Verify the change",
    });
    const [turn] = containedScript(message, scripts)!;
    expect(turn).toContainEqual(expect.objectContaining({ tool: "answer_questions" }));
    expect(containedScript(roleRoutedQuestionsMessage({ todo: { ref: "FIX-2", title: "Verify F1" }, questions: [], role: "tech lead" }), scripts)).toBeNull();
  });

  // AFK-11171: Proof session's kick-off on Fixture is prepared by the scripted product manager, and no other wake runs it.
  it("runs Proof session's kick-off as a prepared deck, a proposal and What to place next", async () => {
    const scripts = await scriptsAt("kick-off");
    // Each drawing's shell is run once, where both kick-offs carry the same one (AFK-13405).
    const drawn = new Map<string, string>();
    for (const task of [HOLD_KICK_OFF_TASK, KICK_OFF_TASK]) {
      const [turn] = containedScript(`${proofSessionKickOff(task)}\n\nYou are unattended.`, scripts)!;
      const tools = turn.map((s) => (s as { tool?: string }).tool ?? null);
      // Each {{step:N}} names the step that made it: the drawing, the proposal and the four slides, the milestone's by its shell's stdout.
      expect(tools).toEqual([null, null, "publish_design", "propose", "add_slide", null, "add_slide", "add_slide", "order_deck", null, "finish_assembly", null]);
      const input = (n: number) => (turn[n] as { input: Record<string, unknown> }).input;
      expect(input(3).design).toBe("{{step:2:design}}");
      expect(input(6)).toEqual({ kind: "proposal", proposal: "{{step:3:proposal}}" });
      expect(input(8).slides).toEqual(["{{step:4:id}}", "{{step:5:stdout}}", "{{step:6:id}}", "{{step:7:id}}"]);
      expect(turn.at(-1)).toEqual({ rest: { state: "finished", line: "Scripted kick-off prepared" } });
      // The proposal's drawing's shell writes a folder publish_design reads.
      const shell = (turn[1] as { shell: string }).shell;
      if (!drawn.has(shell)) drawn.set(shell, execFileSync("/bin/sh", ["-c", shell], { cwd: dir, encoding: "utf8", env: shellEnv() }));
      const folder = drawn.get(shell)!;
      const manifest = JSON.parse(readFileSync(path.join(folder, "design.json"), "utf8"));
      expect(readFileSync(path.join(folder, manifest.boards[0].file), "utf8")).toContain("<h1>");
    }
    for (const folder of drawn.values()) rmSync(path.dirname(folder), { recursive: true, force: true });
    // A kick-off a person holds, and every other wake, runs none of it.
    expect(containedScript(HOLD_KICK_OFF_TASK, scripts)).toBeNull();
    const own = Object.keys(PRODUCT_MANAGER_SCRIPTS).map((k) => k.slice("contains:".length));
    for (const task of everyWakeTask()) expect(own.filter((words) => task.includes(words)), task).toEqual([]);
  });

  /**
   * A stand-in afk-tool under `dir/<name>/bin`, logging each call with its input and then running `answering`, a
   * script that reads `tool` and `input` and prints the answer; with the calls it logged.
   */
  const standInTool = (name: string, answering: string) => {
    const bin = path.join(dir, name, "bin");
    mkdirSync(bin, { recursive: true });
    const calls = path.join(dir, name, "calls.jsonl");
    writeFileSync(
      path.join(bin, "afk-tool"),
      `#!/usr/bin/env node
const fs = require("fs");
const tool = process.argv[2];
const input = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ tool, input }) + "\\n");
${answering}`,
    );
    chmodSync(path.join(bin, "afk-tool"), 0o755);
    return { bin, calls: () => readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { tool: string; input: Record<string, unknown> }) };
  };

  /** A stand-in afk-tool answering a kick-off's reads as a board would, each call logged with its input: read_todo by the todo it names. */
  const kickOffTool = (name: string, answers: { roadmap?: unknown; journeys?: unknown; todos?: Record<string, unknown>; deck?: unknown; proposals?: unknown }) => {
    return standInTool(name, `const todos = ${JSON.stringify(answers.todos ?? {})};
const answers = { publish_design: { design: "design:d-9@1#desk.html" }, add_slide: { id: "s-7" }, read_roadmap: ${JSON.stringify(answers.roadmap ?? { rows: [] })}, list_journeys: ${JSON.stringify(answers.journeys ?? { journeys: [] })}, read_todo: todos[input.todo_id], read_deck: ${JSON.stringify(answers.deck ?? { slides: [] })}, read_proposal: ${JSON.stringify(answers.proposals ?? [])} };
console.log(JSON.stringify(answers[tool] ?? {}));
`);
  };
  let kickOff: Promise<unknown[]> | undefined;
  /** The kick-off's turn, read once for the file. */
  const kickOffTurn = () => (kickOff ??= scriptsAt("kick-off-shells").then((scripts) => containedScript(`${proofSessionKickOff(HOLD_KICK_OFF_TASK)}\n\nYou are unattended.`, scripts)![0]));
  /** The shell step at `n`, run on `bin`'s afk-tool: its stdout. */
  const runStep = (turn: unknown[], n: number, bin: string) =>
    execFileSync("/bin/sh", ["-c", (turn[n] as { shell: string }).shell], { cwd: dir, encoding: "utf8", env: shellEnv(bin) });

  // AFK-12915: on a board whose Plan holds no milestone with journeys, the milestone slide is a first kick-off's, its journeys all new.
  it("adds a first kick-off's milestone slide, drawn, where Plan holds no milestone with journeys, and orders it by its id", async () => {
    const turn = await kickOffTurn();
    const { bin, calls } = kickOffTool("first-slide", {
      roadmap: { rows: [{ kind: "milestone", ref: "JRN-41", title: "No journeys yet", roadmapPosition: 1 }] },
      todos: { "JRN-41": { ref: "JRN-41", acceptance: "1. Something.\nJourney: a person reads it; no journey was added at the kick-off, so this is prose." } },
    });
    const id = runStep(turn, 5, bin);
    expect(id).toBe("s-7");
    const made = calls();
    expect(made.map((c) => c.tool)).toEqual(["publish_design", "read_roadmap", "list_journeys", "read_todo", "add_slide"]);
    const manifest = JSON.parse(readFileSync(path.join(made[0].input.dir as string, "design.json"), "utf8"));
    expect(manifest.title).toBe("Roadmap: the fixture opens to the public");
    expect(made[4].input).toEqual({
      kind: "roadmap",
      title: "Milestone 1: the fixture opens to the public",
      line: expect.any(String),
      points: [expect.any(String)],
      design: "design:d-9@1#desk.html",
      journeys: [
        { title: expect.any(String), roles: ["Visitor"], why: expect.any(String) },
        { title: expect.any(String), roles: ["Organiser", "Visitor"], why: expect.any(String) },
      ],
    });
    // order_deck takes the slide's real id from the shell's stdout.
    const results: unknown[] = [];
    results[4] = { id: "s-1" };
    results[5] = { code: 0, stdout: id, stderr: "" };
    results[6] = { id: "s-8" };
    results[7] = { id: "s-9" };
    expect(fromResults((turn[8] as { input: unknown }).input, results)).toEqual({ slides: ["s-1", "s-7", "s-8", "s-9"] });
  });

  // AFK-12915: a rethink's milestone slide names the first milestone's journeys by ref, the first retitled, and brings one new where the product has none of its title (AFK-13357).
  it("redraws the first milestone with journeys as a rethink's slide, naming them by ref and retitling the first", async () => {
    const turn = await kickOffTurn();
    const { bin, calls } = kickOffTool("rethink-slide", {
      roadmap: {
        rows: [
          { kind: "epic", ref: "JRN-50", title: "An epic" },
          { kind: "milestone", ref: "JRN-40", title: "JRN-40 Later", roadmapPosition: 2 },
          { kind: "milestone", ref: "JRN-41", title: "JRN-41 No journeys", roadmapPosition: null },
          { kind: "milestone", ref: "JRN-20", title: "JRN-20 The fixture opens to the public", roadmapPosition: 1 },
          { kind: "milestone", ref: "JRN-42", title: "JRN-42 Also no journeys" },
        ],
      },
      todos: {
        "JRN-20": { ref: "JRN-20", title: "The fixture opens to the public", acceptance: "1. The status page lists it.\nJourney: JRN-30, JRN-31, JRN-32, OTHER-5" },
        "JRN-40": { ref: "JRN-40", acceptance: "1. Later.\nJourney: JRN-33" },
        "JRN-41": { ref: "JRN-41", acceptance: "1. Nothing named." },
        "JRN-42": { ref: "JRN-42" },
      },
      journeys: {
        journeys: [
          { ref: "JRN-30", title: "A visitor reads what is left before the fixture opens, and shares it", roles: ["Visitor"], why: "Knows.", state: "being_built" },
          { ref: "JRN-31", title: "An organiser ticks off a launch check", roles: ["Organiser"], why: "Done.", state: "being_built" },
          { ref: "JRN-32", title: "A retired one", roles: ["Visitor"], why: "Gone.", state: "retired" },
          { ref: "JRN-33", title: "A later one", roles: ["Visitor"], why: "Later.", state: "being_built" },
        ],
      },
    });
    expect(runStep(turn, 5, bin)).toBe("s-7");
    const made = calls();
    // Each milestone is read in the roadmap's order, the unpositioned last in Plan's order.
    expect(made.filter((c) => c.tool === "read_todo").map((c) => c.input.todo_id)).toEqual(["JRN-20", "JRN-40", "JRN-41", "JRN-42"]);
    expect(made.at(-1)!.input).toEqual({
      kind: "roadmap",
      title: "Milestone 1: the fixture opens to the public",
      line: expect.stringContaining("rethought"),
      points: [expect.any(String), expect.any(String)],
      design: "design:d-9@1#desk.html",
      journeys: [
        { ref: "JRN-30", title: "A visitor reads what is left before the fixture opens, on the status page" },
        { ref: "JRN-31" },
        { title: "An organiser shares what is left before the fixture opens", roles: ["Organiser", "Visitor"], why: expect.any(String) },
      ],
    });
  });

  // AFK-13357: a rethink brings its journey new only once; one of its title already on the product is named by ref, or left as the milestone names it.
  describe("a rethink's journey already on the product", () => {
    const shared = "An organiser shares what is left before the fixture opens";
    const rethinkSlide = (name: string, named: string, journeys: unknown[]) => {
      const { bin, calls } = kickOffTool(name, {
        roadmap: { rows: [{ kind: "milestone", ref: "JRN-20", title: "JRN-20 The fixture opens to the public", roadmapPosition: 1 }] },
        todos: { "JRN-20": { ref: "JRN-20", title: "The fixture opens to the public", acceptance: `1. The status page lists it.\nJourney: ${named}` } },
        journeys: { journeys },
      });
      return { bin, slide: () => calls().at(-1)!.input };
    };
    let turn: unknown[];
    beforeAll(async () => {
      turn = await kickOffTurn();
    });
    const visitor = { ref: "JRN-30", title: "A visitor reads what is left before the fixture opens, and shares it", roles: ["Visitor"], why: "Knows.", state: "being_built" };

    it("adds nothing where the milestone already names one of that title, even the second of two", async () => {
      const { bin, slide } = rethinkSlide("rethink-kept", "JRN-30, JRN-35", [
        visitor,
        { ref: "JRN-34", title: shared, roles: ["Organiser", "Visitor"], why: "Hears.", state: "being_built" },
        { ref: "JRN-35", title: ` ${shared.toLowerCase()} `, roles: ["Organiser", "Visitor"], why: "Hears.", state: "complete" },
      ]);
      expect(runStep(turn, 5, bin)).toBe("s-7");
      expect(slide()).toMatchObject({
        line: "The fixture's launch, rethought: one journey retitled.",
        journeys: [{ ref: "JRN-30", title: "A visitor reads what is left before the fixture opens, on the status page" }, { ref: "JRN-35" }],
      });
    });

    it("names the first of that title by ref where the milestone names none, passing over a retired one", async () => {
      const { bin, slide } = rethinkSlide("rethink-named", "JRN-30", [
        visitor,
        { ref: "JRN-33", title: shared, roles: ["Organiser"], why: "Gone.", state: "retired" },
        { ref: "JRN-34", title: shared, roles: ["Organiser", "Visitor"], why: "Hears.", state: "being_built" },
        { ref: "JRN-35", title: shared, roles: ["Organiser", "Visitor"], why: "Hears.", state: "being_built" },
      ]);
      expect(runStep(turn, 5, bin)).toBe("s-7");
      expect(slide()).toMatchObject({
        line: "The fixture's launch, rethought: one journey retitled and one named again.",
        journeys: [{ ref: "JRN-30", title: "A visitor reads what is left before the fixture opens, on the status page" }, { ref: "JRN-34" }],
      });
    });
  });

  // AFK-12915: the kick-off's What to place next names a milestone already on Plan by ref, since place_next refuses a second of its title.
  it("prepares the kick-off's What to place next on the newest open proposal, naming a milestone already on Plan by ref", async () => {
    const turn = await kickOffTurn();
    const deck = { slides: [{ kind: "note", title: "What this kick-off proposes" }, { kind: "roadmap", title: "Milestone 1: the fixture opens to the public" }] };
    const proposals = [{ id: "p-new", state: "open" }, { id: "p-old", state: "open" }, { id: "p-done", state: "accepted" }];
    const onPlan = kickOffTool("place-next-on-plan", { deck, proposals, roadmap: { rows: [{ kind: "milestone", ref: "JRN-20", title: "JRN-20 The fixture  opens to the Public" }] } });
    runStep(turn, 9, onPlan.bin);
    expect(onPlan.calls().map((c) => c.tool)).toEqual(["read_deck", "read_proposal", "read_roadmap", "place_next"]);
    expect(onPlan.calls().at(-1)!.input).toEqual({ rows: [{ proposal: "p-new", milestone: "JRN-20", line: expect.any(String) }] });

    const added = kickOffTool("place-next-added", { deck, proposals });
    runStep(turn, 9, added.bin);
    expect(added.calls().at(-1)!.input).toEqual({
      rows: [{ proposal: "p-new", milestone: "The fixture opens to the public", line: expect.any(String) }],
      milestones: [{ title: "The fixture opens to the public", delivers: expect.any(String), done_when: [expect.any(String)] }],
    });

    const none = kickOffTool("place-next-none", { deck, proposals: [{ id: "p-done", state: "accepted" }] });
    runStep(turn, 9, none.bin);
    expect(none.calls().map((c) => c.tool)).toEqual(["read_deck", "read_proposal", "read_roadmap"]);
  });

  /** A stand-in afk-tool answering What to place next's reads as a board would, each call logged with its input. */
  const placeNextTool = (name: string, answers: { now?: unknown; proposals?: unknown; roadmap?: unknown }) => {
    return standInTool(name, `const answers = { read_proposal: ${JSON.stringify(answers.proposals ?? [])}, read_roadmap: ${JSON.stringify(answers.roadmap ?? { rows: [] })}, create_epic: { ref: "JRN-31" } };
console.log(JSON.stringify(tool === "place_next" && Object.keys(input).length === 0 ? ${JSON.stringify(answers.now ?? { state: "none" })} : answers[tool] ?? {}));
`);
  };
  const runShell = (shell: string, bin: string) => execFileSync("/bin/sh", ["-c", shell], { cwd: dir, env: shellEnv(bin) });

  it("prepares What to place next again after Proof session's Redirect, adding a milestone with a journey and changing the kick-off's", async () => {
    const scripts = await scriptsAt("place-next");
    const [turn] = containedScript(String(placeNextRedirectMessage(2, "Put the checklist first", true)), scripts)!;
    expect(turn.at(-1)).toEqual({ rest: { state: "finished", line: "Scripted What to place next prepared again" } });
    // A person's Redirect, or a run-out's ask, runs none of it.
    expect(containedScript(String(placeNextRedirectMessage(2, "Put the checklist first")), scripts)).toBeNull();
    expect(containedScript(String(placeNextTask("2026-12-04T09:00:00Z", 10)), scripts)).toBeNull();

    // Its shell reads the proposals and the order through afk-tool. With no epic held it files one with a todo, ahead of the open
    // proposal, whose row would wait on an Accept nothing scripted gives (AFK-12916), and lists it in the milestone it adds by name.
    const { bin, calls } = placeNextTool("place-next", {
      proposals: [{ id: "p-done", state: "accepted" }, { id: "p-open", state: "open" }],
      roadmap: { rows: [{ kind: "milestone", ref: "JRN-20", title: "JRN-20 The fixture opens to the public", state: "placed" }] },
    });
    runShell((turn.find((s) => "shell" in s) as { shell: string }).shell, bin);
    const made = calls();
    expect(made.map((c) => c.tool)).toEqual(["place_next", "read_proposal", "read_roadmap", "create_epic", "add_todo", "place_next"]);
    expect(made[3].input).toEqual({ title: expect.any(String), label: expect.any(String) });
    expect(made[4].input).toEqual({ title: expect.any(String), body: expect.any(String), epic: "JRN-31" });
    expect(made[5].input).toEqual({
      rows: [{ epic: "JRN-31", milestone: "The fixture takes its first visitors", line: expect.any(String) }],
      milestones: [
        { title: "The fixture takes its first visitors", delivers: expect.any(String), done_when: [expect.any(String)], journeys: [{ title: "A visitor books a first visit", roles: ["Visitor"], why: expect.any(String) }], roadmap_position: 2 },
        { ref: "JRN-20", title: "The fixture opens to the public", delivers: expect.stringContaining("redirect"), done_when: [expect.any(String)] },
      ],
    });
  });

  /** An order with the kick-off's milestone placed and an epic not placed yet. */
  const heldEpic = { rows: [{ kind: "milestone", ref: "JRN-20", title: "JRN-20 The fixture opens to the public", state: "placed" }, { kind: "epic", epic: "JRN-25", title: "A launch checklist", state: "held" }] };

  // AFK-12916: an epic not placed yet is the row ahead of an open proposal, and nothing is filed.
  it("lists an epic not placed yet ahead of the open proposal after Proof session's Redirect, filing none", async () => {
    const scripts = await scriptsAt("place-next-held");
    const [turn] = containedScript(String(placeNextRedirectMessage(2, "Put the checklist first", true)), scripts)!;
    const { bin, calls } = placeNextTool("place-next-held", { proposals: [{ id: "p-open", state: "open" }], roadmap: heldEpic });
    runShell((turn.find((s) => "shell" in s) as { shell: string }).shell, bin);
    const made = calls();
    expect(made.map((c) => c.tool)).toEqual(["place_next", "read_proposal", "read_roadmap", "place_next"]);
    expect(made[3].input).toEqual({
      rows: [{ epic: "JRN-25", milestone: "The fixture takes its first visitors", line: expect.any(String) }],
      milestones: [expect.objectContaining({ title: "The fixture takes its first visitors" }), expect.objectContaining({ ref: "JRN-20" })],
    });
  });

  /** An order whose Plan already holds the milestone the item would add, as read_roadmap titles it: its ref ahead of its name (AFK-13291). */
  const heldMilestone = {
    rows: [
      { kind: "milestone", ref: "JRN-27", title: "JRN-27 The fixture takes its first visitors", state: "held" },
      { kind: "milestone", ref: "JRN-20", title: "JRN-20 The fixture opens to the public", state: "placed" },
      { kind: "epic", epic: "JRN-25", title: "A launch checklist", state: "held" },
    ],
  };

  // AFK-13291: place_next refuses a second milestone of a title Plan holds, so the row names the held one by ref and adds none.
  it("names the milestone Plan already holds by ref after Proof session's Redirect, adding none and changing only the kick-off's", async () => {
    const scripts = await scriptsAt("place-next-kept");
    const [turn] = containedScript(String(placeNextRedirectMessage(2, "Put the checklist first", true)), scripts)!;
    const { bin, calls } = placeNextTool("place-next-kept", { proposals: [{ id: "p-open", state: "open" }], roadmap: heldMilestone });
    runShell((turn.find((s) => "shell" in s) as { shell: string }).shell, bin);
    const made = calls();
    expect(made.map((c) => c.tool)).toEqual(["place_next", "read_proposal", "read_roadmap", "place_next"]);
    expect(made[3].input).toEqual({
      rows: [{ epic: "JRN-25", milestone: "JRN-27", line: expect.any(String) }],
      milestones: [{ ref: "JRN-20", title: "The fixture opens to the public", delivers: expect.stringContaining("redirect"), done_when: [expect.any(String)] }],
    });
  });

  // AFK-12526: the close prepares What to place next again where the end's withdrawal asked for it.
  describe("prepares What to place next again at the close of Proof session's kick-off", () => {
    const end = String(prefaced(sittingPreface(true, [], [], false, true), sittingEndMessage(4, [], true, true)));
    // The close's second shell, read once for the describe.
    let again: string;
    beforeAll(async () => {
      const scripts = await scriptsAt("close-again");
      const [turn] = containedScript(end, scripts)!;
      const shells = turn.filter((s) => "shell" in s) as { shell: string }[];
      expect(shells).toHaveLength(2);
      again = shells[1].shell;
    });

    it("prepares the one asked for again, adding its milestone and changing none", async () => {
      const { bin, calls } = placeNextTool("close-again-open", {
        now: { state: "preparing" },
        proposals: [{ id: "p-open", state: "open" }],
        roadmap: { rows: [{ kind: "milestone", ref: "JRN-20", title: "JRN-20 The fixture opens to the public", state: "placed" }] },
      });
      runShell(again, bin);
      const made = calls();
      expect(made.map((c) => c.tool)).toEqual(["place_next", "read_proposal", "read_roadmap", "place_next"]);
      expect(made[3].input).toEqual({ rows: [{ proposal: "p-open", milestone: "The fixture takes its first visitors", line: expect.any(String) }], milestones: [expect.objectContaining({ title: "The fixture takes its first visitors" })] });
    });

    it("lists an epic not placed yet ahead of the open proposal, filing none (AFK-12916)", async () => {
      const { bin, calls } = placeNextTool("close-again-held", { now: { state: "preparing" }, proposals: [{ id: "p-open", state: "open" }], roadmap: heldEpic });
      runShell(again, bin);
      const made = calls();
      expect(made.map((c) => c.tool)).toEqual(["place_next", "read_proposal", "read_roadmap", "place_next"]);
      expect(made[3].input).toEqual({ rows: [{ epic: "JRN-25", milestone: "The fixture takes its first visitors", line: expect.any(String) }], milestones: [expect.objectContaining({ title: "The fixture takes its first visitors" })] });
    });

    it("names the milestone Plan already holds by ref, adding none (AFK-13291)", async () => {
      const { bin, calls } = placeNextTool("close-again-kept", { now: { state: "preparing" }, proposals: [{ id: "p-open", state: "open" }], roadmap: heldMilestone });
      runShell(again, bin);
      const made = calls();
      expect(made.map((c) => c.tool)).toEqual(["place_next", "read_proposal", "read_roadmap", "place_next"]);
      expect(made[3].input).toEqual({ rows: [{ epic: "JRN-25", milestone: "JRN-27", line: expect.any(String) }], milestones: [] });
    });

    it("withdraws it where nothing is left to list, and prepares nothing where none was asked for again", async () => {
      const empty = placeNextTool("close-again-empty", { now: { state: "preparing" }, proposals: [{ id: "p-done", state: "accepted" }] });
      runShell(again, empty.bin);
      expect(empty.calls().at(-1)).toEqual({ tool: "place_next", input: { withdraw: expect.any(String) } });
      const none = placeNextTool("close-again-none", { now: { state: "none" }, proposals: [{ id: "p-open", state: "open" }] });
      runShell(again, none.bin);
      expect(none.calls().map((c) => c.tool)).toEqual(["place_next", "read_proposal", "read_roadmap"]);
    });
  });

  // AFK-12525: Proof session's Redirect of the kick-off's milestone has it redrawn, its first journey changed, just after the slide it redirected.
  it("redraws the milestone on Proof session's Redirect, with one journey changed, ordered after the redirected slide", async () => {
    const scripts = await scriptsAt("redraw");
    const redirected = { id: "s-2", title: "Milestone 1: the fixture opens to the public", kind: "roadmap" as const, outcome: "redirected" as const, note: "Put the checklist first" };
    const told = (proof: boolean) => String(sittingAnswerMessage(2, redirected, null, proof, { added: [], rewritten: [] }));
    const [turn] = containedScript(told(true), scripts)!;
    expect(turn.at(-1)).toEqual({ rest: { state: "finished", line: "Scripted milestone redrawn" } });
    // A person's Redirect, and Proof session's of any other slide, runs none of it.
    expect(containedScript(told(false), scripts)).toBeNull();
    expect(containedScript(String(sittingAnswerMessage(3, { ...redirected, kind: "proposal" }, null, true)), scripts)).toBeNull();

    const bin = path.join(dir, "redraw", "bin");
    mkdirSync(bin, { recursive: true });
    const calls = path.join(dir, "redraw", "calls.jsonl");
    const journeys = [
      { title: "A visitor reads what is left", roles: ["Visitor"], why: "Knows when it opens." },
      { ref: "JRN-9", title: "An organiser ticks off a check", roles: ["Organiser"], why: "Done shows at once.", changed: true },
    ];
    writeFileSync(
      path.join(bin, "afk-tool"),
      `#!/usr/bin/env node
const fs = require("fs");
const tool = process.argv[2];
const input = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ tool, input }) + "\\n");
const deck = { slides: [{ id: "s-1", kind: "note" }, { id: "s-2", kind: "roadmap", outcome: "redirected", title: "M1", line: "The launch.", points: ["First"], design: "design:d-1@1#desk.html", journeys: ${JSON.stringify(journeys)} }, { id: "s-3", kind: "proposal" }] };
console.log(JSON.stringify(tool === "read_deck" ? deck : tool === "add_slide" ? { id: "s-4" } : {}));
`,
    );
    chmodSync(path.join(bin, "afk-tool"), 0o755);
    execFileSync("/bin/sh", ["-c", (turn.find((s) => "shell" in s) as { shell: string }).shell], { cwd: dir, env: shellEnv(bin) });
    const made = readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { tool: string; input: Record<string, unknown> });
    expect(made.map((c) => c.tool)).toEqual(["read_deck", "add_slide", "order_deck"]);
    expect(made[1].input).toEqual({
      kind: "roadmap",
      title: "M1",
      line: "Redrawn on the redirect: The launch.",
      points: ["First"],
      design: "design:d-1@1#desk.html",
      journeys: [
        { title: "A visitor reads what is left, and shares it", roles: ["Visitor"], why: "Knows when it opens." },
        { ref: "JRN-9", title: "An organiser ticks off a check", roles: ["Organiser"], why: "Done shows at once." },
      ],
    });
    expect(made[2].input).toEqual({ slides: ["s-1", "s-2", "s-4", "s-3"] });

    // AFK-12915: a rethink's journey, named by ref, takes the next ending on each redraw, so the title always changes and never grows.
    const retitled = (title: string) => {
      writeFileSync(
        path.join(bin, "afk-tool"),
        `#!/usr/bin/env node
const fs = require("fs");
const tool = process.argv[2];
const input = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
if (tool === "add_slide") fs.writeFileSync(${JSON.stringify(calls)}, JSON.stringify(input));
const deck = { slides: [{ id: "s-2", kind: "roadmap", outcome: "redirected", title: "M1", line: "L", journeys: [{ ref: "JRN-30", title: ${JSON.stringify(title)}, roles: ["Visitor"], why: "W" }] }] };
console.log(JSON.stringify(tool === "read_deck" ? deck : tool === "add_slide" ? { id: "s-4" } : {}));
`,
      );
      execFileSync("/bin/sh", ["-c", (turn.find((s) => "shell" in s) as { shell: string }).shell], { cwd: dir, env: shellEnv(bin) });
      return (JSON.parse(readFileSync(calls, "utf8")) as { journeys: { title: string }[] }).journeys[0].title;
    };
    const base = "A visitor reads what is left";
    // Each ending goes to the next, and a title an older redraw grew is cut back to one ending.
    expect([base, `${base}, and shares it`, `${base}, on the status page`, `${base}, and shares it, and shares it`].map(retitled)).toEqual([
      `${base}, and shares it`,
      `${base}, on the status page`,
      base,
      `${base}, on the status page`,
    ]);
  });

  // AFK-12524: Proof session's Finish has the scripted product manager put the kick-off's milestone on Plan, as the close's rules say.
  describe("closes Proof session's kick-off by putting its milestone on Plan", () => {
    // `onPlan.proposals` are read_proposal's list, each answered in full with the slide it was shown on: this deck's proposal slide is s-3.
    const fake = (
      name: string,
      accepted: boolean,
      journeysAdded: { ref: string; title: string }[] | null = null,
      onPlan: { roadmap: unknown; todo: unknown; proposals?: { id: string; state: string; slideId: string }[] } | null = null,
    ) => {
      const proposals = onPlan?.proposals ?? [{ id: "p-1", state: accepted ? "accepted" : "rejected", slideId: "s-3" }];
      return standInTool(name, `const answers = {
  read_deck: { slides: [{ id: "s-1", kind: "note", title: "What this kick-off proposes" }, { id: "s-2", kind: "roadmap", title: "Milestone 1: the fixture opens to the public", design: "design:d-1@1#desk.html"${journeysAdded ? `, journeysAdded: ${JSON.stringify(journeysAdded)}` : ""} }, { id: "s-3", kind: "proposal", title: "A launch checklist" }] },
  add_todo: { ref: input.milestone ? "JRN-20" : "JRN-22" },
  create_epic: { ref: "JRN-21" },
  read_roadmap: ${JSON.stringify(onPlan?.roadmap ?? { rows: [] })},
  read_todo: ${JSON.stringify(onPlan?.todo ?? {})},
  read_proposal: input.proposal ? { id: input.proposal, title: "A launch checklist on the status page", epic: null, slideId: ${JSON.stringify(Object.fromEntries(proposals.map((p) => [p.id, p.slideId])))}[input.proposal] } : ${JSON.stringify(proposals.map(({ id, state }) => ({ id, state })))},
};
console.log(JSON.stringify(answers[tool] ?? {}));
`);
    };
    const end = String(prefaced(sittingPreface(true, [], [], false, true), sittingEndMessage(4, [], true)));

    // The order once the accepted proposal's epic is in the milestone: the epic's row placed, behind a lone todo.
    const epicPlaced = (also: unknown[]) => ({ roadmap: { rows: [{ kind: "todo", ref: "JRN-9", title: "A lone todo", state: "placed" }, { kind: "epic", epic: "JRN-21", title: "A launch checklist", state: "placed" }, ...also] }, todo: {} });
    const shellOf = (turn: Record<string, unknown>[]) => (turn.find((s) => "shell" in s) as { shell: string }).shell;
    const play = (turn: Record<string, unknown>[], bin: string) => execFileSync("/bin/sh", ["-c", shellOf(turn)], { cwd: dir, env: shellEnv(bin) });
    // The close's turn, read once for the describe from the scripts its beforeAll writes.
    let turn: Record<string, unknown>[];
    beforeAll(async () => {
      [turn] = containedScript(end, await scriptsAt("close"))!;
    });

    it("files the milestone, moves its drawing, puts the accepted proposal's epic into it, then places it ahead of the epic", async () => {
      expect(turn.at(-1)).toEqual({ rest: { state: "finished", line: "Scripted kick-off closed" } });
      const { bin, calls } = fake("close-accepted", true, null, epicPlaced([]));
      play(turn, bin);
      const made = calls();
      expect(made.map((c) => c.tool)).toEqual(["read_deck", "read_roadmap", "add_todo", "set_acceptance", "move_design", "place_epic", "read_proposal", "read_proposal", "create_epic", "add_todo", "propose", "place_epic", "read_roadmap", "place_epic"]);
      expect(made[2].input).toMatchObject({ title: "The fixture opens to the public", milestone: true });
      expect(made[3].input).toEqual({ on: "JRN-20", text: expect.stringMatching(/^1\. [^]*\nJourney: [^]*no journey was added at the kick-off/) });
      expect(made[4].input).toEqual({ design: "design:d-1@1#desk.html", todo_id: "JRN-20" });
      expect(made[5].input).toEqual({ epic: "JRN-20", roadmap_position: 1 });
      expect(made[7].input).toEqual({ proposal: "p-1" });
      expect(made[9].input).toMatchObject({ epic: "JRN-21" });
      expect(made[10].input).toEqual({ proposal: "p-1", epic: "JRN-21" });
      // The epic goes into the milestone before the milestone is placed, just ahead of it, with a why for a row a person moved.
      expect(made[11].input).toEqual({ epic: "JRN-21", into: "JRN-20" });
      expect(made[13].input).toEqual({ epic: "JRN-20", before: "JRN-21", why: expect.stringMatching(/just ahead of the epic it now holds/) });
    });

    // AFK-13293: `before` names only a placed row, and a milestone placed already keeps its place.
    it("leaves the milestone unplaced where its epic has no row, and where it is when it is placed already", async () => {
      const held = fake("close-held", true, null, { roadmap: { rows: [{ kind: "milestone", ref: "JRN-20", title: "JRN-20 The fixture opens to the public", state: "unplaced" }] }, todo: {} });
      play(turn, held.bin);
      expect(held.calls().slice(-2)).toEqual([
        { tool: "place_epic", input: { epic: "JRN-21", into: "JRN-20" } },
        { tool: "read_roadmap", input: {} },
      ]);
      const placed = fake("close-placed", true, null, epicPlaced([{ kind: "milestone", ref: "JRN-20", title: "JRN-20 Other", state: "placed" }]));
      play(turn, placed.bin);
      expect(placed.calls().slice(-2).map((c) => c.tool)).toEqual(["place_epic", "read_roadmap"]);
    });

    // AFK-13293: on a rethink, an earlier kick-off's accepted proposal is settled, and only the one this deck's slide showed is built.
    it("takes only the proposal accepted on this deck's proposal slide", async () => {
      const earlier = { id: "p-0", state: "accepted", slideId: "s-old" };
      const only = fake("close-earlier", false, null, { roadmap: { rows: [] }, todo: {}, proposals: [earlier] });
      play(turn, only.bin);
      expect(only.calls().slice(6)).toEqual([
        { tool: "read_proposal", input: {} },
        { tool: "read_proposal", input: { proposal: "p-0" } },
      ]);
      const both = fake("close-both", true, null, { ...epicPlaced([]), proposals: [earlier, { id: "p-1", state: "accepted", slideId: "s-3" }] });
      play(turn, both.bin);
      const made = both.calls();
      expect(made.filter((c) => c.tool === "read_proposal").map((c) => c.input)).toEqual([{}, { proposal: "p-0" }, { proposal: "p-1" }]);
      expect(made.find((c) => c.tool === "propose")!.input).toEqual({ proposal: "p-1", epic: "JRN-21" });
    });

    it("leaves the milestone unplaced where no proposal was accepted", async () => {
      const { bin, calls } = fake("close-rejected", false);
      execFileSync("/bin/sh", ["-c", (turn.find((s) => "shell" in s) as { shell: string }).shell], { cwd: dir, env: shellEnv(bin) });
      expect(calls().map((c) => c.tool)).toEqual(["read_deck", "read_roadmap", "add_todo", "set_acceptance", "move_design", "place_epic", "read_proposal"]);
    });

    // AFK-12525: the journeys Proof session's Accept added are named by ref on the milestone's Journey: line.
    it("names on the milestone's Journey: line the journeys a yes added from its slide", async () => {
      const { bin, calls } = fake("close-journeys", false, [{ ref: "JRN-30", title: "A visitor reads" }, { ref: "JRN-31", title: "An organiser ticks" }]);
      execFileSync("/bin/sh", ["-c", (turn.find((s) => "shell" in s) as { shell: string }).shell], { cwd: dir, env: shellEnv(bin) });
      expect(calls()[3].input).toEqual({ on: "JRN-20", text: "1. The fixture's status page lists what is left before it opens to the public.\nJourney: JRN-30, JRN-31" });
    });

    // AFK-12915: a rethink's close gives the milestone already on Plan its criteria again, keeping each journey its Journey: line named.
    it("reuses the milestone of that name on Plan after a rethink, keeping the journeys it named beside those the yes added", async () => {
      const { bin, calls } = fake("close-rethink", false, [{ ref: "JRN-30", title: "A visitor reads" }, { ref: "JRN-33", title: "An organiser shares" }], {
        roadmap: { rows: [{ kind: "epic", ref: "JRN-50", title: "The fixture opens to the public" }, { kind: "milestone", ref: "JRN-25", title: "JRN-25 the fixture opens to the public " }] },
        todo: { ref: "JRN-25", acceptance: "1. The status page lists it.\nJourney: JRN-30, JRN-31" },
      });
      execFileSync("/bin/sh", ["-c", (turn.find((s) => "shell" in s) as { shell: string }).shell], { cwd: dir, env: shellEnv(bin) });
      const made = calls();
      expect(made.map((c) => c.tool)).toEqual(["read_deck", "read_roadmap", "read_todo", "set_acceptance", "move_design", "place_epic", "read_proposal"]);
      expect(made.slice(2, 6).map((c) => c.input)).toEqual([
        { todo_id: "JRN-25" },
        { on: "JRN-25", text: "1. The fixture's status page lists what is left before it opens to the public.\nJourney: JRN-30, JRN-31, JRN-33" },
        { design: "design:d-1@1#desk.html", todo_id: "JRN-25" },
        { epic: "JRN-25", roadmap_position: 1 },
      ]);
    });

    it("runs for no person's end of the deck", async () => {
      const scripts = path.join(dir, "close", "scripts.json");
      expect(containedScript(String(sittingEndMessage(4, [])), scripts)).toBeNull();
    });
  });

  // AFK-8187: a scripted role with nothing to run ends, so a pass that never stamped would start again every sweep.
  it("runs every pass's wake as stamping its own meter and resting finished", async () => {
    const scripts = await scriptsAt("passes");
    const stamp = { architecture: "record_architecture_pass", ux: "record_ux_pass", security: "record_security_pass", operations: "record_operations_pass" } as const;
    const tasks = [
      ...PASS_KINDS.map((pass) => [pass, PASS_TASK[pass]] as const),
      ...SCHEDULED_PASS_KINDS.map((pass) => [pass, rolledUp(SCHEDULED_PASS_TASK[pass])] as const),
      ["architecture", FIRST_STANDARD_PASS_TASK.scheduled] as const,
      ["architecture", FIRST_STANDARD_PASS_TASK.attended] as const,
    ];
    for (const [pass, task] of tasks) {
      const [turn] = containedScript(`${task}\n\nYou are unattended.`, scripts)!;
      expect(turn, task).toContainEqual({ tool: stamp[pass] });
      expect(turn.at(-1)).toEqual({ rest: { state: "finished", line: "Scripted pass stamped" } });
    }
  });

  // AFK-7227: the narrowing journey's Security lead changes the product's own Security standard, accepted.
  it("gives the product its Security standard, accepted, once", async () => {
    await ensureJourneys(store, path.join(dir, "standard", "scripts.json"));
    const product = (await store.listProducts("active")).find((p) => p.name === "Journeys")!;
    const meta = (await store.signedDocFor(product.id, "security_lead"))!;
    expect(meta.acceptedAt).toBeTruthy();
    expect((await store.getDoc(meta.id))!.content).toBe(JOURNEYS_STANDARD);
    expect(await ensureJourneys(store, path.join(dir, "standard", "scripts.json"))).not.toContain("Security standard");
  });

  it("puts the journeys' client in the cell the others are in, on a board seeded before it did", async () => {
    const scripts = path.join(dir, "cell", "scripts.json");
    const other = await store.createClient(`Served ${Math.random()}`);
    await store.updateClient(other.id, { cellId: (await store.ensureLocalCell("Journeys' cell", 1)).id });
    await ensureJourneys(store, scripts);
    const journeys = async () => {
      const product = (await store.listProducts("active")).find((p) => p.name === "Journeys")!;
      return (await store.listClients()).find((c) => c.id === product.clientId)!;
    };
    expect((await journeys()).cellId).toBeTruthy();

    // A client an earlier boot made in no cell is put there at the next.
    await store.updateClient((await journeys()).id, { cellId: null });
    expect(await ensureJourneys(store, scripts)).toContain("its client put in the others' cell");
    expect((await journeys()).cellId).toBeTruthy();
    expect(await ensureJourneys(store, scripts)).not.toContain("cell");
  });
});
