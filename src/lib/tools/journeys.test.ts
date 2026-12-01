import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createEpic } from "@/lib/store/bound/epics";
import { getJourney, journeysOnProduct } from "@/lib/store/bound/journeys";
import { completeJourneys, recordJourneyRuns } from "@/lib/store/bound/journey-runs";
import { createLanding, updateLanding } from "@/lib/store/bound/landings";
import { answerDeferredQuestion, deferQuestion } from "@/lib/store/bound/deferred-questions";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { productTools } from "@/lib/harness-mcp";
import type { HarnessTool } from "../harness-tool";
import { stillTools } from "./stills";
import { acceptanceJourneyGap } from "@/lib/domain/criteria-journey";
import { productManagerExtra } from "@/lib/session-specs";
import { ACCEPTANCE_ROLE_CLAUSE, JOURNEY_FILER_RULE } from "@/lib/preambles";

/*
 * Journeys' tools (AFK-1850): the session that files work adds a journey and
 * rewords it, and finds one; nothing writes where it stands or an acceptance.
 */

type Run = { run: (args: never) => Promise<string> };
const JOURNEY_TOOLS = ["add_journey", "update_journey", "list_journeys"];

function tool(tools: HarnessTool[], name: string): Run | undefined {
  return tools.find((t) => t.name === name) as Run | undefined;
}

async function call(tools: HarnessTool[], name: string, args: Record<string, unknown>) {
  return JSON.parse(await tool(tools, name)!.run(args as never));
}

/** A person's yes on a live card this session asked, as `add_journey` takes it (AFK-7458). */
async function aYes(sessionId: string): Promise<string> {
  const event = await appendSessionEvent(sessionId, "question_answered", {
    question: "Add the journey An idea explored and filed as a todo?",
    labels: ["Add it"],
    by: { id: "p1", name: "Laurence" },
  });
  return `event:${event.seq}`;
}

async function anExploration() {
  const product = await createProduct(`Journeys ${Math.random().toString(36).slice(2)}`);
  const session = await createSession("product", product.id, "Exploring");
  const tools = await productTools(product.id, session.id);
  return { product, session, tools, yes: await aYes(session.id) };
}

describe("add_journey, update_journey and list_journeys", () => {
  /* AFK-7458: a journey goes there only on a person's yes, by place_item's check. */
  it("adds only on a person's answer to a question this session asked, and refuses every other", async () => {
    const { product, session, tools, yes } = await anExploration();
    const other = await anExploration();
    const journey = { title: "A guest pays at the table", roles: ["Guest"], why: "Paying is the end of every visit." };
    const nobody = await appendSessionEvent(session.id, "question_answered", { question: "Add it?", labels: ["Add it"] });
    const stored = () =>
      deferQuestion({ productId: product.id, todoId: null, sessionId: session.id, question: "Add it?", options: [{ label: "Add it" }, { label: "Don't" }] });
    const open = await stored();
    const answered = await stored();
    await answerDeferredQuestion(answered.id, ["Add it"], null, "person:p1", { id: "p1", name: "Laurence" });

    await expect(call(tools, "add_journey", journey)).rejects.toThrow(/no answer was passed: add_journey adds a journey only on a person.s answer/);
    await expect(call(tools, "add_journey", { ...journey, answer: other.yes })).rejects.toThrow(/no answer to a question this session asked: add_journey adds a journey only on a person's answer/);
    await expect(call(tools, "add_journey", { ...journey, answer: `event:${nobody.seq}` })).rejects.toThrow(/answered by no person/);
    await expect(call(tools, "add_journey", { ...journey, answer: open.id })).rejects.toThrow(/not answered yet/);
    expect(await journeysOnProduct(product.id)).toEqual([]);

    expect((await call(tools, "add_journey", { ...journey, answer: yes })).state).toBe("being_built");
    expect((await call(tools, "add_journey", { ...journey, title: "A guest books a table", answer: answered.id })).state).toBe("being_built");
    expect((await journeysOnProduct(product.id)).map((j) => j.title)).toEqual(["A guest pays at the table", "A guest books a table"]);
  });

  it("says what a journey is, that one todo's demo never is one, and that it waits on a person's yes", async () => {
    const { tools } = await anExploration();
    const description = tools.find((t) => t.name === "add_journey")!.description;
    expect(description).toContain("something a person does end to end");
    expect(description).toContain("which many todos change");
    expect(description).toContain("its first role a person's");
    expect(description).toContain("One todo's demo is never one, nor a scenario agents start, nor one that passes when a person does nothing");
    expect(description).toContain("so mint none for it, whoever asks");
    expect(description).toContain("pass that answer's answerId as `answer`");
  });

  it("adds a journey with a ref from the counter todos share, being built", async () => {
    const { product, tools, yes } = await anExploration();
    const before = await createTodo(product.id, "a todo first", BY_HUMAN);
    const added = await call(tools, "add_journey", { answer: yes,
      title: "An idea explored and filed as a todo",
      roles: [" Admin ", "admin", "Guest"],
      why: "Most work starts as a conversation.",
    });
    const after = await createTodo(product.id, "a todo after", BY_HUMAN);
    const n = (ref: string) => Number(ref.split("-")[1]);
    expect(n(added.ref)).toBe(n(before.ref) + 1);
    expect(n(after.ref)).toBe(n(added.ref) + 1);
    expect(added).toMatchObject({ roles: ["Admin", "Guest"], state: "being_built" });
    expect(added).not.toHaveProperty("acceptances");
    expect((await getJourney(added.ref))?.productId).toBe(product.id);
  });

  it("keeps a role holding a comma, a quote or braces whole", async () => {
    const { tools, yes } = await anExploration();
    const roles = ['Manager, nights', 'The "guest"', "{On-call}"];
    const added = await call(tools, "add_journey", { answer: yes, title: "Odd names", roles, why: "They survive." });
    expect((await getJourney(added.ref))?.roles).toEqual(roles);
    const updated = await call(tools, "update_journey", { journey: added.ref, roles: ["A, b", "c"] });
    expect(updated.roles).toEqual(["A, b", "c"]);
  });

  it("refuses a journey with no role, or a why that runs past one line's length", async () => {
    const { tools, yes } = await anExploration();
    await expect(call(tools, "add_journey", { answer: yes, title: "t", roles: ["  "], why: "w" })).rejects.toThrow(/at least one role/);
    await expect(call(tools, "add_journey", { answer: yes, title: "t", roles: ["Guest"], why: "x".repeat(301) })).rejects.toThrow(/one line/);
  });

  it("rewords a journey's title, roles and why, and leaves where it stands alone", async () => {
    const { tools, yes } = await anExploration();
    const added = await call(tools, "add_journey", { answer: yes, title: "Before", roles: ["Guest"], why: "A reason." });
    const updated = await call(tools, "update_journey", {
      journey: added.ref.toLowerCase(),
      roles: ["Manager", "Server"],
      state: "complete",
      acceptances: [{ version: "1" }],
    });
    expect(updated).toMatchObject({ ref: added.ref, title: "Before", roles: ["Manager", "Server"], why: "A reason.", state: "being_built" });
    expect((await getJourney(added.ref))?.state).toBe("being_built");
    await expect(call(tools, "update_journey", { journey: added.ref })).rejects.toThrow(/nothing to update/);
    await expect(call(tools, "update_journey", { journey: "ZZ-999999", title: "x" })).rejects.toThrow(/no journey/);
  });

  it("lists a product's journeys, oldest first", async () => {
    const { tools, yes } = await anExploration();
    const a = await call(tools, "add_journey", { answer: yes, title: "First", roles: ["Guest"], why: "One." });
    const b = await call(tools, "add_journey", { answer: yes, title: "Second", roles: ["Manager"], why: "Two." });
    const listed = await call(tools, "list_journeys", {});
    expect(listed.journeys.map((j: { ref: string }) => j.ref)).toEqual([a.ref, b.ref]);
  });

  /* AFK-3684: a plan reads which screens a complete journey walks from its test's steps on main. */
  it("gives a complete journey the steps its test named at its newest landed run on main, and one being built none", async () => {
    const { product, tools, yes } = await anExploration();
    const done = await call(tools, "add_journey", { answer: yes, title: "A guest orders", roles: ["Guest"], why: "One." });
    const building = await call(tools, "add_journey", { answer: yes, title: "A guest pays", roles: ["Guest"], why: "Two." });
    await completeJourneys(product.id, [done.ref]);
    const steps = async () => Object.fromEntries((await call(tools, "list_journeys", {})).journeys.map((j: { ref: string; steps?: unknown }) => [j.ref, j.steps]));
    expect(await steps()).toEqual({ [done.ref]: null, [building.ref]: undefined });

    const run = async (sha: string, titles: string[], landed: boolean) => {
      const landing = await createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: "s", branch: sha, headSha: sha.repeat(40) });
      await recordJourneyRuns(product.id, landing.id, sha.repeat(40), [{ ref: done.ref, check: "e2e", result: "passed", steps: titles }]);
      if (landed) await updateLanding(landing.id, { state: "landed", landedSha: sha.repeat(40) });
    };
    await run("a", ["The menu is on Tables", "The order is on Backlog"], true);
    await run("b", ["A branch's step"], false);
    expect(await steps()).toEqual({ [done.ref]: ["The menu is on Tables", "The order is on Backlog"], [building.ref]: undefined });
  });

  it("serves them where epics are made: an exploration and the product manager, never a Do or another role", async () => {
    const product = await createProduct(`Journeys ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    await setProductRole(product.id, "tech_lead", true);
    const pm = await createSession("product", product.id, "PM wake", "product_manager");
    const tech = await createSession("product", product.id, "Tech wake", "tech_lead");
    const todo = await createTodo(product.id, "the work", BY_HUMAN);
    const names = (tools: HarnessTool[]) => tools.map((t) => t.name).filter((n) => JOURNEY_TOOLS.includes(n));
    const explore = await createSession("product", product.id, "Exploring");
    expect(names(await productTools(product.id, explore.id))).toEqual(JOURNEY_TOOLS);
    expect(names(await productTools(product.id, pm.id))).toEqual(JOURNEY_TOOLS);
    expect(names(await productTools(product.id, tech.id))).toEqual([]);
    expect(names(await productTools(product.id, "some-session-id", todo.id))).toEqual([]);
  });

  it("read_todo answers a journey's ref with its record", async () => {
    const { tools, yes } = await anExploration();
    const added = await call(tools, "add_journey", { answer: yes, title: "Read me", roles: ["Guest"], why: "So it reads." });
    const read = await call(tools, "read_todo", { todo_id: added.ref });
    expect(read).toMatchObject({ ref: added.ref, names: "journey", title: "Read me", roles: ["Guest"], why: "So it reads.", state: "being_built" });
  });
});

/* AFK-7458: every text a filer or a Do reads on a Journey: line says it is
   the todo's demo in prose or an existing journey's ref, and a demo owes no
   recording and no journey. */
describe("what a Journey: line is, wherever it is told", () => {
  it("set_acceptance and the refusal of criteria with no journey line say demo in prose or an existing journey's ref", async () => {
    const product = await createProduct(`Journeys ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "PM wake", "product_manager");
    const description = (await productTools(product.id, pm.id)).find((t) => t.name === "set_acceptance")!.description;
    const gap = acceptanceJourneyGap("1. It pays")!;
    for (const text of [description, gap]) {
      expect(text).toContain("the todo's demo in prose");
      expect(text).toMatch(/the refs? of (an )?existing journeys? the todo changes/);
      expect(text).not.toContain("until one exists");
      expect(text).not.toContain("on the deployed tier");
    }
    expect(description).toContain("mint no journey for a todo's demo");
  });

  it("the product manager's briefing carries the criteria rule and the filer rule", async () => {
    const product = await createProduct(`Journeys ${Math.random().toString(36).slice(2)}`);
    const extra = await productManagerExtra(product.id);
    expect(extra).toContain(ACCEPTANCE_ROLE_CLAUSE);
    expect(extra).toContain(JOURNEY_FILER_RULE);
  });

  it("record_journeys records only a journey named by ref, and a prose line is driven and named, minting nothing", () => {
    const description = stillTools({ productId: "p", todoId: "t", sessionId: "s" } as never).find((t) => t.name === "record_journeys")!.description;
    expect(description).toContain("Record the journeys your todo's criteria name by ref on `Journey:` lines");
    expect(description).toContain("A `Journey:` line in prose is the todo's demo, never a journey: drive it on the copy of your branch and name it in your proof, with nothing to record for it, and ask nobody to mint a journey for it.");
    // A still's fix todo whose test main already carries is met at main's head, landing nothing (AFK-5043).
    expect(description).toContain("Where main already carries the test that takes the still, as on a still's fix todo, push a branch at main's head: the still is taken there, and once a person accepts it there is nothing to land, so close.");
  });
});

describe("set_acceptance's Journey: line", () => {
  async function aManager() {
    const product = await createProduct(`Journeys ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "product_manager", true);
    const pm = await createSession("product", product.id, "PM wake", "product_manager");
    const tools = await productTools(product.id, pm.id);
    const todo = await createTodo(product.id, "the work", BY_HUMAN);
    return { product, tools, todo, yes: await aYes(pm.id) };
  }

  it("takes a journey of this product by ref, and prose as before", async () => {
    const { tools, todo, yes } = await aManager();
    const journey = await call(tools, "add_journey", { answer: yes, title: "Pay", roles: ["Guest"], why: "Money." });
    const text = `1. It pays\nJourney: ${journey.ref}`;
    expect((await call(tools, "set_acceptance", { on: todo.ref, text })).acceptance).toBe(text);
    const prose = "1. It pays\nJourney: a guest pays at their table and the till shows it";
    expect((await call(tools, "set_acceptance", { on: todo.ref, text: prose })).acceptance).toBe(prose);
  });

  it("refuses a ref naming nothing, or another product's journey, naming it", async () => {
    const { tools, todo, yes } = await aManager();
    const other = await aManager();
    const theirs = await call(other.tools, "add_journey", { answer: other.yes, title: "Theirs", roles: ["Guest"], why: "Elsewhere." });
    const ours = await call(tools, "add_journey", { answer: yes, title: "Ours", roles: ["Guest"], why: "Here." });
    await expect(call(tools, "set_acceptance", { on: todo.ref, text: `1. x\nJourney: ${ours.ref}, ${theirs.ref}` })).rejects.toThrow(
      new RegExp(`lists ${theirs.ref}, which is not a journey of this product`),
    );
    const nothing = `${todo.ref.split("-")[0]}-${Number(todo.ref.split("-")[1]) + 100000}`;
    await expect(call(tools, "set_acceptance", { on: todo.ref, text: `1. x\nJourney: ${nothing}` })).rejects.toThrow(
      new RegExp(`lists ${nothing}, which is not a journey`),
    );
    // An epic or an exploration it mentions is prose, as before.
    const epic = await createEpic({ productId: todo.productId, title: "An epic" });
    const prose = `1. x\nJourney: a person opens ${epic.ref}'s members`;
    expect((await call(tools, "set_acceptance", { on: todo.ref, text: prose })).acceptance).toBe(prose);
    // A todo it mentions is prose, judged as before: itself passes.
    expect((await call(tools, "set_acceptance", { on: todo.ref, text: `1. x\nJourney: ${todo.ref} prints` })).acceptance).toBe(`1. x\nJourney: ${todo.ref} prints`);
  });
});

/*
 * An acceptance is a person's press on the board alone (AFK-1862): no tool,
 * and nothing else in afk's source, writes, clears or carries one. So the
 * only source file that names `journey_acceptances` in a write is the
 * answers' store, whose write only the person's Accept calls, through its
 * person-only route; and no tool's input names an acceptance.
 */
describe("no tool writes a journey's acceptance", () => {
  function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return sources(full);
      return /\.(ts|tsx|mts|sql)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
    });
  }

  it("leaves journey_acceptances written only by a person's Accept", () => {
    const root = path.resolve(__dirname, "../..");
    const rel = (file: string) => path.relative(root, file);
    // Each of the tree's ~1,900 files is read once, with no stat: a check pod's
    // stalled file reads took four reads of the tree past the suite's 15 s
    // (AFK-5362).
    const all = sources(root).map((file) => ({ file, text: readFileSync(file, "utf8") }));
    const writers = all.filter(({ file, text }) => {
      if (file.includes(`${path.sep}pg-migrations${path.sep}`)) return false;
      return /\b(?:insert\s+into|update|delete\s+from)\s+journey_acceptances\b/i.test(text);
    });
    expect(writers.map(({ file }) => rel(file))).toEqual([path.join("lib", "store", "journey-answers.ts")]);
    // Its write is called only by the person's Accept, and that only by its person-only route.
    const calling = (name: string) =>
      all
        .filter(({ text }) => new RegExp(`\\b${name}\\(`).test(text))
        .map(({ file }) => rel(file))
        .sort();
    expect(calling("acceptJourneyRecording")).toEqual([path.join("lib", "journey-answer.ts"), path.join("lib", "store", "journey-answers.ts")]);
    expect(calling("acceptAsPerson")).toEqual([path.join("app", "api", "products", "[id]", "journeys", "[ref]", "accept", "route.ts"), path.join("lib", "journey-answer.ts")]);
  });

  it("gives no tool on any seat an input that names an acceptance", async () => {
    const product = await createProduct(`Journeys ${Math.random().toString(36).slice(2)}`);
    for (const job of ["product_manager", "tech_lead", "ux_manager", "ops_manager", "security_lead", "delivery_lead"] as const) {
      await setProductRole(product.id, job, true);
    }
    const todo = await createTodo(product.id, "the work", BY_HUMAN);
    const seats = [
      await productTools(product.id, "some-session-id"),
      await productTools(product.id, "some-session-id", todo.id),
      ...(await Promise.all(
        (["product_manager", "tech_lead", "ux_manager", "ops_manager", "security_lead", "delivery_lead"] as const).map(async (job) =>
          productTools(product.id, (await createSession("product", product.id, `${job} wake`, job)).id),
        ),
      )),
    ];
    for (const tools of seats) {
      for (const t of tools) {
        const keys = Object.keys(t.schema);
        expect(keys.filter((k) => /acceptance/i.test(k)), t.name).toEqual([]);
        if (JOURNEY_TOOLS.includes(t.name)) expect(keys.filter((k) => /state/i.test(k)), t.name).toEqual([]);
      }
    }
  });
});

/*
 * AFK-3634: where the product manager is off, an exploration files the work,
 * so it writes the criteria, with the product manager's checks; where the
 * role is on they stay its alone, and no Do, pass or other role holds the tool.
 */
describe("set_acceptance from an exploration", () => {
  it("is served to an exploration while the product manager is off, and writes a Journey: line naming its journey", async () => {
    const { product, tools, yes } = await anExploration();
    const journey = await call(tools, "add_journey", { answer: yes, title: "Pay", roles: ["Guest"], why: "Money." });
    const todo = await call(tools, "add_todo", { title: "the work", body: "Offer oat barista too." });
    const text = `1. It pays\nJourney: ${journey.ref}`;
    expect((await call(tools, "set_acceptance", { on: todo.ref, text })).acceptance).toBe(text);
    const epic = await createEpic({ productId: product.id, title: "A group" });
    expect((await call(tools, "set_acceptance", { on: epic.ref, text })).acceptance).toBe(text);
  });

  it("refuses as the product manager's does: no journey line, or a ref that is not this product's journey", async () => {
    const { tools, yes } = await anExploration();
    const other = await anExploration();
    const theirs = await call(other.tools, "add_journey", { answer: other.yes, title: "Theirs", roles: ["Guest"], why: "Elsewhere." });
    const todo = await call(tools, "add_todo", { title: "the work" });
    await expect(call(tools, "set_acceptance", { on: todo.ref, text: "1. It pays" })).rejects.toThrow(/Journey:/);
    await expect(call(tools, "set_acceptance", { on: todo.ref, text: `1. x\nJourney: ${theirs.ref}` })).rejects.toThrow(
      new RegExp(`lists ${theirs.ref}, which is not a journey of this product`),
    );
  });

  it("is not served to an exploration where the product manager is on, nor to a Do, a pass or another role", async () => {
    const product = await createProduct(`Journeys ${Math.random().toString(36).slice(2)}`);
    const explore = await createSession("product", product.id, "Exploring");
    const pass = await createSession("product", product.id, "UX pass", "ux");
    const role = await createSession("product", product.id, "Ops wake", "ops_manager");
    const todo = await createTodo(product.id, "the work", BY_HUMAN);
    await setProductRole(product.id, "ops_manager", true);
    const has = async (sessionId: string, todoId?: string) =>
      (await productTools(product.id, sessionId, todoId)).some((t) => t.name === "set_acceptance");
    expect(await has(explore.id)).toBe(true);
    expect(await has(explore.id, todo.id)).toBe(false);
    expect(await has(pass.id)).toBe(false);
    expect(await has(role.id)).toBe(false);
    await setProductRole(product.id, "product_manager", true);
    expect(await has(explore.id)).toBe(false);
  });
});
