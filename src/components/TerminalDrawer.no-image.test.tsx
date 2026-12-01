// @vitest-environment jsdom
//
// AFK-8592. On a hub with no image for terminals the person has no terminal
// of their own, so off a session's page the drawer and the phone sheet say
// so in one muted line, and draw no +, no connection word and no key bar;
// opening either starts nothing. Terminals in sessions' pods still show, and
// on a session's page + opens one there as on any hub.
//
// xterm, the splitter and the app's providers are stood in for, as
// TerminalDrawer.test.tsx does.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./TerminalView", () => ({
  default: ({ shellId, hidden }: { shellId: string; hidden: boolean }) =>
    hidden ? null : <div data-testid="view">{shellId}</div>,
}));
vi.mock("./Splitter", () => ({ useSplitter: () => ({ separator: null, panelRef: null, size: 300 }) }));
vi.mock("./SightProvider", () => ({ useSight: () => ({}) }));
vi.mock("@/lib/sight", () => ({ adminAll: () => true }));
const live = vi.hoisted(() => ({ nudge: null as null | (() => unknown) }));
vi.mock("@/lib/live-client", () => ({
  useLive: (cb: (() => unknown) | null) => {
    if (cb) live.nudge = cb;
    return true;
  },
}));
vi.mock("./ScopeProvider", () => ({ useScope: () => ({ scope: { kind: "all" } }) }));
const page = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("next/navigation", () => ({ usePathname: () => page.pathname, useSearchParams: () => new URLSearchParams() }));

import TerminalDrawer, { NO_OWN_TERMINAL, TerminalDrawerProvider, TerminalRailButton } from "./TerminalDrawer";
import TerminalSheet, { TerminalHeaderButton } from "./TerminalSheet";
import { expectAccessible } from "./test-a11y";
import type { Shell } from "./terminal-types";

const inSession: Shell = {
  id: "ss-1",
  label: "AFK-9",
  note: "the session's pod: it can read what you type",
  cwd: "session:s-9",
  createdAt: "2026-11-21T10:00:00.000Z",
  exited: null,
  viewers: 1,
  requestId: null,
  placed: null,
  placing: false,
};

let posted: Record<string, unknown>[];
let listing: { shells: Shell[]; hub: boolean; ownTerminal: boolean; opens: unknown[] } | "down";

function stub(wide: boolean, shells: Shell[] = []) {
  posted = [];
  page.pathname = "/";
  listing = { shells, hub: true, ownTerminal: false, opens: [] };
  localStorage.clear();
  window.matchMedia = ((query: string) => ({
    matches: wide,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posted.push(JSON.parse(String(init.body)));
      return await new Promise<Response>(() => {});
    }
    if (listing === "down") throw new TypeError("Failed to fetch");
    return Response.json(listing);
  }) as unknown as typeof fetch;
}

function drawer() {
  return render(
    <TerminalDrawerProvider>
      <TerminalRailButton />
      <TerminalDrawer />
    </TerminalDrawerProvider>,
  );
}

function sheet() {
  return render(
    <TerminalDrawerProvider>
      <TerminalHeaderButton />
      <TerminalSheet />
    </TerminalDrawerProvider>,
  );
}

afterEach(cleanup);

describe("the drawer on a hub with no image for terminals", () => {
  beforeEach(() => stub(true));

  it("says there is no terminal of yours off a session's page, with no + and no connection word, and starts nothing", async () => {
    drawer();
    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
    const line = await screen.findByText(NO_OWN_TERMINAL);
    expect(NO_OWN_TERMINAL).toBe("This hub has no terminal of yours. On a session's page, + opens a terminal in that session.");
    expect(line.className).toContain("text-muted-foreground");
    expect(line.className).not.toContain("warning");
    expect(screen.queryByLabelText("New terminal")).toBeNull();
    expect(screen.queryByText("connecting")).toBeNull();
    expect(posted).toEqual([]);
    await expectAccessible(document.body, "TerminalDrawer with no terminal of yours");
  });

  it("shows the terminals open in sessions' pods, with no +", async () => {
    stub(true, [inSession]);
    drawer();
    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
    await screen.findByText("AFK-9");
    // The tab draws before the settling effect puts it on top, so wait for its view (AFK-8930).
    expect((await screen.findByTestId("view")).textContent).toBe("ss-1");
    expect(screen.queryByLabelText("New terminal")).toBeNull();
    expect(screen.queryByText(NO_OWN_TERMINAL)).toBeNull();
    expect(posted).toEqual([]);
  });

  it("says a session's terminal cut by a restart lost its connection, and draws no New terminal off a session's page", async () => {
    stub(true, [inSession]);
    drawer();
    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
    await screen.findByText("AFK-9");
    listing = "down";
    await act(async () => void (await live.nudge?.()));
    listing = { shells: [], hub: true, ownTerminal: false, opens: [] };
    await act(async () => void (await live.nudge?.()));
    await screen.findByText("afk lost the connection to this terminal.");
    expect(screen.queryByText("afk restarted, which ended every terminal.")).toBeNull();
    expect(screen.queryByRole("button", { name: "New terminal" })).toBeNull();
  });

  it("opens a terminal in the session's pod on a session's page, its tab reading session", async () => {
    stub(true);
    page.pathname = "/sessions/s-9";
    drawer();
    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
    await screen.findByText("session");
    expect(posted).toEqual([{ sessionId: "s-9", background: true, openId: expect.any(String) }]);
    expect(screen.queryByText(NO_OWN_TERMINAL)).toBeNull();
    expect(screen.getByLabelText("New terminal")).toBeTruthy();
  });
});

describe("the phone sheet on a hub with no image for terminals", () => {
  beforeEach(() => stub(false));

  it("says the same line, with no connection word, no + and no key bar, and starts nothing", async () => {
    sheet();
    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
    await screen.findByText(NO_OWN_TERMINAL);
    expect(screen.queryByText("connecting")).toBeNull();
    expect(screen.queryByLabelText("New terminal")).toBeNull();
    expect(screen.queryByRole("toolbar", { name: "Terminal keys" })).toBeNull();
    expect(posted).toEqual([]);
    await expectAccessible(document.body, "TerminalSheet with no terminal of yours");
  });

  it("keeps the key bar with a session's terminal, and draws no +", async () => {
    stub(false, [inSession]);
    sheet();
    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
    await screen.findByTestId("view");
    expect(screen.getByRole("toolbar", { name: "Terminal keys" })).toBeTruthy();
    expect(screen.queryByLabelText("New terminal")).toBeNull();
  });
});

describe("the same drawer on a hub with an image for terminals", () => {
  it("starts the person's own terminal on opening, with + drawn, as before", async () => {
    stub(true);
    listing = { shells: [], hub: true, ownTerminal: true, opens: [] };
    drawer();
    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
    await screen.findByText("home");
    expect(posted).toEqual([{ background: true, openId: expect.any(String) }]);
    expect(screen.getByLabelText("New terminal")).toBeTruthy();
    expect(screen.queryByText(NO_OWN_TERMINAL)).toBeNull();
  });
});
