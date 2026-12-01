// @vitest-environment jsdom
//
// AFK-4624. On a hub, Open in terminal is answered at once: the card opens
// the terminal on a tab for the open, says the step the open is at, then goes
// on to "Putting it at the prompt…" and Done once the shell is listed. A
// failed start, or none in four minutes, says so with Place it again, and a
// reply that isn't afk's JSON is put in words. A Mac still answers with the
// shell, and the card opens it as before. On a hub the card also warms its
// terminal on mount (AFK-4625), so a press is read as the POST after that.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudOpen } from "./TerminalDrawer";
import type { Shell } from "./terminal-types";

type Listing = { shells: Shell[]; hub?: boolean; ownTerminal?: boolean; cloud?: { state: "ready" | "starting"; idleClosedAt: null }; opens?: CloudOpen[] };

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
const drawer = vi.hoisted(() => ({ openShell: vi.fn(), followOpen: vi.fn() }));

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

const shell: Shell = {
  id: "shell-1",
  label: "fixture-repo",
  note: "for FIX-1",
  cwd: "/home/fixture/fixture-repo",
  createdAt: "2026-10-20T08:00:00.000Z",
  exited: null,
  viewers: 1,
  requestId: "req-1",
  placed: { by: "FIX-1" },
  placing: true,
};

let posted: Record<string, unknown>[];
let reply: () => Promise<Response>;

beforeEach(() => {
  posted = [];
  // Each case is a page just loaded, so its card warms once (AFK-4625).
  forgetWarmUps();
  drawer.openShell.mockReset();
  drawer.followOpen.mockReset();
  store.set({ shells: [], hub: true, ownTerminal: true, cloud: { state: "ready", idleClosedAt: null } });
  reply = async () => Response.json({ open: { id: "req-1", startedAt: "s1", step: null, failed: null, shellId: null } }, { status: 202 });
  globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    posted.push(JSON.parse(String(init?.body)));
    return await reply();
  }) as unknown as typeof fetch;
});
afterEach(cleanup);

const open = (over: Partial<CloudOpen>) => ({ id: "req-1", startedAt: "s1", step: null, failed: null, shellId: null, ...over });
const list = (over: Partial<Listing>) => act(() => store.set({ ...store.get(), ...over }));

async function press() {
  render(<CommandCard requestId="req-1" input={input} folded={false} onToggleFold={() => {}} onResolve={async () => "sent"} />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open in terminal" })));
}

describe("Open in terminal on a hub (AFK-4624)", () => {
  it("says where the command runs before it is opened (AFK-6416)", () => {
    render(<CommandCard requestId="req-1" input={input} folded={false} onToggleFold={() => {}} onResolve={async () => "sent"} />);
    expect(screen.getByText("It runs in your terminal, which reaches no Mac.")).toBeTruthy();
  });

  it("asks to be answered at once, opens the terminal on the open's tab, and says each step", async () => {
    await press();
    // The card warmed its terminal on mount (AFK-4625); the press is the POST after it.
    expect(posted[0]).toEqual({ productId: input.productId, repo: input.repo, warm: true });
    expect(posted.filter((b) => b.warm !== true)).toEqual([expect.objectContaining({ background: true, requestId: "req-1", place: input.command })]);
    expect(drawer.followOpen).toHaveBeenCalledWith({ id: "req-1", startedAt: "s1", step: null, failed: null, shellId: null }, { label: "fixture-repo", note: "for FIX-1" });
    expect(screen.getByText("Starting your terminal…")).toBeTruthy();
    await list({ opens: [open({ step: { kind: "pod" } })] });
    expect(screen.getByText("Setting up your terminal…")).toBeTruthy();
    await list({ opens: [open({ step: { kind: "repo", repo: "fixture-repo" } })] });
    expect(screen.getByText("Bringing fixture-repo up to main…")).toBeTruthy();
    await list({ opens: [open({ step: { kind: "shell" } })] });
    expect(screen.getByText("Opening your terminal…")).toBeTruthy();
  });

  it("goes on to Putting it at the prompt, then Done and Didn't run it, once the shell is listed", async () => {
    await press();
    await list({ shells: [shell], opens: [open({ step: { kind: "shell" }, shellId: "shell-1" })] });
    expect(screen.getByText("Putting it at the prompt…")).toBeTruthy();
    await list({ shells: [{ ...shell, placing: false }] });
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Didn't run it" })).toBeTruthy();
  });

  it("says why a start failed, with Place it again", async () => {
    await press();
    await list({ opens: [open({ step: { kind: "pod" }, failed: "this hub has no image for terminals" })] });
    expect(screen.getByText("Your terminal didn't start: this hub has no image for terminals.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Place it again" })).toBeTruthy();
    expect(screen.queryByText(/Starting your terminal/)).toBeNull();
  });

  it("ignores an earlier press's failure listed under the same id", async () => {
    store.set({ ...store.get(), opens: [open({ startedAt: "s0", failed: "an older failure" })] });
    await press();
    expect(screen.queryByText(/an older failure/)).toBeNull();
    expect(screen.getByText("Starting your terminal…")).toBeTruthy();
  });

  it("says the shell didn't start after four minutes with none", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"], shouldAdvanceTime: true });
    try {
      await press();
      await act(async () => void vi.advanceTimersByTime(4 * 60 * 1000));
      expect(screen.getByText("Your terminal didn't start within four minutes.")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Place it again" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  /* AFK-8997: a wait for room lasts until another person's terminal ends, and the four minutes count from its end. */
  it("says it waits for room for as long as the open does, then gives the start its four minutes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
    try {
      await press();
      await list({ opens: [open({ step: { kind: "room" } })] });
      expect(screen.getByText("Waiting for room: every terminal the hub's node has room for is open. Yours starts when another person's ends.")).toBeTruthy();
      for (let i = 0; i < 4; i++) {
        await act(async () => void vi.advanceTimersByTime(3 * 60 * 1000));
        await list({ opens: [open({ step: { kind: "room" } })] });
      }
      expect(screen.queryByText("Your terminal didn't start within four minutes.")).toBeNull();
      await list({ opens: [open({ step: { kind: "pod" } })] });
      expect(screen.getByText("Setting up your terminal…")).toBeTruthy();
      await act(async () => void vi.advanceTimersByTime(3 * 60 * 1000));
      expect(screen.queryByText("Your terminal didn't start within four minutes.")).toBeNull();
      await act(async () => void vi.advanceTimersByTime(60 * 1000));
      expect(screen.getByText("Your terminal didn't start within four minutes.")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("puts the door's plain-text 504 in afk's words", async () => {
    reply = async () => new Response("upstream request timeout", { status: 504, headers: { "content-type": "text/plain" } });
    await press();
    expect(screen.getByText("afk answered 504: upstream request timeout. It may still go through.")).toBeTruthy();
    expect(screen.queryByText(/did not match the expected pattern/)).toBeNull();
  });

  it("says afk couldn't be reached where the request never got there", async () => {
    reply = async () => {
      throw new TypeError("Load failed");
    };
    await press();
    expect(screen.getByText("afk couldn't be reached.")).toBeTruthy();
  });

  it("opens the shell a Mac answers with, as before", async () => {
    reply = async () => Response.json({ shell: { ...shell, requestId: "req-1" } });
    await press();
    expect(drawer.openShell).toHaveBeenCalledWith("shell-1");
    expect(drawer.followOpen).not.toHaveBeenCalled();
    expect(screen.getByText("Putting it at the prompt…")).toBeTruthy();
  });
});
