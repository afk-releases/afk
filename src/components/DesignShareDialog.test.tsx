// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ShareRow } from "./DesignShareDialog";
import { expectAccessible } from "./test-a11y";

// As the hook answers: null until the first read, with `failure` once that read failed (AFK-8506).
const page: { shares: ShareRow[] | null; failure: string | null } = { shares: [], failure: null };
vi.mock("@/lib/client-data", () => ({
  mutate: vi.fn(async () => {
    await held;
    return answered ?? { ok: true, status: 200, data: { share: made } };
  }),
  useDelayed: () => true,
  useDetail: () => ({
    data: page.shares === null ? null : { shares: page.shares },
    setData: () => {},
    missing: false,
    failure: page.failure,
    refresh: () => reread(),
  }),
}));

/** Where set, what a write answers; and the read a press starts after it, which a test may hold. */
let answered: object | null = null;
let reread: () => Promise<unknown> = async () => {};

/** Where set, a write waits on it, so a test reads the press while the write is out. */
let held: Promise<void> | null = null;
const made: ShareRow = { id: "s9", version: 1, url: "https://fixture.example/share/s9", expiresAt: "2026-12-26T10:00:00.000Z", createdAt: "2026-11-26T10:00:00.000Z", createdBy: null };

const { default: DesignShareDialog } = await import("./DesignShareDialog");

afterEach(() => {
  cleanup();
  page.failure = null;
  held = null;
  answered = null;
  reread = async () => {};
  vi.restoreAllMocks();
});

describe("Share a design", () => {
  it("reads as accessible to axe, open with its live links (Q8)", async () => {
    page.shares = [
      { id: "s1", version: 3, url: "https://fixture.example/share/s1", expiresAt: "2026-11-25T10:00:00.000Z", createdAt: "2026-10-26T10:00:00.000Z", createdBy: { id: "u1", name: "Ada Fixture" } },
      { id: "s2", version: 2, url: null, expiresAt: "2026-11-02T10:00:00.000Z", createdAt: "2026-10-19T10:00:00.000Z", createdBy: null },
    ];
    render(<DesignShareDialog designId="d1" scope={{ kind: "product", id: "p1" }} version={3} onClose={() => {}} />);
    const dialog = screen.getByRole("dialog", { name: "Share version 3" });
    expect(within(dialog).getAllByRole("listitem")).toHaveLength(2);
    expect(within(dialog).getByRole("button", { name: "Create link" })).toBeTruthy();
    await expectAccessible(document.body, "DesignShareDialog");
  });

  it("reads as accessible to axe, open with no live links (Q8)", async () => {
    page.shares = [];
    render(<DesignShareDialog designId="d1" scope={{ kind: "product", id: "p1" }} version={1} onClose={() => {}} />);
    expect(screen.getByRole("dialog", { name: "Share version 1" })).toBeTruthy();
    expect(screen.getByText("None.")).toBeTruthy();
    await expectAccessible(document.body, "DesignShareDialog empty");
  });

  /* AFK-8506: Live links reads Loading… until the shares read answers, and
     the shared line once it fails, since it reads only once. */
  it("reads Live links Loading…, never None., until the shares read answers", () => {
    page.shares = null;
    render(<DesignShareDialog designId="d1" scope={{ kind: "product", id: "p1" }} version={1} onClose={() => {}} />);
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText("None.")).toBeNull();
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });

  it("reads Live links' failure line, muted, once the shares read failed, and how to read again", () => {
    page.shares = null;
    page.failure = "afk couldn't be reached.";
    render(<DesignShareDialog designId="d1" scope={{ kind: "product", id: "p1" }} version={1} onClose={() => {}} />);
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("Live links couldn't be read. afk couldn't be reached. Close this and open it again to read them.");
    expect(line.className).toContain("text-muted-foreground");
    expect(screen.queryByText("None.")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });
});

// AFK-10591. Each press that sends turns to the act's own word while its
// write is out, locked but keeping focus, as the UX standard's *A press says
// what it is doing until afk answers* has it.
describe("a press of Share a design while its write is out (AFK-10591)", () => {
  let answer = () => {};
  const hold = () => {
    held = new Promise((resolve) => (answer = resolve));
  };
  async function press(name: string, word: string) {
    const button = screen.getByRole("button", { name });
    // Pressed by keyboard: Enter on the focused button, then the click a browser fires for it, which jsdom doesn't.
    // The dialog puts focus in itself as it opens; the press takes it from there.
    await waitFor(() => expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true));
    button.focus();
    await act(async () => {
      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.click(button);
      fireEvent.keyUp(button, { key: "Enter" });
    });
    expect(button.textContent).toBe(word);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    await expectAccessible(document.body, `DesignShareDialog ${word}`);
    await act(async () => answer());
  }

  it("reads Creating… on Create link", async () => {
    hold();
    page.shares = [];
    render(<DesignShareDialog designId="d1" scope={{ kind: "product", id: "p1" }} version={1} onClose={() => {}} />);
    await press("Create link", "Creating…");
  });

  it("reads Revoking… on Revoke", async () => {
    hold();
    page.shares = [{ id: "s1", version: 1, url: "https://fixture.example/share/s1", expiresAt: "2026-12-26T10:00:00.000Z", createdAt: "2026-11-26T10:00:00.000Z", createdBy: null }];
    render(<DesignShareDialog designId="d1" scope={{ kind: "product", id: "p1" }} version={1} onClose={() => {}} />);
    await press("Revoke", "Revoking…");
  });
});

// AFK-11246. A press's failure reads inside the dialog as role="alert",
// never the browser's alert(). Revoke's word stands until the dialog's read
// after it lands; Create link's result is afk's answer, the link itself.
describe("a press of Share a design that fails, and what it reads back (AFK-11246)", () => {
  const unreached = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
  const live: ShareRow = { id: "s1", version: 1, url: "https://fixture.example/share/s1", expiresAt: "2026-12-26T10:00:00.000Z", createdAt: "2026-11-26T10:00:00.000Z", createdBy: null };
  const draw = () => render(<DesignShareDialog designId="d1" scope={{ kind: "product", id: "p1" }} version={1} onClose={() => {}} />);

  it.each([
    ["Create link", []],
    ["Revoke", [live]],
  ])("reads %s's failure inside the dialog", async (name, shares) => {
    answered = unreached;
    page.shares = shares as ShareRow[];
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    draw();
    fireEvent.click(screen.getByRole("button", { name }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("afk couldn't be reached.");
    expect(screen.getByRole("dialog").contains(line)).toBe(true);
    expect(alert).not.toHaveBeenCalled();
  });

  it("reads Revoking… until the dialog's read after it lands", async () => {
    page.shares = [live];
    let landed = () => {};
    reread = () => new Promise<void>((r) => (landed = r));
    draw();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Revoke" })));
    expect(screen.getByRole("button", { name: "Revoking…" })).toBeTruthy();
    await act(async () => landed());
    await waitFor(() => expect(screen.queryByRole("button", { name: "Revoking…" })).toBeNull());
  });

  it("reads Create link's link from afk's answer", async () => {
    page.shares = [];
    reread = () => new Promise<void>(() => {});
    draw();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create link" })));
    expect((screen.getByLabelText(/^Link, until/) as HTMLInputElement).value).toBe(made.url);
  });
});
