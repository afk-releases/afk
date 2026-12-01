// @vitest-environment jsdom
//
// AFK-4644: a todo's acts from a menu, which closes as it is pressed, say
// the act's word on every row drawing the todo until afk answers, through
// todo-press's store, and a second press meanwhile sends nothing.

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ListedTodo } from "@/lib/domain/todos";

const sent: string[] = [];
let release = () => {};
// Where set, a press goes through the real sender, to a `fetch` the test stubs (AFK-4706).
const through = { real: false };

vi.mock("@/lib/client-data", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/client-data")>();
  return {
    ...real,
    mutate: (url: string, opts: Parameters<typeof real.mutate>[1]) => {
      sent.push(url);
      if (through.real) return real.mutate(url, opts);
      return new Promise((resolve) => (release = () => resolve({ ok: true, status: 200, data: {} })));
    },
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }) }));
vi.mock("./SessionPane", () => ({ useSessionUrlState: () => [null, () => {}] }));

const { useTodoActions } = await import("./useTodoActions");
const { failTodo, useTodoFailure, useTodoPress } = await import("./todo-press");

const todo = { id: "t1", ref: "FIX-1", productId: "p1" } as ListedTodo;

afterEach(() => {
  cleanup();
  failTodo("FIX-1", null);
  sent.length = 0;
  through.real = false;
  vi.unstubAllGlobals();
});

describe("a todo's acts while afk works on them", () => {
  it.each([
    ["ice", (a: ReturnType<typeof useTodoActions>) => a.ice(todo, true), "Icing…"],
    ["thaw", (a: ReturnType<typeof useTodoActions>) => a.ice(todo, false), "Thawing…"],
    ["schedule", (a: ReturnType<typeof useTodoActions>) => a.schedule(todo, "2026-12-01"), "Scheduling…"],
    ["ice its row", (a: ReturnType<typeof useTodoActions>) => a.iceRow(todo), "Icing…"],
    ["cut a need", (a: ReturnType<typeof useTodoActions>) => a.cutNeed(todo, "FIX-2"), "Cutting FIX-2…"],
    ["take it off Activity", (a: ReturnType<typeof useTodoActions>) => a.leaveActivity(todo), "Taking it off Activity…"],
  ] as const)("%s reads its word until afk answers, and takes no second press", async (_, press, word) => {
    const onChanged = vi.fn();
    const { result } = renderHook(() => ({ actions: useTodoActions(onChanged), word: useTodoPress("FIX-1") }));
    let out: Promise<unknown> = Promise.resolve();
    act(() => {
      out = press(result.current.actions);
    });
    expect(result.current.word).toBe(word);
    await act(async () => {
      await press(result.current.actions);
    });
    expect(sent).toHaveLength(1);
    await act(async () => {
      release();
      await out;
    });
    expect(result.current.word).toBeNull();
    expect(onChanged).toHaveBeenCalledOnce();
  });
});

// AFK-4706: ⋯ Done, Won't do and Reopen say their failure in failureLine's words,
// on every row that draws the todo rather than in the browser's alert() (AFK-11246).
describe("a todo's close or reopen that fails", () => {
  it.each([
    ["Done", "closed", "done"],
    ["Won't do", "closed", "wont_do"],
    ["Reopen", "open", undefined],
  ] as const)("%s says a door's 504 in afk's words alone, and unlocks", async (_, state, outcome) => {
    through.real = true;
    const said = vi.fn();
    vi.stubGlobal("alert", said);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("upstream request timeout", { status: 504, headers: { "content-type": "text/plain" } })));
    const { result } = renderHook(() => ({ actions: useTodoActions(() => {}), word: useTodoPress("FIX-1"), failed: useTodoFailure("FIX-1") }));
    await act(async () => {
      await result.current.actions.setState(todo, state, outcome);
    });
    expect(result.current.failed).toBe("afk answered 504: upstream request timeout. It may still go through.");
    expect(said).not.toHaveBeenCalled();
    expect(result.current.word).toBeNull();
  });

  it("says afk couldn't be reached where the close never reaches afk, and unlocks", async () => {
    through.real = true;
    const said = vi.fn();
    vi.stubGlobal("alert", said);
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Load failed"))));
    const { result } = renderHook(() => ({ actions: useTodoActions(() => {}), word: useTodoPress("FIX-1"), failed: useTodoFailure("FIX-1") }));
    await act(async () => {
      await result.current.actions.setState(todo, "closed", "done");
    });
    expect(result.current.failed).toBe("Couldn't close it: afk couldn't be reached.");
    expect(said).not.toHaveBeenCalled();
    expect(result.current.word).toBeNull();
  });
});

// AFK-11246: every act from the menu words its failure for the todo's rows, and the next press clears it.
describe("a todo's act that fails", () => {
  type Actions = ReturnType<typeof useTodoActions>;
  it.each([
    ["ice", (a: Actions) => a.ice(todo, true), "Could not ice it"],
    ["thaw", (a: Actions) => a.ice(todo, false), "Could not thaw it"],
    ["schedule", (a: Actions) => a.schedule(todo, "2026-12-01"), "Could not schedule it"],
    ["surface", (a: Actions) => a.schedule(todo, null), "Could not surface it"],
    ["lift the stop", (a: Actions) => a.liftStop(todo), "Could not lift the stop"],
    ["mark a milestone", (a: Actions) => a.milestone(todo, true), "Could not make it a milestone"],
    ["clear the milestone", (a: Actions) => a.milestone(todo, false), "Could not clear the milestone"],
    ["place the item", (a: Actions) => a.placeItem(todo, "todo:FIX-1", { kind: "top" } as never), "Could not place FIX-1"],
    ["place its row", (a: Actions) => a.ready(todo, true), "Could not place FIX-1"],
    ["take its row out", (a: Actions) => a.ready(todo, false), "Could not take FIX-1 out of your order"],
    ["ice its row", (a: Actions) => a.iceRow(todo), "Could not ice FIX-1's row"],
    ["thaw its row", (a: Actions) => a.thawRow(todo), "Could not thaw FIX-1's row"],
    ["start a session", (a: Actions) => a.startSession(todo, "do"), "Could not start a session on FIX-1"],
    ["cut a need", (a: Actions) => a.cutNeed(todo, "FIX-2"), "Could not cut FIX-2"],
    ["take it off Activity", (a: Actions) => a.leaveActivity(todo), "Could not take FIX-1 off Activity"],
  ] as const)("%s reads its failure on the todo, with no dialog, until the next press", async (_, press, what) => {
    through.real = true;
    const said = vi.fn();
    vi.stubGlobal("alert", said);
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Load failed"))));
    const { result } = renderHook(() => ({ actions: useTodoActions(() => {}), failed: useTodoFailure("FIX-1") }));
    await act(async () => {
      await press(result.current.actions);
    });
    expect(result.current.failed).toBe(`${what}: afk couldn't be reached.`);
    expect(said).not.toHaveBeenCalled();
    // Pressed again, the line goes as the press is made.
    through.real = false;
    let out: Promise<unknown> = Promise.resolve();
    act(() => {
      out = press(result.current.actions);
    });
    expect(result.current.failed).toBeNull();
    await act(async () => {
      release();
      await out;
    });
    expect(result.current.failed).toBeNull();
  });

  // The epic's Place reads its refused step beside the press as well as on the row.
  it("readyMany gives the refused step's line and stops there, or null where every step lands", async () => {
    through.real = true;
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Load failed"))));
    const other = { id: "t2", ref: "FIX-2", productId: "p1" } as ListedTodo;
    const steps = [{ todo, with: [] }, { todo: other, with: [] }];
    const { result } = renderHook(() => useTodoActions(() => {}));
    let failed: string | null = "";
    await act(async () => {
      failed = await result.current.readyMany(steps, true);
    });
    expect({ failed, sent: sent.length }).toEqual({ failed: "Could not place FIX-1: afk couldn't be reached.", sent: 1 });
    through.real = false;
    let out: Promise<string | null> = Promise.resolve(null);
    act(() => {
      out = result.current.readyMany([steps[0]], true);
    });
    await act(async () => {
      release();
      failed = await out;
    });
    expect(failed).toBeNull();
  });

  it("holds the act's word until the read the press starts lands", async () => {
    let caughtUp: () => void = () => {};
    const onChanged = () => new Promise<void>((r) => (caughtUp = r));
    const { result } = renderHook(() => ({ actions: useTodoActions(onChanged), word: useTodoPress("FIX-1") }));
    let out: Promise<unknown> = Promise.resolve();
    act(() => {
      out = result.current.actions.ice(todo, true);
    });
    await act(async () => release());
    // afk has answered, and the read hasn't landed: the word stands.
    expect(result.current.word).toBe("Icing…");
    await act(async () => {
      caughtUp();
      await out;
    });
    expect(result.current.word).toBeNull();
  });
});
