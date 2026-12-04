// @vitest-environment jsdom
//
// AFK-3342, Q8. The Revives held card reads as accessible to axe while a
// restored board's carry is owed, and with sessions a carry couldn't keep
// named and the release dialog open; with nothing held it draws nothing.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviveHold } from "@/lib/revive-hold";
import { expectAccessible } from "./test-a11y";

const view: { hold: (ReviveHold & { titles: Record<string, string> }) | null } = { hold: null };
// A test sets the read held (no answer yet) or failed (afk's words for why).
const read: { held: boolean; failure: string | null } = { held: false, failure: null };

vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({
    data: read.held || read.failure !== null ? null : view,
    failure: read.failure,
    missing: false,
    setData: () => {},
    refresh: () => reading(),
  }),
  useDelayed: () => true,
}));
vi.mock("./useWrite", () => ({
  useWrite: () => async () => {
    await held;
    return { ok: true, status: 200, data: {} };
  },
}));
/** Where set, a write waits on it, so a test reads the press while the write is out. */
let held: Promise<void> | null = null;
/** The card's read of its own URL: where set, refresh() waits on it. */
let reading: () => unknown = () => {};

const { ReviveHoldCard } = await import("./ReviveHoldCard");

afterEach(() => {
  cleanup();
  held = null;
  reading = () => {};
  read.held = false;
  read.failure = null;
});

describe("the Revives held card", () => {
  it("draws nothing while nothing is held", () => {
    view.hold = null;
    const { container } = render(<ReviveHoldCard />);
    expect(container.innerHTML).toBe("");
  });

  it("says one session held in the singular", () => {
    view.hold = { since: "2026-10-28T09:00:00.000Z", why: "a fixture restore", pending: false, uncarried: [{ session: "s1", why: "its transcript is past what the hub keeps" }], titles: {} };
    render(<ReviveHoldCard />);
    expect(screen.getByText("1 session held: its transcript wasn't carried")).toBeTruthy();
  });

  it("reads as accessible to axe while the carry is owed (Q8)", async () => {
    view.hold = { since: "2026-10-28T09:00:00.000Z", why: "a fixture restore", pending: true, uncarried: [], titles: {} };
    render(<ReviveHoldCard />);
    await expectAccessible(document.body, "ReviveHoldCard");
  });

  it("reads as accessible to axe naming what a carry couldn't keep, with the release dialog open (Q8)", async () => {
    view.hold = {
      since: "2026-10-28T09:00:00.000Z",
      why: "a fixture restore",
      pending: false,
      uncarried: [
        { session: "s1", why: "its bytes do not match its hash" },
        { session: "s2", why: "the old board had no transcript for it" },
      ],
      titles: { s1: "FIX-21 A fixture Do" },
    };
    render(<ReviveHoldCard />);
    expect(screen.getByText("2 sessions held: their transcripts weren't carried")).toBeTruthy();
    expect(screen.getByText("FIX-21 A fixture Do")).toBeTruthy();
    expect(screen.getByText("s2")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Release…" }));
    await screen.findByRole("dialog");
    await expectAccessible(document.body, "ReviveHoldCard");
  });
});

// AFK-9161. The card is drawn only while revives are held; a first read
// that failed says so in the shared line where it goes.
describe("the Revives held card when its read fails (AFK-9161)", () => {
  it("says the revive hold couldn't be read, in afk's words", async () => {
    read.failure = "afk didn't answer in time (HTTP 504).";
    const { container } = render(<ReviveHoldCard />);
    const line = screen.getByRole("status");
    expect(line.classList).toContain("text-muted-foreground");
    expect(line.textContent).toBe("The revive hold couldn't be read. afk didn't answer in time (HTTP 504).");
    expect(container.textContent).toBe(line.textContent);
    await expectAccessible(document.body, "ReviveHoldCard");
  });

  it("draws nothing while its read is held", () => {
    read.held = true;
    const { container } = render(<ReviveHoldCard />);
    expect(container.innerHTML).toBe("");
  });
});

// AFK-10591. Release turns to Releasing… while its write is out, locked but
// keeping focus, as the UX standard's *A press says what it is doing until
// afk answers* has it.
describe("the Revives held card's press while its write is out (AFK-10591)", () => {
  it("reads Releasing… on Release", async () => {
    let answer = () => {};
    held = new Promise((resolve) => (answer = resolve));
    view.hold = { since: "2026-10-28T09:00:00.000Z", why: "a fixture restore", pending: true, uncarried: [], titles: {} };
    render(<ReviveHoldCard />);
    fireEvent.click(screen.getByRole("button", { name: "Release…" }));
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByLabelText("Why"), { target: { value: "The carry is done by hand" } });
    const button = screen.getByRole("button", { name: "Release" });
    // The dialog puts focus in itself as it opens; the press takes it from there.
    await waitFor(() => expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true));
    // Pressed by keyboard: Enter on the focused button, then the click a browser fires for it, which jsdom doesn't.
    button.focus();
    await act(async () => {
      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.click(button);
      fireEvent.keyUp(button, { key: "Enter" });
    });
    expect(button.textContent).toBe("Releasing…");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    await expectAccessible(document.body, "ReviveHoldCard Releasing…");
    await act(async () => answer());
  });
});

// AFK-11892. Releasing… stands past the write's answer until the hold is read back.
it("keeps Releasing… until the read after the write lands, then draws nothing once the hold is gone (AFK-11892)", async () => {
  view.hold = { since: "2026-10-28T09:00:00.000Z", why: "a fixture restore", pending: true, uncarried: [], titles: {} };
  let land = () => {};
  reading = () => new Promise<void>((resolve) => (land = resolve));
  const { container } = render(<ReviveHoldCard />);
  fireEvent.click(screen.getByRole("button", { name: "Release…" }));
  await screen.findByRole("dialog");
  fireEvent.change(screen.getByLabelText("Why"), { target: { value: "The carry is done by hand" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Release" })));
  // The write has answered; its read is out.
  expect(screen.getByRole("button", { name: "Releasing…" }).getAttribute("aria-disabled")).toBe("true");
  expect(screen.getByRole("button", { name: "Release…", hidden: true })).toHaveProperty("disabled", true);
  await act(async () => {
    view.hold = null;
    land();
  });
  expect(screen.queryByRole("button", { name: "Releasing…" })).toBeNull();
  expect(container.innerHTML).toBe("");
});
