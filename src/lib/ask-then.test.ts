import { describe, expect, it, vi } from "vitest";
import { createProduct, getTodo, setProductRole } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { decisionsOn } from "@/lib/store/bound/audit";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, type AskWorking } from "@/lib/domain/todos";
import { answersOf, readStepAnswers, sayAnswers, standingTicks, thenKey } from "./domain/ask-ticks";
import { KEY_ANSWER_REFUSAL, tickWithAnswers } from "./ask-answers";
import { closeDone } from "./ask-close";
import { readAskSteps } from "./holds";
import { makeRules } from "./redaction";
import { opsManagerTools } from "./tools/ops-manager";
import { productTools } from "./harness-mcp";
import type { HarnessTool, TextTool } from "./harness-tool";
import { POST as tickRoute } from "@/app/api/todos/[id]/tick/route";
import { PATCH as todoRoute } from "@/app/api/todos/[id]/route";
import { PERSON_HEADER } from "@/lib/sign-in";
import { signInPerson } from "@/lib/store/bound/people";

// file_ask's judge (AFK-14303), played: every ask these tests file is a dashboard act or a check, which it passes.
vi.mock("./requests/ask-judge", async (orig) => ({ ...(await orig<typeof import("./requests/ask-judge")>()), askJudgeFor: () => async () => "A dashboard act.\nVERDICT: ALLOW" }));

/**
 * AFK-11610: an option of a choice on an Ask's step can ask for a few words
 * after it (`then`). file_ask and show_ask_working take it on an option and
 * refuse it anywhere else; picking the option needs its words, which a tick
 * and Done refuse while empty or off their pattern, under their own key;
 * read_todo gives the option and the words apart, and the closing line,
 * the hand-back line and Audit read NAME is `Option: words`.
 */

const WORKING: AskWorking = { wall: "physical", platform: "The App's page", why: "a hand at the page", tried: "no route reaches a hand" };
const RULES = makeRules([]);
const YOU = { id: "person-you", name: "Ada Fixture" };

const PAGE = {
  kind: "choice",
  name: "PAGE",
  label: "The App's page",
  options: ["As listed", { option: "Differs", then: { label: "What differs", example: "Webhook is active" } }],
};
const STEPS = [
  { text: "Open the App's settings page." },
  { text: "Read its permissions." },
  { text: "Read its webhook." },
  { text: "Compare the page with the list in the body.", fields: [PAGE] },
];

async function board() {
  const product = await createProduct(`Then ${Math.random().toString(36).slice(2)}`);
  await setProductRole(product.id, "ops_manager", true);
  const work = await createTodo(product.id, "Fix the App", BY_HUMAN);
  const filer = await createSession("product", product.id, "Ops manager", "ops_manager");
  const tools = opsManagerTools(product.id, filer.id);
  const run = (name: string, args: object) => (tools.find((t) => t.name === name)!.run as (a: object) => Promise<string>)(args);
  const filed = JSON.parse(await run("file_ask", { title: "Read the App's page", ...WORKING, steps: STEPS, for: [work.ref] })) as { ref: string };
  return { product, work, ask: (await getTodo(filed.ref))!, run };
}

const ada = () => signInPerson({ issuer: "https://idp.example", subject: "ada-then", name: "Ada Fixture" });
const asAda = async () => ({ "content-type": "application/json", [PERSON_HEADER]: `person:${(await ada()).id}` });
const pressTick = async (id: string, body: unknown) =>
  tickRoute(new Request(`http://x/api/todos/${id}/tick`, { method: "POST", headers: await asAda(), body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
const pressDone = async (id: string, answers?: object) =>
  todoRoute(
    new Request(`http://x/api/todos/${id}`, { method: "PATCH", headers: await asAda(), body: JSON.stringify({ state: "closed", outcome: "done", ...(answers ? { answers } : {}) }) }),
    { params: Promise.resolve({ id }) },
  );

describe("file_ask and show_ask_working take then on a choice's option (criterion 1)", () => {
  it("keep the options as their words and the then by option", async () => {
    const { ask } = await board();
    expect(ask.askSteps![3].fields).toEqual([
      { kind: "choice", name: "PAGE", label: "The App's page", options: ["As listed", "Differs"], then: { Differs: { label: "What differs", example: "Webhook is active" } } },
    ]);
  });

  it("take it on show_ask_working too", async () => {
    const { ask, run } = await board();
    const other = { ...PAGE, options: [{ option: "Other", then: { label: "What it reads", pattern: "^\\S.*$" } }, "As listed"] };
    await run("show_ask_working", { ask: ask.ref, ...WORKING, steps: [...STEPS.slice(0, 3), { ...STEPS[3], fields: [other] }] });
    expect((await getTodo(ask.id))!.askSteps![3].fields![0]).toMatchObject({ options: ["Other", "As listed"], then: { Other: { label: "What it reads", pattern: "^\\S.*$" } } });
  });

  it("refuse a then on a field rather than an option, with the reason, and a then that can't be one", () => {
    const step = (field: object) => readAskSteps([{ text: "Read it.", fields: [field as never] }], null);
    const err = (r: ReturnType<typeof readAskSteps>) => ("error" in r ? r.error : "");
    expect(err(step({ kind: "text", name: "A", label: "A", then: { label: "Why" } }))).toMatch(/takes no then — then goes on one of a choice's options/);
    expect(err(step({ kind: "output", name: "A", label: "A", then: { label: "Why" } }))).toMatch(/takes no then/);
    expect(err(step({ kind: "choice", name: "A", label: "A", options: ["1", "2"], then: { label: "Why" } }))).toMatch(/takes no then/);
    expect(err(step({ kind: "choice", name: "A", label: "A", options: ["1", { option: "2", then: { label: " " } }] }))).toMatch(/option 2's then has a label of 1 to 80/);
    expect(err(step({ kind: "choice", name: "A", label: "A", options: ["1", { option: "2", then: { label: "Why", pattern: "(" } }] }))).toMatch(/option 2's then's pattern is not a regular expression/);
    expect(err(step({ kind: "choice", name: "A", label: "A", options: ["1", { option: "2", then: { label: "Why", pattern: "^x", example: "y" } }] }))).toMatch(/doesn't match its own pattern/);
    expect(err(step({ kind: "choice", name: "A", label: "A", options: ["2", { option: "2", then: { label: "Why" } }] }))).toMatch(/lists an option twice/);
  });

  it("refuse it through file_ask itself, never dropping it", async () => {
    const { product } = await board();
    const filer = await createSession("product", product.id, "Ops manager", "ops_manager");
    const tools = opsManagerTools(product.id, filer.id);
    const file = tools.find((t) => t.name === "file_ask")!.run as (a: object) => Promise<string>;
    const steps = [{ text: "Read it.", fields: [{ kind: "text", name: "A", label: "A", then: { label: "Why" } }] }];
    await expect(file({ title: "Read it", ...WORKING, steps })).rejects.toThrow(/takes no then/);
  });
});

describe("the words a picked option asks for (criteria 2 and 3)", () => {
  it("are needed once that option is picked, and dropped where another is", () => {
    const read = readAskSteps(STEPS as never, null);
    if ("error" in read) throw new Error(read.error);
    const [field] = read.steps[3].fields!;
    expect(readStepAnswers([field], { PAGE: "Differs" })).toEqual({ error: "Give What differs.", field: thenKey("PAGE") });
    expect(readStepAnswers([field], { PAGE: "Differs", [thenKey("PAGE")]: "  " })).toEqual({ error: "Give What differs.", field: "PAGE:then" });
    expect(readStepAnswers([field], { PAGE: "Differs", [thenKey("PAGE")]: " Webhook is active " })).toEqual({ answers: { PAGE: "Differs", "PAGE:then": "Webhook is active" } });
    expect(readStepAnswers([field], { PAGE: "As listed", [thenKey("PAGE")]: "left from Differs" })).toEqual({ answers: { PAGE: "As listed" } });
  });

  it("are held to the then's pattern, the refusal saying its example", () => {
    const field = { kind: "choice" as const, name: "R", label: "R", options: ["Signed in", "Error"], then: { Error: { label: "The error", pattern: "^E\\d+", example: "E401 denied" } } };
    expect(readStepAnswers([field], { R: "Error", "R:then": "denied" })).toEqual({ error: "That doesn't look like The error: it should look like E401 denied.", field: "R:then" });
  });

  it("refuse a tick while empty, under the words' own key, writing nothing", async () => {
    const { ask } = await board();
    const res = await pressTick(ask.id, { step: 4, done: true, answers: { PAGE: "Differs", "PAGE:then": "" } });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Give What differs.", field: "PAGE:then" });
    expect(standingTicks((await getTodo(ask.id))!)).toEqual([]);
  });

  it("refuse a tick whose words look like a key", async () => {
    const { ask } = await board();
    await expect(tickWithAnswers(ask.id, { step: 4, done: true, answers: { PAGE: "Differs", "PAGE:then": `sk-ant-api03-${"a".repeat(40)}` } }, YOU, { rules: RULES })).rejects.toThrow(KEY_ANSWER_REFUSAL);
  });

  it("refuse Done while empty, naming the step and the field it goes under, and the ask stays open", async () => {
    const { ask } = await board();
    const res = await pressDone(ask.id, { 4: { PAGE: "Differs", "PAGE:then": "" } });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { ask: object }).ask).toEqual({ outcome: "not_yet", message: "Step 4: Give What differs.", step: 4, field: "PAGE:then" });
    expect((await getTodo(ask.id))!.state).toBe("open");
  });

  it("name the step and field on Done where a field was never answered", async () => {
    const { ask } = await board();
    expect(await closeDone(ask.ref, { by: "user", person: YOU })).toMatchObject({ closed: false, message: "Step 4 has no answer for The App's page yet.", step: 4, field: "PAGE" });
  });
});

describe("the answer as sessions and the lines read it (criterion 4)", () => {
  it("closes on Done with NAME is `Option: words`, one Answers decision, and read_todo gives the option and the words apart", async () => {
    const { ask } = await board();
    expect((await pressTick(ask.id, { step: 4, done: true, answers: { PAGE: "Differs", "PAGE:then": "Webhook is active" } })).status).toBe(200);
    expect((await pressDone(ask.id)).status).toBe(200);
    const closed = (await getTodo(ask.id))!;
    expect(closed.body).toMatch(/Closed on Done, .*: PAGE is `Differs: Webhook is active`\.$/);
    expect((await decisionsOn([ask.ref])).filter((d) => d.kind === "answer").map((d) => d.what)).toEqual([`Answered ${ask.ref}: PAGE is \`Differs: Webhook is active\``]);
    const tools: HarnessTool[] = await productTools(ask.productId, "some-session-id");
    const read = JSON.parse(await (tools.find((t) => t.name === "read_todo") as TextTool).run({ todo_id: ask.ref } as never)) as { answers: { are: string; given: object[] } };
    expect(read.answers.are).toMatch(/the person's own words/);
    expect(read.answers.given).toEqual([{ step: 4, name: "PAGE", label: "The App's page", value: "Differs", words: "Webhook is active", wordsLabel: "What differs", by: "Ada Fixture", at: expect.any(String) }]);
  });

  it("reads an option without then as before", async () => {
    const { ask } = await board();
    const ticked = await tickWithAnswers(ask.id, { step: 4, done: true, answers: { PAGE: "As listed" } }, YOU, { rules: RULES });
    expect(answersOf(ticked)).toEqual([{ step: 4, name: "PAGE", label: "The App's page", kind: "choice", value: "As listed", by: YOU, at: expect.any(String) }]);
    expect(sayAnswers(answersOf(ticked))).toBe("PAGE is `As listed`");
  });
});
