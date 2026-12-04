// @vitest-environment jsdom
//
// AFK-10220. The Click ops card at All clients: one switch, off as afk
// ships it, which an Admin at All clients turns on and off; read-only to
// anyone else; and a read that failed says so where the card goes. Its
// second row (AFK-11816, criterion 11, row S1) turns declared platforms on
// and off, only while click ops are on.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";

const payload = { current: { on: false, canEdit: true } as { on: boolean; declared?: boolean; canEdit: boolean } | null };
const failure = { current: null as string | null };
const sent: unknown[] = [];
const answer = { current: { ok: true, status: 200, data: {}, line: "" } as { ok: boolean; status: number; data: object; line: string } };

vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data: failure.current === null ? payload.current : null, failure: failure.current, missing: false, setData: () => {}, refresh: () => reading() }),
  useDelayed: () => true,
  mutate: async (_method: string, _url: string, body: unknown) => {
    sent.push(body);
    return { ok: true, status: 200, data: {} };
  },
}));

vi.mock("./useWrite", () => ({
  useWrite: () => async (o: { body: unknown }) => {
    sent.push(o.body);
    return answer.current;
  },
}));

/** The card's read of its own URL: where set, refresh() waits on it. */
let reading: () => unknown = () => {};

const { ClickOpsCard } = await import("./ClickOpsCard");

afterEach(() => {
  cleanup();
  payload.current = { on: false, canEdit: true };
  failure.current = null;
  sent.length = 0;
  answer.current = { ok: true, status: 200, data: {}, line: "" };
  reading = () => {};
});

describe("the Click ops card (AFK-10220)", () => {
  it("draws one switch, off, saying what turning it on does, and reads as accessible to axe", async () => {
    const { container } = render(<ClickOpsCard />);
    const toggle = screen.getByRole("switch", { name: /^Click ops/ });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).toContain("When on, a person who approves a click op has afk do it in afk's own browser, signed in by them.");
    await expectAccessible(document.body, "ClickOpsCard");
    fireEvent.click(toggle);
    await waitFor(() => expect(sent).toEqual([{ on: true }]));
  });

  it("is read-only to anyone but an Admin at All clients", () => {
    payload.current = { on: true, canEdit: false };
    render(<ClickOpsCard />);
    const toggle = screen.getByRole("switch", { name: /^Click ops/ });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toggle.hasAttribute("disabled") || toggle.getAttribute("aria-disabled") === "true" || toggle.hasAttribute("data-disabled")).toBe(true);
  });

  it("reads a refused turn on the card under its switch as an alert, never the browser's (AFK-11246)", async () => {
    answer.current = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
    const alerted = vi.spyOn(window, "alert").mockImplementation(() => {});
    const { container } = render(<ClickOpsCard />);
    fireEvent.click(screen.getByRole("switch", { name: /^Click ops/ }));
    const line = await screen.findByRole("alert");
    expect({
      words: line.textContent,
      onCard: container.contains(line),
      afterSwitch: !!(screen.getByRole("switch", { name: /^Click ops/ }).compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING),
      alerted: alerted.mock.calls.length,
    }).toEqual({ words: "afk couldn't be reached.", onCard: true, afterSwitch: true, alerted: 0 });
    alerted.mockRestore();
  });

  it("says a failed read where the card goes", () => {
    failure.current = "afk couldn't read Click ops: the server didn't answer.";
    render(<ClickOpsCard />);
    expect(screen.getByText(/afk couldn't read Click ops/)).toBeTruthy();
  });

  it("reads its Declared platforms row as row S1: off as afk ships it, disabled until click ops are on, and turned by its own switch (AFK-11816)", async () => {
    const { container, unmount } = render(<ClickOpsCard />);
    const declared = screen.getByRole("switch", { name: /^Declared platforms/ });
    expect(declared.getAttribute("aria-checked")).toBe("false");
    expect(declared.hasAttribute("disabled") || declared.getAttribute("aria-disabled") === "true" || declared.hasAttribute("data-disabled")).toBe(true);
    expect(container.textContent).toContain(
      "When on, a click op may act on a platform a product or a client declared, once the Security lead approved it. When off, afk refuses such a click op at Approve, and a person does it by hand from the steps.",
    );
    expect(container.textContent).toContain("Turn click ops on first.");
    unmount();
    payload.current = { on: true, declared: false, canEdit: true };
    const again = render(<ClickOpsCard />);
    expect(again.container.textContent).not.toContain("Turn click ops on first.");
    fireEvent.click(screen.getByRole("switch", { name: /^Declared platforms/ }));
    await waitFor(() => expect(sent).toEqual([{ declared: true }]));
    await expectAccessible(document.body, "ClickOpsCard declared");
  });
});

// AFK-11892. Turning click ops on… stands past the write's answer until the setting is read back.
it("keeps Turning click ops on… until the read after the write lands, then draws the switch on (AFK-11892)", async () => {
  let land = () => {};
  reading = () => new Promise<void>((resolve) => (land = resolve));
  const { container } = render(<ClickOpsCard />);
  await act(async () => fireEvent.click(screen.getByRole("switch", { name: /^Click ops/ })));
  // The write has answered; its read is out.
  const toggle = screen.getByRole("switch", { name: /^Click ops/ });
  expect(sent).toEqual([{ on: true }]);
  expect(container.textContent).toContain("Turning click ops on…");
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(toggle.hasAttribute("disabled") || toggle.getAttribute("aria-disabled") === "true" || toggle.hasAttribute("data-disabled")).toBe(true);
  await act(async () => {
    payload.current = { on: true, declared: false, canEdit: true };
    land();
  });
  const after = screen.getByRole("switch", { name: /^Click ops/ });
  expect(container.textContent).not.toContain("Turning click ops on…");
  expect(after.getAttribute("aria-checked")).toBe("true");
  expect(after.hasAttribute("data-disabled")).toBe(false);
});
