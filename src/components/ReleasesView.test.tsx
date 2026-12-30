// @vitest-environment jsdom
//
// AFK-5513, drawn by release since AFK-12340. Releases draws each release as
// a row with the todos it carries and a cell for each place; the chips narrow
// it; a row opens in place to its todos, what a place takes with it and,
// where a place waits to take it, its gates with Override and the move
// sheet. `?v=` opens the release its commit resolves to. On a phone each
// release is a card with its places as a strip.

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReadingUnread, ReleasesPayload, ReleaseTodo, ReleaseTodos, StillReading, VersionRow, VersionRung, VersionsPayload } from "@/lib/domain/releases";
import { expectAccessible } from "./test-a11y";
import { aheadWords, sinceWords } from "@/lib/moment-words";
import { gateMoments, inReaderZone } from "./test-zone";

/** When afk reads a failed first reading again: a minute from now, as `KEPT_FAILED_MS` sets it. */
const RETRY_AT = new Date(Date.now() + 60_000).toISOString();

const SHA = "7c21d4e" + "1".repeat(33);
const SKIP = "a3f9e10" + "4".repeat(33);
const OLD = "2d81c6a" + "2".repeat(33);
const BACK = "71e3d08" + "3".repeat(33);
const BUILD = "e14b7a2" + "5".repeat(33);

const page: {
  versions: VersionsPayload | StillReading | ReadingUnread | null;
  todos: ReleaseTodos | StillReading | ReadingUnread | null;
  places: ReleasesPayload | StillReading | ReadingUnread | null;
  placesFailure: string | null;
  versionsFailure: string | null;
  todosFailure: string | null;
  versionsMissing: boolean;
  v: string | null;
} = { versions: null, todos: null, places: null, placesFailure: null, versionsFailure: null, todosFailure: null, versionsMissing: false, v: null };
const replace = vi.fn();
const mutate = vi.fn(async (..._a: unknown[]) => ({ ok: true, status: 202, data: {} }));
const refreshPlaces = vi.fn(async () => {});
/** Every read the page asked for, in order (AFK-9410). */
const asked: string[] = [];
/** The versions reads the page asked for, newest last. */
const versionsAsked: string[] = [];
const refreshVersions = vi.fn(async () => {});
const kindOf = (endpoint: string) => (endpoint.includes("todos=") ? "todos" : endpoint.includes("?versions=1") ? "versions" : endpoint.includes("/move?") ? "move" : "places");
type Kind = ReturnType<typeof kindOf>;
/** What each read answers, why it failed, and its refresh, by its kind. */
const answers: Record<Kind, () => { data: unknown; failure: string | null; missing: boolean; refresh: () => Promise<void> }> = {
  versions: () => ({ data: page.versions, failure: page.versionsFailure, missing: page.versionsMissing, refresh: refreshVersions }),
  todos: () => ({ data: page.todos, failure: page.todosFailure, missing: false, refresh: async () => {} }),
  move: () => ({ data: null, failure: null, missing: false, refresh: async () => {} }),
  places: () => ({ data: page.places, failure: page.placesFailure, missing: false, refresh: refreshPlaces }),
};
vi.mock("@/lib/client-data", () => ({
  mutate: (...args: unknown[]) => mutate(...args),
  useDelayed: (on: boolean) => on,
  useDetail: (endpoint: string) => {
    const kind = kindOf(endpoint);
    asked.push(endpoint);
    if (kind === "versions" && versionsAsked.at(-1) !== endpoint) versionsAsked.push(endpoint);
    return answers[kind]();
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace }), usePathname: () => "/p/afk/releases", useSearchParams: () => new URLSearchParams(page.v ? { v: page.v } : {}) }));
vi.mock("./you-context", () => ({ useYou: () => ({ id: "p1", name: "Laurence" }) }));
vi.mock("./PageHeader", () => ({ default: ({ title, meta }: { title: string; meta: React.ReactNode }) => <header><h1>{title}</h1>{meta}</header> }));

const { default: ReleasesView } = await import("./ReleasesView");

const at = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
/** A Delivery item holding afk's next release (AFK-14846), as hub-infra's held it on 22 Dec 2026: the longest holding. */
const ITEM = { delivery: "1c8e3efe", target: "hub-infra", version: "d115556" + "2".repeat(33), since: at(2), item: "5037c817" };
const r = (state: VersionRung["state"], over: Partial<VersionRung> = {}): VersionRung => ({ state, at: state === "absent" || state === "none" ? null : at(2), until: null, line: null, ...over });

const row = (sha: string, over: Partial<VersionRow>): VersionRow => ({
  key: `afk@${sha}`,
  repo: "afk",
  sha,
  at: at(3),
  carries: 10,
  builtAt: at(3),
  rungs: { built: r("done"), staging: r("done"), production: r("waiting"), released: r("absent") },
  alsoTakes: {},
  stands: "Waits on the gates for production",
  tone: "moving",
  ...over,
});

const todo = (n: number): ReleaseTodo => ({ ref: `AFK-${5100 + n}`, title: `Todo number ${n}`, kind: n % 2 ? "bug" : "feature", sha: `${n}`.padEnd(40, "6"), landedAt: at(1 + n / 10) });

function versions(): VersionsPayload {
  return {
    view: "versions",
    productId: "p",
    productName: "afk",
    placed: true,
    groups: [
      {
        name: "afk",
        train: true,
        versions: [
          row(SHA, { alsoTakes: { production: [{ key: `afk@${SKIP}`, sha: SKIP, carries: 3 }] } }),
          row(SKIP, { carries: 3, rungs: { built: r("done"), staging: r("done", { until: at(1) }), production: r("none"), released: r("absent") }, stands: "Staging ran it until 7c21d4e replaced it", tone: "settled" }),
          row(OLD, { carries: 6, rungs: { built: r("done"), staging: r("refused", { line: "its delivery failed: the cell's Zot refused its images" }), production: r("none"), released: r("absent") }, stands: "Refused for staging", tone: "refused" }),
          row(BACK, { carries: 3, rungs: { built: r("done"), staging: r("done", { until: at(1.5) }), production: r("rolled-back", { until: at(1), line: "presses slowed to 2.6 s" }), released: r("absent") }, stands: "Production rolled it back", tone: "rolled-back" }),
        ],
        next: { key: "next:afk", carries: 4, build: { sha: BUILD, state: "building", at: at(0.05), why: null }, hold: { kind: "holds", key: `afk@${SHA}`, sha: SHA } },
        todos: { key: `afk@${SHA}`, todos: Array.from({ length: 8 }, (_, i) => todo(i)) },
      },
    ],
  };
}

/** The places read, with the move this release waits on: its gate a Production approver may override. */
function places(): ReleasesPayload {
  return {
    productId: "p",
    productName: "afk",
    source: "chains",
    placed: true,
    groups: [
      {
        key: "afk-release",
        heading: "afk's release",
        places: [
          { key: "workshop", label: "Workshop", line: "", health: null, url: null },
          { key: "hub", label: "hub", line: "", health: null, url: null },
        ],
        rows: [
          {
            key: "afk",
            name: "afk",
            line: null,
            repo: "afk",
            chain: null,
            takes: ["afk"],
            places: [
              { name: "Workshop", target: null, carries: { by: "commit", repo: "afk" } },
              { name: "hub", target: "hub", carries: { by: "commit", repo: "afk" } },
            ],
            cells: [
              { version: SHA, commit: true, at: null, line: null, empty: null, building: null },
              { version: "a3f9e10", commit: true, at: null, line: null, empty: null, building: null },
            ],
            moves: [{ version: SHA, commit: true, gates: [{ key: "soak", label: "soak: 2h of 24h", mark: "under-way", overridable: true }], quiet: null, reason: null, deliveryId: "d1" }],
            waitsOnYou: false,
            onTheWay: true,
          },
        ],
      },
    ],
    environmentError: null,
    serves: [],
  };
}

/** The row's region a press opened, by the release it names. */
const openRegion = (name: string) => {
  const button = screen.getAllByRole("button", { name: new RegExp(`^${name}`) })[0];
  const id = button.getAttribute("aria-controls");
  return id ? document.getElementById(id)! : null;
};
const deskButton = (name: string) => screen.getAllByRole("button", { name: new RegExp(`^${name}`) })[0];

beforeEach(() => {
  page.versions = versions();
  page.todos = null;
  page.places = places();
  page.placesFailure = null;
  page.versionsFailure = null;
  page.todosFailure = null;
  page.versionsMissing = false;
  page.v = null;
});

afterEach(() => {
  cleanup();
  mutate.mockClear();
  replace.mockClear();
  refreshPlaces.mockClear();
  refreshVersions.mockClear();
  versionsAsked.length = 0;
  asked.length = 0;
});

describe("Releases", () => {
  it("reads as accessible to axe, the release in motion open: names, roles and labels (Q8)", async () => {
    render(<ReleasesView productId="p" />);
    await expectAccessible(document.body, "ReleasesView");
  });

  it("says the releases and their gates couldn't be read where the first reading failed, and when afk reads them again (AFK-8806)", () => {
    const unread: ReadingUnread = { unread: true, productId: "p", productName: "afk", retryAt: RETRY_AT };
    const when = aheadWords(unread.retryAt);
    page.versions = unread;
    const { rerender } = render(<ReleasesView productId="p" />);
    expect(screen.getByText(`afk's releases couldn't be read. afk reads them again at ${when}, and they show here once they're in.`)).toBeTruthy();
    page.versions = versions();
    page.places = unread;
    rerender(<ReleasesView productId="p" />);
    expect(screen.getByText(`The gates couldn't be read. afk reads them again at ${when}, and they show here once they're in.`)).toBeTruthy();
  });

  it("says the releases are still being read after a boot, and draws them once the reading is in (AFK-5438)", () => {
    page.versions = { reading: true, productId: "p", productName: "afk" } satisfies StillReading;
    const { rerender } = render(<ReleasesView productId="p" />);
    expect(screen.getByText("afk's releases are still being read. They show here once they're in.")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
    page.versions = versions();
    rerender(<ReleasesView productId="p" />);
    expect(screen.queryByText(/still being read/)).toBeNull();
    expect(screen.getByText("Gates for production")).toBeTruthy();
  });

  // Criterion 1, 6 and 14: each release a row a button opens, named by what it shows, with no Built or Where it stands column.
  it("draws each release as a row, named by what it shows, each place's cell ending with its place, and no Built or Where it stands column", () => {
    render(<ReleasesView productId="p" />);
    expect(screen.getAllByText("afk · 4 releases").length).toBeGreaterThan(0);
    expect(screen.queryByText("Built")).toBeNull();
    expect(screen.queryByText("Where it stands")).toBeNull();
    expect(screen.queryByText("Released")).toBeNull();
    expect(screen.getByText("Release")).toBeTruthy();
    const desk = screen.getAllByRole("button", { name: /^afk 7c21d4e built .+? 10 todos since .+? on staging, Waits on the gates since .+? in production,$/ });
    expect(desk).toHaveLength(1);
    expect(desk[0].getAttribute("aria-label")).toBeNull();
    expect(desk[0].getAttribute("aria-expanded")).toBe("true");
    // A refused delivery reads Refused, its line saying why; a rolled-back one when.
    expect(screen.getAllByRole("button", { name: /^afk 2d81c6a built .+? 6 todos Refused .+? its delivery failed: the cell's Zot refused its images on staging, — in production,$/ })).toHaveLength(1);
    // No cell names the release that replaced it.
    expect(screen.queryByText(/then afk/)).toBeNull();
  });

  // Criterion 2: only the newest release still moving opens; the next release leads under All, closed.
  it("opens only the newest release still moving, the next release leading closed", () => {
    render(<ReleasesView productId="p" />);
    const expanded = screen.getAllByRole("button", { expanded: true });
    expect(new Set(expanded.map((b) => b.textContent!.slice(0, 11)))).toEqual(new Set(["afk 7c21d4e"]));
    const next = screen.getAllByRole("button", { name: /^Next release/ });
    expect(next.every((b) => b.getAttribute("aria-expanded") === "false")).toBe(true);
    expect(next[0].textContent).toContain("building afk e14b7a2");
    expect(next[0].textContent).toContain("takes the newest build once production takes afk 7c21d4e, or staging refuses it");
    // Only All shows it.
    fireEvent.click(screen.getByRole("button", { name: /^Moving\s*1$/ }));
    expect(screen.queryAllByRole("button", { name: /^Next release/ })).toHaveLength(0);
  });

  // Criterion 3: an open release lists its todos, 8 at the desk and 5 on a phone, then Show all, which reads the rest.
  it("lists an open release's todos, 8 then Show all, reading the rest by the todos parameter", () => {
    const { rerender } = render(<ReleasesView productId="p" />);
    const region = openRegion("afk 7c21d4e")!;
    const items = within(within(region).getByRole("region", { name: "Todos" })).getAllByRole("listitem");
    expect(items).toHaveLength(8);
    expect(items.slice(5).every((li) => li.className.includes("hidden @min-[960px]:flex"))).toBe(true);
    expect(within(region).getByText("Todo number 0")).toBeTruthy();
    expect(asked.some((e) => e.includes("todos="))).toBe(false);
    fireEvent.click(within(region).getByRole("button", { name: "Show all 10" }));
    expect(asked.at(-1)).toBe(`/api/products/p/releases?versions=1&todos=${encodeURIComponent(`afk@${SHA}`)}&reading=say&unread=say`);
    expect(within(region).getByRole("button", { name: "Reading all 10…" })).toBeTruthy();
    page.todos = { view: "todos", key: `afk@${SHA}`, train: true, todos: Array.from({ length: 10 }, (_, i) => todo(i)) };
    rerender(<ReleasesView productId="p" />);
    expect(within(within(openRegion("afk 7c21d4e")!).getByRole("region", { name: "Todos" })).getAllByRole("listitem")).toHaveLength(10);
  });

  it("reads a release opened by a press, saying so until its todos land, and that they couldn't be read where the read fails", () => {
    const { rerender } = render(<ReleasesView productId="p" />);
    fireEvent.click(deskButton("afk a3f9e10"));
    expect(replace).toHaveBeenCalledWith(`/p/afk/releases?v=${SKIP}`, { scroll: false });
    expect(within(openRegion("afk a3f9e10")!).getByText("Reading its todos…")).toBeTruthy();
    page.todosFailure = "afk answered 500.";
    rerender(<ReleasesView productId="p" />);
    expect(within(openRegion("afk a3f9e10")!).getByText("Its todos couldn't be read. afk answered 500.")).toBeTruthy();
    page.todosFailure = null;
    page.todos = { view: "todos", key: `afk@${SKIP}`, train: true, todos: [todo(1), todo(2), todo(3)] };
    rerender(<ReleasesView productId="p" />);
    expect(within(openRegion("afk a3f9e10")!).getByText("Todo number 3")).toBeTruthy();
    // Closing it drops it from the address.
    page.v = SKIP;
    rerender(<ReleasesView productId="p" />);
    fireEvent.click(deskButton("afk a3f9e10"));
    expect(replace).toHaveBeenLastCalledWith("/p/afk/releases", { scroll: false });
    expect(deskButton("afk a3f9e10").getAttribute("aria-expanded")).toBe("false");
  });

  // Criterion 4: the gates for the place that waits, with Override, and the link to the move sheet; asked only while such a release is open.
  it("shows the gates of a release a place waits to take with Override, and asks the places read only while it is open", async () => {
    render(<ReleasesView productId="p" />);
    const gates = screen.getByRole("region", { name: "Gates for production" });
    expect(within(gates).getByText("soak: 2h of 24h")).toBeTruthy();
    expect(within(gates).getByRole("button", { name: /Each gate, what it carries/ })).toBeTruthy();
    fireEvent.click(within(gates).getByRole("button", { name: "Override" }));
    fireEvent.change(within(gates).getByPlaceholderText("Why this release may go past it"), { target: { value: "hotfix" } });
    fireEvent.click(within(gates).getByRole("button", { name: "Override" }));
    await vi.waitFor(() => expect(mutate).toHaveBeenCalledWith("/api/products/p/deliveries/d1/override", expect.objectContaining({ body: { gate: "soak", reason: "hotfix" } })));
    cleanup();
    asked.length = 0;
    const v = versions();
    v.groups[0].versions[0] = row(SHA, { rungs: { built: r("done"), staging: r("done"), production: r("done"), released: r("absent") }, tone: "settled" });
    page.versions = v;
    render(<ReleasesView productId="p" />);
    expect(asked.some((e) => kindOf(e) === "places")).toBe(false);
  });

  it("shows the release channel's gates of a move onto a registry target that names the release by the afk commit it runs (AFK-12419)", () => {
    const v = versions();
    v.groups[0].versions[0] = row(SHA, { rungs: { built: r("done"), staging: r("done"), production: r("done"), released: r("waiting") }, stands: "Waits on the gates for the release channel" });
    page.versions = v;
    const pl = places();
    // Off a hub, chain hub's row moves an installation commit onto ghcr, and names the afk commit it runs.
    pl.groups[0].rows[0].moves[0] = { version: "7ab197f".padEnd(40, "0"), runs: SHA, commit: true, gates: [{ key: "published", label: "published: not yet", mark: "not-yet", overridable: true }], quiet: null, reason: null, deliveryId: "d2" };
    page.places = pl;
    render(<ReleasesView productId="p" />);
    const gates = screen.getByRole("region", { name: "Gates for the release channel" });
    expect(within(gates).getByText("published: not yet")).toBeTruthy();
    expect(within(gates).getByRole("button", { name: "Override" })).toBeTruthy();
    expect(within(gates).queryByText(/No move onto the release channel waits on it now/)).toBeNull();
  });

  it("says the open release's gates are still being read after a boot", () => {
    page.places = { reading: true, productId: "p", productName: "afk" };
    render(<ReleasesView productId="p" />);
    expect(within(screen.getByRole("region", { name: "Gates for production" })).getByText("The gates are still being read. They show here once they're in.")).toBeTruthy();
  });

  it("heads the gates from the moment the row opens, reading until the places read answers, and says when it fails, with Try again", async () => {
    page.places = null;
    const { rerender } = render(<ReleasesView productId="p" />);
    const gates = () => screen.getByRole("region", { name: "Gates for production" });
    expect(within(gates()).getByText("Reading the gates…")).toBeTruthy();
    page.placesFailure = "afk answered 504: upstream request timeout. It may still go through.";
    rerender(<ReleasesView productId="p" />);
    expect(within(gates()).getByText("The gates couldn't be read. afk answered 504: upstream request timeout. It may still go through.")).toBeTruthy();
    fireEvent.click(within(gates()).getByRole("button", { name: "Try again" }));
    expect(refreshPlaces).toHaveBeenCalledTimes(1);
    page.places = places();
    page.placesFailure = null;
    rerender(<ReleasesView productId="p" />);
    expect(within(gates()).getByText("soak: 2h of 24h")).toBeTruthy();
  });

  it("says a move's gates couldn't be read and when afk reads them again, and asks again then (AFK-9207)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const retryAt = new Date(Date.now() + 2_000).toISOString();
      const pl = places();
      pl.groups[0].rows[0].moves[0] = { ...pl.groups[0].rows[0].moves[0], gates: [], gatesUnread: { retryAt } };
      page.places = pl;
      render(<ReleasesView productId="p" />);
      expect(screen.getByText(`The gates for hub couldn't be read. afk reads them again at ${aheadWords(retryAt)}, and they show here once they're in.`)).toBeTruthy();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(refreshPlaces).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // Criterion 5: what the place takes with it.
  it("says what production takes with the release it waits to take", () => {
    render(<ReleasesView productId="p" />);
    expect(within(openRegion("afk 7c21d4e")!).getByText("With it, production also takes the 3 todos of afk a3f9e10, which staging ran before it.")).toBeTruthy();
  });

  // Criterion 8: a refused release leads with why and the release that place took next; one production skipped says so.
  it("leads an open refused release with why and the release staging took next, and a skipped one with the release it goes with", () => {
    const v = versions();
    v.groups[0].versions[1].alsoTakes = { staging: [{ key: `afk@${OLD}`, sha: OLD, carries: 6 }] };
    page.versions = v;
    render(<ReleasesView productId="p" />);
    fireEvent.click(deskButton("afk 2d81c6a"));
    const refused = openRegion("afk 2d81c6a")!;
    expect(refused.textContent).toMatch(/^Staging refused it, .+?\. Its delivery failed: the cell's Zot refused its images\. Staging took afk a3f9e10 next, with these todos\./);
    fireEvent.click(deskButton("afk a3f9e10"));
    expect(within(openRegion("afk a3f9e10")!).getByText("Production never ran it: it goes with afk 7c21d4e.")).toBeTruthy();
    fireEvent.click(deskButton("afk 71e3d08"));
    expect(openRegion("afk 71e3d08")!.textContent).toMatch(/^Production rolled it back .+?\. Presses slowed to 2\.6 s\./);
  });

  it("asks the places read for a refused release, and shows its gates only where a move of it still waits", () => {
    const v = versions();
    v.groups[0].versions = [v.groups[0].versions[2]];
    page.versions = v;
    const pl = places();
    pl.groups[0].rows[0].moves[0].version = OLD;
    page.places = pl;
    render(<ReleasesView productId="p" />);
    fireEvent.click(deskButton("afk 2d81c6a"));
    expect(screen.getByRole("region", { name: "Gates for staging" })).toBeTruthy();
    cleanup();
    page.places = places();
    render(<ReleasesView productId="p" />);
    fireEvent.click(deskButton("afk 2d81c6a"));
    expect(screen.queryByRole("region", { name: "Gates for staging" })).toBeNull();
  });

  it("says under the next release that its newest build failed, leading with it when open, and staging takes the newest build that built", () => {
    const v = versions();
    v.groups[0].next = { key: "next:afk", carries: 4, build: { sha: BUILD, state: "failed", at: at(0.5), why: "The hub image's next build exited 1." }, hold: null };
    page.versions = v;
    page.todos = { view: "todos", key: "next:afk", train: true, todos: [todo(1)] };
    render(<ReleasesView productId="p" />);
    const name = screen.getAllByText("afk e14b7a2's build failed")[0];
    expect(name.className).toContain("text-destructive");
    expect(deskButton("Next release").textContent).toContain("takes the newest build that built next");
    fireEvent.click(deskButton("Next release"));
    const region = openRegion("Next release")!;
    expect(region.textContent).toMatch(/^afk e14b7a2's build failed, .+?\. The hub image's next build exited 1\./);
    expect(within(region).getByText("4 since afk 7c21d4e, newest first")).toBeTruthy();
  });

  it("words what holds staging for the next release from part 1's hold", () => {
    const cases: [NonNullable<VersionsPayload["groups"][number]["next"]>["hold"], string][] = [
      [null, "takes the newest build next"],
      [{ kind: "running" }, "a delivery to staging is under way; staging takes the newest build once it ends"],
      [{ kind: "soaking-again", key: `afk@${SHA}`, sha: SHA, from: at(1) }, "takes the newest build once production takes afk 7c21d4e, which afk soaks again from"],
      [{ kind: "release-hold", why: "The ops manager holds new releases until AFK-6039 lands." }, "The ops manager holds new releases until AFK-6039 lands."],
      // AFK-14846: a Delivery item in the release target's cluster, and the one holding longest of three.
      [{ kind: "item", items: [ITEM] }, `has waited since ${sinceWords(ITEM.since)} on approval of hub-infra d115556`],
      [{ kind: "item", items: [ITEM, { ...ITEM, delivery: "d2", target: "devsquad-cell-fence", since: at(1) }, { ...ITEM, delivery: "d3", since: at(0.5) }] }, `has waited since ${sinceWords(ITEM.since)} on approval of hub-infra d115556 and 2 more`],
      // AFK-15253: Delivery items holding afk's promotion of the release staging holds.
      [{ kind: "holds", key: `afk@${SHA}`, sha: SHA }, "takes the newest build once production takes afk 7c21d4e, or staging refuses it"],
      [{ kind: "holds", key: `afk@${SHA}`, sha: SHA, items: [ITEM] }, `takes the newest build once production takes afk 7c21d4e, which has waited since ${sinceWords(ITEM.since)} on approval of hub-infra d115556, or staging refuses it`],
      [{ kind: "holds", key: `afk@${SHA}`, sha: SHA, items: [ITEM, { ...ITEM, delivery: "d2", since: at(1) }, { ...ITEM, delivery: "d3", since: at(0.5) }] }, `which has waited since ${sinceWords(ITEM.since)} on approval of hub-infra d115556 and 2 more, or staging refuses it`],
      [{ kind: "soaking-again", key: `afk@${SHA}`, sha: SHA, from: at(1), items: [ITEM] }, `takes the newest build once production takes afk 7c21d4e, which afk soaks again from ${sinceWords(at(1))} after a spell crossed its targets and which has waited since ${sinceWords(ITEM.since)} on approval of hub-infra d115556, or staging refuses it`],
    ];
    for (const [hold, words] of cases) {
      const v = versions();
      v.groups[0].next = { ...v.groups[0].next!, hold };
      page.versions = v;
      render(<ReleasesView productId="p" />);
      expect(deskButton("Next release").textContent).toContain(words);
      cleanup();
    }
  });

  it("on a phone, says the item holding the next release capitalised, with no Staging before it (AFK-14846)", () => {
    const v = versions();
    v.groups[0].next = { ...v.groups[0].next!, hold: { kind: "item", items: [{ ...ITEM, target: "devsquad-cell-fence" }, { ...ITEM, delivery: "d2", since: at(1) }] } };
    page.versions = v;
    render(<ReleasesView productId="p" />);
    const card = screen.getAllByRole("button", { name: /^Next release/ })[1];
    const line = [...card.querySelectorAll(".line-clamp-2")].map((e) => e.textContent);
    expect(line).toEqual([`Has waited since ${sinceWords(ITEM.since)} on approval of devsquad-cell-fence d115556 and 1 more`]);
  });

  it("on a phone, says the items holding afk's promotion of staging's held release after Staging (AFK-15253)", () => {
    const v = versions();
    v.groups[0].next = { ...v.groups[0].next!, hold: { kind: "holds", key: `afk@${SHA}`, sha: SHA, items: [ITEM] } };
    page.versions = v;
    render(<ReleasesView productId="p" />);
    const card = screen.getAllByRole("button", { name: /^Next release/ })[1];
    const line = [...card.querySelectorAll(".line-clamp-2")].map((e) => e.textContent);
    expect(line).toEqual([`Staging takes the newest build once production takes afk 7c21d4e, which has waited since ${sinceWords(ITEM.since)} on approval of hub-infra d115556, or staging refuses it`]);
  });

  // Criterion 7: a phone's line only where a place waits, refused it or rolled it back.
  it("on a phone, shows a release's places as a strip and a line only where a place waits, refused it or rolled it back", () => {
    render(<ReleasesView productId="p" />);
    const card = (name: string) => screen.getAllByRole("button", { name: new RegExp(`^${name}`) })[1];
    expect(card("afk 7c21d4e").textContent).toContain("Production waits on the gates");
    expect(card("afk 2d81c6a").textContent).toMatch(/Staging refused it, .+: its delivery failed/);
    expect(card("afk 71e3d08").textContent).toMatch(/Production rolled it back .+: presses slowed to 2\.6 s/);
    expect(card("afk a3f9e10").textContent).not.toMatch(/waits|refused|rolled/);
    expect(card("afk a3f9e10").getAttribute("aria-label")).toBeNull();
  });

  // Criterion 9: a ?v= link opens only the release it resolves to, says where a commit between two went, and follows rows.
  it("opens only the release a link's commit resolves to, saying a commit between two releases went out with it", () => {
    page.v = "9bfaead";
    page.versions = { ...versions(), opened: { group: "afk", key: `afk@${SKIP}`, marked: { ref: "AFK-5102", sha: "9bfaead" + "7".repeat(33) }, todos: [todo(1), todo(2)] } };
    render(<ReleasesView productId="p" />);
    expect(versionsAsked.at(-1)).toBe("/api/products/p/releases?versions=1&reading=say&unread=say&v=9bfaead");
    expect(screen.getByRole("status").textContent).toBe("afk 9bfaead isn't a release of its own: it went out with afk a3f9e10, opened below.");
    expect(screen.getAllByRole("button", { expanded: true }).every((b) => b.textContent!.includes("afk a3f9e10"))).toBe(true);
    const region = openRegion("afk a3f9e10")!;
    expect(within(region).getByText("9bfaead")).toBeTruthy();
    // Opening another puts its commit in the address, with no step in the history.
    fireEvent.click(deskButton("afk 7c21d4e"));
    expect(replace).toHaveBeenLastCalledWith(`/p/afk/releases?v=${SHA}`, { scroll: false });
    expect(versionsAsked.at(-1)).toBe("/api/products/p/releases?versions=1&reading=say&unread=say&v=9bfaead");
  });

  it("drops a link's commit the list can't place from the address, says so, and opens the defaults", () => {
    page.v = "0000000";
    page.versionsMissing = true;
    page.versions = null;
    const { rerender } = render(<ReleasesView productId="p" />);
    expect(replace).toHaveBeenCalledWith("/p/afk/releases", { scroll: false });
    page.versionsMissing = false;
    page.versions = versions();
    rerender(<ReleasesView productId="p" />);
    expect(versionsAsked.at(-1)).toBe("/api/products/p/releases?versions=1&reading=say&unread=say");
    expect(screen.getByRole("status").textContent).toBe("0000000 isn't one of afk's releases in the last 14 days, or a commit one of them carried, so none is opened for it.");
    expect(deskButton("afk 7c21d4e").getAttribute("aria-expanded")).toBe("true");
  });

  // Criterion 11: the list's refreshing word sits in the header's line.
  it("puts the list's refreshing word in the page header's line", () => {
    page.versions = { ...versions(), refreshing: { readAt: at(0.1) } };
    render(<ReleasesView productId="p" />);
    expect(within(screen.getByRole("banner")).getByText(/^afk · 4 releases · read .+ · refreshing$/)).toBeTruthy();
  });

  it("narrows by chip, each counting its releases, with a Released chip only where a place takes a release", () => {
    render(<ReleasesView productId="p" />);
    expect(screen.getByRole("button", { name: /^All\s*4$/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Released/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Refused or rolled back\s*2$/ }));
    expect(screen.queryAllByRole("button", { name: /^afk 7c21d4e/ })).toHaveLength(0);
    cleanup();
    const v = versions();
    v.groups[0].versions = v.groups[0].versions.map((x) => ({ ...x, rungs: { ...x.rungs, released: r("none") } }));
    page.versions = v;
    render(<ReleasesView productId="p" />);
    fireEvent.click(screen.getByRole("button", { name: /^Released\s*0$/ }));
    expect(screen.getByText("None of afk's releases is released.")).toBeTruthy();
    expect(screen.getAllByText("Released").length).toBeGreaterThan(0);
  });

  describe("a group the route cut to a page (AFK-9410)", () => {
    const cut = (more: number): VersionsPayload => {
      const v = versions();
      return { ...v, shown: 100, groups: v.groups.map((g) => ({ ...g, counts: { all: 253, moving: 200, refused: 50, released: 3 }, more })) };
    };

    it("counts each chip in the whole window, and asks the route for a chip's releases", () => {
      page.versions = cut(250);
      render(<ReleasesView productId="p" />);
      expect(screen.getAllByText("afk · 253 releases").length).toBeGreaterThan(0);
      expect(versionsAsked.at(-1)).toBe("/api/products/p/releases?versions=1&reading=say&unread=say");
      fireEvent.click(screen.getByRole("button", { name: /^Refused or rolled back\s*50$/ }));
      expect(versionsAsked.at(-1)).toBe("/api/products/p/releases?versions=1&reading=say&unread=say&show=refused");
    });

    it("draws no line where nothing older follows", () => {
      page.versions = cut(0);
      render(<ReleasesView productId="p" />);
      expect(screen.queryByText(/These are the newest/)).toBeNull();
      expect(screen.queryByRole("button", { name: "Show older releases" })).toBeNull();
    });

    it("says how many of the group's releases show, and Show older releases asks for a page more", () => {
      page.versions = cut(250);
      const { rerender } = render(<ReleasesView productId="p" />);
      expect(screen.getByText("These are the newest 4 releases, and older ones follow.")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Show older releases" }));
      expect(versionsAsked.at(-1)).toBe("/api/products/p/releases?versions=1&reading=say&unread=say&shown=200");
      expect(screen.getByRole("button", { name: "Reading older releases…" })).toBeTruthy();
      page.versionsFailure = "the server answered 500";
      rerender(<ReleasesView productId="p" />);
      fireEvent.click(screen.getByRole("button", { name: "Show older releases" }));
      expect(refreshVersions).toHaveBeenCalledTimes(1);
    });
  });

  it("a release waiting on a verdict or for the ops manager says so in its cell and on a phone (AFK-9443, AFK-9690)", () => {
    for (const line of ["on the Security lead's verdict", "for the ops manager to ask for approval"]) {
      const v = versions();
      v.groups[0].versions[0] = row(SHA, { rungs: { built: r("done"), staging: r("done"), production: r("waiting", { line }), released: r("absent") } });
      page.versions = v;
      render(<ReleasesView productId="p" />);
      expect(screen.getAllByText(`Waits ${line}`).length).toBeGreaterThan(0);
      expect(screen.getAllByText(`Production waits ${line}`).length).toBeGreaterThan(0);
      cleanup();
    }
  });

  it("says when a product places none of its targets", () => {
    page.versions = { ...versions(), groups: [], placed: false };
    render(<ReleasesView productId="p" />);
    expect(screen.getByText(/None of afk's delivery targets declares a place, so it has no releases to follow/)).toBeTruthy();
  });

  it("draws the moments a gate's title and a refused line name in afk's forms in the reader's zone, never as UTC (AFK-12231)", () => {
    inReaderZone();
    const { past, ahead, pastUtc, aheadUtc } = gateMoments();
    const opens = `outside every promotion window: the next opens ${aheadUtc}`;
    const p = places();
    p.groups[0].rows[0].moves[0].gates = [{ key: "window", label: `window: opens ${aheadUtc}`, detail: opens, mark: "not-yet", overridable: false }];
    page.places = p;
    const v = versions();
    v.groups[0].versions[2].rungs.staging = r("refused", { line: `afk's evaluation d1 has stood unconfirmed since ${pastUtc}` });
    page.versions = v;
    render(<ReleasesView productId="p" />);
    const gate = screen.getByText(`window: opens ${aheadWords(ahead)}`);
    expect(gate.closest("[title]")!.getAttribute("title")).toBe(`outside every promotion window: the next opens ${aheadWords(ahead)}`);
    expect(document.body.textContent).toContain(`afk's evaluation d1 has stood unconfirmed since ${sinceWords(past)}`);
    const titles = [...document.querySelectorAll("[title]")].map((e) => e.getAttribute("title")).join(" ");
    expect(`${document.body.textContent} ${titles}`).not.toMatch(/UTC/);
  });
});
