// @vitest-environment jsdom
//
// AFK-10591, Q8. How work lands in a repo: the chip, its popover open with
// Push when it lands, and that switch while its write is out, locked but
// keeping focus and its name, with Saving… beside it, as the UX standard's
// *A press says what it is doing until afk answers* has it.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProductRepo } from "@/lib/domain/products";
import { expectAccessible } from "./test-a11y";

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  mutate: async () => {
    await held;
    return reply;
  },
}));

/** Where set, a write waits on it, so a test reads the press while the write is out. */
let held: Promise<void> | null = null;
/** What a write answers: afk took it, unless a test says it never reached afk. */
let reply: { ok: boolean; status: number; data: object; line?: string } = { ok: true, status: 200, data: {} };

const { default: RepoGateChip } = await import("./RepoGateChip");

afterEach(() => {
  cleanup();
  held = null;
  reply = { ok: true, status: 200, data: {} };
});

const repo = { name: "fixture", autoPush: true } as ProductRepo;

async function opened(onChanged: () => unknown = () => {}) {
  render(<RepoGateChip productId="p1" repo={repo} onChanged={onChanged} />);
  fireEvent.click(screen.getByTitle("How work lands in this repo"));
  return screen.findByRole("switch", { name: "Push when it lands" });
}

describe("RepoGateChip", () => {
  it("reads as accessible to axe, open with Push when it lands (Q8)", async () => {
    const sw = await opened();
    expect(sw.getAttribute("aria-checked")).toBe("true");
    await expectAccessible(document.body, "RepoGateChip");
  });
});

describe("Push when it lands while its write is out (AFK-10591)", () => {
  it("reads Saving… beside the switch, read-only, still on and focused, its name unchanged", async () => {
    let answer = () => {};
    held = new Promise((resolve) => (answer = resolve));
    const sw = await opened();
    // Pressed by keyboard: Enter on the focused switch, then the click a browser fires for it, which jsdom doesn't.
    sw.focus();
    await act(async () => {
      fireEvent.keyDown(sw, { key: "Enter" });
      fireEvent.click(sw);
      fireEvent.keyUp(sw, { key: "Enter" });
    });
    expect(screen.getByRole("status").textContent).toBe("Saving…");
    expect(sw.getAttribute("aria-readonly")).toBe("true");
    // The stored value shows until afk answers.
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(sw);
    expect(screen.getByRole("switch", { name: "Push when it lands" })).toBe(sw);
    await expectAccessible(document.body, "RepoGateChip Saving…");
    await act(async () => answer());
    expect(screen.queryByRole("status")).toBeNull();
  });
});

// AFK-11246. Saving… stands until the read the press starts has landed, and
// a refusal reads in the popover, under the switch, never in alert().
describe("Push when it lands, afk's answer read back (AFK-11246)", () => {
  it("keeps Saving… until the read after it has landed", async () => {
    let landed = () => {};
    const onChanged = vi.fn(() => new Promise<void>((r) => (landed = r)));
    const sw = await opened(onChanged);
    fireEvent.click(sw);
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(screen.getByRole("status").textContent).toBe("Saving…");
    await act(async () => landed());
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("says why it failed under the switch", async () => {
    const said = vi.spyOn(window, "alert").mockImplementation(() => {});
    reply = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
    const sw = await opened();
    fireEvent.click(sw);
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not change how work lands in fixture: afk couldn't be reached.");
    expect(screen.getByRole("dialog").contains(line)).toBe(true);
    expect(said).not.toHaveBeenCalled();
    said.mockRestore();
  });
});
