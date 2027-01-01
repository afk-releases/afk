import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import type { Account } from "./domain/clients";

/*
 * AFK-15132: a boot's reads wait for the model catalogue's CLI to be asked,
 * through the catalogue's own warm. The SDK, a session's launch, a Kiro
 * seat and the board's account are stood in for: each case says which of
 * them answers, and reads whether the wait has opened.
 */
const world = vi.hoisted(() => ({
  account: null as null | (() => Promise<unknown>),
  launch: null as null | (() => Promise<unknown>),
  seat: null as null | (() => Promise<unknown>),
  answer: null as null | (() => Promise<unknown>),
  asked: 0,
  launches: 0,
}));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => {
    world.asked += 1;
    return { supportedModels: () => world.answer!(), close: () => {} };
  },
}));
vi.mock("./session-launch", () => ({
  sessionLaunch: async () => {
    world.launches += 1;
    await world.launch?.();
    return { env: {}, settings: {} };
  },
}));
vi.mock("./kiro-catalogue", () => ({ readSeatModels: () => world.seat!(), holdSeat: (_: unknown, models: unknown) => models }));
vi.mock("./model-catalogue", async (original) => ({ ...(await original<typeof import("./model-catalogue")>()), catalogueAccount: () => world.account!() }));

const { catalogueFirst } = await import("./catalogue-first");
const { warmModels } = await import("./model-list");
const { memoOf, rememberModels } = await import("./model-catalogue");

const model = (value: string) => ({ value, displayName: value, description: "" }) as ModelInfo;
/** Longer than any case here runs: a wait that opens under it opened by itself, never at the bound. */
const NEVER_MS = 60_000;

let made = 0;
/** The board's account for one case, never asked before. */
function account(provider: string): string {
  const id = `catalogue-first-${++made}`;
  world.account = async () => ({ id, name: id, provider }) as unknown as Account;
  return id;
}

/** A promise a case settles when it says so. */
function latch<T = void>() {
  let open!: (value: T) => void;
  const held = new Promise<T>((resolve) => (open = resolve));
  return { held, open };
}

/** The wait over the real warm, and whether it has opened and the warm has ended. */
function begin(boundMs: number) {
  const seen = { open: false, warmed: false };
  const wait = catalogueFirst(async (asked) => {
    try {
      await warmModels(asked);
    } finally {
      seen.warmed = true;
    }
  }, boundMs).then(() => void (seen.open = true));
  return { seen, wait };
}

afterEach(() => {
  world.account = world.launch = world.seat = world.answer = null;
  world.asked = world.launches = 0;
  vi.useRealTimers();
});

describe("a boot's reads wait for the catalogue's CLI to be asked (AFK-15132)", () => {
  it("opens once the CLI is asked, before it answers, and not while its launch is under way", async () => {
    const id = account("subscription");
    const launch = latch();
    const answer = latch<ModelInfo[]>();
    world.launch = () => launch.held;
    world.answer = () => answer.held;
    const { seen, wait } = begin(NEVER_MS);
    await vi.waitFor(() => expect(world.launches).toBe(1));
    expect(seen).toEqual({ open: false, warmed: false });

    launch.open();
    await wait;
    expect(world.asked).toBe(1);
    expect(seen.warmed).toBe(false);

    // The warm it left running still ends, and is kept.
    answer.open([model("new")]);
    await vi.waitFor(() => expect(seen.warmed).toBe(true));
    expect(memoOf(id)?.models).toEqual([model("new")]);
  });

  it("opens at the bound, and not before, where the launch never settles", async () => {
    account("subscription");
    world.launch = () => new Promise(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { seen, wait } = begin(1_000);
    await vi.advanceTimersByTimeAsync(999);
    expect(world.launches).toBe(1);
    expect(seen.open).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await wait;
    expect(world.asked).toBe(0);
    expect(seen.warmed).toBe(false);
  });

  it("opens as the fetch ends where its launch throws", async () => {
    account("subscription");
    world.launch = async () => {
      throw new Error("the account's token could not be read");
    };
    const { wait } = begin(NEVER_MS);
    await wait;
    expect(world.launches).toBe(1);
    expect(world.asked).toBe(0);
  });

  it("opens at once where the catalogue is already held", async () => {
    rememberModels(account("subscription"), [model("held")]);
    const { wait } = begin(NEVER_MS);
    await wait;
    expect(world.launches).toBe(0);
  });

  it("opens as a Kiro account's seat answers, which asks no CLI", async () => {
    account("kiro");
    const seat = latch<ModelInfo[]>();
    const reading = latch();
    world.seat = () => (reading.open(), seat.held);
    const { seen, wait } = begin(NEVER_MS);
    await reading.held;
    expect(seen.open).toBe(false);
    seat.open([model("seat")]);
    await wait;
    expect(world.asked).toBe(0);
  });

  it("opens where the warm rejects, as on a board whose account can't be read", async () => {
    world.account = async () => {
      throw new Error("the store is down");
    };
    const { seen, wait } = begin(NEVER_MS);
    await wait;
    expect(seen.warmed).toBe(true);
  });

  it("leaves no timer once it opens", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await catalogueFirst(async (asked) => asked(), NEVER_MS);
    expect(vi.getTimerCount()).toBe(0);
  });
});
