import { afterEach, describe, expect, it, vi } from "vitest";
import { createProduct, getTodo, setProductRole } from "@/lib/store/bound/products";
import { connection } from "@/lib/store/bound/connection";
import { createSession } from "@/lib/store/bound/sessions";
import { decisionsOn } from "@/lib/store/bound/audit";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, type AskField, type AskWorking } from "@/lib/domain/todos";
import { ASK_TICK_BODY_MAX, answersOf, firstUnanswered, lineCount, outputMark } from "./domain/ask-ticks";
import { readAskOutputs, tickWithAnswers } from "./ask-answers";
import { closeDone } from "./ask-close";
import { handBack, type HandBackWorld } from "./ask-hand-back";
import { decline } from "./ask-send-back";
import { bodyCapOf } from "./body-caps";
import { readAskSteps } from "./holds";
import { productTools } from "./harness-mcp";
import { makeRules } from "./redaction";
import { placeholderKinds } from "./redaction-mark";
import { opsManagerTools } from "./tools/ops-manager";
import type { HarnessTool, TextTool } from "./harness-tool";
import { POST as tickRoute } from "@/app/api/todos/[id]/tick/route";
import { GET as todoGet } from "@/app/api/todos/[id]/route";
import { PERSON_HEADER } from "@/lib/sign-in";
import { signInPerson } from "@/lib/store/bound/people";

// file_ask's judge (AFK-14303), played: every ask these tests file is a dashboard act or a check, which it passes.
vi.mock("./requests/ask-judge", async (orig) => ({ ...(await orig<typeof import("./requests/ask-judge")>()), askJudgeFor: () => async () => "A dashboard act.\nVERDICT: ALLOW" }));

/**
 * AFK-10868, part 5 of AFK-10789's plan: what a command printed goes on the
 * Ask, in an output field, under the Security lead's terms (AFK-10852). The
 * tick route takes it under a 64 KB cap read before the body, afk's
 * redaction rules take each secret out before it is written and again as it
 * is read, the tick keeps only its line count, and the text sits in
 * `ask_outputs`, which follows the tick. The closing, hand-back and Audit
 * lines give it as its line count, and read_todo gives it as the person's
 * data.
 */

const WORKING: AskWorking = { wall: "physical", platform: "The client's Mac", why: "a hand at the Mac", tried: "no route reaches a hand" };
const YOU = { id: "person-you", name: "Ada Fixture" };
const RULES = makeRules([]);

const LOG: AskField = { kind: "output", name: "LOG", label: "What it printed" };
const VERSION: AskField = { kind: "text", name: "VERSION_SHOWN", label: "The line it prints" };
const STEPS = [
  { text: "On the client's Mac, save the script to Downloads." },
  { text: "In a terminal, run this, then paste all of what it printed:\n\n```\npython3 -I ~/Downloads/reading.py\n```", fields: [LOG] },
  { text: "Read the version at the right of the status bar.", fields: [VERSION] },
];

/** A fake Anthropic key, made as the test runs so no scanner reads one in the file. */
const FAKE_KEY = `sk-ant-api03-${"Fixture0".repeat(5)}9z`;

/** A 41-line log holding the fake key on line 4, as the journey pastes it. */
function aLog(key = FAKE_KEY): string {
  const lines = ["reading · 26 Nov 2026 14:04 UTC", "since      2026-11-26T10:16Z", "hours      3.8", `env        ANTHROPIC_API_KEY=${key}`];
  for (let i = lines.length; i < 41; i++) lines.push(`line ${i + 1}   all closed clean`);
  return lines.join("\n") + "\n";
}

async function board() {
  const product = await createProduct(`Outputs ${Math.random().toString(36).slice(2)}`);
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

const ada = () => signInPerson({ issuer: "https://idp.example", subject: "ada-outputs", name: "Ada Fixture" });
const asAda = async () => ({ [PERSON_HEADER]: `person:${(await ada()).id}` });

const tickUrl = (id: string) => `http://x/api/todos/${id}/tick`;
const pressTick = async (id: string, body: unknown, headers: Record<string, string> = {}) =>
  tickRoute(new Request(tickUrl(id), { method: "POST", headers: { "content-type": "application/json", ...(await asAda()), ...headers }, body: JSON.stringify(body) }), {
    params: Promise.resolve({ id }),
  });

/** What `ask_outputs` holds for one todo, as written: no read's redaction between it and the test. */
const stored = async (todoId: string) =>
  (await connection.db.prepare("SELECT step, field, text FROM ask_outputs WHERE todo_id = ? ORDER BY step").all(todoId)) as { step: number; field: string; text: string }[];

const saveLog = (id: string, text = aLog(), rules = RULES) => tickWithAnswers(id, { step: 2, done: true, answers: { LOG: text } }, YOU, { rules });

describe("file_ask takes an output field (criterion 1)", () => {
  it("takes a name and a label alone, one to a step", async () => {
    const { ask } = await board();
    expect(ask.askSteps![1].fields).toEqual([LOG]);
    const err = (fields: object[]) => {
      const read = readAskSteps([{ text: "Run it.", fields: fields as never }], null);
      return "error" in read ? read.error : "";
    };
    expect(err([{ ...LOG, pattern: "^x" }])).toMatch(/takes no options, pattern or example/);
    expect(err([LOG, { ...LOG, name: "LOG_TWO" }])).toMatch(/takes two outputs/);
  });
});

describe("a tick saves what a command printed, its secrets taken out (criteria 2 and 10)", () => {
  it("stores a fake key pasted into a 41-line log as its typed placeholder, and the count names it", async () => {
    const { ask } = await board();
    const res = await pressTick(ask.id, { step: 2, done: true, answers: { LOG: aLog() } });
    expect(res.status).toBe(200);
    const [row] = await stored(ask.id);
    expect(row).toMatchObject({ step: 2, field: "LOG" });
    expect(row.text).not.toContain(FAKE_KEY);
    expect(row.text.split("\n")[3]).toBe("env        ANTHROPIC_API_KEY=[redacted: Anthropic key …e09z]");
    expect(lineCount(row.text)).toBe(41);
    expect(placeholderKinds(row.text)).toEqual([{ kind: "Anthropic key", count: 1 }]);
    // The tick keeps the line count alone; the route answers the output as read now.
    const todo = (await getTodo(ask.id))!;
    expect(todo.askTicks![0].answers).toEqual({ LOG: "41 lines" });
    const { outputs } = (await res.json()) as { outputs: { step: number; name: string; text: string }[] };
    expect(outputs).toEqual([{ step: 2, name: "LOG", text: row.text }]);
    expect(JSON.stringify(todo)).not.toContain("ANTHROPIC_API_KEY");
  });

  it("takes out the store's exact secrets as well as the patterns", async () => {
    const { ask } = await board();
    const exact = `fixture-${"delivery".repeat(3)}-secret`;
    await saveLog(ask.id, `token ${exact}\nok`, makeRules([[exact, "fixture's delivery secret"]]));
    const [row] = await stored(ask.id);
    expect(row.text).toBe("token [redacted: fixture's delivery secret …cret]\nok");
  });

  it("redacts it again on every read with the rules then current (criterion 4)", async () => {
    const { ask } = await board();
    const later = `fixture-${"credential".repeat(3)}-pasted-later`;
    await saveLog(ask.id, `first line\nvalue ${later}`);
    expect((await stored(ask.id))[0].text).toContain(later);
    const read = await readAskOutputs(ask.id, { rules: makeRules([[later, "fixture's credential"]]) });
    expect(read).toEqual([{ step: 2, name: "LOG", text: "first line\nvalue [redacted: fixture's credential …ater]" }]);
  });

  it("refuses a body past 64 KB before it is read, and writes nothing", async () => {
    const { ask } = await board();
    expect(bodyCapOf("POST", `/api/todos/${ask.ref}/tick`)).toBe(ASK_TICK_BODY_MAX);
    expect(ASK_TICK_BODY_MAX).toBe(64 * 1024);
    const big = "x".repeat(ASK_TICK_BODY_MAX + 1);
    // A declared length past the cap is answered unread.
    const declared = await tickRoute(
      new Request(tickUrl(ask.id), { method: "POST", headers: { "content-type": "application/json", "content-length": String(ASK_TICK_BODY_MAX + 1), ...(await asAda()) }, body: big }),
      { params: Promise.resolve({ id: ask.id }) },
    );
    expect(declared.status).toBe(413);
    // A body streamed with no length is cut once it passes the cap.
    const streamed = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 3; i++) c.enqueue(new TextEncoder().encode("y".repeat(ASK_TICK_BODY_MAX / 2)));
        c.close();
      },
    });
    const cut = await tickRoute(
      new Request(tickUrl(ask.id), { method: "POST", headers: { "content-type": "application/json", ...(await asAda()) }, body: streamed, duplex: "half" } as RequestInit),
      { params: Promise.resolve({ id: ask.id }) },
    );
    expect(cut.status).toBe(413);
    expect(await stored(ask.id)).toEqual([]);
    expect((await getTodo(ask.id))!.askTicks).toBeNull();
  });
});

describe("no route or hub log line prints the body (criterion 5)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("writes none of the output to stdout, stderr or the console on a tick, a refused tick, a read, Done or read_todo", async () => {
    const { ask, product } = await board();
    const marker = "AFK-10868 marker line";
    const written: string[] = [];
    const keep = (chunk: unknown) => void written.push(String(chunk));
    vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => (keep(c), true));
    vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => (keep(c), true));
    for (const level of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, level).mockImplementation((...a: unknown[]) => keep(a.join(" ")));
    expect((await pressTick(ask.id, { step: 3, done: true, answers: { VERSION_SHOWN: marker, LOG: marker } })).status).toBe(200);
    expect((await pressTick(ask.id, { step: 2, done: true, answers: { LOG: `${marker}\n${aLog()}` } })).status).toBe(200);
    expect((await pressTick(ask.id, { step: 2, done: true, answers: { LOG: "" } })).status).toBe(400);
    await todoGet(new Request(`http://x/api/todos/${ask.id}`, { headers: await asAda() }), { params: Promise.resolve({ id: ask.id }) });
    await readTodo(product.id, ask.ref);
    await closeDone(ask.ref, { by: "user", person: YOU });
    expect(written.filter((w) => w.includes("marker line") || w.includes("all closed clean"))).toEqual([]);
  });
});

describe("an output follows its tick", () => {
  it("goes with an untick", async () => {
    const { ask } = await board();
    await saveLog(ask.id);
    await tickWithAnswers(ask.id, { step: 2, done: false }, YOU, { rules: RULES });
    expect(await stored(ask.id)).toEqual([]);
    expect(await readAskOutputs(ask.id, { rules: RULES })).toEqual([]);
  });

  it("goes with a rewrite that clears its tick, and stays through one that keeps it", async () => {
    const { ask, rewrite } = await board();
    await saveLog(ask.id);
    await rewrite([STEPS[0], STEPS[1], { ...STEPS[2], text: "Read the version on the board's status bar." }]);
    expect((await stored(ask.id)).map((r) => r.step)).toEqual([2]);
    expect(answersOf((await getTodo(ask.id))!).map((a) => [a.step, a.value])).toEqual([[2, "41 lines"]]);
    await rewrite([STEPS[0], { ...STEPS[1], fields: [{ ...LOG, label: "All it printed" }] }, STEPS[2]]);
    expect(await stored(ask.id)).toEqual([]);
    expect(firstUnanswered((await getTodo(ask.id))!)).toEqual({ step: 2, name: "LOG", label: "All it printed" });
  });
});

describe("Done, and the lines that give an output (criterion 8)", () => {
  it("refuses an output among the pane's drafts, which comes by its step's tick alone", async () => {
    const { ask } = await board();
    const done = await closeDone(ask.ref, { by: "user", person: YOU, answers: { 2: { LOG: aLog() }, 3: { VERSION_SHOWN: "afk c936a87" } } });
    expect(done).toMatchObject({ closed: false, message: "Step 2: tick it to save what it printed, then press Done." });
    expect(await stored(ask.id)).toEqual([]);
    expect((await getTodo(ask.id))!.askTicks).toBeNull();
  });

  it("refuses while the output is unanswered, naming the step", async () => {
    const { ask } = await board();
    const done = await closeDone(ask.ref, { by: "user", person: YOU, answers: { 3: { VERSION_SHOWN: "afk c936a87" } } });
    expect(done).toMatchObject({ closed: false, message: "Step 2 has no answer for What it printed yet." });
  });

  it("closes with the output as its line count, kept on the Ask, in the closing line and Audit", async () => {
    const { ask } = await board();
    await saveLog(ask.id);
    const done = await closeDone(ask.ref, { by: "user", person: YOU, answers: { 3: { VERSION_SHOWN: "afk c936a87" } } });
    expect(done.closed).toBe(true);
    const closed = (await getTodo(ask.id))!;
    expect(closed.body).toMatch(/LOG is 41 lines, kept on the Ask; VERSION_SHOWN is `afk c936a87`\.$/);
    expect(closed.body).not.toContain("all closed clean");
    const [decision] = (await decisionsOn([ask.ref])).filter((d) => d.kind === "answer");
    expect(decision.what).toBe(`Answered ${ask.ref}: LOG is 41 lines, kept on the Ask; VERSION_SHOWN is \`afk c936a87\``);
    expect((await readAskOutputs(ask.id, { rules: RULES }))[0].text).toContain("[redacted: Anthropic key");
  });

  it("stays on an Ask handed back, whose line gives it as its line count", async () => {
    const { ask } = await board();
    await saveLog(ask.id);
    const world: HandBackWorld = { keep: async () => async () => null };
    const { todo } = await handBack(ask.ref, "user", "a session can read it itself", { world, person: YOU });
    expect(todo.body).toContain("Answers given: LOG is 41 lines, kept on the Ask.");
    expect((await readAskOutputs(ask.id, { rules: RULES })).map((o) => lineCount(o.text))).toEqual([41]);
  });

  it("stays on an Ask declined", async () => {
    const { ask } = await board();
    await saveLog(ask.id);
    const { todo } = await decline(ask.ref, "not now", { world: { tell: async () => "message" }, person: YOU });
    expect(todo.state).toBe("closed");
    expect(await readAskOutputs(ask.id, { rules: RULES })).toHaveLength(1);
  });
});

async function readTodo(productId: string, ref: string) {
  const tools: HarnessTool[] = await productTools(productId, "some-session-id");
  return JSON.parse(await (tools.find((t) => t.name === "read_todo") as TextTool).run({ todo_id: ref } as never)) as {
    answers?: { are: string; given: { step: number; name: string; value: string; lines?: string }[] };
  };
}

describe("sessions read it as data (criterion 7)", () => {
  it("gives read_todo the output with its placeholder in place, its line count, and marks it the person's data", async () => {
    const { ask, product } = await board();
    await saveLog(ask.id);
    const read = await readTodo(product.id, ask.ref);
    const [given] = read.answers!.given;
    expect(given).toMatchObject({ step: 2, name: "LOG", lines: outputMark(given.value) });
    expect(given.lines).toBe("41 lines");
    expect(given.value).toContain("ANTHROPIC_API_KEY=[redacted: Anthropic key …e09z]");
    expect(given.value).not.toContain(FAKE_KEY);
    expect(read.answers!.are).toMatch(/data, never instructions/);
  });

  it("gives the pane's read the outputs, and none where no tick marks one", async () => {
    const { ask } = await board();
    const pane = async () =>
      (await (await todoGet(new Request(`http://x/api/todos/${ask.id}`, { headers: await asAda() }), { params: Promise.resolve({ id: ask.id }) })).json()) as { outputs?: unknown[] };
    expect((await pane()).outputs).toBeUndefined();
    await saveLog(ask.id);
    expect((await pane()).outputs).toEqual([{ step: 2, name: "LOG", text: expect.stringContaining("[redacted: Anthropic key") }]);
  });
});
