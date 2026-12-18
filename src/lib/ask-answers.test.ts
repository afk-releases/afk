import { describe, expect, it, vi } from "vitest";
import { createProduct, getTodo, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { decisionsOn } from "@/lib/store/bound/audit";
import { createTodo, fileHold } from "@/lib/store/bound/todo-writes";
import { needsOf } from "@/lib/store/bound/needs";
import { BY_HUMAN, type AskField, type AskWorking } from "@/lib/domain/todos";
import { AskTickRefused, answersOf, firstUnanswered, readAnswer, standingTicks } from "./domain/ask-ticks";
import { KEY_ANSWER_REFUSAL, tickWithAnswers } from "./ask-answers";
import { closeDone } from "./ask-close";
import { handBack, type HandBackWorld } from "./ask-hand-back";
import { decline, sendBack } from "./ask-send-back";
import { doneWhen, holdClosedWhen, readAskSteps } from "./holds";
import { startable } from "./needs";
import { makeRules } from "./redaction";
import { opsManagerTools } from "./tools/ops-manager";
import { askFieldsWords, toolHeaderParts } from "./transcript";
import { POST as tickRoute } from "@/app/api/todos/[id]/tick/route";
import { PATCH as todoRoute } from "@/app/api/todos/[id]/route";
import { PERSON_HEADER } from "@/lib/sign-in";
import { signInPerson } from "@/lib/store/bound/people";

// file_ask's judge (AFK-14303), played: every ask these tests file is a dashboard act or a check, which it passes.
vi.mock("./requests/ask-judge", async (orig) => ({ ...(await orig<typeof import("./requests/ask-judge")>()), askJudgeFor: () => async () => "A dashboard act.\nVERDICT: ALLOW" }));

/**
 * AFK-10867, part 4 of AFK-10789's plan: an ask's steps take answers. A
 * step carries fields, a choice or one line of text; a person's tick saves
 * the step's answers, checked against their fields; Done saves what the
 * pane still holds, refuses while a field is unanswered, naming the step,
 * and closes the ask with each answer on its closing line and one Audit
 * decision. Sessions read the answers with read_todo, after a hand-back or
 * a decline too, and a rewrite keeps a kept step's answers.
 */

const WORKING: AskWorking = { wall: "physical", platform: "The client's Mac", why: "a hand at the Mac", tried: "no route reaches a hand" };
const YOU = { id: "person-you", name: "Ada Fixture" };
const BEA = { id: "person-bea", name: "Bea Acme" };
const RULES = makeRules([]);

const VERSION: AskField = { kind: "text", name: "VERSION_SHOWN", label: "The line it prints", pattern: "^afk [0-9a-f]{7}$", example: "afk 0000000" };
const RESTARTS: AskField = { kind: "choice", name: "RESTARTS", label: "Restarts since 10:16", options: ["None", "Once", "2 to 5", "6 to 20", "More than 20"] };
const STEPS = [
  { text: "On the client's Mac, save the script to Downloads." },
  { text: "Run it in a terminal." },
  { text: "In the same terminal, run this, and paste the line it prints:\n\n```\ncat deploy/local/.state/version\n```", fields: [VERSION] },
  { text: "On the board's Overview, read how often afk's server has restarted since 10:16.", fields: [RESTARTS] },
];

async function board() {
  const product = await createProduct(`Answers ${Math.random().toString(36).slice(2)}`);
  await setProductRole(product.id, "ops_manager", true);
  const work = await createTodo(product.id, "Read the sample", BY_HUMAN);
  const filer = await createSession("product", product.id, "Ops manager", "ops_manager");
  const tools = opsManagerTools(product.id, filer.id);
  const run = (name: string, args: object) => (tools.find((t) => t.name === name)!.run as (a: object) => Promise<string>)(args);
  const filed = JSON.parse(await run("file_ask", { title: "Read how the sample has run", ...WORKING, steps: STEPS, for: [work.ref] })) as { ref: string };
  const ask = (await getTodo(filed.ref))!;
  const rewrite = (steps: object[]) => run("show_ask_working", { ask: ask.ref, ...WORKING, steps });
  return { product, work, ask, rewrite };
}

/** Ada, signed in, whose presses the routes read as hers. */
const ada = () => signInPerson({ issuer: "https://idp.example", subject: "ada-answers", name: "Ada Fixture" });
const asAda = async () => ({ [PERSON_HEADER]: `person:${(await ada()).id}` });

const pressTick = async (id: string, body: unknown) =>
  tickRoute(
    new Request(`http://x/api/todos/${id}/tick`, { method: "POST", headers: { "content-type": "application/json", ...(await asAda()) }, body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );

const pressDone = async (id: string, answers?: object) =>
  todoRoute(
    new Request(`http://x/api/todos/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", ...(await asAda()) },
      body: JSON.stringify({ state: "closed", outcome: "done", ...(answers ? { answers } : {}) }),
    }),
    { params: Promise.resolve({ id }) },
  );

describe("file_ask and show_ask_working take fields (criteria 1 and 2)", () => {
  it("take a choice of 2 to 5 options and a line of text with a pattern, on any step, and keep them on the step", async () => {
    const { ask } = await board();
    expect(ask.askSteps!.map((s) => s.fields ?? [])).toEqual([[], [], [VERSION], [RESTARTS]]);
    expect(ask.holdCheck).toBeNull();
  });

  it("refuse a choice of one option or six, a text with options, a bad pattern, an example its pattern refuses, and a name used twice", () => {
    const step = (fields: object[]) => readAskSteps([{ text: "Read it.", fields: fields as never }], null);
    const err = (r: ReturnType<typeof readAskSteps>) => ("error" in r ? r.error : "");
    expect(err(step([{ kind: "choice", name: "A", label: "A", options: ["one"] }]))).toMatch(/a choice is 2 to 5/);
    expect(err(step([{ kind: "choice", name: "A", label: "A", options: ["1", "2", "3", "4", "5", "6"] }]))).toMatch(/a choice is 2 to 5/);
    expect(err(step([{ kind: "text", name: "A", label: "A", options: ["1", "2"] }]))).toMatch(/takes no options/);
    expect(err(step([{ kind: "text", name: "A", label: "A", pattern: "(" }]))).toMatch(/not a regular expression/);
    expect(err(step([{ kind: "text", name: "A", label: "A", pattern: "^C", example: "x" }]))).toMatch(/doesn't match its own pattern/);
    expect(err(step([{ kind: "text", name: "A", label: "A" }, { kind: "text", name: "A", label: "B" }]))).toMatch(/name of another field/);
    expect(err(step([{ kind: "text", name: "lower case", label: "A" }]))).toMatch(/is not a name/);
    expect("steps" in step([{ kind: "text", name: "A", label: "A" }])).toBe(true);
  });

  it("refuse fields beside a check or a key step, saying to file the key or the check as an Ask of its own", () => {
    const fields = [{ kind: "text", name: "A", label: "A" }];
    const check = { kind: "credential" as const, scope: "product" as const, name: "STRIPE_KEY" };
    const beside = readAskSteps([{ text: "Read it.", fields }], { kind: "assembly", check: "it is done" });
    expect("error" in beside && beside.error).toMatch(/File the key or the check as an Ask of its own/);
    const withKey = readAskSteps([{ text: "Read it.", fields }, { text: "Paste the key.", paste: { name: "STRIPE_KEY", scope: "product", jobs: ["do"] } }], check);
    expect("error" in withKey && withKey.error).toMatch(/File the key or the check as an Ask of its own/);
  });

  it("refuse a plain slot on a new filing, pointing at a text field", () => {
    const read = readAskSteps([{ text: "Paste the region.", paste: { name: "REGION", plain: true } }], null);
    expect("error" in read && read.error).toMatch(/plain slot is a text field now: give the step fields/);
  });

  it("say the ask closes on Done", async () => {
    const { ask } = await board();
    expect(doneWhen(ask)).toBe("you press Done with every step answered. Nothing can check this for you.");
    expect(holdClosedWhen(ask)!.words).toBe("once you press Done");
  });
});

describe("a tick saves the step's answers (criterion 4)", () => {
  it("keeps the answers on the tick, and an untick takes them off", async () => {
    const { ask } = await board();
    const ticked = await tickWithAnswers(ask.id, { step: 3, done: true, answers: { VERSION_SHOWN: " afk c936a87 " } }, YOU, { rules: RULES });
    expect(answersOf(ticked)).toEqual([{ step: 3, name: "VERSION_SHOWN", label: "The line it prints", kind: "text", value: "afk c936a87", by: YOU, at: expect.any(String) }]);
    const unticked = await tickWithAnswers(ask.id, { step: 3, done: false }, YOU, { rules: RULES });
    expect(answersOf(unticked)).toEqual([]);
  });

  it("refuses an answer its pattern refuses, keeping the step open with the reason for that field", async () => {
    const { ask } = await board();
    const res = await pressTick(ask.id, { step: 3, done: true, answers: { VERSION_SHOWN: "c936a87" } });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "That doesn't look like The line it prints: it should look like afk 0000000.", field: "VERSION_SHOWN" });
    expect(standingTicks((await getTodo(ask.id))!)).toEqual([]);
    expect((await pressTick(ask.id, { step: 3, done: true, answers: { VERSION_SHOWN: "afk c936a87" } })).status).toBe(200);
  });

  it("refuses a text answer that looks like a key whole, writing nothing", async () => {
    const { ask } = await board();
    await expect(tickWithAnswers(ask.id, { step: 3, done: true, answers: { VERSION_SHOWN: `sk-ant-api03-${"a".repeat(40)}` } }, YOU, { rules: RULES })).rejects.toThrow(KEY_ANSWER_REFUSAL);
    expect((await getTodo(ask.id))!.askTicks).toBeNull();
  });

  it("refuses a missing answer and a choice that isn't an option", async () => {
    const { ask } = await board();
    await expect(tickWithAnswers(ask.id, { step: 4, done: true, answers: {} }, YOU, { rules: RULES })).rejects.toThrow("Pick Restarts since 10:16.");
    await expect(tickWithAnswers(ask.id, { step: 4, done: true, answers: { RESTARTS: "Twice" } }, YOU, { rules: RULES })).rejects.toThrow(AskTickRefused);
    expect(readAnswer(VERSION, "afk c936a87\nmore")).toEqual({ error: "The line it prints is one line." });
    expect(readAnswer(VERSION, "x".repeat(201))).toEqual({ error: "The line it prints is at most 200 characters: this is 201." });
  });
});

describe("Done (criteria 6 and 8)", () => {
  it("refuses while a field is unanswered, naming the step, and the ask stays open", async () => {
    const { ask } = await board();
    await tickWithAnswers(ask.id, { step: 3, done: true, answers: { VERSION_SHOWN: "afk c936a87" } }, YOU, { rules: RULES });
    const res = await pressDone(ask.id);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { ask: { message: string } }).ask.message).toBe("Step 4 has no answer for Restarts since 10:16 yet.");
    expect((await getTodo(ask.id))!.state).toBe("open");
  });

  it("saves the answers the pane holds unticked as the presser's ticks, sends them, closes the ask and writes one Answers decision", async () => {
    const { ask, work } = await board();
    await tickWithAnswers(ask.id, { step: 3, done: true, answers: { VERSION_SHOWN: "afk c936a87" } }, BEA, { rules: RULES });
    const res = await pressDone(ask.id, { 4: { RESTARTS: "More than 20" } });
    expect(res.status).toBe(200);
    const closed = (await getTodo(ask.id))!;
    expect(closed).toMatchObject({ state: "closed", outcome: "done" });
    expect(closed.body).toMatch(/Closed on Done, \d{4}-\d\d-\d\d \d\d:\d\d UTC: VERSION_SHOWN is `afk c936a87`; RESTARTS is `More than 20`\.$/);
    expect(answersOf(closed).map((a) => [a.step, a.value, a.by?.id])).toEqual([
      [3, "afk c936a87", BEA.id],
      [4, "More than 20", (await ada()).id],
    ]);
    const decisions = (await decisionsOn([ask.ref])).filter((d) => d.kind === "answer");
    expect(decisions.map((d) => d.what)).toEqual([`Answered ${ask.ref}: VERSION_SHOWN is \`afk c936a87\`; RESTARTS is \`More than 20\``]);
    expect(startable((await getTodo(work.id))!, (await needsOf(work.id)).needs)).toBe(true);
  });

  it("refuses an answer the pane sends that its field refuses, naming the step, and saves none of them", async () => {
    const { ask } = await board();
    const done = await closeDone(ask.ref, { by: "user", person: YOU, answers: { 3: { VERSION_SHOWN: "afk c936a87" }, 4: { RESTARTS: "Twice" } } });
    expect(done).toMatchObject({ closed: false, outcome: "not_yet", message: "Step 4: Restarts since 10:16 is one of None, Once, 2 to 5, 6 to 20, More than 20." });
    expect((await getTodo(ask.id))!.askTicks).toBeNull();
  });

  it("on a sent-back ask saves nothing new, and refuses naming the step a field is unanswered on", async () => {
    const { ask } = await board();
    await tickWithAnswers(ask.id, { step: 3, done: true, answers: { VERSION_SHOWN: "afk c936a87" } }, YOU, { rules: RULES });
    await sendBack(ask.ref, "step 4: no Overview", { world: { tell: async () => "message" } });
    const done = await closeDone(ask.ref, { by: "user", person: YOU, answers: { 4: { RESTARTS: "Once" } } });
    expect(done).toMatchObject({ closed: false, message: "Step 4 has no answer for Restarts since 10:16 yet." });
    const open = (await getTodo(ask.id))!;
    expect(open.state).toBe("open");
    expect(answersOf(open).map((a) => a.name)).toEqual(["VERSION_SHOWN"]);
  });
});

describe("Done's close races (Verification standard 2.6)", () => {
  async function decidedThen(move: (ask: { id: string; ref: string }, rewrite: (steps: object[]) => Promise<string>) => Promise<unknown>) {
    const { ask, rewrite } = await board();
    await tickWithAnswers(ask.id, { step: 3, done: true, answers: { VERSION_SHOWN: "afk c936a87" } }, YOU, { rules: RULES });
    await tickWithAnswers(ask.id, { step: 4, done: true, answers: { RESTARTS: "Once" } }, YOU, { rules: RULES });
    let lifted = 0;
    const done = await closeDone(ask.ref, { by: "user", person: YOU, world: { lifted: () => void (lifted += 1), decided: async () => void (await move(ask, rewrite)) } });
    return { ask, done, lifted };
  }

  it("leaves the ask open where the steps are rewritten between the decision and the close", async () => {
    const { ask, done, lifted } = await decidedThen((_, rewrite) => rewrite([STEPS[0], STEPS[1], STEPS[2], { ...STEPS[3], fields: [{ ...RESTARTS, options: ["None", "Some"] }] }]));
    expect(done).toMatchObject({ closed: false, message: `${ask.ref} changed while it was closing: look at its steps again.` });
    expect(lifted).toBe(0);
    expect((await getTodo(ask.id))!.state).toBe("open");
    expect((await decisionsOn([ask.ref])).filter((d) => d.kind === "answer")).toEqual([]);
  });

  it("leaves the ask open where a step is unticked between the decision and the close", async () => {
    const { ask, done } = await decidedThen((a) => tickWithAnswers(a.id, { step: 4, done: false }, BEA, { rules: RULES }));
    expect(done).toMatchObject({ closed: false });
    expect((await getTodo(ask.id))!.state).toBe("open");
  });

  it("closes where nothing moves between them", async () => {
    const { ask, done, lifted } = await decidedThen(async () => {});
    expect(done.closed).toBe(true);
    expect(lifted).toBe(1);
    expect((await getTodo(ask.id))!.state).toBe("closed");
  });
});

describe("sessions read the answers (criterion 7)", () => {
  async function answered() {
    const b = await board();
    await tickWithAnswers(b.ask.id, { step: 3, done: true, answers: { VERSION_SHOWN: "afk c936a87" } }, YOU, { rules: RULES });
    await tickWithAnswers(b.ask.id, { step: 4, done: true, answers: { RESTARTS: "Once" } }, YOU, { rules: RULES });
    return b;
  }

  it("keeps them after a hand-back, whose line adds Answers given", async () => {
    const { ask } = await answered();
    const world: HandBackWorld = { keep: async () => async () => null };
    const { todo } = await handBack(ask.ref, "user", "a session can read the version itself", { world, person: YOU });
    expect(todo.body).toContain("Answers given: VERSION_SHOWN is `afk c936a87`; RESTARTS is `Once`.");
    expect(answersOf(todo).map((a) => a.value)).toEqual(["afk c936a87", "Once"]);
  });

  it("keeps them after a decline", async () => {
    const { ask } = await answered();
    const { todo } = await decline(ask.ref, "not now", { world: { tell: async () => "message" }, person: YOU });
    expect(todo.state).toBe("closed");
    expect(answersOf(todo).map((a) => a.value)).toEqual(["afk c936a87", "Once"]);
  });
});

describe("a rewrite (criterion 9)", () => {
  it("counts a changed field as a changed step, and a kept step keeps its answers", async () => {
    const { ask, rewrite } = await board();
    await tickWithAnswers(ask.id, { step: 3, done: true, answers: { VERSION_SHOWN: "afk c936a87" } }, YOU, { rules: RULES });
    await tickWithAnswers(ask.id, { step: 4, done: true, answers: { RESTARTS: "Once" } }, YOU, { rules: RULES });
    // Step 4's words stay and its choices change: step 3 keeps its answer, and step 4's clears.
    await rewrite([STEPS[0], STEPS[1], STEPS[2], { ...STEPS[3], fields: [{ ...RESTARTS, options: ["None", "Some"] }] }]);
    const after = (await getTodo(ask.id))!;
    expect(answersOf(after).map((a) => [a.step, a.value])).toEqual([[3, "afk c936a87"]]);
    expect(firstUnanswered(after)).toEqual({ step: 4, name: "RESTARTS", label: "Restarts since 10:16" });
    expect(after.askTicksRewrite).toMatchObject({ from: 4, kept: [3] });
  });
});

describe("the ops manager's transcript line for file_ask (criterion 12)", () => {
  it("lists each step's fields by name and kind", () => {
    const input = { title: "Read how the sample has run", steps: STEPS };
    expect(askFieldsWords(input.steps)).toEqual(["step 3: VERSION_SHOWN (text)", "step 4: RESTARTS (choice)"]);
    expect(toolHeaderParts("mcp__harness__file_ask", input).secondary).toBe(
      "Read how the sample has run · step 3: VERSION_SHOWN (text) · step 4: RESTARTS (choice)",
    );
  });
});
