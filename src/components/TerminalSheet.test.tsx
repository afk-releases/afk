// @vitest-environment jsdom
//
// AFK-2804: the terminal on a phone, open on a shell with its key bar, and
// with a second shell opening beside it, held to axe at landing (Q8).
//
// xterm and the app's providers are stood in for, as TerminalDrawer.test.tsx
// does: TerminalView is held by its own test.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";

vi.mock("./TerminalView", () => ({
  default: ({ shellId, hidden }: { shellId: string; hidden: boolean }) =>
    hidden ? null : <div data-testid="view">{shellId}</div>,
}));
vi.mock("./Splitter", () => ({ useSplitter: () => ({ separator: null, panelRef: null, size: 300 }) }));
vi.mock("./SightProvider", () => ({ useSight: () => ({}) }));
vi.mock("@/lib/sight", () => ({ adminAll: () => true }));
vi.mock("@/lib/live-client", () => ({ useLive: () => true }));
vi.mock("./ScopeProvider", () => ({ useScope: () => ({ scope: { kind: "all" } }) }));
vi.mock("next/navigation", () => ({ usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));

import { TerminalDrawerProvider } from "./TerminalDrawer";
import type { Shell } from "./terminal-types";
import TerminalSheet, { TerminalHeaderButton } from "./TerminalSheet";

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

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("afk:terminal-active", "sh1");
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    // A new shell stays opening: its tab says so for the read.
    if (init?.method === "POST") return await new Promise<Response>(() => {});
    return Response.json({ shells: [existing], hub: true, ownTerminal: true, cloud: { state: "running", idleClosedAt: null } });
  }) as unknown as typeof fetch;
});

afterEach(cleanup);

async function opened() {
  render(
    <TerminalDrawerProvider>
      <TerminalHeaderButton />
      <TerminalSheet />
    </TerminalDrawerProvider>,
  );
  fireEvent.click(screen.getByLabelText("Terminal"));
  await screen.findByTestId("view");
}

describe("the phone sheet", () => {
  it("reads as accessible to axe, open on a shell with its keys (Q8)", async () => {
    await opened();
    expect(screen.getByTestId("view").textContent).toBe("sh1");
    await expectAccessible(document.body, "TerminalSheet");
  });

  it("reads as accessible to axe with a second shell opening (Q8)", async () => {
    await opened();
    fireEvent.click(screen.getByLabelText("New terminal"));
    await screen.findByText("home");
    expect(screen.getByText("fixture-1")).toBeTruthy();
    await expectAccessible(document.body, "TerminalSheet");
  });
});
