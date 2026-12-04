// @vitest-environment jsdom
//
// AFK-2052, Q8. The Kill switch card reads as accessible to axe in both its
// states: engaged, with its steps, the Dos revived on release and the record;
// and released, with its drill and engage buttons, and the engage dialog open.

import { act as actOn, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { KillSwitchAct } from "@/lib/domain/delivery-chains";
import { expectAccessible } from "./test-a11y";

const act = (over: Partial<KillSwitchAct>): KillSwitchAct => ({
  id: "act-1",
  act: "engage",
  drill: false,
  at: "2026-10-22T09:00:00.000Z",
  person: null,
  personName: "Fixture Admin",
  why: "A fixture leak",
  steps: [
    { step: "gateway", ms: 1200, held: true, note: "Every request refused" },
    { step: "sessions", ms: 14_000, held: true, note: "3 sessions stopped, 2 Dos rested" },
    { step: "landings", ms: 70_000, held: false, note: "One landing still running" },
  ],
  enforcedAt: "2026-10-22T09:00:01.000Z",
  ...over,
});

const view: {
  engaged: KillSwitchAct | null;
  rested: { ref: string; title: string; todoId: string }[];
  history: KillSwitchAct[];
  statedMs: number;
  canEdit: boolean;
} = { engaged: null, rested: [], history: [], statedMs: 60_000, canEdit: true };

vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data: view, refresh: () => reading() }),
  mutate: async () => {
    await held;
    return { ok: true, status: 200, data: {} };
  },
}));

/** Where set, a write waits on it, so a test reads the press while the write is out. */
let held: Promise<void> | null = null;
/** The card's read of its own URL: where set, refresh() waits on it. */
let reading: () => unknown = () => {};

const { KillSwitchCard } = await import("./KillSwitchCard");

afterEach(() => {
  cleanup();
  held = null;
  reading = () => {};
});

describe("the Kill switch card", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    const engaged = act({ id: "act-3" });
    view.engaged = engaged;
    view.rested = [
      { ref: "FIX-21", title: "A fixture Do", todoId: "t21" },
      { ref: "FIX-22", title: "Another fixture Do", todoId: "t22" },
    ];
    view.history = [
      engaged,
      act({ id: "act-2", act: "release", steps: [], at: "2026-10-21T10:00:00.000Z", why: "Drill over" }),
      act({ id: "act-1", drill: true, at: "2026-10-21T09:59:00.000Z", why: "Monthly drill" }),
    ];
    render(<KillSwitchCard />);
    await expectAccessible(document.body, "KillSwitchCard");
  });

  it("reads as accessible to axe released, with the engage dialog open (Q8)", async () => {
    view.engaged = null;
    view.rested = [];
    view.history = [act({ id: "act-1", drill: true, why: "Monthly drill" })];
    render(<KillSwitchCard />);
    fireEvent.click(screen.getByRole("button", { name: "Engage…" }));
    await screen.findByRole("dialog");
    await expectAccessible(document.body, "KillSwitchCard");
  });
});

// AFK-10591. Each press that sends turns to the act's own word while its
// write is out, locked but keeping focus, as the UX standard's *A press says
// what it is doing until afk answers* has it.
describe("a press while its write is out (AFK-10591)", () => {
  let answer = () => {};
  const hold = () => {
    held = new Promise((resolve) => (answer = resolve));
  };
  async function press(name: string, word: string) {
    const button = screen.getByRole("button", { name });
    // Pressed by keyboard: Enter on the focused button, then the click a browser fires for it, which jsdom doesn't.
    button.focus();
    await actOn(async () => {
      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.click(button);
      fireEvent.keyUp(button, { key: "Enter" });
    });
    expect(button.textContent).toBe(word);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    await expectAccessible(document.body, `KillSwitchCard ${word}`);
    await actOn(async () => answer());
  }

  it("reads Drilling… on Drill", async () => {
    hold();
    view.engaged = null;
    view.history = [];
    render(<KillSwitchCard />);
    await press("Drill", "Drilling…");
  });

  it("reads Engaging… on Engage", async () => {
    hold();
    view.engaged = null;
    view.history = [];
    render(<KillSwitchCard />);
    fireEvent.click(screen.getByRole("button", { name: "Engage…" }));
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByLabelText("Why"), { target: { value: "A fixture leak" } });
    await press("Engage", "Engaging…");
  });

  it("reads Releasing… on Release", async () => {
    hold();
    view.engaged = act({ id: "act-3" });
    view.history = [view.engaged];
    render(<KillSwitchCard />);
    fireEvent.click(screen.getByRole("button", { name: "Release…" }));
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByLabelText("Why"), { target: { value: "All clear" } });
    await press("Release", "Releasing…");
  });
});

// AFK-11892. Engaging… stands past the write's answer until the switch is read back.
it("keeps Engaging… until the read after the write lands, then draws the engaged switch (AFK-11892)", async () => {
  view.engaged = null;
  view.rested = [];
  view.history = [];
  let land = () => {};
  reading = () => new Promise<void>((resolve) => (land = resolve));
  render(<KillSwitchCard />);
  fireEvent.click(screen.getByRole("button", { name: "Engage…" }));
  await screen.findByRole("dialog");
  fireEvent.change(screen.getByLabelText("Why"), { target: { value: "A fixture leak" } });
  await actOn(async () => fireEvent.click(screen.getByRole("button", { name: "Engage" })));
  // The write has answered; its read is out.
  expect(screen.getByRole("button", { name: "Engaging…" }).getAttribute("aria-disabled")).toBe("true");
  expect(screen.getByRole("button", { name: "Engage…", hidden: true })).toHaveProperty("disabled", true);
  await actOn(async () => {
    view.engaged = act({ id: "act-9" });
    view.history = [view.engaged];
    land();
  });
  expect(screen.queryByRole("button", { name: "Engaging…" })).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.body.textContent).toContain("Engaged · the line is stopped");
});
