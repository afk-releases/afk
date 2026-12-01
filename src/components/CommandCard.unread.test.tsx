// @vitest-environment jsdom
//
// AFK-8507. Whether a Command is placed already, and whether this person has
// a terminal to open at all, only `/api/terminal` says. Until it answers the
// card offers no Open in terminal, and Loading… stands in its place; a first
// read that failed says so there instead.

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Shell } from "./terminal-types";

const detail: { data: { shells: Shell[]; hub?: boolean; ownTerminal?: boolean; opens?: unknown[] } | null; failure: string | null } = { data: null, failure: null };
const drawer = vi.hoisted(() => ({ openShell: vi.fn(), followOpen: vi.fn() }));

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: detail.data, failure: detail.failure, refresh: async () => {} }),
  // Loading… at once rather than after 200ms.
  useDelayed: (flag: boolean) => flag,
}));
vi.mock("./TerminalDrawer", async (actual) => ({
  ...(await actual<typeof import("./TerminalDrawer")>()),
  useTerminalDrawer: () => ({ open: false, ...drawer }),
}));

const { default: CommandCard } = await import("./CommandCard");
const { forgetWarmUps } = await import("@/lib/cloud-warm");
const { SightProvider } = await import("./SightProvider");

const input = { title: "Say hello", why: "The fixture needs a greeting.", command: "echo hello", repo: "fixture-repo", productId: "fixture-product", ref: "FIX-1" };

const placedShell: Shell = {
  id: "sh-1",
  label: "fixture-repo",
  note: null,
  cwd: "/fixture",
  createdAt: "2026-11-21T00:00:00.000Z",
  exited: null,
  viewers: 0,
  requestId: "req-1",
  placed: { by: "FIX-1" },
  placing: false,
};

beforeEach(() => {
  detail.data = null;
  detail.failure = null;
  forgetWarmUps();
  globalThis.fetch = vi.fn(async () => Response.json({})) as unknown as typeof fetch;
});
afterEach(cleanup);

// An Admin at All clients: the one person Open in terminal is drawn for.
const card = () => (
  <SightProvider sight={{ all: "admin", clients: {}, products: {} }}>
    <CommandCard requestId="req-1" input={input} folded={false} onToggleFold={() => {}} onResolve={async () => "sent"} />
  </SightProvider>
);

describe("a Command before the terminal list answers", () => {
  it("reads Loading… where Open in terminal goes, then shows the command placed", async () => {
    const view = render(card());
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open in terminal" })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy command" })).toBeTruthy();

    detail.data = { shells: [placedShell], opens: [] };
    await act(async () => view.rerender(card()));
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByRole("button", { name: "Open in terminal" })).toBeNull();
    expect(screen.getByRole("button", { name: "Show the terminal" })).toBeTruthy();
  });

  it("says a failed first read in its place, muted and as a status", () => {
    detail.failure = "afk answered 503: no healthy upstream.";
    render(card());
    const line = screen.getByText("Your terminals couldn't be read. afk answered 503: no healthy upstream.");
    expect(line.getAttribute("role")).toBe("status");
    expect(line.className).toContain("text-muted-foreground");
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByRole("button", { name: "Open in terminal" })).toBeNull();
  });

  it("offers no Open in terminal before or after a hub with no terminal of yours answers", async () => {
    const view = render(card());
    expect(screen.queryByRole("button", { name: "Open in terminal" })).toBeNull();
    expect(screen.queryByText("Run it in a terminal on your own computer.")).toBeNull();

    detail.data = { shells: [], hub: true, ownTerminal: false, opens: [] };
    await act(async () => view.rerender(card()));
    expect(screen.queryByRole("button", { name: "Open in terminal" })).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getByText("Run it in a terminal on your own computer.")).toBeTruthy();
  });

  it("draws no Loading… for someone Open in terminal is never drawn for", () => {
    render(
      <SightProvider sight={{ all: null, clients: {}, products: { "fixture-product": "member" } }}>
        <CommandCard requestId="req-1" input={input} folded={false} onToggleFold={() => {}} onResolve={async () => "sent"} />
      </SightProvider>,
    );
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getByRole("button", { name: "Copy command" })).toBeTruthy();
  });
});
