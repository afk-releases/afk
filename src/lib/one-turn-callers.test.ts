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

/** A board holding `todos` by id, which a test may rewrite while a reading waits. */
function aBoard(todos: Map<string, Todo>) {
  return {
    getTodo: async (id: string) => todos.get(id) ?? null,
    getProduct: async () => null,
    targetsOf: async () => [],
    setTodoReading: async () => undefined,
    setWaitReading: async () => undefined,
    filedText: async (t: Todo) => ({ title: t.title, body: t.body }),
    unread: async () => [],
    recordClassifierSpend: async () => undefined,
    accountForProduct: async () => account,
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
    const reading = reader.readQueued("1", false);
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
    const todos = new Map([
      ["old", aTodo("old", "backfilled")],
      ["new", aTodo("new", "just edited")],
    ]);
    wire(aBoard(todos));
    const held = await fillLine();
    const backfilled = reader.readQueued("old", true);
    await until(() => lineLoad().waiting === 1);
    const edited = reader.readQueued("new", false);
    await until(() => lineLoad().waiting === 2);
    held[0]();
    await edited;
    expect(sdk.prompts.map((p) => (p.includes("just edited") ? "edit" : "backfill"))).toEqual(["edit"]);
    held[1]();
    await backfilled;
    expect(sdk.prompts.map((p) => (p.includes("just edited") ? "edit" : "backfill"))).toEqual(["edit", "backfill"]);
  });
});
