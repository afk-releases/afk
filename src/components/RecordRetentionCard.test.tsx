// @vitest-environment jsdom
//
// AFK-2052, Q8. Record retention in Settings — its select, a held change
// waiting for another Guardrail approver, and the dialog that confirms
// keeping less — reads as accessible to axe.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";

const view = {
  data: {
    hub: true,
    months: 24 as number | null,
    min: 3,
    max: 120,
    canEdit: true,
    held: null as { id: string; months: number | null; askedByName: string; mine: boolean } | null,
  },
};
vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data: view.data, refresh: () => reading() }),
  mutate: async () => {
    await held;
    return { ok: true, status: 200, data: {} };
  },
}));

/** Where set, a write waits on it, so a test reads the press while the write is out. */
let held: Promise<void> | null = null;
/** The card's read of its own URL: where set, refresh() waits on it. */
let reading: () => unknown = () => {};

const { RecordRetentionCard } = await import("./RecordRetentionCard");

afterEach(() => {
  cleanup();
  held = null;
  reading = () => {};
});

describe("the Record retention card", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    view.data = { ...view.data, months: 24, held: { id: "held-1", months: 12, askedByName: "Example Approver", mine: false } };
    render(<RecordRetentionCard />);
    expect(document.body.textContent).toContain("Example Approver asked to keep 1 year");
    await expectAccessible(document.body, "RecordRetentionCard");
  });

  it("reads as accessible to axe with its options open and keeping less to confirm (Q8)", async () => {
    view.data = { ...view.data, months: null, held: null };
    render(<RecordRetentionCard />);
    await act(async () => {
      fireEvent.click(screen.getByRole("combobox", { name: "Keep the record for" }));
    });
    const option = await screen.findByRole("option", { name: "6 months" });
    await expectAccessible(document.body, "RecordRetentionCard");
    // Base UI's select picks an option on the pointer's press and release, not a bare click.
    await act(async () => {
      fireEvent.pointerDown(option, { pointerType: "mouse" });
      fireEvent.mouseDown(option);
      fireEvent.pointerUp(option, { pointerType: "mouse" });
      fireEvent.mouseUp(option);
      fireEvent.click(option);
    });
    await screen.findByRole("dialog");
    expect(document.body.textContent).toContain("Keep the record for 6 months?");
    await expectAccessible(document.body, "RecordRetentionCard");
  });
});

// AFK-10591. A pick that keeps more is sent at once: the picker locks read-only,
// keeping focus and its stored value, with Saving… beside it until afk answers.
// The dialog's press that sends turns to its own word, locked but keeping focus,
// as the UX standard's *A press says what it is doing until afk answers* has it.
describe("the Record retention card while its write is out (AFK-10591)", () => {
  let answer = () => {};
  const hold = () => {
    held = new Promise((resolve) => (answer = resolve));
  };
  async function pick(name: string) {
    await act(async () => {
      fireEvent.click(screen.getByRole("combobox", { name: "Keep the record for" }));
    });
    const option = await screen.findByRole("option", { name });
    // Base UI's select picks an option on the pointer's press and release, not a bare click.
    await act(async () => {
      fireEvent.pointerDown(option, { pointerType: "mouse" });
      fireEvent.mouseDown(option);
      fireEvent.pointerUp(option, { pointerType: "mouse" });
      fireEvent.mouseUp(option);
      fireEvent.click(option);
    });
  }

  it("reads Saving… beside the picker on a pick that keeps more", async () => {
    hold();
    view.data = { ...view.data, months: 24, held: null };
    render(<RecordRetentionCard />);
    await pick("10 years");
    const trigger = screen.getByRole("combobox", { name: "Keep the record for" });
    expect(screen.getByRole("status").textContent).toBe("Saving…");
    expect(trigger.getAttribute("aria-readonly")).toBe("true");
    expect(trigger.textContent).toContain("2 years");
    // Locked, not disabled: focus comes back to it from the options and stays.
    expect(document.activeElement).toBe(trigger);
    await expectAccessible(document.body, "RecordRetentionCard Saving…");
    await act(async () => answer());
  });

  it("reads Asking… on Ask the Guardrail approvers", async () => {
    hold();
    view.data = { ...view.data, months: 24, held: null };
    render(<RecordRetentionCard />);
    await pick("6 months");
    await screen.findByRole("dialog");
    const button = screen.getByRole("button", { name: "Ask the Guardrail approvers" });
    // Pressed by keyboard: Enter on the focused button, then the click a browser fires for it, which jsdom doesn't.
    button.focus();
    await act(async () => {
      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.click(button);
      fireEvent.keyUp(button, { key: "Enter" });
    });
    expect(button.textContent).toBe("Asking…");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    await expectAccessible(document.body, "RecordRetentionCard Asking…");
    await act(async () => answer());
  });
});

// AFK-11892. Saving… stands past the write's answer until the retention is read back.
it("keeps Saving… until the read after the write lands, then shows the new retention (AFK-11892)", async () => {
  view.data = { ...view.data, months: 24, held: null };
  let land = () => {};
  reading = () => new Promise<void>((resolve) => (land = resolve));
  render(<RecordRetentionCard />);
  await act(async () => {
    fireEvent.click(screen.getByRole("combobox", { name: "Keep the record for" }));
  });
  const option = await screen.findByRole("option", { name: "10 years" });
  await act(async () => {
    fireEvent.pointerDown(option, { pointerType: "mouse" });
    fireEvent.mouseDown(option);
    fireEvent.pointerUp(option, { pointerType: "mouse" });
    fireEvent.mouseUp(option);
    fireEvent.click(option);
  });
  // The write has answered; its read is out.
  const trigger = screen.getByRole("combobox", { name: "Keep the record for" });
  expect(screen.getByRole("status").textContent).toBe("Saving…");
  expect(trigger.getAttribute("aria-readonly")).toBe("true");
  await act(async () => {
    view.data = { ...view.data, months: 120 };
    land();
  });
  expect(screen.queryByRole("status")).toBeNull();
  expect(trigger.getAttribute("aria-readonly")).not.toBe("true");
  expect(trigger.textContent).toContain("10 years");
});
