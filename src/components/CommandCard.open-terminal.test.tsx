// @vitest-environment jsdom
//
// AFK-6420. With one of the person's own terminals open at the card's place,
// Open in terminal places the command there rather than opening a new tab,
// and the links row offers Open in a new terminal (state B). Where that
// terminal isn't free the card waits for an empty prompt (state F), and each
// way the wait ends behaves as AFK-6394's plan's *How F ends* says. A card
// reloaded finds the terminal its command went to, and Place it again
// follows the same rule.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Shell } from "./terminal-types";

type Listing = { shells: Shell[]; hub?: boolean; ownTerminal?: boolean; cloud?: { state: "ready"; idleClosedAt: null } };

const store = vi.hoisted(() => {
  let listing: Listing = { shells: [] };
  const subs = new Set<() => void>();
  return {
    get: () => listing,
    set: (next: Listing) => {
      listing = next;
      for (const s of subs) s();
    },
    subscribe: (cb: () => void) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
  };
});
const drawer = vi.hoisted(() => ({ openShell: vi.fn(), followOpen: vi.fn(), onTop: null as string | null }));

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: useSyncExternalStore(store.subscribe, store.get), refresh: async () => {} }),
}));
vi.mock("./TerminalDrawer", async (actual) => ({
  ...(await actual<typeof import("./TerminalDrawer")>()),
  useTerminalDrawer: () => ({ open: false, ...drawer }),
}));

const { default: CommandCard } = await import("./CommandCard");
const { forgetWarmUps } = await import("@/lib/cloud-warm");

const input = {
  title: "Sign in to the fixture registry",
  why: "The push needs a token only you hold.",
  command: "docker login registry.example.com -u fixture",
  repo: "fixture-repo",
  productId: "fixture-product",
  ref: "FIX-1",
};
const AT = "fixture-product/fixture-repo";
const WAITING = "Waiting for an empty prompt: let what's running finish or exit it, or press Ctrl-C.";

const terminal = (over: Partial<Shell>): Shell => ({
  id: "shell-1",
  label: "fixture-repo",
  note: null,
  cwd: "/home/fixture/fixture-product/fixture-repo",
  createdAt: "2026-11-20T08:00:00.000Z",
  exited: null,
  viewers: 1,
  requestId: null,
  placed: null,
  placing: false,
  at: AT,
  free: true,
  placedFor: [],
  ...over,
});

let posted: Record<string, unknown>[];
let reply: (body: Record<string, unknown>) => Response;
const pressed = () => posted.filter((b) => b.warm !== true);

beforeEach(() => {
  posted = [];
  forgetWarmUps();
  drawer.openShell.mockReset();
  drawer.followOpen.mockReset();
  drawer.onTop = null;
  store.set({ shells: [], hub: true, ownTerminal: true, cloud: { state: "ready", idleClosedAt: null } });
  reply = (body) =>
    body.into
      ? Response.json({ shell: terminal({ id: String(body.into), placedFor: ["req-1"], placed: { by: "FIX-1" }, free: false }) })
      : Response.json({ open: { id: "req-1", startedAt: "s1", step: null, failed: null, shellId: null } }, { status: 202 });
  globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    posted.push(body);
    return reply(body);
  }) as unknown as typeof fetch;
});
afterEach(cleanup);

const list = (shells: Shell[]) => act(() => store.set({ ...store.get(), shells }));
const card = () => render(<CommandCard requestId="req-1" input={input} folded={false} onToggleFold={() => {}} onResolve={async () => "sent"} />);
const click = (name: string) => act(async () => fireEvent.click(screen.getByRole("button", { name })));
const busy = () => {
  reply = (body) =>
    body.into ? Response.json({ busy: true, error: "that terminal isn't at an empty prompt" }, { status: 409 }) : Response.json({ open: { id: "req-1", startedAt: "s1", step: null, failed: null, shellId: null } }, { status: 202 });
};

describe("state B: a terminal open at the card's place (AFK-6420)", () => {
  it("offers Open in a new terminal under the buttons", () => {
    store.set({ ...store.get(), shells: [terminal({})] });
    card();
    expect(screen.getByRole("button", { name: "Open in terminal" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open in a new terminal" })).toBeTruthy();
  });

  it.each([
    ["no terminal open", [] as Shell[]],
    ["a terminal at another place", [terminal({ at: "fixture-product/" })]],
    ["a terminal whose agent can't say it is free", [terminal({ free: undefined, at: undefined })]],
    ["a terminal that exited", [terminal({ exited: { code: 0, signal: 0, at: "2026-11-20T08:05:00.000Z" } })]],
    ["a session's pod's terminal", [terminal({ at: undefined, free: undefined, note: "the session's pod: it can read what you type" })]],
  ])("shows state A with %s, and the press opens a new terminal as on main", async (_why, shells) => {
    store.set({ ...store.get(), shells });
    card();
    expect(screen.queryByRole("button", { name: "Open in a new terminal" })).toBeNull();
    await click("Open in terminal");
    expect(pressed()).toEqual([expect.objectContaining({ background: true, place: input.command })]);
    expect(pressed()[0].into).toBeUndefined();
  });
});

describe("Open in terminal into the open terminal (AFK-6420)", () => {
  it("places the command there, naming the card's ref, and opens no new tab", async () => {
    store.set({ ...store.get(), shells: [terminal({})] });
    card();
    await click("Open in terminal");
    expect(pressed()).toEqual([expect.objectContaining({ into: "shell-1", place: input.command, requestId: "req-1", placedBy: "FIX-1", note: "for FIX-1" })]);
    expect(pressed()[0].background).toBeUndefined();
    expect(drawer.followOpen).not.toHaveBeenCalled();
    expect(drawer.openShell).toHaveBeenCalledWith("shell-1");
    await list([terminal({ placedFor: ["req-1"], placed: { by: "FIX-1" }, free: false })]);
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
  });

  it("takes the drawer's top tab where it is at the card's place", async () => {
    drawer.onTop = "shell-1";
    store.set({ ...store.get(), shells: [terminal({}), terminal({ id: "shell-2", createdAt: "2026-11-20T09:00:00.000Z" })] });
    card();
    await click("Open in terminal");
    expect(pressed()[0].into).toBe("shell-1");
  });

  it("else the one at that place opened last", async () => {
    drawer.onTop = "shell-elsewhere";
    store.set({
      ...store.get(),
      shells: [terminal({}), terminal({ id: "shell-2", createdAt: "2026-11-20T09:00:00.000Z" }), terminal({ id: "shell-elsewhere", at: "other/" })],
    });
    card();
    await click("Open in terminal");
    expect(pressed()[0].into).toBe("shell-2");
  });
});

describe("state F: waiting for an empty prompt (AFK-6420)", () => {
  async function waitingCard() {
    busy();
    store.set({ ...store.get(), shells: [terminal({ free: false })] });
    const view = card();
    await click("Open in terminal");
    return view;
  }

  it("says so, links Show the terminal and Open in a new terminal, and opens that terminal", async () => {
    await waitingCard();
    expect(screen.getByText(WAITING)).toBeTruthy();
    expect(screen.getByText("in the terminal")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show the terminal" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open in a new terminal" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    expect(drawer.openShell).toHaveBeenCalledWith("shell-1");
    drawer.openShell.mockReset();
    await click("Show the terminal");
    expect(drawer.openShell).toHaveBeenCalledWith("shell-1");
  });

  it("1. the terminal turns free: the command lands", async () => {
    await waitingCard();
    reply = (body) => Response.json({ shell: terminal({ id: String(body.into), placedFor: ["req-1"], free: false }) });
    await act(async () => store.set({ ...store.get(), shells: [terminal({ free: true })] }));
    expect(pressed().map((b) => b.into)).toEqual(["shell-1", "shell-1"]);
    await list([terminal({ placedFor: ["req-1"], placed: { by: "FIX-1" }, free: false })]);
    expect(screen.queryByText(WAITING)).toBeNull();
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
  });

  it("1. a list that says it is still busy asks nothing", async () => {
    await waitingCard();
    await list([terminal({ free: false, viewers: 2 })]);
    expect(pressed()).toHaveLength(1);
    expect(screen.getByText(WAITING)).toBeTruthy();
  });

  it.each([
    ["exits", [terminal({ free: false, exited: { code: 0, signal: 0, at: "2026-11-20T08:05:00.000Z" } })]],
    ["closes, from another browser or after an hour idle", [] as Shell[]],
  ])("2. the terminal %s: the card opens a new terminal at its place", async (_why, shells) => {
    await waitingCard();
    await act(async () => store.set({ ...store.get(), shells }));
    expect(pressed().at(-1)).toEqual(expect.objectContaining({ background: true, place: input.command, requestId: "req-1" }));
    expect(screen.queryByText(WAITING)).toBeNull();
  });

  it("3. Open in a new terminal opens one at the card's place", async () => {
    await waitingCard();
    await click("Open in a new terminal");
    expect(pressed().at(-1)).toEqual(expect.objectContaining({ background: true, place: input.command }));
    expect(pressed().at(-1)?.into).toBeUndefined();
    expect(screen.queryByText(WAITING)).toBeNull();
  });

  it("4. the card answered elsewhere leaves the slot, and nothing lands then or later", async () => {
    const view = await waitingCard();
    view.unmount();
    await act(async () => store.set({ ...store.get(), shells: [terminal({ free: true })] }));
    expect(pressed()).toHaveLength(1);
  });

  it("5. a reload lands nothing, and shows B again", async () => {
    const view = await waitingCard();
    view.unmount();
    card();
    await act(async () => store.set({ ...store.get(), shells: [terminal({ free: true })] }));
    expect(pressed()).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Open in a new terminal" })).toBeTruthy();
    expect(screen.queryByText(WAITING)).toBeNull();
  });

  it("another browser showing the card placed it first: this one shows it placed", async () => {
    await waitingCard();
    await list([terminal({ free: false, placedFor: ["req-1"], placed: { by: "FIX-1" } })]);
    expect(pressed()).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
  });
});

describe("a card finds its terminal, and Place it again (AFK-6420)", () => {
  it("reloaded, or in a second browser, it finds the terminal its command went to and shows it placed", () => {
    store.set({ ...store.get(), shells: [terminal({ free: false, placedFor: ["req-0", "req-1"], placed: { by: "FIX-1" } })] });
    card();
    expect(screen.getByText("in the terminal")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
    expect(pressed()).toHaveLength(0);
  });

  it("Place it again goes into the open terminal at the card's place, as a fresh press", async () => {
    store.set({ ...store.get(), shells: [terminal({ placedFor: ["req-1"] })] });
    card();
    await click("Place it again");
    expect(pressed()).toEqual([expect.objectContaining({ into: "shell-1", again: true })]);
  });

  it("Place it again waits where that terminal is busy, and another placement of this card doesn't end it", async () => {
    busy();
    store.set({ ...store.get(), shells: [terminal({ free: false, placedFor: ["req-1"] })] });
    card();
    await click("Place it again");
    expect(screen.getByText(WAITING)).toBeTruthy();
    await list([terminal({ free: false, placedFor: ["req-1"], viewers: 2 })]);
    expect(screen.getByText(WAITING)).toBeTruthy();
  });

  it("Place it again with no terminal at the card's place opens a new one, as on main", async () => {
    store.set({ ...store.get(), shells: [terminal({ requestId: "req-1", at: null, free: undefined, placedFor: undefined })] });
    card();
    await click("Place it again");
    expect(pressed()).toEqual([expect.objectContaining({ background: true })]);
  });
});
