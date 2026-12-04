// @vitest-environment jsdom
//
// AFK-2052, Q8. The Security lead's Guardrail changes card, with its hold on,
// a few verdicts with their rules and a widening waiting on the user
// (AFK-2863), reads as accessible to axe.

import { act as actOn, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";

const view = {
  hold: true,
  recent: [
    { id: "r1", ref: "FIX-11", title: "Add a host to the fixture fence", outcome: "approved", byRole: true, rule: "The fence › Allowed hosts", at: "2026-10-20T09:00:00.000Z" },
    { id: "r2", ref: "FIX-12", title: "Loosen the fixture limits", outcome: "declined", byRole: true, rule: "The fence › Limits", at: "2026-10-21T09:00:00.000Z" },
    { id: "r3", ref: "FIX-13", title: "Widen the fixture chain", outcome: "declined", byRole: false, rule: null, at: "2026-10-22T09:00:00.000Z" },
  ],
  widenings: [{ id: "w1", ref: "FIX-14", title: "Let the fixture reach a new registry", trust: { ref: "FIX-15", title: "Registries named exactly are accepted" } }],
};
vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data: view, refresh: () => reading() }),
  mutate: async () => {
    await held;
    return { ok: true, status: 200, data: {} };
  },
}));

/** Where set, a write waits on it, so a test reads the switch while the write is out. */
let held: Promise<void> | null = null;
/** The card's read of its own URL: where set, refresh() waits on it. */
let reading: () => unknown = () => {};

const { default: GuardrailCard } = await import("./GuardrailCard");

afterEach(() => {
  cleanup();
  held = null;
  reading = () => {};
  view.hold = true;
});

describe("the Guardrail changes card", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(<GuardrailCard productId="fixture-product" />);
    await expectAccessible(document.body, "GuardrailCard");
  });
});

// AFK-10591. While the hold's write is out the switch keeps focus and its
// stored value, ignores presses, and a muted Saving… says so beside it, as
// the UX standard's *A press says what it is doing until afk answers* has it.
describe("the hold switch while its write is out (AFK-10591)", () => {
  it("reads Saving… beside the switch, read-only and focused", async () => {
    let answer = () => {};
    held = new Promise((resolve) => (answer = resolve));
    render(<GuardrailCard productId="fixture-product" />);
    const sw = screen.getByRole("switch", { name: "Hold guardrail changes" });
    // Pressed by keyboard: Enter on the focused switch, then the click a browser fires for it, which jsdom doesn't.
    sw.focus();
    await actOn(async () => {
      fireEvent.keyDown(sw, { key: "Enter" });
      fireEvent.click(sw);
      fireEvent.keyUp(sw, { key: "Enter" });
    });
    expect(screen.getByRole("status").textContent).toBe("Saving…");
    expect(sw.getAttribute("aria-readonly")).toBe("true");
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(sw);
    expect(screen.getByRole("switch", { name: "Hold guardrail changes" })).toBe(sw);
    await expectAccessible(document.body, "GuardrailCard Saving…");
    await actOn(async () => answer());
  });
});

// AFK-11892. Saving… stands past the write's answer until the hold is read back.
it("keeps Saving… until the read after the write lands, then draws the hold off (AFK-11892)", async () => {
  let land = () => {};
  reading = () => new Promise<void>((resolve) => (land = resolve));
  render(<GuardrailCard productId="fixture-product" />);
  const sw = screen.getByRole("switch", { name: "Hold guardrail changes" });
  await actOn(async () => fireEvent.click(sw));
  // The write has answered; its read is out.
  expect(screen.getByRole("status").textContent).toBe("Saving…");
  expect(sw.getAttribute("aria-readonly")).toBe("true");
  expect(sw.getAttribute("aria-checked")).toBe("true");
  await actOn(async () => {
    view.hold = false;
    land();
  });
  expect(screen.queryByRole("status")).toBeNull();
  expect(sw.getAttribute("aria-readonly")).not.toBe("true");
  expect(sw.getAttribute("aria-checked")).toBe("false");
});
