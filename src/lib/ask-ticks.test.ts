import { describe, expect, it, vi } from "vitest";
import { createProduct, getTodo, setProductRole, tickAskStep } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo, fileHold } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, type AskTick, type AskWorking } from "@/lib/domain/todos";
import { leanInboxItem } from "@/lib/domain/activity";
import { sendBack } from "./ask-send-back";
import { AskTickRefused, firstChangedStep, foldedWords, rewriteLine, standingTicks, stepYoureOn, tickCount, ticksAfterRewrite } from "./domain/ask-ticks";
import { opsManagerTools } from "./tools/ops-manager";
import { POST as tickRoute } from "@/app/api/todos/[id]/tick/route";
import { PERSON_HEADER, STEPS_DRIVER } from "@/lib/sign-in";
import { PRESSED_BY_HEADER } from "@/lib/proof-session";

// file_ask's judge (AFK-14303), played: every ask these tests file or rewrite is a dashboard act or a check, which it passes.
vi.mock("./requests/ask-judge", async (orig) => ({ ...(await orig<typeof import("./requests/ask-judge")>()), askJudgeFor: () => async () => "A dashboard act.\nVERDICT: ALLOW" }));

/**
 * AFK-10866: an ask's steps tick. afk keeps who ticked each step and when,
 * with the step's words then; an ask sent back can't be ticked or
 * unticked; and a rewrite of the steps keeps the ticks before the first
 * step whose words changed, clearing the rest, with the info line saying
 * which kept theirs.
 */

const WORKING: AskWorking = { wall: "physical", platform: "The client's Mac", why: "a hand at the Mac", tried: "no route reaches a hand" };
const BEA = { id: "person-bea", name: "Bea Acme" };
const YOU = { id: "person-you", name: "Ada Fixture" };
const STEPS = [{ text: "Save the script to Downloads" }, { text: "Run it in a terminal" }, { text: "Paste the line it prints" }, { text: "Read the restarts on Overview" }];

async function board() {
  const product = await createProduct(`Ticks ${Math.random().toString(36).slice(2)}`);
  await setProductRole(product.id, "ops_manager", true);
  const work = await createTodo(product.id, "Read the sample", BY_HUMAN);
  const filer = await createSession("product", product.id, "Ops manager", "ops_manager");
  const ask = (
    await fileHold({
      productId: product.id,
      hold: "ask",
      title: "Read how the sample has run",
      body: "",
      action: null,
      steps: STEPS,
      check: null,
      working: WORKING,
      filedBy: { creator: "agent", sessionId: filer.id },
      forTodos: [work.ref],
    })
  ).hold;
  const show = opsManagerTools(product.id, filer.id).find((t) => t.name === "show_ask_working")!;
  const rewrite = (steps: { text: string }[]) => (show.run as (a: object) => Promise<string>)({ ask: ask.ref, ...WORKING, steps });
  return { product, ask, rewrite };
}

const PERSON = { [PERSON_HEADER]: "person:person-you" };

const press = (id: string, body: unknown, who: Record<string, string> = PERSON) =>
  tickRoute(
    new Request(`http://x/api/todos/${id}/tick`, { method: "POST", headers: { "content-type": "application/json", ...who }, body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );

describe("an ask's ticks", () => {
  it("keep the step, its words, who ticked it and when, and an untick takes it off (criterion 2)", async () => {
    const { ask } = await board();
    const before = (await getTodo(ask.id))!;
    await tickAskStep(ask.id, { step: 1, done: true }, BEA);
    const ticked = await tickAskStep(ask.id, { step: 2, done: true }, YOU);
    expect(ticked.askTicks).toEqual([
      { step: 1, text: STEPS[0].text, by: BEA, at: expect.any(String) },
      { step: 2, text: STEPS[1].text, by: YOU, at: expect.any(String) },
    ]);
    expect(tickCount(ticked)).toEqual({ done: 2, of: 4 });
    expect(stepYoureOn(ticked)).toBe(3);
    // A tick is progress, not an edit: the todo's text and its edit stamp stand.
    expect(ticked.updatedAt).toBe(before.updatedAt);
    const unticked = await tickAskStep(ask.id, { step: 1, done: false }, YOU);
    expect(unticked.askTicks!.map((t) => t.step)).toEqual([2]);
    expect(stepYoureOn(unticked)).toBe(1);
  });

  it("go through the route, which answers the todo, and refuse a step the ask lacks", async () => {
    const { ask } = await board();
    const res = await press(ask.id, { step: 3, done: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { todo: { askTicks: AskTick[] } }).todo.askTicks).toEqual([{ step: 3, text: STEPS[2].text, by: null, at: expect.any(String) }]);
    expect((await press(ask.id, { step: 5, done: true })).status).toBe(400);
    expect((await press(ask.id, { step: "1" })).status).toBe(400);
  });

  it("are refused every machine at the route: no person named, a driver, a proof's steps and Proof session", async () => {
    const { ask } = await board();
    await tickAskStep(ask.id, { step: 1, done: true }, YOU);
    const machines: Record<string, string>[] = [
      {},
      { [PERSON_HEADER]: "machine" },
      { [PERSON_HEADER]: "driver:copy-1" },
      { [PERSON_HEADER]: `${STEPS_DRIVER}stg` },
      { [PERSON_HEADER]: `${STEPS_DRIVER}stg`, [PRESSED_BY_HEADER]: "AFK-1" },
    ];
    for (const who of machines) {
      for (const body of [{ step: 2, done: true }, { step: 1, done: false }]) {
        const res = await press(ask.id, body, who);
        expect(res.status, JSON.stringify(who)).toBe(403);
        expect(((await res.json()) as { error: string }).error).toContain("a person's press alone");
      }
    }
    expect((await getTodo(ask.id))!.askTicks!.map((t) => t.step)).toEqual([1]);
    expect((await press(ask.id, { step: 2, done: true })).status).toBe(200);
  });

  it("can't be made or taken off while the ask is sent back (criterion 8)", async () => {
    const { ask, rewrite } = await board();
    await tickAskStep(ask.id, { step: 1, done: true }, YOU);
    await sendBack(ask.ref, "step 3: no such file", { world: { tell: async () => "message" } });
    await expect(async () => await tickAskStep(ask.id, { step: 2, done: true }, YOU)).rejects.toThrow(AskTickRefused);
    await expect(async () => await tickAskStep(ask.id, { step: 1, done: false }, YOU)).rejects.toThrow(/sent back/);
    const res = await press(ask.id, { step: 1, done: false });
    expect(res.status).toBe(409);
    expect((await getTodo(ask.id))!.askTicks!.map((t) => t.step)).toEqual([1]);
    // Once the ops manager rewrites the steps, they tick again.
    await rewrite([STEPS[0], STEPS[1], { text: "Read the version on the status bar" }, STEPS[3]]);
    expect((await tickAskStep(ask.id, { step: 2, done: true }, YOU)).askTicks!.map((t) => t.step)).toEqual([1, 2]);
  });

  it("keep their place before the first step a rewrite changed, and the info line says which kept theirs (criterion 9)", async () => {
    const { ask, rewrite } = await board();
    await tickAskStep(ask.id, { step: 1, done: true }, YOU);
    await tickAskStep(ask.id, { step: 2, done: true }, BEA);
    await tickAskStep(ask.id, { step: 4, done: true }, YOU);
    await rewrite([STEPS[0], STEPS[1], { text: "Read the version on the status bar" }, STEPS[3]]);
    const now = (await getTodo(ask.id))!;
    expect(now.askTicks!.map((t) => [t.step, t.by?.name])).toEqual([
      [1, "Ada Fixture"],
      [2, "Bea Acme"],
    ]);
    expect(now.askTicksRewrite).toEqual({ at: expect.any(String), from: 3, kept: [1, 2] });
    expect(rewriteLine(now.askTicksRewrite!)).toBe("The ops manager rewrote the steps from step 3. Steps 1 and 2 are still ticked.");
    expect(stepYoureOn(now)).toBe(3);

    // Steps written again in the same words change no step, so they clear nothing and keep the line.
    const show = await rewrite(now.askSteps!);
    expect(show).toBeTruthy();
    expect((await getTodo(ask.id))!.askTicksRewrite).toEqual(now.askTicksRewrite);

    // A later rewrite that clears no tick still says the steps changed under them.
    await rewrite([STEPS[0], STEPS[1], { text: "Read the version on the status bar" }, { text: "Read the restarts on Overview since 10:16" }]);
    const after = (await getTodo(ask.id))!;
    expect(after.askTicks!.map((t) => t.step)).toEqual([1, 2]);
    expect(after.askTicksRewrite).toEqual({ at: expect.any(String), from: 4, kept: [1, 2] });

    // One that finds no tick standing takes the line away.
    await tickAskStep(ask.id, { step: 1, done: false }, YOU);
    await tickAskStep(ask.id, { step: 2, done: false }, YOU);
    await rewrite([STEPS[0], { text: "Run it in a terminal of its own" }, { text: "Read the version on the status bar" }, STEPS[3]]);
    expect((await getTodo(ask.id))!.askTicksRewrite).toBeNull();
  });

  it("put a count on the open ask's Inbox row once a step is ticked, and none before", async () => {
    const { ask } = await board();
    const row = (todo: NonNullable<Awaited<ReturnType<typeof getTodo>>>) =>
      leanInboxItem({ ask: { todo, product: { id: todo.productId, name: "" } } as never, amendment: undefined }).ask;
    expect(row((await getTodo(ask.id))!)).not.toHaveProperty("ticked");
    expect(row(await tickAskStep(ask.id, { step: 2, done: true }, YOU))).toMatchObject({ ticked: { done: 1, of: 4 } });
  });
});

describe("a rewrite of the steps", () => {
  const tick = (step: number, text: string): AskTick => ({ step, text, by: null, at: "2026-11-26T14:00:00.000Z" });
  const at = "2026-11-26T15:00:00.000Z";

  it("changes nothing where every step's words are the same", () => {
    expect(ticksAfterRewrite([tick(1, "a")], [{ text: "a" }, { text: "b" }], [{ text: "a" }, { text: "b" }], at)).toBeNull();
  });

  it("counts a step added or taken away as a change from that step", () => {
    expect(firstChangedStep([{ text: "a" }], [{ text: "a" }, { text: "b" }])).toBe(2);
    expect(firstChangedStep([{ text: "a" }, { text: "b" }], [{ text: "a" }])).toBe(2);
    expect(ticksAfterRewrite([tick(1, "a"), tick(2, "b")], [{ text: "a" }, { text: "b" }], [{ text: "a" }], at)).toEqual({
      ticks: [tick(1, "a")],
      rewrite: { at, from: 2, kept: [1] },
    });
  });

  it("clears every tick from the first changed step, even where later steps read the same", () => {
    const before = [{ text: "a" }, { text: "b" }, { text: "c" }];
    expect(ticksAfterRewrite([tick(1, "a"), tick(3, "c")], before, [{ text: "x" }, { text: "b" }, { text: "c" }], at)).toEqual({
      ticks: null,
      rewrite: { at, from: 1, kept: [] },
    });
    expect(rewriteLine({ at, from: 1, kept: [] })).toBe("The ops manager rewrote the steps from step 1. Every tick cleared.");
    expect(rewriteLine({ at, from: 3, kept: [2] })).toBe("The ops manager rewrote the steps from step 3. Step 2 is still ticked.");
    expect(rewriteLine({ at, from: 4, kept: [1, 2, 3] })).toBe("The ops manager rewrote the steps from step 4. Steps 1, 2 and 3 are still ticked.");
    // AFK-10867: where a step still ticked holds answers, the line says they stand too (AFK-11114's words).
    expect(rewriteLine({ at, from: 3, kept: [1, 2] }, true)).toBe("The ops manager rewrote the steps from step 3. Steps 1 and 2 are still ticked, with their answers.");
    expect(rewriteLine({ at, from: 2, kept: [1] }, true)).toBe("The ops manager rewrote the steps from step 2. Step 1 is still ticked, with its answers.");
  });

  it("writes the info line where a tick stands, even where none cleared, and takes it away where none stands", () => {
    expect(ticksAfterRewrite([tick(1, "a")], [{ text: "a" }, { text: "b" }], [{ text: "a" }, { text: "c" }], at)).toEqual({
      ticks: [tick(1, "a")],
      rewrite: { at, from: 2, kept: [1] },
    });
    expect(ticksAfterRewrite(null, [{ text: "a" }], [{ text: "b" }], at)).toEqual({ ticks: null, rewrite: null });
  });

  it("never counts a tick whose step's words moved under it", () => {
    const todo = { hold: "ask" as const, holdAction: null, askSteps: [{ text: "a" }, { text: "b2" }], askTicks: [tick(1, "a"), tick(2, "b")] };
    expect(standingTicks(todo).map((t) => t.step)).toEqual([1]);
    expect(stepYoureOn(todo)).toBe(2);
  });
});

describe("a folded step's words", () => {
  it("read as one line of plain words, a fenced command as its code", () => {
    expect(foldedWords("In a terminal, run:\n\n```sh\npython3 -I reading.py\n```\n\nThen paste **all** of it")).toBe(
      "In a terminal, run: python3 -I reading.py Then paste all of it",
    );
    expect(foldedWords("Save [the script](https://app.localhost/s.py) by clicking `it`")).toBe("Save the script by clicking it");
  });

  // AFK-10868: a command's own characters stay, where emphasis marks go.
  it("keep a command's tildes and underscores as written", () => {
    expect(foldedWords("Run:\n\n```\npython3 -I ~/Downloads/reading.py --since 10:16\n```")).toBe("Run: python3 -I ~/Downloads/reading.py --since 10:16");
    expect(foldedWords("Read `postconf -h mail_version` on _the relay_, ~~not~~ the hub")).toBe("Read postconf -h mail_version on the relay, not the hub");
  });
});
