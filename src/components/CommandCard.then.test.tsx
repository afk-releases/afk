// @vitest-environment jsdom
//
// AFK-6414. A command card's `then` is the first row of its footer before
// the press, once the terminal is open and once the command is copied, and
// never in the refusing footer. With `pasteBack` the note box beside Done
// reads What it printed, and the first press of Done with the box empty sends
// nothing and asks for the paste, once; Didn't run it never asks.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Shell } from "./terminal-types";
import { expectAccessible } from "./test-a11y";

const terminal: { shells: Shell[] } = { shells: [] };

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: terminal, refresh: async () => {} }),
}));
vi.mock("./TerminalDrawer", async (actual) => ({
  ...(await actual<typeof import("./TerminalDrawer")>()),
  useTerminalDrawer: () => ({ open: false, openShell: () => {}, followOpen: () => {} }),
}));

const { default: CommandCard, liveCommandInput } = await import("./CommandCard");

const THEN = "Paste the kubeconfig it prints on Settings, under Delivery secrets, as fixture-deliverer, then Done.";
const ASK = "Paste what the command printed below, or press Done again if there's nothing to paste.";

const base = {
  title: "Print the fixture's greeting",
  why: "The greeting is yours to give.",
  command: "echo hello",
  repo: "fixture-repo",
  productId: "fixture-product",
  ref: "FIX-1",
};

const shell = {
  id: "shell-1",
  label: "fixture-repo",
  note: "for FIX-1",
  cwd: "/tmp/fixture-repo",
  createdAt: "2026-11-20T08:00:00.000Z",
  exited: null,
  viewers: 1,
  requestId: "req-1",
  placed: { by: "FIX-1" },
  placing: false,
} as Shell;

let resolved: { ran: boolean; note: string }[];

beforeEach(() => {
  resolved = [];
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });
});
afterEach(() => {
  cleanup();
  terminal.shells = [];
  localStorage.clear();
});

const card = (input: Record<string, unknown>) => (
  <CommandCard
    requestId="req-1"
    input={{ ...base, ...input }}
    folded={false}
    onToggleFold={() => {}}
    onResolve={async (_id, ran, note) => {
      resolved.push({ ran, note });
      return "sent";
    }}
  />
);

/** The footer: the column holding the card's buttons. */
const footerOf = (button: string) => screen.getByRole("button", { name: button }).closest("div.flex.shrink-0.flex-col")!;

describe("then, the step after the run (AFK-6414)", () => {
  it("is the footer's first row before the press, above Open in terminal", () => {
    render(card({ then: THEN }));
    const row = screen.getByText(THEN);
    expect(footerOf("Open in terminal").firstElementChild).toBe(row);
    expect(row.className).toContain("text-sm");
    expect(row.className).toContain("text-foreground");
  });

  it("stays the first row once the command is at the prompt, above Done", async () => {
    terminal.shells = [shell];
    render(card({ then: THEN }));
    await screen.findByRole("button", { name: "Done" });
    expect(screen.queryByText(base.why)).toBeNull();
    expect(footerOf("Show the terminal").firstElementChild).toBe(screen.getByText(THEN));
  });

  it("stays the first row once the command is copied", async () => {
    render(card({ then: THEN }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy command" })));
    expect(footerOf("Done").firstElementChild).toBe(screen.getByText(THEN));
  });

  it("is not in the refusing footer", () => {
    render(card({ then: THEN }));
    fireEvent.click(screen.getByRole("button", { name: "I won't run it" }));
    expect(screen.queryByText(THEN)).toBeNull();
  });

  it("adds nothing to a card without it", () => {
    render(card({}));
    expect(footerOf("Open in terminal").firstElementChild?.textContent).toBe("Open in terminal");
  });
});

describe("paste_back (AFK-6414)", () => {
  async function copied(input: Record<string, unknown>) {
    render(card(input));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy command" })));
  }

  it("labels the note box beside Done What it printed", async () => {
    await copied({ pasteBack: true });
    expect(screen.getByRole("textbox", { name: "What it printed" })).toBeTruthy();
  });

  it("keeps the refusing footer's label", () => {
    render(card({ pasteBack: true }));
    fireEvent.click(screen.getByRole("button", { name: "I won't run it" }));
    expect(screen.getByRole("textbox", { name: /Anything the session should know \(optional\)/ })).toBeTruthy();
  });

  it("keeps today's label without it", async () => {
    await copied({});
    expect(screen.getByRole("textbox", { name: /Anything the session should know \(optional\)/ })).toBeTruthy();
  });

  it("asks once on an empty Done, sending nothing and leaving focus on Done; the second press sends", async () => {
    await copied({ pasteBack: true, then: THEN });
    const done = screen.getByRole("button", { name: "Done" });
    done.focus();
    await act(async () => fireEvent.click(done));
    expect(resolved).toEqual([]);
    expect(screen.getByRole("status").textContent).toBe(ASK);
    expect(document.activeElement).toBe(done);
    await act(async () => fireEvent.click(done));
    expect(resolved).toEqual([{ ran: true, note: "" }]);
  });

  it("drops the ask once the box holds text, and Done sends the paste with its lines", async () => {
    await copied({ pasteBack: true });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Done" })));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hello\nworld" } });
    expect(screen.getByRole("status").textContent).toBe("");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Done" })));
    expect(resolved).toEqual([{ ran: true, note: "hello\nworld" }]);
  });

  it("sends a paste on the first Done", async () => {
    await copied({ pasteBack: true });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hello" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Done" })));
    expect(resolved).toEqual([{ ran: true, note: "hello" }]);
  });

  it("never asks on Didn't run it", async () => {
    await copied({ pasteBack: true });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Didn't run it" })));
    expect(resolved).toEqual([{ ran: false, note: "" }]);
  });

  it("reads as accessible to axe with the ask showing", async () => {
    await copied({ pasteBack: true, then: THEN });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Done" })));
    await expectAccessible(document.body, "CommandCard");
  });
});

describe("liveCommandInput", () => {
  it("reads the tool's paste_back as the card's pasteBack, and leaves then as it is", () => {
    const read = liveCommandInput({ ...base, then: THEN, paste_back: true });
    expect(read.pasteBack).toBe(true);
    expect(read.then).toBe(THEN);
    expect("paste_back" in read).toBe(false);
    expect(liveCommandInput({ ...base }).pasteBack).toBeUndefined();
  });
});
