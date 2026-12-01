// @vitest-environment jsdom
//
// AFK-8592. On a hub with no image for terminals the person has no terminal
// there, so a Command draws no Open in terminal, says to run it in a
// terminal on their own computer in place of the line that names theirs,
// asks for no warm-up, and once copied shows Done and Didn't run it with
// Copy again alone in its links row. The card is the same in a session's
// panel and in its pane in the Inbox, which `SessionPanel` draws both of.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Shell } from "./terminal-types";
import { expectAccessible } from "./test-a11y";

const terminal: { shells: Shell[]; hub?: boolean; ownTerminal?: boolean; cloud?: { state: "ready"; idleClosedAt: null }; opens?: unknown[] } = { shells: [] };
const drawer = vi.hoisted(() => ({ openShell: vi.fn(), followOpen: vi.fn() }));

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: terminal, refresh: async () => {} }),
}));
vi.mock("./TerminalDrawer", async (actual) => ({
  ...(await actual<typeof import("./TerminalDrawer")>()),
  useTerminalDrawer: () => ({ open: false, ...drawer }),
}));

const { default: CommandCard } = await import("./CommandCard");
const { forgetWarmUps } = await import("@/lib/cloud-warm");
const { SightProvider } = await import("./SightProvider");

const input = {
  title: "Say hello",
  why: "The fixture needs a greeting only you can give.",
  command: "echo hello",
  repo: "fixture-repo",
  productId: "fixture-product",
  ref: "FIX-1",
};

let posted: Record<string, unknown>[];

beforeEach(() => {
  posted = [];
  forgetWarmUps();
  Object.assign(terminal, { shells: [], hub: true, ownTerminal: false, opens: [] });
  delete terminal.cloud;
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });
  globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    posted.push(JSON.parse(String(init?.body)));
    return Response.json({});
  }) as unknown as typeof fetch;
});
afterEach(cleanup);

// An Admin at All clients, who on a hub with an image gets Open in terminal.
const card = () => (
  <SightProvider sight={{ all: "admin", clients: {}, products: {} }}>
    <CommandCard requestId="req-1" input={input} folded={false} onToggleFold={() => {}} onResolve={async () => "sent"} />
  </SightProvider>
);

describe("a Command on a hub with no image for terminals", () => {
  it("draws no Open in terminal, says to run it on your own computer with the Laptop icon, and asks for no warm-up", async () => {
    render(card());
    expect(screen.queryByRole("button", { name: "Open in terminal" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open in a new terminal" })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy command" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "I won't run it" })).toBeTruthy();
    const line = screen.getByText("Run it in a terminal on your own computer.");
    expect(line.parentElement?.querySelector("svg")?.getAttribute("class")).toContain("lucide-laptop");
    expect(screen.queryByText("It runs in your terminal, which reaches no Mac.")).toBeNull();
    await act(async () => {});
    expect(posted).toEqual([]);
    await expectAccessible(document.body, "CommandCard with no terminal of yours");
  });

  it("once copied shows Done and Didn't run it, with Copy again alone in its links row", async () => {
    render(card());
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy command" })));
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Didn't run it" })).toBeTruthy();
    const again = screen.getByRole("button", { name: /Copy again|Copied/ });
    expect(again.parentElement?.querySelectorAll("button")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Open in terminal" })).toBeNull();
    expect(posted).toEqual([]);
  });
});

describe("the same Command on a hub with an image for terminals", () => {
  it("offers Open in terminal, says it runs in your terminal, and warms it, as before", async () => {
    Object.assign(terminal, { ownTerminal: true, cloud: { state: "ready", idleClosedAt: null } });
    render(card());
    expect(screen.getByRole("button", { name: "Open in terminal" })).toBeTruthy();
    expect(screen.getByText("It runs in your terminal, which reaches no Mac.")).toBeTruthy();
    expect(screen.queryByText("Run it in a terminal on your own computer.")).toBeNull();
    await act(async () => {});
    expect(posted).toEqual([{ productId: input.productId, repo: input.repo, warm: true }]);
  });
});
