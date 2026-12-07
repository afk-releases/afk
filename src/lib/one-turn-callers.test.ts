import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account } from "./domain/clients";
import type { Todo } from "./domain/todos";

/*
 * AFK-8989: how the one-turn line's callers use it. A Claude Code call takes
 * its place, is closed at its bound and gives the place back on every end; a
 * call whose timeout passes in the line says so; the kind and waits readers
 * read a todo as it stands once they hold their place, and a boot backfill's
 * reading waits behind a live edit's. The Agent SDK is played.
 */

const sdk = vi.hoisted(() => ({
  prompts: [] as string[],
  /** What each call does: answer at once, never answer until closed, or throw. */
  mode: "answer" as "answer" | "hang" | "throw",
}));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: ({ prompt }: { prompt: string }) => {
    sdk.prompts.push(prompt);
    const mode = sdk.mode;
    let close: () => void = () => {};
    const closed = new Promise<void>((resolve) => (close = resolve));
    return {
      close: () => close(),
      async *[Symbol.asyncIterator]() {
        if (mode === "throw") throw new Error("the CLI exited 1");
        if (mode === "hang") {
          await closed;
          return;
        }
        yield { type: "result", subtype: "success", result: "an answer", total_cost_usd: 0 };
      },
    };
  },
}));
vi.mock("./shell-env", async (real) => ({
  ...(await real<typeof import("./shell-env")>()),
  minimalLaunchReady: async () => ({ env: { PATH: process.env.PATH ?? "", DISABLE_TELEMETRY: "1" }, settings: {} }),
}));

const { oneTurnOrWhy } = await import("./one-turn");
const { lineDeps, lineLoad, takePlace, UNREAD_AT_ONCE, BACKFILL_RANK } = await import("./one-turn-line");
const kind = await import("./todo-kind");
const waits = await import("./todo-waits");

// The line as a Mac's server has it, its limit unread: UNREAD_AT_ONCE run at once whatever this pod's memory.
lineDeps.memory = async () => null;

/** An Anthropic account, which no test here reads a secret of. */
const account = { id: "callers-seat", name: "Acme seat", provider: "anthropic", modelMap: {}, providerSettings: {} } as unknown as Account;

/** Every place in the line taken, as a burst of other calls would hold them: each one's release. */
async function fillLine(): Promise<(() => void)[]> {
  const held: (() => void)[] = [];
  for (let i = 0; i < UNREAD_AT_ONCE; i++) held.push((await takePlace("claude", 0))!);
  return held;
}

/** Until `check` holds, or a second has passed. */
async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
}

/** A todo on `fixture`, open, with `body`. */
const aTodo = (id: string, body: string): Todo => ({ id, ref: `FIX-${id}`, productId: "fixture", title: `Todo ${id}`, body, state: "open", hold: null }) as unknown as Todo;

/**
 * A board holding `todos` by id, which a test may rewrite while a reading
 * waits. Its unread list is every todo it holds, and `held` names products
 * whose pool is held. `reads` counts its todo and account reads, each taking
 * a moment as a statement does, and the most in flight at once.
 */
function aBoard(todos: Map<string, Todo>, held: string[] = []) {
  const reads = { todos: 0, accounts: 0, inFlight: 0, most: 0 };
  async function read<T>(count: "todos" | "accounts", value: T): Promise<T> {
    reads[count] += 1;
    reads.most = Math.max(reads.most, ++reads.inFlight);
    await new Promise((r) => setTimeout(r, 1));
    reads.inFlight -= 1;
    return value;
  }
  return {
    reads,
    getTodo: async (id: string) => await read("todos", todos.get(id) ?? null),
    getProduct: async () => null,
    targetsOf: async () => [],
    setTodoReading: async () => undefined,
    setWaitReading: async () => undefined,
    filedText: async (t: Todo) => ({ title: t.title, body: t.body }),
    unread: async () => [...todos.values()].map((t) => ({ id: t.id, productId: t.productId })),
    recordClassifierSpend: async () => undefined,
    accountForProduct: async (productId: string) => await read("accounts", held.includes(productId) ? null : account),
  };
}

afterEach(() => {
  sdk.prompts = [];
  sdk.mode = "answer";
  expect(lineLoad()).toEqual({ running: 0, waiting: 0 });
});

describe("a Claude Code call in the one-turn line", () => {
  it("is closed at its bound and gives its place back, so the next call is let in", async () => {
    sdk.mode = "hang";
    // Every place but one held, so the hung call takes the last.
    const all = await fillLine();
    all[0]();
    const held = all.slice(1);
    const hung = await oneTurnOrWhy({ call: "rest-verdict", prompt: "p", rubric: "r", model: "sonnet", account }, { boundMs: 30 });
    expect(hung).toEqual({ why: "Claude Code ended without a result, or the call's timeout closed it" });
    // The bound freed the place the hung call held: one more is let in beside the place still held.
    sdk.mode = "answer";
    expect(await oneTurnOrWhy({ call: "rest-verdict", prompt: "p", rubric: "r", model: "sonnet", account }, { boundMs: 30 })).toEqual({ said: "an answer" });
    held.forEach((release) => release());
  });

  it("gives its place back when the CLI throws", async () => {
    sdk.mode = "throw";
    expect(await oneTurnOrWhy({ call: "rest-verdict", prompt: "p", rubric: "r", model: "sonnet", account })).toEqual({ why: "the CLI exited 1" });
    expect(lineLoad().running).toBe(0);
  });

  it("says it found no place where its timeout passed in the line, and never starts the CLI", async () => {
    const held = await fillLine();
    const outcome = await oneTurnOrWhy({ call: "subject-form", prompt: "p", rubric: "r", model: "sonnet", account, timeoutMs: 40 });
    expect(outcome).toEqual({ why: "no place in afk's one-turn line within the call's timeout of 40 ms" });
    expect(sdk.prompts).toEqual([]);
    held.forEach((release) => release());
  });
});

describe.each([
  { name: "kind", reader: kind, wire: (b: ReturnType<typeof aBoard>) => kind.wireClassifier(b) },
  { name: "waits", reader: waits, wire: (b: ReturnType<typeof aBoard>) => waits.wireWaitReader(b) },
])("the $name reader's queue in the one-turn line", ({ reader, wire }) => {
  it("reads the todo as it stands once its place comes, not as it was queued", async () => {
    const todos = new Map([["1", aTodo("1", "as filed")]]);
    wire(aBoard(todos));
    const held = await fillLine();
    const reading = reader.readQueued("1");
    await until(() => lineLoad().waiting === 1);
    todos.set("1", aTodo("1", "as edited while it waited"));
    held[0]();
    await reading;
    expect(sdk.prompts).toHaveLength(1);
    expect(sdk.prompts[0]).toContain("as edited while it waited");
    expect(sdk.prompts[0]).not.toContain("as filed");
    held[1]();
  });

  it(`reads a backfilled todo at rank ${BACKFILL_RANK}, after a live edit queued behind it`, async () => {
    const todos = new Map([["old", aTodo("old", "backfilled")]]);
    wire(aBoard(todos));
    const held = await fillLine();
    expect(await reader.backfillNow()).toBe(1);
    await until(() => lineLoad().waiting === 1);
    todos.set("new", aTodo("new", "just edited"));
    const edited = reader.readQueued("new");
    await until(() => lineLoad().waiting === 2);
    held[0]();
    await edited;
    expect(sdk.prompts.map((p) => (p.includes("just edited") ? "edit" : "backfill"))).toEqual(["edit"]);
    held[1]();
    await until(() => sdk.prompts.length === 2);
    expect(sdk.prompts.map((p) => (p.includes("just edited") ? "edit" : "backfill"))).toEqual(["edit", "backfill"]);
    await until(() => lineLoad().running === 0);
  });

  it("reads each product's account once and no todo before its place, however many it queues (AFK-12673)", async () => {
    const todos = new Map(Array.from({ length: 300 }, (_, i) => [`${i}`, { ...aTodo(`${i}`, "backfilled"), productId: `product-${i % 3}` } as Todo]));
    const board = aBoard(todos);
    wire(board);
    const held = await fillLine();
    expect(await reader.backfillNow()).toBe(300);
    await until(() => lineLoad().waiting === 300);
    // The 300 wait in the line having read three accounts, one at a time, and no todo.
    expect(board.reads).toEqual({ todos: 0, accounts: 3, inFlight: 0, most: 1 });
    held.forEach((release) => release());
    await until(() => sdk.prompts.length === 300 && lineLoad().running === 0);
    // Each todo is read once it holds its place, and only as many at once as the line lets in.
    expect(board.reads.todos).toBe(300);
    expect(board.reads.most).toBeLessThanOrEqual(UNREAD_AT_ONCE);
  });

  it("queues none of a product's todos where its pool is held (AFK-12673)", async () => {
    const todos = new Map([
      ["a", { ...aTodo("a", "on a held pool"), productId: "held" } as Todo],
      ["b", { ...aTodo("b", "on a held pool"), productId: "held" } as Todo],
      ["c", aTodo("c", "on a pool with room")],
    ]);
    const board = aBoard(todos, ["held"]);
    wire(board);
    const held = await fillLine();
    expect(await reader.backfillNow()).toBe(1);
    await until(() => lineLoad().waiting === 1);
    expect(board.reads).toMatchObject({ todos: 0, accounts: 2 });
    held.forEach((release) => release());
    await until(() => sdk.prompts.length === 1 && lineLoad().running === 0);
    expect(sdk.prompts[0]).toContain("on a pool with room");
    // Read, the todo is no longer pending, so the board stops drawing it read and its next edit is read.
    if (reader === kind) expect(kind.todosBeingClassified().size).toBe(0);
    reader.readEdited("c");
    await until(() => sdk.prompts.length === 2 && lineLoad().running === 0);
  });

  it("reads an edit at once beside a queued backfill, and takes over a todo the backfill holds (AFK-12673)", async () => {
    const todos = new Map([
      ["old", aTodo("old", "backfilled, then edited")],
      ["other", aTodo("other", "backfilled alone")],
    ]);
    wire(aBoard(todos));
    const held = await fillLine();
    expect(await reader.backfillNow()).toBe(2);
    await until(() => lineLoad().waiting === 2);
    // The edit's reading joins the line ahead of both backfilled ones.
    reader.readEdited("old");
    await until(() => lineLoad().waiting === 3);
    // One place: the edit's reading takes it, then the backfill's reading of
    // the same todo gives it up, so the other backfilled todo is read in it.
    held[0]();
    await until(() => sdk.prompts.length === 2);
    expect(sdk.prompts[0]).toContain("backfilled, then edited");
    expect(sdk.prompts[1]).toContain("backfilled alone");
    held.slice(1).forEach((release) => release());
    await until(() => lineLoad().running === 0 && lineLoad().waiting === 0);
    await new Promise((r) => setTimeout(r, 20));
    expect(sdk.prompts).toHaveLength(2);
  });
});
