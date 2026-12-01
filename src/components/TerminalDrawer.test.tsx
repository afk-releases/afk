// @vitest-environment jsdom
//
// AFK-1603. A shell still opening used to say so above whichever tab was
// open: a second shell's "Starting your terminal" or its refusal read as
// the open tab's own. Now + opens a tab at once and that tab says it, in the
// drawer and in the phone sheet alike, and the tab that was open is left
// alone.
//
// xterm, the splitter and the app's providers are stood in for: what is
// under test is the provider's state and what each chrome draws from it.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./TerminalView", () => ({
  default: ({ shellId, hidden }: { shellId: string; hidden: boolean }) =>
    hidden ? null : <div data-testid="view">{shellId}</div>,
}));
vi.mock("./Splitter", () => ({ useSplitter: () => ({ separator: null, panelRef: null, size: 300 }) }));
vi.mock("./SightProvider", () => ({ useSight: () => ({}) }));
vi.mock("@/lib/sight", () => ({ adminAll: () => true }));
// The live channel's callback, so a test can stand in for the hub's nudge.
const live = vi.hoisted(() => ({ nudge: null as null | (() => unknown) }));
vi.mock("@/lib/live-client", () => ({
  useLive: (cb: (() => unknown) | null) => {
    if (cb) live.nudge = cb;
    return true;
  },
}));
vi.mock("./ScopeProvider", () => ({ useScope: () => ({ scope: { kind: "all" } }) }));
vi.mock("next/navigation", () => ({ usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));

import TerminalDrawer, { TerminalDrawerProvider, TerminalRailButton } from "./TerminalDrawer";
import { expectAccessible } from "./test-a11y";
import { expectFailureLine, FAILURES } from "./test-failures";
import TerminalSheet, { TerminalHeaderButton } from "./TerminalSheet";
import type { Shell } from "./terminal-types";

const existing: Shell = {
  id: "sh1",
  label: "fixture-1",
  note: null,
  cwd: "/work",
  createdAt: "2026-10-20T08:00:00.000Z",
  exited: null,
  viewers: 1,
  requestId: null,
  placed: null,
  placing: false,
};

let post: { resolve: (r: Response) => void } | null;
let posted: Record<string, unknown>[];
let deleted: string[];
let listing: { shells: Shell[]; hub?: boolean; ownTerminal?: boolean; cloud?: { state: string; idleClosedAt: null }; opens?: unknown[] };
/** A refusal the list answers in afk's words in place of the list, where set. */
let listRefusal: string | null;
/** How the list's read fails otherwise, where set: the door's 504, or no answer (AFK-8509). */
let listFailure: (() => Promise<Response>) | null;

function stub(wide: boolean) {
  post = null;
  posted = [];
  deleted = [];
  listing = { shells: [existing], hub: true, ownTerminal: true, cloud: { state: "starting", idleClosedAt: null } };
  listRefusal = null;
  listFailure = null;
  localStorage.clear();
  if (wide) localStorage.setItem("afk:terminal-open", "true");
  localStorage.setItem("afk:terminal-active", "sh1");
  window.matchMedia = ((query: string) => ({
    matches: wide,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posted.push(JSON.parse(String(init.body)));
      return await new Promise<Response>((resolve) => (post = { resolve }));
    }
    if (init?.method === "DELETE") {
      deleted.push(url);
      return Response.json({});
    }
    if (listFailure) return listFailure();
    if (listRefusal) return Response.json({ error: listRefusal }, { status: 503 });
    return Response.json(listing);
  }) as unknown as typeof fetch;
}

function answer(status: number, body: unknown) {
  return act(async () => post!.resolve(Response.json(body, { status })));
}

afterEach(cleanup);

describe("the drawer (AFK-1603)", () => {
  beforeEach(() => stub(true));

  it("opens a new shell's tab at once, and says its start there alone", async () => {
    render(
      <TerminalDrawerProvider>
        <TerminalDrawer />
      </TerminalDrawerProvider>,
    );
    await screen.findByText("fixture-1");
    expect(screen.queryByText(/Starting your terminal/)).toBeNull();

    fireEvent.click(screen.getByLabelText("New terminal"));
    await screen.findByText("home");
    expect(screen.getByText("Starting your terminal. The first one can take a minute.")).toBeTruthy();
    expect(screen.getByText("starting")).toBeTruthy();

    // The tab that was open says nothing of it.
    fireEvent.click(screen.getByText("fixture-1"));
    expect(screen.queryByText(/Starting your terminal/)).toBeNull();
    expect(screen.getByTestId("view").textContent).toBe("sh1");

    await answer(200, { shell: { ...existing, id: "sh2", label: "home", createdAt: "2026-10-20T09:00:00.000Z" } });
    expect(screen.getAllByText("home")).toHaveLength(1);
    fireEvent.click(screen.getByText("home"));
    expect(screen.getByTestId("view").textContent).toBe("sh2");
    expect(screen.queryByText(/Starting your terminal/)).toBeNull();
  });

  it("keeps a refusal in the refused tab until it is closed", async () => {
    render(
      <TerminalDrawerProvider>
        <TerminalDrawer />
      </TerminalDrawerProvider>,
    );
    await screen.findByText("fixture-1");
    fireEvent.click(screen.getByLabelText("New terminal"));
    await screen.findByText("home");
    await answer(409, { error: "FIX-39 has no live pod" });

    expect(screen.getByText("FIX-39 has no live pod")).toBeTruthy();
    expect(screen.getByText("refused")).toBeTruthy();
    fireEvent.click(screen.getByText("fixture-1"));
    expect(screen.queryByText("FIX-39 has no live pod")).toBeNull();

    fireEvent.click(screen.getByText("home"));
    expect(screen.getByText("FIX-39 has no live pod")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Close home"));
    expect(screen.queryByText("home")).toBeNull();
    expect(screen.queryByText("FIX-39 has no live pod")).toBeNull();
    // A refused start has no shell to end.
    expect(deleted).toEqual([]);
  });

  it("ends the shell a closed opening tab was waiting for", async () => {
    render(
      <TerminalDrawerProvider>
        <TerminalDrawer />
      </TerminalDrawerProvider>,
    );
    await screen.findByText("fixture-1");
    fireEvent.click(screen.getByLabelText("New terminal"));
    await screen.findByText("home");
    fireEvent.click(screen.getByLabelText("Close home"));
    await answer(200, { shell: { ...existing, id: "sh2", label: "home" } });
    await waitFor(() => expect(deleted).toEqual(["/api/terminal/sh2"]));
    expect(screen.queryByText("home")).toBeNull();
  });
});

/** The hub's nudge: the provider reads the list again. */
const nudge = () => act(async () => void (await live.nudge?.()));

describe("on a hub, a new tab follows its open (AFK-4624)", () => {
  beforeEach(() => stub(true));

  const drawer = () =>
    render(
      <TerminalDrawerProvider>
        <TerminalDrawer />
      </TerminalDrawerProvider>,
    );

  async function pressNew(): Promise<string> {
    await screen.findByText("fixture-1");
    fireEvent.click(screen.getByLabelText("New terminal"));
    await screen.findByText("home");
    expect(posted[0]).toMatchObject({ background: true });
    const id = posted[0].openId as string;
    await answer(202, { open: { id, startedAt: "s1", step: null, failed: null, shellId: null } });
    return id;
  }

  it("says each step, then swaps to its shell", async () => {
    drawer();
    const id = await pressNew();
    expect(screen.getByText("Starting your terminal. The first one can take a minute.")).toBeTruthy();
    listing.opens = [{ id, startedAt: "s1", step: { kind: "pod" }, failed: null, shellId: null }];
    await nudge();
    expect(screen.getByText("Starting your terminal: setting it up.")).toBeTruthy();
    listing.opens = [{ id, startedAt: "s1", step: { kind: "repo", repo: "afk" }, failed: null, shellId: null }];
    await nudge();
    expect(screen.getByText("Starting your terminal: bringing afk up to main.")).toBeTruthy();
    listing.opens = [{ id, startedAt: "s1", step: { kind: "shell" }, failed: null, shellId: null }];
    await nudge();
    expect(screen.getByText("Starting your terminal: opening it.")).toBeTruthy();
    const sh2 = { ...existing, id: "sh2", label: "home", createdAt: "2026-10-20T09:00:00.000Z" };
    listing.shells = [existing, sh2];
    listing.opens = [{ id, startedAt: "s1", step: { kind: "shell" }, failed: null, shellId: "sh2" }];
    await nudge();
    expect(screen.getAllByText("home")).toHaveLength(1);
    expect(screen.getByTestId("view").textContent).toBe("sh2");
    expect(screen.queryByText(/Starting your terminal/)).toBeNull();
  });

  it("says why its start failed in the tab's refused row", async () => {
    drawer();
    const id = await pressNew();
    listing.opens = [{ id, startedAt: "s1", step: { kind: "pod" }, failed: "this hub has no image for terminals", shellId: null }];
    await nudge();
    expect(screen.getByText("Your terminal didn't start: this hub has no image for terminals.")).toBeTruthy();
    expect(screen.getByText("refused")).toBeTruthy();
  });

  it("reads an earlier press of the same id as nothing", async () => {
    drawer();
    const id = await pressNew();
    listing.opens = [{ id, startedAt: "s0", step: null, failed: "an older failure", shellId: null }];
    await nudge();
    expect(screen.queryByText(/an older failure/)).toBeNull();
  });

  it("puts a reply that isn't JSON in words, never the browser's parser error", async () => {
    drawer();
    await screen.findByText("fixture-1");
    fireEvent.click(screen.getByLabelText("New terminal"));
    await screen.findByText("home");
    await act(async () =>
      post!.resolve(new Response("upstream request timeout", { status: 504, headers: { "content-type": "text/plain" } })),
    );
    expect(screen.getByText("afk answered 504: upstream request timeout. It may still go through.")).toBeTruthy();
  });

  it("gives up after four minutes with no shell", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"], shouldAdvanceTime: true });
    try {
      drawer();
      await pressNew();
      await act(async () => void vi.advanceTimersByTime(4 * 60 * 1000));
      expect(screen.getByText("Your terminal didn't start within four minutes.")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  /* AFK-8997: a wait for room lasts until another person's terminal ends, and the four minutes count from its end. */
  it("says the tab waits for room for as long as the open does, then gives the start its four minutes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"], shouldAdvanceTime: true });
    try {
      drawer();
      const id = await pressNew();
      listing.opens = [{ id, startedAt: "s1", step: { kind: "room" }, failed: null, shellId: null }];
      await nudge();
      for (let i = 0; i < 4; i++) {
        await act(async () => void vi.advanceTimersByTime(3 * 60 * 1000));
        await nudge();
      }
      expect(screen.queryByText("Your terminal didn't start within four minutes.")).toBeNull();
      expect(screen.getByText("Waiting for room: every terminal the hub's node has room for is open. Yours starts when another person's ends.")).toBeTruthy();
      listing.opens = [{ id, startedAt: "s1", step: { kind: "pod" }, failed: null, shellId: null }];
      await nudge();
      expect(screen.getByText("Starting your terminal: setting it up.")).toBeTruthy();
      await act(async () => void vi.advanceTimersByTime(3 * 60 * 1000));
      expect(screen.queryByText("Your terminal didn't start within four minutes.")).toBeNull();
      await act(async () => void vi.advanceTimersByTime(60 * 1000));
      expect(screen.getByText("Your terminal didn't start within four minutes.")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends the shell a closed tab's open brings", async () => {
    drawer();
    const id = await pressNew();
    fireEvent.click(screen.getByLabelText("Close home"));
    listing.shells = [existing, { ...existing, id: "sh2", label: "home" }];
    listing.opens = [{ id, startedAt: "s1", step: { kind: "shell" }, failed: null, shellId: "sh2" }];
    await nudge();
    await waitFor(() => expect(deleted).toEqual(["/api/terminal/sh2"]));
    expect(screen.queryByText("home")).toBeNull();
  });
});

describe("a list afk refuses in words (AFK-5442, AFK-8509)", () => {
  const silent = "no answer came from your terminals within 8 s";
  // The shared line, muted and role="status" in the problem strip's place (AFK-8509).
  const line = "Your terminals couldn't be read. no answer came from your terminals within 8 s";

  it("says why on the drawer's problem line, keeps its tabs, and clears once a list reads again", async () => {
    stub(true);
    render(
      <TerminalDrawerProvider>
        <TerminalDrawer />
      </TerminalDrawerProvider>,
    );
    await screen.findByText("fixture-1");
    listRefusal = silent;
    await nudge();
    expect(screen.getByText(line).getAttribute("role")).toBe("status");
    expect(screen.getByText(line).className).toContain("text-muted-foreground");
    expect(screen.getByText("fixture-1")).toBeTruthy();
    listRefusal = null;
    await nudge();
    expect(screen.queryByText(line)).toBeNull();
  });

  it("says why on the phone sheet's problem line too", async () => {
    stub(false);
    render(
      <TerminalDrawerProvider>
        <TerminalHeaderButton />
        <TerminalSheet />
      </TerminalDrawerProvider>,
    );
    fireEvent.click(screen.getByLabelText("Terminal"));
    await screen.findByTestId("view");
    listRefusal = silent;
    await nudge();
    expect(screen.getByText(line)).toBeTruthy();
    expect(screen.getByTestId("view").textContent).toBe("sh1");
  });
});

describe("a list whose read fails (AFK-8509)", () => {
  it.each(FAILURES)("fed $name before the first list, the drawer says why rather than opening bare, and lists once a read answers", async ({ reply, words }) => {
    stub(true);
    listFailure = reply;
    render(
      <TerminalDrawerProvider>
        <TerminalDrawer />
      </TerminalDrawerProvider>,
    );
    const line = await screen.findByText(`Your terminals couldn't be read. ${words}`);
    expectFailureLine(line);
    listFailure = null;
    await nudge();
    expect(await screen.findByText("fixture-1")).toBeTruthy();
    expect(screen.queryByText(/couldn't be read/)).toBeNull();
  });

  it.each(FAILURES)("fed $name over drawn tabs, the phone sheet says why and keeps them", async ({ reply, words }) => {
    stub(false);
    render(
      <TerminalDrawerProvider>
        <TerminalHeaderButton />
        <TerminalSheet />
      </TerminalDrawerProvider>,
    );
    fireEvent.click(screen.getByLabelText("Terminal"));
    await screen.findByTestId("view");
    listFailure = reply;
    await nudge();
    expectFailureLine(screen.getByText(`Your terminals couldn't be read. ${words}`));
    expect(screen.getByTestId("view").textContent).toBe("sh1");
  });
});

describe("the drawer's accessibility (Q8)", () => {
  beforeEach(() => stub(true));

  it("reads as accessible to axe open, with a shell's tab", async () => {
    render(
      <TerminalDrawerProvider>
        <TerminalRailButton />
        <TerminalDrawer />
      </TerminalDrawerProvider>,
    );
    await screen.findByText("fixture-1");
    expect(screen.getByRole("button", { name: "Terminal" }).getAttribute("aria-pressed")).toBe("true");
    await expectAccessible(document.body, "TerminalDrawer open");
  });

  it("reads as accessible to axe open, with a new shell's tab refused", async () => {
    render(
      <TerminalDrawerProvider>
        <TerminalDrawer />
      </TerminalDrawerProvider>,
    );
    await screen.findByText("fixture-1");
    fireEvent.click(screen.getByLabelText("New terminal"));
    await screen.findByText("home");
    await answer(409, { error: "FIX-39 has no live pod" });
    expect(screen.getByText("FIX-39 has no live pod")).toBeTruthy();
    await expectAccessible(document.body, "TerminalDrawer refused");
  });
});

describe("the phone sheet (AFK-1603)", () => {
  beforeEach(() => stub(false));

  it("says the step and the failure in the new shell's tab on a hub (AFK-4624)", async () => {
    render(
      <TerminalDrawerProvider>
        <TerminalHeaderButton />
        <TerminalSheet />
      </TerminalDrawerProvider>,
    );
    fireEvent.click(screen.getByLabelText("Terminal"));
    await screen.findByTestId("view");
    fireEvent.click(screen.getByLabelText("New terminal"));
    await screen.findByText("home");
    const id = posted[0].openId as string;
    expect(posted[0]).toMatchObject({ background: true });
    await answer(202, { open: { id, startedAt: "s1", step: null, failed: null, shellId: null } });
    listing.opens = [{ id, startedAt: "s1", step: { kind: "pod" }, failed: null, shellId: null }];
    await nudge();
    expect(screen.getByText("Starting your terminal: setting it up.")).toBeTruthy();
    listing.opens = [{ id, startedAt: "s1", step: { kind: "pod" }, failed: "this hub has no image for terminals", shellId: null }];
    await nudge();
    expect(screen.getByText("Your terminal didn't start: this hub has no image for terminals.")).toBeTruthy();
  });

  it("says a refusal in the new shell's pill, and closes with it", async () => {
    render(
      <TerminalDrawerProvider>
        <TerminalHeaderButton />
        <TerminalSheet />
      </TerminalDrawerProvider>,
    );
    fireEvent.click(screen.getByLabelText("Terminal"));
    await screen.findByTestId("view");
    fireEvent.click(screen.getByLabelText("New terminal"));
    await screen.findByText("home");
    expect(screen.getByText("Starting your terminal. The first one can take a minute.")).toBeTruthy();
    await answer(409, { error: "the shell cap is reached" });

    expect(screen.getByText("the shell cap is reached")).toBeTruthy();
    fireEvent.click(screen.getByText("fixture-1"));
    expect(screen.queryByText("the shell cap is reached")).toBeNull();
    fireEvent.click(screen.getByText("home"));
    fireEvent.click(screen.getByLabelText("Close home"));
    expect(screen.queryByText("the shell cap is reached")).toBeNull();
  });
});

describe("a tab that left a repo alone (AFK-8835)", () => {
  const why = "afk-deploy isn't in this terminal: main's bundle comes to 400 MB, and your terminal has room for 268 MB.";
  const alone: Shell = { ...existing, label: "workspace", note: `afk\n${why}` };

  /** The sentence is drawn whole: in an element that nothing around it cuts. */
  function whole(): void {
    const line = screen.getByText(why);
    for (let at: HTMLElement | null = line; at; at = at.parentElement) {
      expect(at.className).not.toMatch(/truncate|max-w-|line-clamp/);
    }
  }

  it("says which and why whole under the drawer's tabs at a desk, its tab keeping the product's name", async () => {
    stub(true);
    listing.shells = [alone];
    localStorage.setItem("afk:terminal-active", alone.id);
    render(
      <TerminalDrawerProvider>
        <TerminalDrawer />
      </TerminalDrawerProvider>,
    );
    await screen.findByText("workspace");
    expect(screen.getByText("afk")).toBeTruthy();
    whole();
  });

  it("says which and why whole under the phone sheet's pills", async () => {
    stub(false);
    listing.shells = [alone];
    localStorage.setItem("afk:terminal-active", alone.id);
    render(
      <TerminalDrawerProvider>
        <TerminalHeaderButton />
        <TerminalSheet />
      </TerminalDrawerProvider>,
    );
    fireEvent.click(screen.getByLabelText("Terminal"));
    await screen.findByTestId("view");
    whole();
  });

  it("reads a note an earlier hub wrote as the tab's alone", async () => {
    stub(true);
    listing.shells = [{ ...existing, note: "afk · not refreshed from main (app: local changes)" }];
    render(
      <TerminalDrawerProvider>
        <TerminalDrawer />
      </TerminalDrawerProvider>,
    );
    await screen.findByText("fixture-1");
    expect(screen.getByText("afk · not refreshed from main (app: local changes)").className).toMatch(/truncate/);
  });
});
