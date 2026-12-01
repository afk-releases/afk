// @vitest-environment jsdom
//
// AFK-5512. Deployments at product scope: Landed, then each group's places
// by rung and installation, outside the ladder apart and targets with no place yet after;
// a place opened shows what it runs, its soak, what comes next with its
// gates and its recent moves; History lists every move by day, its chips
// narrowing it by rung.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeploymentPlace, DeploymentsPayload } from "@/lib/domain/deployments";
import type { ReleasesWaiting } from "@/lib/domain/releases";
import { expectAccessible } from "./test-a11y";
import { aheadWords, sinceWords } from "@/lib/moment-words";
import { gateMoments, inReaderZone } from "./test-zone";

/** When afk reads a failed first reading again: a minute from now, as `KEPT_FAILED_MS` sets it. */
const RETRY_AT = new Date(Date.now() + 60_000).toISOString();

const page: { payload: DeploymentsPayload | ReleasesWaiting | null; url: string | null; failure: string | null; settle: (() => void) | null } = { payload: null, url: null, failure: null, settle: null };
vi.mock("@/lib/client-data", () => ({
  useDetail: (endpoint: string) => {
    page.url = endpoint;
    // A refresh settles when the test says its read has ended, as singleFlight's promise does.
    return { data: page.payload, failure: page.failure, refresh: () => new Promise<void>((done) => (page.settle = done)) };
  },
}));
vi.mock("./ReleaseControl", () => ({ ReleaseInstallButton: () => <button type="button">Install now</button> }));
vi.mock("./PlaceControls", () => ({ GateOverride: () => <button type="button">Override</button> }));
vi.mock("./ScopeProvider", () => ({ useScope: () => ({ scope: { kind: "product", id: "p", slug: "shop", name: "Shop", clientId: "c", clientName: "Acme" } }) }));
// History's page is 3 moves here, not 300: a whole page drawn and read by axe took two cases 2 s each (AFK-9667).
vi.mock("@/lib/domain/deployments", async (orig) => ({ ...(await orig<typeof import("@/lib/domain/deployments")>()), HISTORY_MOVES: 3 }));
vi.mock("./PageHeader", () => ({ default: ({ title, meta }: { title: string; meta: React.ReactNode }) => <header><h1>{title}</h1>{meta}</header> }));

const { default: DeploymentsView } = await import("./DeploymentsView");

afterEach(() => {
  cleanup();
  page.failure = null;
  page.settle = null;
});

const now = new Date();
const today = (h: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, 0).toISOString();

const place = (over: Partial<DeploymentPlace>): DeploymentPlace => ({
  key: "prd",
  target: "prd",
  name: "prd",
  version: "a3f9e10".padEnd(40, "0"),
  commit: true,
  repo: "deploy",
  since: today(1),
  tone: "current",
  line: "Up to date",
  more: null,
  next: null,
  quiet: "nothing new",
  serves: false,
  ...over,
});

const payload = (): DeploymentsPayload => ({
  productId: "p",
  productName: "Shop",
  landed: [{ repo: "deploy", version: "f90ef04".padEnd(40, "0"), since: today(1), line: "integration · follows main", url: null, building: null }],
  groups: [
    {
      name: "shop",
      counts: "1 on its way, 1 up to date",
      rungs: [
        { rung: "staging", boxes: [{ installation: "Staging", places: [place({ key: "stg", target: "stg", name: "stg" })] }] },
        {
          rung: "production",
          boxes: [
            {
              installation: "Live",
              places: [
                place({
                  tone: "moving",
                  line: "7c21d4e on its way: soak: 2h of 12h",
                  next: {
                    version: "7c21d4e".padEnd(40, "0"),
                    commit: true,
                    deliveryId: "d9",
                    gates: [
                      { key: "soak", label: "soak: 2h of 12h", mark: "under-way" },
                      { key: "card", label: "your approval", mark: "you", overridable: true },
                    ],
                  },
                  quiet: null,
                }),
              ],
            },
          ],
        },
      ],
      outside: [place({ key: "rehearsal", target: "rehearsal", name: "rehearsal", tone: "waiting", line: "Nothing here yet", version: null, since: null })],
    },
  ],
  unplaced: [place({ key: "loose", target: "loose", name: "loose" })],
  history: [
    { id: "m2", at: today(2), target: "prd", place: "prd", rung: "production", placed: true, version: "a3f9e10".padEnd(40, "0"), commit: true, repo: "deploy", what: "Rolled back from 71e3d08", tone: "rolled-back", by: "afk, on a breach" },
    { id: "m1", at: today(1), target: "stg", place: "stg", rung: "staging", placed: true, version: "b".repeat(40), commit: true, repo: "deploy", what: "Delivered", tone: "current", by: "the ops manager" },
  ],
  historyMore: false,
});

describe("DeploymentsView", () => {
  it("says older moves follow the newest, and Show older asks for the next page of them (AFK-8984)", async () => {
    const first = payload();
    // A whole first page of moves, as the server answers one with older moves after it: two today and one yesterday, so History draws two days.
    const history = Array.from({ length: 3 }, (_, i) => ({ ...first.history[1], id: `m${i}`, at: new Date(Date.parse(today(1)) - i * 45 * 60_000).toISOString() }));
    page.payload = { ...first, history, historyMore: true };
    render(<DeploymentsView productId="p" />);
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(screen.getByText("These are the newest 3 moves, and older ones follow.")).toBeTruthy();
    expect(screen.getAllByRole("region").map((r) => r.getAttribute("aria-label"))).toEqual(["Today", "Yesterday"]);
    expect(page.url).not.toContain("moves=");
    await expectAccessible(document.body, "DeploymentsView history");
    fireEvent.click(screen.getByRole("button", { name: "Show older moves" }));
    expect(page.url).toMatch(/&moves=6$/);
    // Until the answer holds them, the ask reads as under way.
    // Locked, and focus stays on it (focusableWhenDisabled).
    expect(screen.getByRole("button", { name: /Reading older moves/ }).getAttribute("aria-disabled")).toBe("true");
    cleanup();
    page.payload = payload();
    render(<DeploymentsView productId="p" />);
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(screen.queryByText(/older ones follow/)).toBeNull();
  });

  it("says a failed read of older moves failed, and lets Show older ask again (AFK-8984)", async () => {
    const first = payload();
    // Two today and one yesterday, as above.
    const history = Array.from({ length: 3 }, (_, i) => ({ ...first.history[1], id: `m${i}`, at: new Date(Date.parse(today(1)) - i * 45 * 60_000).toISOString() }));
    page.payload = { ...first, history, historyMore: true };
    const { rerender } = render(<DeploymentsView productId="p" />);
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(screen.getAllByRole("region").map((r) => r.getAttribute("aria-label"))).toEqual(["Today", "Yesterday"]);
    fireEvent.click(screen.getByRole("button", { name: "Show older moves" }));
    // The read of `moves=6` fails, and the hook keeps the last answer beside its failure.
    page.failure = "afk didn't answer in time.";
    rerender(<DeploymentsView productId="p" />);
    expect(screen.getByRole("status").textContent).toBe("Older moves couldn't be read. afk didn't answer in time.");
    const again = screen.getByRole("button", { name: "Show older moves" }) as HTMLButtonElement;
    expect(again.getAttribute("aria-disabled")).not.toBe("true");
    await expectAccessible(document.body, "DeploymentsView older moves failed");
    // Pressed again, it reads as under way until the read ends, the old failure gone.
    fireEvent.click(again);
    expect(page.url).toMatch(/&moves=6$/);
    const reading = screen.getByRole("button", { name: /Reading older moves/ });
    expect(reading.getAttribute("aria-disabled")).toBe("true");
    expect(screen.queryByText(/couldn't be read/)).toBeNull();
    // The read fails again in the same words: they come back, and so does the press.
    await act(async () => page.settle!());
    expect(screen.getByRole("status").textContent).toBe("Older moves couldn't be read. afk didn't answer in time.");
    expect(screen.getByRole("button", { name: "Show older moves" }).getAttribute("aria-disabled")).not.toBe("true");
  });

  it("says it couldn't be read where the first reading failed, and when afk reads it again, never that it is still being read (AFK-8806)", () => {
    page.payload = { unread: true, productId: "p", productName: "Shop", retryAt: RETRY_AT };
    render(<DeploymentsView productId="p" />);
    expect(screen.getByText(`Where each of Shop's places stands couldn't be read. afk reads it again at ${aheadWords(RETRY_AT)}, and it shows here once it's in.`)).toBeTruthy();
    expect(screen.queryByText(/still being read/)).toBeNull();
  });

  it("says where each place stands is still being read after a boot, and draws the places once the reading is in (AFK-5438)", () => {
    page.payload = { reading: true, productId: "p", productName: "Shop" };
    const { rerender } = render(<DeploymentsView productId="p" />);
    expect(screen.getByText("Where each of Shop's places stands is still being read. It shows here once it's in.")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByText(/not found/)).toBeNull();

    // The server's nudge brings the reading, and the same page draws it.
    page.payload = payload();
    rerender(<DeploymentsView productId="p" />);
    expect(screen.queryByText(/still being read/)).toBeNull();
    expect(screen.getAllByText("Shop · 3 places · 1 target with no place yet").length).toBeGreaterThan(0);
  });

  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    page.payload = payload();
    render(<DeploymentsView productId="p" />);
    await expectAccessible(document.body, "DeploymentsView");
  });

  it("draws Landed, each rung's installations, outside the ladder and targets with no place yet", () => {
    page.payload = payload();
    render(<DeploymentsView productId="p" />);
    expect(page.url).toBe("/api/products/p/deployments?reading=say&unread=say");
    expect(screen.getAllByText("Shop · 3 places · 1 target with no place yet").length).toBeGreaterThan(0);
    const desk = screen.getByRole("region", { name: "shop" });
    expect(within(desk).getByText("1 on its way, 1 up to date")).toBeTruthy();
    expect(within(desk).getByRole("region", { name: "Production: Live" })).toBeTruthy();
    expect(within(within(desk).getByRole("region", { name: "Outside the ladder" })).getByText("takes versions apart from the ladder")).toBeTruthy();
    expect(screen.getAllByRole("region", { name: "No place yet" }).length).toBeGreaterThan(0);
    expect(within(desk).getByText("deploy main")).toBeTruthy();
    // Each card is named by the words it shows, in order, and aria-expanded says it opens (AFK-6858).
    const prd = within(desk).getByRole("button", { name: /^prd since .+? deploy a3f9e10 7c21d4e on its way: soak: 2h of 12h$/ });
    expect(prd.getAttribute("aria-label")).toBeNull();
    expect(prd.getAttribute("aria-expanded")).toBe("false");
    expect(within(desk).getByRole("button", { name: /^deploy main .+? f90ef04 integration · follows main$/ })).toBeTruthy();
  });

  it("opens a place: its soak, what comes next with its gates, and its recent moves", () => {
    page.payload = payload();
    render(<DeploymentsView productId="p" />);
    fireEvent.click(screen.getAllByRole("button", { name: /^prd\b/ })[0]);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/Runs deploy a3f9e10/)).toBeTruthy();
    const soak = within(dialog).getByRole("region", { name: "The soak" });
    expect(within(soak).getByText("soak: 2h of 12h")).toBeTruthy();
    const next = within(dialog).getByRole("region", { name: "Next" });
    expect(within(next).getByText("your approval")).toBeTruthy();
    expect(within(next).getByRole("button", { name: "Override" })).toBeTruthy();
    expect(within(next).getByRole("link", { name: /Open it in Releases/ }).getAttribute("href")).toBe(`/p/shop/releases?v=${"7c21d4e".padEnd(40, "0")}`);
    const moves = within(dialog).getByRole("region", { name: "Recent moves" });
    expect(within(moves).getByText("Rolled back from 71e3d08")).toBeTruthy();
    // One target's history: its chip is named by the target it shows, then what a press does (AFK-6858).
    fireEvent.click(within(dialog).getByRole("button", { name: "This place's history" }));
    const chip = screen.getByRole("button", { name: "prd: show every place" });
    expect(chip.getAttribute("aria-label")).toBeNull();
  });

  // AFK-6183: the hub's Install now gate from its prepared delivery carries Override in The soak, directly above Next's Install now.
  it("shows the hub's journeys-replayed gate with Override in its panel, beside Install now", () => {
    const p = payload();
    p.groups[0].rungs[1].boxes[0].places = [
      place({
        key: "hub",
        target: "hub",
        name: "hub",
        tone: "moving",
        line: "7c21d4e on its way: journeys replayed: 1 of 1 failed",
        next: {
          version: "7c21d4e".padEnd(40, "0"),
          commit: true,
          deliveryId: "hub-d1",
          gates: [
            { key: "journeys-replayed", label: "journeys replayed: 1 of 1 failed", mark: "not-yet", overridable: true },
            { key: "install", label: "a Production approver's Install now", mark: "not-yet", install: true },
          ],
        },
        quiet: null,
      }),
    ];
    page.payload = p;
    render(<DeploymentsView productId="p" />);
    fireEvent.click(screen.getAllByRole("button", { name: /^hub\b/ })[0]);
    const dialog = screen.getByRole("dialog");
    const soak = within(dialog).getByRole("region", { name: "The soak" });
    expect(within(soak).getByText("journeys replayed: 1 of 1 failed")).toBeTruthy();
    expect(within(soak).getByRole("button", { name: "Override" })).toBeTruthy();
    expect(within(within(dialog).getByRole("region", { name: "Next" })).getByRole("button", { name: "Install now" })).toBeTruthy();
  });

  it("draws the moments a place's line and its gates name in afk's forms in the reader's zone, never as UTC (AFK-12231)", () => {
    inReaderZone();
    const { past, ahead, pastUtc, aheadUtc } = gateMoments();
    const p = payload();
    p.groups[0].rungs[1].boxes[0].places = [
      place({
        key: "hub",
        target: "hub",
        name: "hub",
        tone: "moving",
        line: `7c21d4e on its way: journeys replayed: lost once, runs again at ${aheadUtc}`,
        next: {
          version: "7c21d4e".padEnd(40, "0"),
          commit: true,
          deliveryId: "hub-d1",
          gates: [
            { key: "journeys-replayed", label: `journeys replayed: lost once, runs again at ${aheadUtc}`, detail: `journeys replayed: AFK-1's replay on stg-hub was lost, and runs again at ${aheadUtc}: it couldn't reach stg`, mark: "under-way" },
            { key: "step", label: "passed stg-hub", detail: `passed stg-hub, delivered there ${pastUtc}`, mark: "met" },
          ],
        },
        quiet: null,
      }),
    ];
    page.payload = p;
    render(<DeploymentsView productId="p" />);
    expect(document.body.textContent).toContain(`7c21d4e on its way: journeys replayed: lost once, runs again at ${aheadWords(ahead)}`);
    fireEvent.click(screen.getAllByRole("button", { name: /^hub\b/ })[0]);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(`journeys replayed: AFK-1's replay on stg-hub was lost, and runs again at ${aheadWords(ahead)}: it couldn't reach stg`)).toBeTruthy();
    expect(within(dialog).getByText(`passed stg-hub, delivered there ${sinceWords(past)}`)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/UTC/);
  });

  // AFK-12230: a place's own soak lines (AFK-5515) sit in The soak with the floor, counted there, and none under Next.
  it("holds the floor and every soak: line in The soak with its count, and the other gates under Next", () => {
    const p = payload();
    const lines = [
      { key: "soak", label: "soak: 12h of 12h", mark: "met" },
      { key: "soak:rounds", label: "rounds: 2 of 3 passed on stg: 1 to go", mark: "under-way" },
      { key: "soak:load", label: "load: 400 of 500 over 2 runs on stg: 100 to go", mark: "under-way" },
      { key: "soak:restarts", label: "restarts: 1 of 2 carried on stg: 1 to go", mark: "under-way" },
      { key: "soak:targets", label: "targets: stg within the register's targets in the soak", mark: "met" },
      { key: "soak:probes", label: "probes: 1 of 1 answering on stg", mark: "met" },
      { key: "soak:memory", label: "memory: warming up on stg", mark: "under-way" },
      { key: "soak:crashes", label: "crashes: none on stg over 2 runs", mark: "met" },
      { key: "soak:stalls", label: "stalls: none on stg over 2 runs", mark: "met" },
      { key: "soak:proof", label: "proof: not run yet", mark: "not-yet" },
      { key: "journeys-replayed", label: "journeys replayed: 1 of 1 passed", mark: "met" },
    ] as const;
    p.groups[0].rungs[1].boxes[0].places = [
      place({
        key: "hub",
        target: "hub",
        name: "hub",
        tone: "moving",
        line: "7c21d4e on its way: rounds: 2 of 3 passed on stg",
        next: {
          version: "7c21d4e".padEnd(40, "0"),
          commit: true,
          deliveryId: "hub-d2",
          gates: [...lines.map((g) => ({ ...g })), { key: "card", label: "your approval", mark: "you" }, { key: "install", label: "a Production approver's Install now", mark: "not-yet", install: true }],
        },
        quiet: null,
      }),
    ];
    page.payload = p;
    render(<DeploymentsView productId="p" />);
    fireEvent.click(screen.getAllByRole("button", { name: /^hub\b/ })[0]);
    const dialog = screen.getByRole("dialog");
    const soak = within(dialog).getByRole("region", { name: "The soak" });
    const next = within(dialog).getByRole("region", { name: "Next" });
    expect(within(soak).getByText("6 of 11 met")).toBeTruthy();
    for (const g of lines) {
      expect(within(soak).getByText(g.label)).toBeTruthy();
      expect(within(next).queryByText(g.label)).toBeNull();
    }
    expect(within(next).getByText("your approval")).toBeTruthy();
    expect(within(next).getByRole("button", { name: "Install now" })).toBeTruthy();
    expect(within(soak).queryByText("your approval")).toBeNull();
  });

  /* AFK-7208: a target that declares no place has no place yet, and the line says who acts, never the tool. */
  it("words a target with no place as having no place yet, at desk, on a phone and in History, naming no tool", () => {
    const p = payload();
    p.history.unshift({ id: "m3", at: today(3), target: "loose", place: "loose", rung: null, placed: false, version: "c".repeat(40), commit: true, repo: "deploy", what: "Delivered", tone: "current", by: "the ops manager" });
    page.payload = p;
    render(<DeploymentsView productId="p" />);
    const words = () => document.body.textContent ?? "";
    expect(screen.getByText("These targets declare no place yet. A session proposes where each one stands, by installation, rung and group, and afk sets it once you accept the proposal in the Inbox.")).toBeTruthy();
    expect(screen.getByText("A session proposes each target's place, and you accept it in the Inbox")).toBeTruthy();
    expect(words()).not.toMatch(/set_places|not placed/i);
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(screen.getByRole("button", { name: /^No place yet/ })).toBeTruthy();
    // The header counts only places, so the chip over every target isn't one.
    expect(screen.getByRole("button", { name: /^All/ }).textContent).not.toMatch(/places/);
    expect(screen.getAllByText("No place yet").length).toBeGreaterThan(0);
    expect(words()).not.toMatch(/set_places|not placed/i);
  });

  it("lists every move in History by day, and its chips narrow it by rung", () => {
    page.payload = payload();
    render(<DeploymentsView productId="p" />);
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(screen.getAllByText("Rolled back from 71e3d08").length).toBeGreaterThan(0);
    expect(screen.getAllByText("afk, on a breach").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Today").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: /^Staging/ }));
    expect(screen.queryAllByText("Rolled back from 71e3d08")).toEqual([]);
    expect(screen.getAllByText("Delivered").length).toBeGreaterThan(0);
  });
});
