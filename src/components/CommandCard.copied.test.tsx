// @vitest-environment jsdom
//
// AFK-6418. Copy command answers the card: it turns to its copied state, the
// opened card's layout with Done and Didn't run it where Open in terminal was,
// the note box, and a links row reading Copy again · Open in terminal. A
// clipboard that refuses still turns it, with the problem line. Every link in
// the card's links row has a 44pt box below `lg`.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Shell } from "./terminal-types";
import { draftsFor, writeDraft } from "@/lib/drafts";
import { expectAccessible } from "./test-a11y";

const terminal: { shells: Shell[] } = { shells: [] };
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
const { SightProvider } = await import("./SightProvider");

const input = {
  title: "Say hello",
  why: "The fixture needs a greeting only you can give.",
  command: "echo hello",
  repo: "fixture-repo",
  productId: "fixture-product",
  ref: "FIX-1",
};

let writeText: ReturnType<typeof vi.fn>;
let resolved: { ran: boolean; note: string }[];
let posted: Record<string, unknown>[];

beforeEach(() => {
  resolved = [];
  posted = [];
  drawer.openShell.mockReset();
  writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    posted.push(JSON.parse(String(init?.body)));
    return Response.json({ shell: { id: "shell-1", requestId: "req-1", placing: true } });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  cleanup();
  terminal.shells = [];
  localStorage.clear();
  draftsFor(null);
});

const card = (draftKey: string | null = null) => (
  <CommandCard
    requestId="req-1"
    input={input}
    draftKey={draftKey}
    folded={false}
    onToggleFold={() => {}}
    onResolve={async (_id, ran, note) => {
      resolved.push({ ran, note });
      return "sent";
    }}
  />
);

async function copy() {
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy command" })));
}

describe("the copied state (AFK-6418)", () => {
  it("copies the command and turns the card to copied, its lines gone", async () => {
    render(card());
    await copy();
    expect(writeText).toHaveBeenCalledWith("echo hello");
    expect(screen.getByText("copied")).toBeTruthy();
    expect(screen.queryByText(input.why)).toBeNull();
    expect(screen.queryByText(input.repo)).toBeNull();
    expect(screen.queryByText(/The session is told Done/)).toBeNull();
    expect(screen.getByText(input.command)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy command" })).toBeNull();
    expect(screen.queryByRole("button", { name: "I won't run it" })).toBeNull();
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Didn't run it" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: /Anything the session should know/ })).toBeTruthy();
  });

  it("puts Done in the row where Open in terminal was, ahead of the note box and the links", async () => {
    render(card());
    const before = screen.getByRole("button", { name: "Open in terminal" });
    const footer = before.parentElement!;
    expect(footer.firstElementChild).toBe(before);
    await copy();
    const done = screen.getByRole("button", { name: "Done" });
    expect(footer.firstElementChild?.contains(done)).toBe(true);
    const links = screen.getByRole("button", { name: "Copied" }).parentElement!;
    expect(footer.lastElementChild).toBe(links);
  });

  it("tells the session it ran, with the note, on Done", async () => {
    render(card());
    await copy();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "said hello" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Done" })));
    expect(resolved).toEqual([{ ran: true, note: "said hello" }]);
  });

  it("tells the session it didn't run, with the note, on Didn't run it", async () => {
    render(card());
    await copy();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "not today" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Didn't run it" })));
    expect(resolved).toEqual([{ ran: false, note: "not today" }]);
  });

  it("still turns to copied where the clipboard refuses, saying how to copy", async () => {
    writeText.mockRejectedValue(new Error("NotAllowedError"));
    render(card());
    await copy();
    expect(screen.getByText("copied")).toBeTruthy();
    expect(screen.getByText("the clipboard is not available here — select the command and copy it")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy again" })).toBeTruthy();
  });

  it("reads Copied for a moment after Copy again, then Copy again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"], shouldAdvanceTime: true });
    try {
      render(card());
      await copy();
      expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
      await act(async () => void vi.advanceTimersByTime(1500));
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy again" })));
      expect(writeText).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
      await act(async () => void vi.advanceTimersByTime(1500));
      expect(screen.getByRole("button", { name: "Copy again" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("places the command from the links row as the card's main button does", async () => {
    render(card());
    await copy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open in terminal" })));
    expect(posted.filter((b) => b.warm !== true)).toEqual([expect.objectContaining({ place: "echo hello", requestId: "req-1" })]);
    expect(drawer.openShell).toHaveBeenCalledWith("shell-1");
    expect(screen.getByText("in the terminal")).toBeTruthy();
  });

  it("offers someone with no terminal Copy again alone in the links row", async () => {
    render(<SightProvider sight={{ all: null, clients: {}, products: { "fixture-product": "admin" } }}>{card()}</SightProvider>);
    await copy();
    expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open in terminal" })).toBeNull();
  });

  it("comes back copied after a reload only where a note was typed in it", async () => {
    draftsFor("person-1");
    render(card("command:req-1"));
    await copy();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "half done" } });
    cleanup();
    render(card("command:req-1"));
    expect(await screen.findByText("copied")).toBeTruthy();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("half done");
    cleanup();
    writeDraft("command:req-1", "");
    render(card("command:req-1"));
    expect(screen.getByRole("button", { name: "Copy command" })).toBeTruthy();
  });

  it("reads as accessible to axe once copied", async () => {
    render(card());
    await copy();
    await expectAccessible(document.body, "CommandCard");
  });
});

describe("the card's links row (AFK-6418)", () => {
  const LINK_FLOOR = ["min-h-11", "lg:min-h-0", "whitespace-nowrap"];

  it("gives Copy again and Open in terminal a 44pt box below lg, unbroken", async () => {
    render(card());
    await copy();
    for (const name of ["Copied", "Open in terminal"]) {
      const link = screen.getByRole("button", { name });
      for (const c of LINK_FLOOR) expect(link.classList).toContain(c);
      expect(link.parentElement?.classList).toContain("flex-wrap");
    }
  });

  it("gives Show the terminal and Place it again the same", async () => {
    terminal.shells = [{ id: "shell-1", requestId: "req-1", placing: false } as Shell];
    render(card());
    for (const name of ["Show the terminal", "Place it again"]) {
      const link = await screen.findByRole("button", { name });
      for (const c of LINK_FLOOR) expect(link.classList).toContain(c);
      expect(link.parentElement?.classList).toContain("flex-wrap");
    }
  });
});
