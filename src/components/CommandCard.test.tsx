// @vitest-environment jsdom
//
// AFK-2052, Q8. The run-this-yourself card reads as accessible to axe as it
// arrives (the command, Open in terminal, Copy, I won't run it), once its
// command has landed at a prompt (Done, Didn't run it, the note), in the
// refusal footer, and folded.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Shell } from "./terminal-types";
import { expectAccessible } from "./test-a11y";

const terminal: { shells: Shell[]; hub?: boolean; ownTerminal?: boolean; cloud?: { state: "ready"; idleClosedAt: null } } = { shells: [] };

vi.mock("@/lib/client-data", () => ({ useDetail: () => ({ data: terminal, refresh: async () => {} }) }));
// The drawer itself is the terminal, heavy and beside the point here; the card only calls openShell.
vi.mock("./TerminalDrawer", () => ({ useTerminalDrawer: () => ({ open: false, openShell: () => {} }) }));

const { default: CommandCard } = await import("./CommandCard");
const { SightProvider } = await import("./SightProvider");

afterEach(() => {
  cleanup();
  terminal.shells = [];
  delete terminal.cloud;
  delete terminal.hub;
  delete terminal.ownTerminal;
});

const input = {
  title: "Sign in to the fixture registry",
  why: "The push needs a token only you hold, so the session can't type it.",
  command: "docker login registry.example.com -u fixture",
  repo: "fixture-repo",
  productId: "fixture-product",
  ref: "FIX-1",
};

const shell: Shell = {
  id: "shell-1",
  label: "fixture-repo",
  note: "for FIX-1",
  cwd: "/tmp/fixture-repo",
  createdAt: "2026-10-20T08:00:00.000Z",
  exited: null,
  viewers: 1,
  requestId: "req-1",
  placed: { by: "FIX-1" },
  placing: false,
} as Shell;

const card = (folded = false) => (
  <CommandCard requestId="req-1" input={input} folded={folded} onToggleFold={() => {}} onResolve={async () => "sent"} />
);

describe("the run-this-yourself card", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    Object.assign(terminal, { hub: true, ownTerminal: true, cloud: { state: "ready", idleClosedAt: null } });
    render(card());
    await expectAccessible(document.body, "CommandCard");
  });

  it("reads as accessible to axe once the command is at the prompt (Q8)", async () => {
    terminal.shells = [shell];
    render(card());
    await screen.findByRole("button", { name: "Done" });
    await expectAccessible(document.body, "CommandCard");
  });

  it("reads as accessible to axe refusing, and folded (Q8)", async () => {
    render(card());
    fireEvent.click(screen.getByRole("button", { name: "I won't run it" }));
    await screen.findByRole("button", { name: "Send" });
    await expectAccessible(document.body, "CommandCard");
    cleanup();
    render(card(true));
    await expectAccessible(document.body, "CommandCard");
  });

  // AFK-2984. The command's box is a scroll container in the body's flex
  // column, so its minimum height is zero: without shrink-0, a body short of
  // room squeezed it to its padding on a phone before the body scrolled.
  it("keeps the command whole in the body's column, which scrolls instead", () => {
    render(card());
    const command = screen.getByText(input.command);
    expect(command.tagName).toBe("PRE");
    expect(command.classList).toContain("shrink-0");
    expect(command.parentElement?.classList).toContain("overflow-y-auto");
  });
});

// AFK-2771: the terminal is an Admin's at All clients, as POST /api/terminal's need says: anyone else copies the command.
describe("the card's terminal by role", () => {
  it("offers an Admin at All clients Open in terminal", () => {
    render(<SightProvider sight={{ all: "admin", clients: {}, products: {} }}>{card()}</SightProvider>);
    expect(screen.getByRole("button", { name: "Open in terminal" })).toBeTruthy();
  });
  it("offers a product's Admin Copy command alone", () => {
    render(<SightProvider sight={{ all: null, clients: {}, products: { "fixture-product": "admin" } }}>{card()}</SightProvider>);
    expect(screen.queryByRole("button", { name: "Open in terminal" })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy command" })).toBeTruthy();
  });
});
