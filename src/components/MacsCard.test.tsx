// @vitest-environment jsdom
//
// AFK-2052, Q8. The Macs card reads as accessible to axe with a pool in each
// state: a connected Mac running and queueing work with devices on its
// network, a draining one and an offline one; with a Mac's menu open; and
// with Add a Mac's join command shown.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MacCard, MacCardClient } from "@/lib/mac-service/coordinator";
import { expectAccessible } from "./test-a11y";

const NOW = Date.parse("2026-10-22T10:00:00.000Z");

const mac = (over: Partial<MacCard>): MacCard => ({
  id: "mac-1",
  name: "Fixture Mac",
  model: "Mac mini (M4)",
  memoryGb: 32,
  state: "connected",
  lastSeenAt: "2026-10-22T09:59:00.000Z",
  slots: { builds: { taken: 1, total: 2 }, sims: { taken: 1, total: 3 } },
  xcodes: ["Xcode 26.1"],
  runtimes: ["iOS 26.1"],
  running: [],
  waiting: [],
  network: [],
  roles: ["VM host", "simulator host"],
  leaseUsers: true,
  unready: [],
  ...over,
});

const view: { macs: MacCard[]; clients: MacCardClient[] } = {
  clients: [
    { id: "client-1", name: "Fixture client" },
    { id: "client-2", name: "Second fixture client" },
  ],
  macs: [
    mac({
      running: [
        { id: "j1", kind: "build", label: "Build fixture-app", todoRef: "FIX-31", state: "running", since: "2026-10-22T09:58:00.000Z", line: null },
        { id: "j2", kind: "simulator", label: "iPhone 17 simulator", todoRef: "FIX-32", state: "leased", since: "2026-10-22T09:40:00.000Z", line: null },
      ],
      waiting: [{ id: "j3", kind: "test", label: "Test fixture-app", todoRef: "FIX-33", state: "queued", since: "2026-10-22T09:55:00.000Z", line: "1st for a build slot" }],
      network: [
        { kind: "printer", name: "Fixture printer", model: "Example LaserJet", clientId: null },
        { kind: "till", name: "Fixture till", model: null, clientId: "client-1" },
      ],
    }),
    mac({ id: "mac-2", name: "Second fixture Mac", state: "draining", roles: [], leaseUsers: false, xcodes: [], runtimes: [] }),
    mac({ id: "mac-3", name: "Third fixture Mac", state: "offline", model: null, lastSeenAt: "2026-10-21T18:00:00.000Z" }),
    mac({ id: "mac-4", name: "Fourth fixture Mac", unready: ["VM host: its root helper answers no hello, so it is older than this agent: run scripts/setup-mac-host.sh again"] }),
  ],
};

const sent: { url: string; method?: string; body?: unknown }[] = [];
// While set, each write waits on it, so a test reads a control as its write is pending.
let hold: Promise<void> | null = null;
// How many writes still to come fail, as afk answers a request it couldn't serve.
let failing = 0;
// Whether those failures never reached afk.
let unreached = false;
const FAILED = "afk didn't answer in time (HTTP 503).";
// The card's read back after a press, which a test may hold (AFK-11246).
const read: { back: () => unknown } = { back: () => {} };

vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  useDelayed: () => true,
  useDetail: () => ({ data: view, refresh: () => read.back() }),
  mutate: async (url: string, opts: { method?: string; body?: unknown }) => {
    sent.push({ url, method: opts.method, body: opts.body });
    if (hold) await hold;
    if (failing > 0) {
      failing--;
      return { ok: false, status: unreached ? 0 : 503, data: {}, line: unreached ? "afk couldn't be reached." : FAILED };
    }
    return { ok: true, status: 200, data: { command: "curl -fsSL https://hub.example.com/join | sh -s -- FIXTURE", expiresAt: "2026-10-22T10:30:00.000Z" } };
  },
}));

const { default: MacsCard } = await import("./MacsCard");

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  failing = 0;
  unreached = false;
  read.back = () => {};
});

describe("the Macs card", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(<MacsCard />);
    await expectAccessible(document.body, "MacsCard");
  });

  it("says which role a Mac can't run now, and why (AFK-2550)", () => {
    render(<MacsCard />);
    expect(screen.getByText("Can’t take work as a VM host: its root helper answers no hello, so it is older than this agent: run scripts/setup-mac-host.sh again")).toBeTruthy();
  });

  it("reads as accessible to axe with a Mac's menu open (Q8)", async () => {
    render(<MacsCard />);
    fireEvent.click(screen.getByRole("button", { name: "More for Fixture Mac" }));
    await screen.findByRole("menuitem", { name: "Drain" });
    await expectAccessible(document.body, "MacsCard");
  });

  it("shows the client each device serves, and No client where nobody set one (AFK-4143)", () => {
    render(<MacsCard />);
    expect(screen.getByRole("button", { name: "Whose till Fixture till is: Fixture client" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Whose printer Fixture printer is: No client" })).toBeTruthy();
  });

  it("gives a device's chip a 44pt box below lg and 24px from it, round its unchanged 20px pill (AFK-10157)", () => {
    render(<MacsCard />);
    const chip = screen.getByRole("button", { name: "Whose till Fixture till is: Fixture client" });
    expect(chip.className.split(/\s+/)).toEqual(expect.arrayContaining(["min-h-11", "min-w-11", "lg:min-h-6", "lg:min-w-6", "outline-none"]));
    expect(chip.className).not.toContain("rounded-full");
    const pill = chip.firstElementChild!;
    expect(pill.className.split(/\s+/)).toEqual(expect.arrayContaining(["rounded-full", "leading-[18px]", "group-hover:bg-muted", "group-data-popup-open:bg-muted", "group-focus-visible:ring-3"]));
  });

  it("reads as accessible to axe with a device's menu open, and sets whose it is from it (AFK-4143)", async () => {
    sent.length = 0;
    render(<MacsCard />);
    fireEvent.click(screen.getByRole("button", { name: "Whose printer Fixture printer is: No client" }));
    const pick = await screen.findByRole("menuitemradio", { name: "Second fixture client" });
    expect(screen.getByRole("menuitemradio", { name: "No client" }).getAttribute("aria-checked")).toBe("true");
    await expectAccessible(document.body, "MacsCard");
    fireEvent.click(pick);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ url: "/api/macs/mac-1", method: "PATCH", body: { device: { kind: "printer", name: "Fixture printer" }, clientId: "client-2" } });
  });

  it("keeps focus on a device's chip, locked and saying Setting…, while its write is pending (AFK-4143)", async () => {
    sent.length = 0;
    let release = () => {};
    hold = new Promise((r) => (release = r));
    try {
      render(<MacsCard />);
      const chip = screen.getByRole("button", { name: "Whose printer Fixture printer is: No client" });
      chip.focus();
      fireEvent.click(chip);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: "Second fixture client" }));
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      await vi.waitFor(() => expect(chip.textContent).toContain("Setting…"));
      expect(chip.getAttribute("aria-disabled")).toBe("true");
      expect(chip.hasAttribute("disabled")).toBe(false);
      // The menu closed, focus comes back to the chip, locked as it is.
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      await vi.waitFor(() => expect(document.activeElement).toBe(chip));
    } finally {
      release();
      hold = null;
    }
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Whose printer Fixture printer is: No client" }).getAttribute("aria-disabled")).not.toBe("true"));
  });

  it("sends a device back to No client (AFK-4143)", async () => {
    sent.length = 0;
    render(<MacsCard />);
    fireEvent.click(screen.getByRole("button", { name: "Whose till Fixture till is: Fixture client" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "No client" }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].body).toEqual({ device: { kind: "till", name: "Fixture till" }, clientId: null });
  });

  it("reads as accessible to axe with Add a Mac's command shown (Q8)", async () => {
    render(<MacsCard />);
    fireEvent.click(screen.getByRole("button", { name: "Add a Mac…" }));
    await screen.findByText(/hub\.example\.com\/join/);
    await expectAccessible(document.body, "MacsCard");
  });

  it("says a failed ask for a join code failed, in place of Loading…, and Try again asks again (AFK-9850)", async () => {
    failing = 1;
    render(<MacsCard />);
    fireEvent.click(screen.getByRole("button", { name: "Add a Mac…" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe(`afk couldn’t make a join code. ${FAILED}`);
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getByRole("button", { name: "Copy" }).hasAttribute("disabled")).toBe(true);
    await expectAccessible(document.body, "MacsCard join code failed");
    let release = () => {};
    hold = new Promise((r) => (release = r));
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      });
      // Asking again, it reads Loading… until afk answers.
      expect(screen.getByText("Loading…")).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      release();
      hold = null;
    }
    await screen.findByText(/hub\.example\.com\/join/);
  });

  it("reads Forgetting… on Forget while it is out, locked with focus kept (AFK-9850)", async () => {
    let release = () => {};
    hold = new Promise((r) => (release = r));
    try {
      render(<MacsCard />);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "More for Fixture Mac" }));
      });
      await act(async () => {
        fireEvent.click(await screen.findByRole("menuitem", { name: "Forget this Mac" }));
      });
      const dialog = await screen.findByRole("dialog", { name: "Forget Fixture Mac?" });
      // The dialog puts focus in itself as it opens; the press takes it from there.
      await vi.waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
      const press = screen.getByRole("button", { name: "Forget" });
      // Pressed by keyboard: Enter on the focused button, then the click a browser fires for it, which jsdom doesn't.
      press.focus();
      await act(async () => {
        fireEvent.keyDown(press, { key: "Enter" });
        fireEvent.click(press);
        fireEvent.keyUp(press, { key: "Enter" });
      });
      expect(press.textContent).toBe("Forgetting…");
      expect(press.getAttribute("aria-disabled")).toBe("true");
      expect(document.activeElement).toBe(press);
      await expectAccessible(document.body, "MacsCard forgetting");
    } finally {
      release();
      hold = null;
    }
  });

  it("says a Drain that never reached afk on the Mac's row, never in alert() (AFK-11246)", async () => {
    const said = vi.spyOn(window, "alert").mockImplementation(() => {});
    failing = 1;
    unreached = true;
    render(<MacsCard />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "More for Fixture Mac" }));
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Drain" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not change the Mac: afk couldn't be reached.");
    expect(said).not.toHaveBeenCalled();
  });

  it("says Draining… until the card has read the Mac back (AFK-11246)", async () => {
    let landed: (() => void) | null = null;
    read.back = () => new Promise<void>((done) => (landed = done));
    render(<MacsCard />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "More for Fixture Mac" }));
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Drain" }));
    await vi.waitFor(() => expect(landed).not.toBeNull());
    expect(screen.getByText("Draining…")).toBeTruthy();
    await act(async () => landed!());
    await vi.waitFor(() => expect(screen.queryByText("Draining…")).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says whose a device is couldn't be set beside its chip, and Setting… until the card has read it back (AFK-11246)", async () => {
    const said = vi.spyOn(window, "alert").mockImplementation(() => {});
    failing = 1;
    unreached = true;
    render(<MacsCard />);
    const chip = () => screen.getByRole("button", { name: /^Whose printer Fixture printer is/ });
    fireEvent.click(chip());
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Second fixture client" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not set whose Fixture printer is: afk couldn't be reached.");
    // In the row of the network's chips, beside its own.
    expect(line.parentElement?.contains(chip())).toBe(true);
    expect(said).not.toHaveBeenCalled();
    let landed: (() => void) | null = null;
    read.back = () => new Promise<void>((done) => (landed = done));
    // The menu stays open on a pick; the same pick again is a press again.
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Second fixture client" }));
    await vi.waitFor(() => expect(landed).not.toBeNull());
    expect(chip().textContent).toContain("Setting…");
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => landed!());
    await vi.waitFor(() => expect(chip().textContent).not.toContain("Setting…"));
  });

  it("says a Forget afk refused inside its dialog, leaving Forget pressable, and Forgetting… until the card has read the Macs back (AFK-11246)", async () => {
    const said = vi.spyOn(window, "alert").mockImplementation(() => {});
    failing = 1;
    unreached = true;
    render(<MacsCard />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "More for Fixture Mac" }));
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Forget this Mac" }));
    const dialog = await screen.findByRole("dialog", { name: "Forget Fixture Mac?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Forget" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Could not forget the Mac: afk couldn't be reached.");
    await vi.waitFor(() => expect(within(dialog).getByRole("button", { name: "Forget" }).getAttribute("aria-disabled")).not.toBe("true"));
    let landed: (() => void) | null = null;
    read.back = () => new Promise<void>((done) => (landed = done));
    fireEvent.click(within(dialog).getByRole("button", { name: "Forget" }));
    await vi.waitFor(() => expect(landed).not.toBeNull());
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: "Forgetting…" })).toBeTruthy();
    await act(async () => landed!());
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(said).not.toHaveBeenCalled();
  });
});
