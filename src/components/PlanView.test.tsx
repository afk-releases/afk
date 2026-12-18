// @vitest-environment jsdom
//
// Plan (AFK-3592), the Roadmap's page before it. A move shows at once while it saves (AFK-1597): the moved rows
// stand where the move sends them reading Moving…, the chart fades, every
// move locks until the answer, a refetch meanwhile doesn't put the old order
// back, and a refusal or a failed fetch puts the page back and says so.

import { useSyncExternalStore, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { foldPlan, type FoldedPlanPayload, type PlanPayload, type PlanRow, type PlanTodo } from "@/lib/plan-rows";
import PlanView from "./PlanView";
import { planFloor } from "@/lib/title-cut";
import { SightProvider } from "./SightProvider";
import { RefKindsProvider } from "./RefKindsProvider";
import { RefPrefixProvider } from "./RefPrefixProvider";
import { expectAccessible } from "./test-a11y";
import { StatusFailureContext } from "./useStatusFailure";
import { failTodo } from "./todo-press";

/** The page's one URL, as `useDetail` shares it: `server.set` is a refetch landing. */
const server = vi.hoisted(() => {
  let page: unknown = null;
  const listeners = new Set<() => void>();
  return {
    get: () => page,
    set: (next: unknown) => {
      page = next;
      for (const l of listeners) l();
    },
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    mutate: vi.fn(),
    refresh: vi.fn(),
    /** Why the first read failed, as `useDetail` reports it while nothing is shown (AFK-4090). */
    failure: null as string | null,
    /** Each fold's GET as it answers (AFK-3814), by URL, and every URL the page asked for. */
    folds: new Map<string, unknown>(),
    asked: [] as string[],
    /** Below `lg`: the phone's list. */
    compact: false,
    /** The window's width in px, as a media query's `max-width` in rem reads it (AFK-9831). */
    width: 1280,
    /** Where the page was arrived at from inside afk, so the header draws the back (AFK-9831). */
    back: null as { href: string; label: string } | null,
  };
});

vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  useDetail: (endpoint: string) => {
    server.asked.push(endpoint);
    const page = useSyncExternalStore(server.subscribe, server.get) as PlanPayload | null;
    const data = endpoint.includes("/plan/done?")
      ? (server.folds.get(endpoint) ?? null)
      : endpoint.includes("/plan/todos?")
        ? rowTodos(page, endpoint)
        : page && ("reading" in page || "unread" in page ? page : folded(page));
    return { data, setData: server.set, missing: false, failure: data === null ? server.failure : null, refresh: server.refresh };
  },
  mutate: server.mutate,
  useCompactViewport: () => server.compact,
  useMediaMatch: (query: string) => {
    const rem = /max-width: ([\d.]+)rem/.exec(query);
    if (!rem) throw new Error(`no fixture reads ${query}`);
    return server.width <= Number(rem[1]) * 16;
  },
  // `Loading`'s wait before it says so, passed at once.
  useDelayed: () => true,
  // A todo's menu's acts read the session pane's param (AFK-5854's press).
  useUrlState: () => [null, () => {}],
}));
vi.mock("@/lib/back", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/back")>()),
  backFrom: () => server.back,
}));
/**
 * The page's fixture as the server sends it (AFK-4525): folded, once per
 * fixture so a render reads the same object, and a row's todos from its own
 * GET, as the fixture lists them.
 */
const foldedOnce = new WeakMap<PlanPayload, FoldedPlanPayload>();
function folded(page: PlanPayload): FoldedPlanPayload {
  if (!foldedOnce.has(page)) foldedOnce.set(page, foldPlan(page));
  return foldedOnce.get(page)!;
}
function rowTodos(page: PlanPayload | null, endpoint: string): { todos: PlanTodo[] } | null {
  if (!page) return null;
  const key = new URL(endpoint, "http://x").searchParams.get("row");
  return { todos: key === "upkeep" ? page.upkeep.todos : (page.rows.find((r) => r.key === key)?.todos ?? []) };
}
// `?unfold=upkeep` opens upkeep unfolded (AFK-3593): the page's query, set per test.
let search = new URLSearchParams();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => search }));
vi.mock("./PacePopover", () => ({ default: () => <button type="button">$10 a day</button> }));
vi.mock("./PageHeader", () => ({
  default: ({ title, actions }: { title: string; actions?: ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {actions}
    </header>
  ),
}));
vi.mock("@/lib/live-client", () => ({ useLive: () => true }));
// A todo's own menu reads its pane as it opens (AFK-5854's press): a stopped todo, by the ref asked.
vi.mock("@/lib/todo-pane-client", () => ({
  useTodoPane: (ref: string | null) => ({
    pane: ref
      ? {
          todo: { id: `id-${ref}`, ref, productId: "p", title: ref, state: "open", outcome: null, kind: "debt", onActivityAt: null, stoppedAt: NOW, stoppedBy: null, hold: null, icedAt: null, surfacesOn: null, incident: null, milestoneAt: null, epicId: null },
          session: null,
          needs: { needs: [] },
          placing: { queued: true },
        }
      : null,
    missing: false,
    refresh: async () => {},
  }),
}));
// The chrome's status, for a start held for room (AFK-6585): answered with none unless a test sets it, or holds it unanswered (AFK-4708).
const ANSWERED = { queue: { products: [] } };
let status: unknown = ANSWERED;
vi.mock("./StatusProvider", () => ({ useAppStatus: () => status }));

// 09:00 on Tue 20 Oct in the run's zone, so a day or a clock time the page
// works out from it reads the same in every zone (AFK-8880).
const NOW = local(20, 9);

/** An instant in October 2026, from the run's zone's own fields, as NOW is. */
function local(day: number, h: number, m = 0): string {
  return new Date(2026, 9, day, h, m).toISOString();
}

function row(key: string, title: string, state: PlanRow["state"], since = local(1, 0)): PlanRow {
  return {
    key,
    kind: "todo",
    state,
    title,
    epic: null,
    ref: null,
    since,
    todos: [],
    doneCount: 0,
    working: false,
    waitingOn: null,
    lead: null,
    needsYou: [],
    movedBack: null,
    status: { done: 0, proof: 0, proofRunning: 0, running: 0, ready: 1, waiting: 0 },
    band: null,
    bar: { segments: [{ kind: "work", fromH: 0, toH: 4 }], beganBefore: false, runningNow: false, waits: [], ifPlacedLast: null },
  } as PlanRow;
}

function page(rows: PlanRow[]): PlanPayload {
  return {
    product: { id: "p", name: "Fixture", slug: "fixture" },
    now: NOW,
    perDay: 10,
    cell: null,
    upkeep: { share: 20, todos: [], doneCount: 0, untilH: null, status: { done: 0, proof: 0, proofRunning: 0, running: 1, ready: 4, waiting: 2 } },
    incidents: [],
    rows,
    hold: null,
  };
}

const before = () =>
  page([row("todo:a", "Alpha", "placed"), row("todo:b", "Bravo", "placed"), row("todo:c", "Charlie", "placed"), row("todo:i", "Iced one", "iced")]);

/** The answer to the POST, held until the test says. */
function answerLater() {
  let settle: (r: unknown) => void = () => {};
  server.mutate.mockImplementationOnce(() => new Promise((res) => (settle = res)));
  return { settle: (r: unknown) => act(async () => settle(r)) };
}

const placedTitles = () =>
  [...document.querySelectorAll("li[data-row]")]
    .filter((li) => li.getAttribute("data-row") !== "upkeep")
    .map((li) => li.querySelector(".text-sm")?.textContent);

function moveToTop(title: string) {
  fireEvent.click(screen.getByRole("checkbox", { name: `Select ${title}` }));
  fireEvent.click(screen.getByRole("button", { name: "Move to top" }));
}

beforeEach(() => {
  server.compact = false;
  server.width = 1280;
  server.back = null;
  server.failure = null;
  server.set(before());
  server.mutate.mockReset();
  server.refresh.mockReset();
  server.folds.clear();
  server.asked = [];
  vi.spyOn(window, "alert").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  status = ANSWERED;
});

describe("PlanView's items (AFK-3591)", () => {
  it("draws a milestone's and a journey's row with its mark and title, and no strip above the rows", async () => {
    const item = (key: string, kind: PlanRow["kind"], ref: string, title: string) => ({ ...row(key, title, "placed"), kind, ref }) as PlanRow;
    server.set(page([item("milestone:m", "milestone", "FIX-40", "Milestone: opens to the public"), item("journey:j", "journey", "FIX-50", "A guest orders a coffee")]));
    render(<PlanView productId="p" />);
    expect(placedTitles()).toEqual(["Milestone: opens to the public", "A guest orders a coffee"]);
    expect(document.querySelector('li[data-row="milestone:m"] [role="img"]')?.getAttribute("aria-label")).toBe("Milestone");
    expect(document.querySelector('li[data-row="journey:j"] [role="img"]')?.getAttribute("aria-label")).toBe("Journey");
    expect(document.querySelector("[data-milestone]")).toBeNull();
    await expectAccessible(document.body, "PlanView");
  });
});

describe("PlanView's moves in flight", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(<PlanView productId="p" />);
    await expectAccessible(document.body, "PlanView");
  });

  it("moves the row at once, reading Moving…, fades the chart and locks every move until the answer", async () => {
    const answer = answerLater();
    render(<PlanView productId="p" />);
    moveToTop("Charlie");
    expect(server.mutate).toHaveBeenCalledWith("/api/products/p/plan?rows=folded", expect.objectContaining({ body: { place: ["todo:c"], before: "top" } }));
    expect(placedTitles()).toEqual(["Charlie", "Alpha", "Bravo"]);
    expect(document.querySelector('li[data-row="todo:c"] [data-pending]')?.textContent).toBe("Moving…");
    expect(document.querySelector('li[data-row="todo:a"] .opacity-35')).not.toBeNull();
    expect(screen.getByRole("button", { name: "Drag Alpha" })).toHaveProperty("disabled", true);
    expect(screen.getByTitle("Change upkeep's share of the starts")).toHaveProperty("disabled", true);

    // A refetch landing meanwhile doesn't put the old order back.
    act(() => server.set(before()));
    expect(placedTitles()).toEqual(["Charlie", "Alpha", "Bravo"]);

    const after = page([row("todo:c", "Charlie", "placed"), row("todo:a", "Alpha", "placed"), row("todo:b", "Bravo", "placed"), row("todo:i", "Iced one", "iced")]);
    await answer.settle({ ok: true, status: 200, data: after });
    expect(placedTitles()).toEqual(["Charlie", "Alpha", "Bravo"]);
    expect(document.querySelector("[data-pending]")).toBeNull();
    expect(document.querySelector(".opacity-35")).toBeNull();
    expect(screen.getByRole("button", { name: "Drag Alpha" })).toHaveProperty("disabled", false);
  });

  it("holds the answer over a read begun before it, until one begun after it lands", async () => {
    const answer = answerLater();
    let read: () => void = () => {};
    server.refresh.mockImplementationOnce(() => new Promise<void>((r) => (read = r)));
    render(<PlanView productId="p" />);
    moveToTop("Charlie");
    const after = page([row("todo:c", "Charlie", "placed"), row("todo:a", "Alpha", "placed"), row("todo:b", "Bravo", "placed"), row("todo:i", "Iced one", "iced")]);
    await answer.settle({ ok: true, status: 200, data: after });
    expect(server.refresh).toHaveBeenCalled();
    // Unlocked and unfaded at once; a read from before the write lands, and changes nothing.
    expect(screen.getByRole("button", { name: "Drag Alpha" })).toHaveProperty("disabled", false);
    expect(document.querySelector(".opacity-35")).toBeNull();
    act(() => server.set(before()));
    expect(placedTitles()).toEqual(["Charlie", "Alpha", "Bravo"]);
    // The read begun after it is what the page shows from then on.
    server.set(after);
    await act(async () => read());
    expect(placedTitles()).toEqual(["Charlie", "Alpha", "Bravo"]);
    act(() => server.set(before()));
    expect(placedTitles()).toEqual(["Alpha", "Bravo", "Charlie"]);
  });

  it("puts the page back, unlocks and says so on a refusal, with no alert", async () => {
    const answer = answerLater();
    render(<PlanView productId="p" />);
    moveToTop("Bravo");
    expect(placedTitles()).toEqual(["Bravo", "Alpha", "Charlie"]);
    await answer.settle({ ok: false, status: 409, data: { error: "no such row on this Roadmap now" }, line: "no such row on this Roadmap now" });
    expect(placedTitles()).toEqual(["Alpha", "Bravo", "Charlie"]);
    expect(screen.getByRole("alert").textContent).toContain("didn't go through: no such row on this Roadmap now");
    expect(screen.getByRole("button", { name: "Drag Alpha" })).toHaveProperty("disabled", false);
    expect(window.alert).not.toHaveBeenCalled();
    // The next move clears the line.
    answerLater();
    moveToTop("Charlie");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does the same when the move never reaches afk, in afk's words (AFK-4706)", async () => {
    const answer = answerLater();
    render(<PlanView productId="p" />);
    moveToTop("Charlie");
    await answer.settle({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." });
    expect(placedTitles()).toEqual(["Alpha", "Bravo", "Charlie"]);
    expect(screen.getByRole("alert").textContent).toBe("The move didn't go through: afk couldn't be reached. Your order is as it was.");
    expect(screen.getByRole("button", { name: "Drag Alpha" })).toHaveProperty("disabled", false);
  });

  it("says a door's 504 may still have moved it, never that it didn't go through (AFK-4706)", async () => {
    const answer = answerLater();
    render(<PlanView productId="p" />);
    moveToTop("Charlie");
    await answer.settle({ ok: false, status: 504, data: {}, line: "afk answered 504: upstream request timeout. It may still go through." });
    expect(screen.getByRole("alert").textContent).toBe("afk answered 504: upstream request timeout. It may still go through. Plan shows it once a later read brings it.");
    expect(screen.getByRole("button", { name: "Drag Alpha" })).toHaveProperty("disabled", false);
  });

  it("leaves a thawing row in Iced, reading Thawing…", async () => {
    answerLater();
    render(<PlanView productId="p" />);
    // Iced is folded at the foot until opened (AFK-3592).
    expect(screen.queryByRole("checkbox", { name: "Select Iced one" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Iced/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Iced one" }));
    fireEvent.click(screen.getByRole("button", { name: "Thaw" }));
    expect(placedTitles()).toEqual(["Alpha", "Bravo", "Charlie", "Iced one"]);
    expect(document.querySelector('li[data-row="todo:i"] [data-pending]')?.textContent).toBe("Thawing…");
  });
});

describe("PlanView when its reading fails (AFK-4090)", () => {
  it("says Plan couldn't be read, in afk's words, where its first read failed and it has nothing to show", async () => {
    server.set(null);
    render(<PlanView productId="p" />);
    expect(screen.getByText("Loading…")).toBeTruthy();
    cleanup();
    server.failure = "afk answered 504: upstream request timeout. It may still go through.";
    render(<PlanView productId="p" />);
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe(
      "Plan couldn't be read. afk answered 504: upstream request timeout. It may still go through. Plan shows it once a later read brings it.",
    );
    await expectAccessible(document.body, "PlanView");
  });

  it("says Plan is still being read while its first reading after a boot is under way, and draws it once the nudge brings it (AFK-8781)", async () => {
    server.set({ reading: true });
    render(<PlanView productId="p" />);
    expect(server.asked).toContain("/api/products/p/plan?rows=folded&reading=say");
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Plan is still being read. It shows here once it's in.");
    await expectAccessible(document.body, "PlanView reading");
    // The nudge once the reading lands: the page's refetch brings it, with no reload.
    act(() => server.set(before()));
    expect(screen.queryByText(/still being read/)).toBeNull();
    expect(placedTitles()).toEqual(["Alpha", "Bravo", "Charlie"]);
  });

  it("says when afk reads Plan again where its cold read failed, and asks again then (AFK-8781)", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      vi.setSystemTime(new Date("2026-10-20T14:04:10Z"));
      const retryAt = new Date("2026-10-20T14:05:10Z").toISOString();
      server.set({ unread: true, retryAt });
      server.refresh.mockClear();
      server.refresh.mockResolvedValue(undefined);
      render(<PlanView productId="p" />);
      expect(screen.getByRole("status").textContent).toMatch(/^Plan couldn't be read\. afk reads it again at \d\d:\d\d, and it shows here once it's in\.$/);
      act(() => void vi.advanceTimersByTime(59_000));
      expect(server.refresh).not.toHaveBeenCalled();
      act(() => void vi.advanceTimersByTime(2_000));
      expect(server.refresh).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says how old a reading is where it is older than KEPT_MAX_MS, and nothing where it is fresh", () => {
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    server.set({ ...before(), readAt: at(2) });
    render(<PlanView productId="p" />);
    expect(document.querySelector("[data-age]")).toBeNull();
    cleanup();
    server.set({ ...before(), readAt: at(22) });
    render(<PlanView productId="p" />);
    expect(document.querySelector("[data-age]")?.textContent).toBe("Not read for 22m: Plan shows its last reading, since a fresh one hasn't come back.");
    // The old reading is drawn whole beneath it.
    expect(placedTitles()).toEqual(["Alpha", "Bravo", "Charlie"]);
  });

  it("draws the refreshed reading once the nudge after its refresh lands, where only its dates moved, and the age line goes (AFK-7156)", () => {
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    server.set({ ...before(), readAt: at(22) });
    render(<PlanView productId="p" />);
    expect(document.querySelector("[data-age]")).not.toBeNull();
    // The refresh the look started behind its answer nudges, and the page's refetch brings it.
    act(() => server.set({ ...before(), readAt: at(0) }));
    expect(document.querySelector("[data-age]")).toBeNull();
    expect(placedTitles()).toEqual(["Alpha", "Bravo", "Charlie"]);
  });
});

describe("PlanView's ref links (AFK-1838)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("leads each link with its icon, keeps a ref the reader can't see plain, and gives an unfolded todo's own ref no icon beside its mark", async () => {
    const kinds: Record<string, unknown> = {
      "FIX-1": { names: "todo", kind: "defect", hold: null, productId: "p" },
      "FIX-2": { names: "todo", kind: "feature", hold: null, productId: "p" },
      "FIX-90": { names: "epic", colour: "blue", productId: "p" },
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const refs = new URL(url, "http://x").searchParams.get("refs")!.split(",");
      return new Response(JSON.stringify({ refs: Object.fromEntries(refs.flatMap((r) => (kinds[r] ? [[r, kinds[r]]] : []))) }), { status: 200 });
    }));
    const epicRow = {
      ...row("epic:e", "Fixture epic", "placed"),
      kind: "epic",
      ref: "FIX-90",
      epic: { ref: "FIX-90", label: "Fixture", colour: "blue", title: "Fixture epic", homeName: null },
      todos: [
        { ref: "FIX-1", title: "A todo", kind: "defect", size: "M", state: { kind: "needs", refs: ["FIX-2", "FIX-77"], more: 0 }, bar: null },
        { ref: "FIX-3", title: "One need", kind: "defect", size: "S", state: { kind: "needs", refs: ["FIX-2"], more: 0 }, bar: null },
        { ref: "FIX-4", title: "Many needs", kind: "defect", size: "S", state: { kind: "needs", refs: ["FIX-2", "FIX-77"], more: 3 }, bar: null },
        { ref: "FIX-5", title: "One and more", kind: "defect", size: "S", state: { kind: "needs", refs: ["FIX-2"], more: 1 }, bar: null },
        { ref: "FIX-6", title: "None seen", kind: "defect", size: "S", state: { kind: "needs", refs: [], more: 2 }, bar: null },
      ],
    } as unknown as PlanRow;
    server.set(page([epicRow]));
    render(
      <RefPrefixProvider seed={["FIX"]}>
        <RefKindsProvider>
          <PlanView productId="p" />
        </RefKindsProvider>
      </RefPrefixProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Unfold Fixture epic" }));
    await screen.findAllByRole("img", { name: "Defect" });
    const line = document.querySelector('li[data-todo="FIX-1"]')!;
    const link = (ref: string) => [...line.querySelectorAll("a")].find((a) => a.textContent === ref)!;
    // The row leads with its kind's mark, so its own ref takes no icon of its own.
    expect(line.querySelector('[role="img"][aria-label="Defect"]')).not.toBeNull();
    expect(link("FIX-1").querySelector('[role="img"]')).toBeNull();
    expect(link("FIX-2").querySelector('[role="img"][aria-label="Feature"]')).not.toBeNull();
    // A ref nothing answers for the reader, as one on a product they can't see: no icon, no slot.
    expect(link("FIX-77").querySelector(".ref-icon")).toBeNull();
    // Only the ref is underlined, not its icon.
    expect(link("FIX-2").querySelector("span.underline")?.textContent).toBe("FIX-2");
    // Each ref and the link to the rest follows a word, so none is a target of its own (AFK-4280).
    const says = (ref: string) => document.querySelector(`li[data-todo="${ref}"] span.truncate`)!.textContent;
    expect(says("FIX-3")).toBe("Needs FIX-2");
    expect(says("FIX-1")).toBe("Needs FIX-2 and FIX-77");
    // Three or more name one ref, and count the rest after a word.
    expect(says("FIX-4")).toBe("Needs FIX-2 and 4 more");
    // One seen, the rest hidden: the count holds them, naming none.
    expect(says("FIX-5")).toBe("Needs FIX-2 and 1 more");
    // None seen: the count alone, in hiddenLine's words, and no link.
    expect(says("FIX-6")).toBe("Needs 2 items on products you can't see");
    expect(document.querySelectorAll('li[data-todo="FIX-6"] span.truncate a')).toHaveLength(0);
    const rest = [...document.querySelectorAll('li[data-todo="FIX-4"] a')].find((a) => a.textContent === "4 more")!;
    expect(rest.getAttribute("href")).toContain("FIX-4");
  });
});

describe("PlanView's names are what they show (AFK-2455)", () => {
  it("names the cell link by the words it shows, then what it counts and where it goes", () => {
    server.set({ ...before(), cell: { name: "Local", slots: 1 } });
    render(<PlanView productId="p" />);
    expect(screen.getByRole("link", { name: "Local · 1 at once: Do, in Settings › Cells" })).toBeTruthy();
  });

  it("names a row's chevron by what it unfolds, and its title by the item it opens (AFK-3592)", () => {
    const item = { ...row("milestone:m", "Milestone: opens", "placed"), kind: "milestone", ref: "FIX-40" } as PlanRow;
    server.set(page([item]));
    render(<PlanView productId="p" />);
    const chevron = screen.getByRole("button", { name: "Unfold Milestone: opens" });
    expect(chevron.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("link", { name: "Milestone: opens" }).getAttribute("href")).toBe("/todos/FIX-40");
    fireEvent.click(chevron);
    expect(screen.getByRole("button", { name: "Fold Milestone: opens" }).getAttribute("aria-expanded")).toBe("true");
  });
});

describe("PlanView at the desk (AFK-3147)", () => {
  it("keys every mark, as drawn (AFK-6113), and draws a landing as the work it finishes, with no run-out line (AFK-3592)", async () => {
    const landing = row("todo:l", "Landing one", "placed");
    landing.bar = {
      ...landing.bar,
      segments: [
        { kind: "work", fromH: 0, toH: 3.6 },
        { kind: "idle", fromH: 3.6, toH: 5 },
      ],
    };
    server.set(page([landing]));
    render(<PlanView productId="p" />);

    const key = screen.getByLabelText("Key");
    expect([...key.children].map((c) => c.textContent)).toEqual(["Running", "Nothing running", "Waiting on a date or a need", "Started before today"]);
    expect(document.querySelector(".border-info")).toBeNull();
    const bars = [...document.querySelectorAll('li[data-row="todo:l"] [data-bar]')];
    expect(bars.map((b) => b.getAttribute("data-bar"))).toEqual(["work", "idle"]);
    expect(document.querySelector(".bar-landing")).toBeNull();
    await expectAccessible(document.body, "PlanView");
  });

  it("says each row's todos by status, its done-by, and Needs you alone of the pills, as drawn (AFK-3592)", async () => {
    const as = (key: string, kind: PlanRow["kind"], ref: string, extra: Partial<PlanRow>) =>
      ({
        ...row(key, `Row ${ref}`, "placed"),
        kind,
        ref,
        ...(kind === "epic" ? { epic: { ref, label: "Fixture", colour: "blue", title: `Epic ${ref}`, homeName: null } } : {}),
        ...extra,
      }) as PlanRow;
    server.set(
      page([
        as("epic:a", "epic", "FIX-1", { status: { done: 31, running: 2, ready: 0, waiting: 2, proof: 3, proofRunning: 1 }, working: true }),
        as("milestone:y", "milestone", "FIX-2", { status: { done: 0, running: 0, ready: 1, waiting: 0, proof: 1, proofRunning: 0 }, needsYou: ["FIX-21"] }),
        as("journey:w", "journey", "FIX-3", { waitingOn: ["waits on FIX-9"], bar: { segments: [], beganBefore: false, runningNow: false, waits: [], ifPlacedLast: null } }),
      ]),
    );
    render(<PlanView productId="p" />);
    // An item's Todos are the bar and "N of M": N done, M done plus open, a proof counted by its state (AFK-6133).
    const bar = (key: string) => document.querySelector(`li[data-row="${key}"] [data-bar-todos]`);
    expect(bar("epic:a")!.textContent).toBe("31 of 38");
    expect(bar("epic:a")!.querySelector('[role="img"]')!.getAttribute("aria-label")).toBe("31 done, 3 in flight, 4 open");
    expect(bar("milestone:y")!.textContent).toBe("0 of 2");
    expect(bar("milestone:y")!.querySelector('[role="img"]')!.getAttribute("aria-label")).toBe("0 done, 0 in flight, 2 open");
    expect(document.querySelector('li[data-row="epic:a"] [data-status]')).toBeNull();
    // Upkeep keeps its words: running wears the primary.
    expect(document.querySelector('li[data-row="upkeep"] [data-status]')!.textContent).toBe("1 running · 4 ready · 2 waiting");
    expect(bar("upkeep")).toBeNull();
    const parts = [...document.querySelectorAll('li[data-row="upkeep"] [data-status] > span')];
    expect(parts.find((p) => p.textContent === "1 running")!.className).toContain("text-primary");

    const pills = (key: string) => [...document.querySelectorAll(`li[data-row="${key}"] span.rounded-full`)].map((p) => p.textContent);
    expect(pills("epic:a")).not.toContain("Working");
    expect(pills("journey:w")).not.toContain("Waiting");
    expect(pills("milestone:y")).toContain("Needs you");
    // No sentence a template builds: no sub-line under the title.
    expect(document.querySelector('li[data-row="epic:a"]')!.textContent).not.toMatch(/working on|next:|nothing to start/);
    // Nothing scheduled reads Later; upkeep reads Ongoing.
    expect(document.querySelector('li[data-row="journey:w"]')!.textContent).toContain("Later");
    expect(document.querySelector('li[data-row="upkeep"]')!.textContent).toContain("Ongoing");
    expect(document.querySelector('li[data-row="upkeep"]')!.textContent).toContain("20% of the starts");
    await expectAccessible(document.body, "PlanView");
  });

  it("drops an item with only proofs left to Proving at the foot, keeps a waiting one at its place, and folds Not placed yet and Iced (AFK-3592, AFK-4029)", async () => {
    server.set(
      page([
        row("todo:a", "Alpha", "placed"),
        { ...row("todo:p", "Proofs only", "placed"), band: "proving" },
        { ...row("todo:w", "Held up", "placed"), band: "waiting", lead: { kind: "needs", ref: "FIX-9", more: 0 } },
        row("todo:b", "Bravo", "placed"),
        row("todo:h", "Not yet", "held"),
        row("todo:i", "Iced one", "iced"),
      ]),
    );
    render(<PlanView productId="p" />);
    const list = (name: string) => [...screen.getByRole("list", { name }).querySelectorAll(":scope > li[data-row]")].map((li) => li.getAttribute("data-row"));
    expect(list("Your Plan")).toEqual(["upkeep", "todo:a", "todo:w", "todo:b"]);
    expect(list("Proving")).toEqual(["todo:p"]);
    expect(screen.getByText("Only proofs are left")).toBeTruthy();
    // No Waiting section and no head of one (AFK-4029).
    expect(screen.queryByRole("list", { name: "Waiting" })).toBeNull();
    expect(screen.queryByText("Nothing can start yet")).toBeNull();
    // A waiting item can be moved like any placed row, by its neighbours as drawn (AFK-6124).
    answerLater();
    fireEvent.click(screen.getByRole("button", { name: "More for Held up" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move up one" }));
    expect(server.mutate).toHaveBeenCalledWith("/api/products/p/plan?rows=folded", expect.objectContaining({ body: { place: ["todo:w"], before: "todo:a" } }));
    expect(screen.queryByRole("list", { name: "Not placed yet" })).toBeNull();
    const held = screen.getByRole("button", { name: /^Not placed yet/ });
    expect(held.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(held);
    expect(list("Not placed yet")).toEqual(["todo:h"]);
    fireEvent.click(screen.getByRole("button", { name: /^Iced/ }));
    expect(list("Iced")).toEqual(["todo:i"]);
    await expectAccessible(document.body, "PlanView");
  });

  it("takes a shift-click's range as drawn, Your Plan then Proving, moves a block in your order, and moves a row by its neighbours as drawn (AFK-6124)", async () => {
    const rows = () =>
      page([
        row("todo:a", "Alpha", "placed"),
        { ...row("todo:p", "Proofs only", "placed"), band: "proving" },
        row("todo:b", "Bravo", "placed"),
        row("todo:c", "Charlie", "placed"),
      ]);
    server.set(rows());
    render(<PlanView productId="p" />);
    const tick = (title: string, shiftKey = false) => fireEvent.click(screen.getByRole("checkbox", { name: `Select ${title}` }), { shiftKey });
    const ticked = () => screen.getAllByRole("checkbox").filter((c) => c.getAttribute("aria-checked") === "true").map((c) => c.getAttribute("aria-label"));

    // From the first row to the Proving row takes every row drawn between them.
    tick("Alpha");
    tick("Proofs only", true);
    expect(screen.getByRole("toolbar", { name: "4 rows selected" })).toBeTruthy();
    // The block moves in your order, so the Proving row keeps its place among the rows moved with it.
    answerLater();
    fireEvent.click(screen.getByRole("button", { name: "Move to bottom" }));
    expect(server.mutate).toHaveBeenLastCalledWith(
      "/api/products/p/plan?rows=folded",
      expect.objectContaining({ body: { place: ["todo:a", "todo:p", "todo:b", "todo:c"] } }),
    );
    cleanup();

    // From the first row to the last of Your Plan leaves out the Proving row drawn below both.
    server.set(rows());
    render(<PlanView productId="p" />);
    tick("Alpha");
    tick("Charlie", true);
    expect(ticked()).toEqual(["Select Alpha", "Select Bravo", "Select Charlie"]);
    fireEvent.keyDown(window, { key: "Escape" });

    // Up one is ahead of the row drawn above; the first row of Your Plan has none.
    answerLater();
    fireEvent.click(screen.getByRole("button", { name: "More for Bravo" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move up one" }));
    expect(server.mutate).toHaveBeenLastCalledWith("/api/products/p/plan?rows=folded", expect.objectContaining({ body: { place: ["todo:b"], before: "todo:a" } }));
    cleanup();
    server.set(rows());
    render(<PlanView productId="p" />);
    fireEvent.click(screen.getByRole("button", { name: "More for Alpha" }));
    expect((await screen.findByRole("menuitem", { name: "Move up one" })).getAttribute("aria-disabled")).toBe("true");
    // Down one is just after the row drawn below: ahead of its successor in your order, past the Proving row between.
    answerLater();
    fireEvent.click(screen.getByRole("menuitem", { name: "Move down one" }));
    expect(server.mutate).toHaveBeenLastCalledWith("/api/products/p/plan?rows=folded", expect.objectContaining({ body: { place: ["todo:a"], before: "todo:c" } }));
    cleanup();
    server.set(rows());
    render(<PlanView productId="p" />);
    answerLater();
    fireEvent.click(screen.getByRole("button", { name: "More for Bravo" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move down one" }));
    expect(server.mutate).toHaveBeenLastCalledWith("/api/products/p/plan?rows=folded", expect.objectContaining({ body: { place: ["todo:b"] } }));
    // The last row of Your Plan and a lone Proving row have none below.
    cleanup();
    server.set(rows());
    render(<PlanView productId="p" />);
    fireEvent.click(screen.getByRole("button", { name: "More for Charlie" }));
    expect((await screen.findByRole("menuitem", { name: "Move down one" })).getAttribute("aria-disabled")).toBe("true");
  });

  it("reads a waiting row as waiting: its bar and count whole, what it waits on on a line beneath, its date muted and its bar outlined (AFK-4029)", async () => {
    const waiting = (key: string, title: string, lead: PlanRow["lead"]) =>
      ({
        ...row(key, title, "placed"),
        band: "waiting",
        lead,
        status: { done: 7, proof: 1, proofRunning: 0, running: 0, ready: 0, waiting: 4 },
        bar: { segments: [{ kind: "work", fromH: 30, toH: 400 }], beganBefore: true, runningNow: false, waits: [{ ref: "FIX-71", until: null }], ifPlacedLast: null },
      }) as PlanRow;
    const later = {
      ref: "FIX-81",
      title: "Waits on a delivery",
      kind: "feature",
      size: "M",
      state: { kind: "until", words: "on a delivery to hub", at: null },
      bar: null,
    } as const;
    server.set(
      page([
        row("todo:a", "Alpha", "placed"),
        waiting("epic:k", "Sessions placed by Kubernetes", { kind: "needs", ref: "FIX-62", more: 3 }),
        waiting("todo:d", "Blockers", { kind: "state", todo: later }),
        waiting("epic:t", "Refunds", { kind: "needs", ref: "FIX-90", more: 1, team: { words: "waits on Payments platform · raised 12 days ago", stalled: true } }),
      ]),
    );
    render(<PlanView productId="p" />);
    const li = (key: string) => document.querySelector(`li[data-row="${key}"]`) as HTMLElement;
    // Its soonest need a request: where that stands with the team, amber past a stall figure, in place of its ref (AFK-14299).
    const team = li("epic:t").querySelector("[data-lead]")!;
    expect([team.textContent, team.getAttribute("data-lead"), team.className]).toEqual(["Waits on Payments platform · raised 12 days ago +1", "team", "text-warning"]);
    const lead = li("epic:k").querySelector("[data-lead]")!;
    expect(lead.textContent).toBe("Needs FIX-62 +3");
    expect(within(lead as HTMLElement).getByRole("link").getAttribute("href")).toBe("/todos/FIX-62");
    // The count stays whole on the first line, the wait on a second, cut at the cell's edge (AFK-6133).
    expect(li("epic:k").querySelector("[data-bar-todos]")!.textContent).toBe("7 of 12");
    const wait = li("epic:k").querySelector("[data-wait]")!;
    expect(wait.contains(lead)).toBe(true);
    expect(wait.className).toContain("truncate");
    // A ref past the cell's edge opens the lead while it has keyboard focus (AFK-4366).
    expect(wait.className).toContain("has-[:focus-visible]:whitespace-normal");
    // ...and stops clipping, so the focused ref keeps its ring whole at the edge.
    expect(wait.className).toContain("has-[:focus-visible]:overflow-visible");
    expect(wait.contains(li("epic:k").querySelector("[data-bar-todos]"))).toBe(false);
    expect(li("todo:d").querySelector("[data-lead]")!.textContent).toBe("Waits on a delivery to hub");
    // Its date, 400 hours on and past the seventh day (AFK-6113), is muted, and its bar is the outlined mark alone: no stub, no solid stretch.
    expect(within(li("epic:k")).getByText(/^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d+ \w{3}$/).className).toContain("text-muted-foreground");
    const bars = [...li("epic:k").querySelectorAll("[data-bar]")].map((b) => b.getAttribute("data-bar"));
    expect(bars).toEqual(["wait", "wait"]);
    // A row that can start keeps its figures and its solid bar.
    expect(li("todo:a").querySelector("[data-lead]")).toBeNull();
    expect(li("todo:a").querySelector('[data-bar="work"]')).not.toBeNull();
    await expectAccessible(document.body, "PlanView");
  });

  it("opens a moved-back line to its whole why while a ref in it has keyboard focus (AFK-4366)", async () => {
    const moved = { ...row("epic:l", "A loyalty card for regulars", "placed"), kind: "epic", movedBack: { why: "Placed behind the menus work, which FIX-9 needs first", at: NOW } } as PlanRow;
    server.set(page([moved]));
    render(
      <RefPrefixProvider seed={["FIX"]}>
        <PlanView productId="p" />
      </RefPrefixProvider>,
    );
    const line = (await waitFor(() => document.querySelector(`li[data-row="epic:l"] [data-moved-back]`)!)) as HTMLElement;
    expect(within(line).getByRole("link", { name: "FIX-9" }).getAttribute("href")).toBe("/todos/FIX-9");
    expect(line.className).toContain("line-clamp-2");
    expect(line.className).toContain("has-[:focus-visible]:line-clamp-none");
  });

  it("shows a title cut after two lines whole while it has keyboard focus: an item's, a todo's and a done one's (AFK-8097)", async () => {
    const epic = {
      ...row("epic:k", "Kinds and size", "placed"),
      kind: "epic",
      ref: "FIX-60",
      epic: { ref: "FIX-60", label: "Kinds", colour: "blue", title: "Kinds and size", homeName: null },
      todos: [{ ref: "FIX-61", title: "Working one", kind: "feature", size: "L", state: { kind: "working" }, bar: null }],
      doneCount: 1,
    } as unknown as PlanRow;
    const milestone = { ...row("milestone:m", "Milestone: opens", "placed"), kind: "milestone", ref: "FIX-40" } as PlanRow;
    server.set(page([epic, milestone]));
    server.folds.set("/api/products/p/plan/done?row=epic%3Ak", { done: [{ ref: "FIX-59", title: "Done one", closedAt: local(19, 10) }] });
    render(<PlanView productId="p" />);
    fireEvent.click(screen.getByRole("button", { name: "Unfold Kinds and size" }));
    fireEvent.click(screen.getByRole("button", { name: "Show 1 done" }));
    const item = screen.getByRole("link", { name: "Milestone: opens" });
    const todo = within(document.querySelector('li[data-todo="FIX-61"]') as HTMLElement).getByRole("link", { name: "Working one" });
    const done = within(document.querySelector('li[data-done="FIX-59"]') as HTMLElement).getByRole("link", { name: "Done one" });
    expect(item.className).toContain("line-clamp-2");
    expect(item.className).toContain("focus-visible:line-clamp-none");
    // The sub-rows are cut only at the desk, so they open there.
    for (const link of [todo, done]) {
      expect(link.className).toContain("lg:line-clamp-2");
      expect(link.className).toContain("lg:focus-visible:line-clamp-none");
    }
  });

  it("unfolds a row into its todos, each with its kind's mark, its size before its state, and the done ones a press away (AFK-3592)", async () => {
    const epic = {
      ...row("epic:k", "Kinds and size", "placed"),
      kind: "epic",
      ref: "FIX-60",
      epic: { ref: "FIX-60", label: "Kinds", colour: "blue", title: "Kinds and size", homeName: null },
      todos: [
        { ref: "FIX-61", title: "Working one", kind: "feature", size: "L", state: { kind: "working" }, bar: null },
        { ref: "FIX-62", title: "A proof", kind: "proof", size: null, state: { kind: "queued", startsAt: local(20, 13, 40) }, bar: null },
      ],
      doneCount: 1,
    } as unknown as PlanRow;
    server.set(page([epic]));
    server.folds.set("/api/products/p/plan/done?row=epic%3Ak", { done: [{ ref: "FIX-59", title: "Done one", closedAt: local(19, 10) }] });
    render(<PlanView productId="p" />);
    fireEvent.click(screen.getByRole("button", { name: "Unfold Kinds and size" }));
    const todo = (ref: string) => document.querySelector(`li[data-todo="${ref}"]`) as HTMLElement;
    expect(todo("FIX-61").querySelector('[role="img"]')!.getAttribute("aria-label")).toBe("Feature");
    const state = todo("FIX-61").querySelector("[data-state]")!;
    expect(state.textContent).toBe("Size LWorking");
    expect(state.firstElementChild!.textContent).toBe("Size L");
    expect(todo("FIX-62").querySelector("[data-state]")!.textContent).toMatch(/^Queued, starts /);
    // The page reads folded rows, the row its todos as it unfolds (AFK-4525), and the fold its done todos only once it opens (AFK-3814).
    expect([...new Set(server.asked.filter((u) => !u.startsWith("/api/products/p/plan?rows=folded")))]).toEqual(["/api/products/p/plan/todos?row=epic%3Ak"]);
    expect(document.querySelector('li[data-done="FIX-59"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show 1 done" }));
    expect(server.asked).toContain("/api/products/p/plan/done?row=epic%3Ak");
    expect(document.querySelector('li[data-done="FIX-59"]')).not.toBeNull();
    expect(screen.queryByRole("link", { name: "Open the epic" })).toBeNull();
    await expectAccessible(document.body, "PlanView");
  });

  it("says a queued todo held for room in a cell placed by Kubernetes without the schedule's start time (AFK-6585)", () => {
    const queued = (n: number) => ({ ref: `FIX-${n}`, title: `Queued ${n}`, kind: "feature", size: null, state: { kind: "queued", startsAt: local(20, 21, 52) }, bar: null });
    server.set(page([{ ...row("todo:a", "Alpha", "placed"), todos: [queued(22), queued(23)] } as unknown as PlanRow]));
    status = { queue: { products: [{ productId: "p", next: { ref: "FIX-22", at: 0 }, roomHold: { cellId: "c1", cell: "Rehearsal cell", ahead: 2 } }] } };
    render(<PlanView productId="p" />);
    fireEvent.click(screen.getByRole("button", { name: "Unfold Alpha" }));
    const state = (ref: string) => document.querySelector(`li[data-todo="${ref}"] [data-state]`)!.textContent;
    expect(state("FIX-22")).toBe("Queued, waiting for room in Rehearsal cell, 2 ahead");
    expect(state("FIX-23")).toBe("Queued, after room frees in Rehearsal cell");
    // Cut to one line at the desk, its whole words are on hover.
    expect(document.querySelector('li[data-todo="FIX-22"] [data-state]')!.getAttribute("title")).toBe("Queued, waiting for room in Rehearsal cell, 2 ahead");
    // Another product's hold, or none, leaves the schedule's time.
    cleanup();
    status = { queue: { products: [{ productId: "q", next: { ref: "FIX-22", at: 0 }, roomHold: { cellId: "c1", cell: "Rehearsal cell", ahead: 2 } }] } };
    render(<PlanView productId="p" />);
    fireEvent.click(screen.getByRole("button", { name: "Unfold Alpha" }));
    expect(state("FIX-22")).toMatch(/^Queued, starts /);
  });

  it("outlines the bars of starts held for room in a cell, and says so, rather than marking the schedule's starts (AFK-8086)", () => {
    const bar = { spans: [{ kind: "work", fromH: 0, toH: 3 }], startH: 0, endH: 3, underWay: false, running: false, wait: null };
    const queued = (n: number) => ({ ref: `FIX-${n}`, title: `Queued ${n}`, kind: "feature", size: null, state: { kind: "queued", startsAt: local(20, 21, 52) }, bar });
    const working = { ...queued(21), state: { kind: "working" }, bar: { ...bar, underWay: true, running: true } };
    const begun = row("todo:b", "Begun", "placed");
    begun.bar = { ...begun.bar, beganBefore: true, runningNow: true };
    const waiting = { ...row("todo:w", "Waiting one", "placed"), band: "waiting", lead: { kind: "needs", ref: "FIX-9", more: 0 } } as PlanRow;
    server.set(page([{ ...row("todo:a", "Alpha", "placed"), todos: [working, queued(22), queued(23)] } as unknown as PlanRow, begun, waiting]));
    status = { queue: { products: [{ productId: "p", next: { ref: "FIX-22", at: 0 }, roomHold: { cellId: "c1", cell: "Rehearsal cell", ahead: 2 } }] } };
    render(<PlanView productId="p" />);
    const kinds = (sel: string) => [...document.querySelectorAll(`${sel} [data-bar]`)].map((b) => b.getAttribute("data-bar"));
    // A row not yet begun outlines its stretches; one under way keeps its bar.
    expect(kinds('li[data-row="todo:a"] > div')).toEqual(["wait"]);
    expect(document.querySelector('li[data-row="todo:a"] [data-bar="wait"]')!.getAttribute("title")).toBe("Waits for room in Rehearsal cell");
    expect(kinds('li[data-row="todo:b"]')).toEqual(["stub", "work"]);
    // A Waiting row waits on a need, not room: outlined as before, with no room words.
    expect(kinds('li[data-row="todo:w"]')).toEqual(["wait"]);
    expect(document.querySelector('li[data-row="todo:w"] [data-bar="wait"]')!.hasAttribute("title")).toBe(false);
    expect(screen.getByLabelText("Key").textContent).toContain("Waiting on a date, a need or room");
    fireEvent.click(screen.getByRole("button", { name: "Unfold Alpha" }));
    const todo = (ref: string) => `li[data-todo="${ref}"]`;
    expect(kinds(todo("FIX-21"))).toEqual(["stub", "work"]);
    expect(kinds(todo("FIX-22"))).toEqual(["wait"]);
    expect(kinds(todo("FIX-23"))).toEqual(["wait"]);
    expect(document.querySelector(`${todo("FIX-22")} [data-bar="wait"]`)!.getAttribute("title")).toBe("Queued, waiting for room in Rehearsal cell, 2 ahead");
    expect(document.querySelector(`${todo("FIX-23")} [data-bar="wait"]`)!.getAttribute("title")).toBe("Queued, after room frees in Rehearsal cell");
    // With no hold on this product, the schedule's starts are drawn as before.
    cleanup();
    status = { queue: { products: [{ productId: "q", next: { ref: "FIX-22", at: 0 }, roomHold: { cellId: "c1", cell: "Rehearsal cell", ahead: 2 } }] } };
    render(<PlanView productId="p" />);
    expect(kinds('li[data-row="todo:a"] > div')).toEqual(["work"]);
    expect(screen.getByLabelText("Key").textContent).toContain("Waiting on a date or a need");
    fireEvent.click(screen.getByRole("button", { name: "Unfold Alpha" }));
    expect(kinds(todo("FIX-22"))).toEqual(["work"]);
  });

  // AFK-4708: until the chrome's status answers, nobody knows whether room holds a start, so nothing says when it starts.
  it("reads Loading… for a queued todo's start, and draws not-begun bars faint, until the status answers", () => {
    const bar = { spans: [{ kind: "work", fromH: 0, toH: 3 }], startH: 0, endH: 3, underWay: false, running: false, wait: null };
    const queued = (n: number) => ({ ref: `FIX-${n}`, title: `Queued ${n}`, kind: "feature", size: null, state: { kind: "queued", startsAt: local(20, 21, 52) }, bar });
    const working = { ...queued(21), state: { kind: "working" }, bar: { ...bar, underWay: true, running: true } };
    const begun = row("todo:b", "Begun", "placed");
    begun.bar = { ...begun.bar, beganBefore: true, runningNow: true };
    const waiting = { ...row("todo:w", "Waiting one", "placed"), band: "waiting", lead: { kind: "needs", ref: "FIX-9", more: 0 } } as PlanRow;
    server.set(page([{ ...row("todo:a", "Alpha", "placed"), todos: [working, queued(22)] } as unknown as PlanRow, begun, waiting]));
    status = null;
    render(<PlanView productId="p" />);
    const unread = (sel: string) => [...document.querySelectorAll(`${sel} [data-bar]`)].map((b) => `${b.getAttribute("data-bar")}${b.hasAttribute("data-unread") ? ":unread" : ""}`);
    // A row not yet begun is faint, saying Loading… on hover and to a reader; begun and Waiting rows draw as they do.
    expect(unread('li[data-row="todo:a"] > div')).toEqual(["work:unread"]);
    const faint = document.querySelector('li[data-row="todo:a"] [data-unread]')!;
    expect(faint.getAttribute("title")).toBe("Loading…");
    expect(faint.getAttribute("aria-label")).toBe("Loading…");
    expect(unread('li[data-row="todo:b"]')).toEqual(["stub", "work"]);
    expect(unread('li[data-row="todo:w"]')).toEqual(["wait"]);
    expect(screen.getByLabelText("Key").textContent).toContain("Waiting on a date, a need or room");
    fireEvent.click(screen.getByRole("button", { name: "Unfold Alpha" }));
    const state = (ref: string) => document.querySelector(`li[data-todo="${ref}"] [data-state]`)!.textContent;
    expect(state("FIX-22")).toBe("Loading…");
    expect(document.querySelector('li[data-todo="FIX-22"] [data-state]')!.hasAttribute("title")).toBe(false);
    expect(unread('li[data-todo="FIX-22"]')).toEqual(["work:unread"]);
    expect(unread('li[data-todo="FIX-21"]')).toEqual(["stub", "work"]);
    expect(document.body.textContent).not.toMatch(/Queued, starts/);
  });

  // AFK-8508: where the status's first read failed, those places say so rather than Loading… for good.
  it("says the status couldn't be read for a queued todo's start and a faint bar where its first read failed", () => {
    const bar = { spans: [{ kind: "work", fromH: 0, toH: 3 }], startH: 0, endH: 3, underWay: false, running: false, wait: null };
    const queued = { ref: "FIX-22", title: "Queued 22", kind: "feature", size: null, state: { kind: "queued", startsAt: local(20, 21, 52) }, bar };
    server.set(page([{ ...row("todo:a", "Alpha", "placed"), todos: [queued] } as unknown as PlanRow]));
    status = null;
    render(
      <StatusFailureContext.Provider value="afk answered 504: upstream request timeout. It may still go through.">
        <PlanView productId="p" />
      </StatusFailureContext.Provider>,
    );
    const faint = document.querySelector('li[data-row="todo:a"] [data-unread]')!;
    expect(faint.getAttribute("title")).toBe("afk's status couldn't be read. afk answered 504: upstream request timeout. It may still go through.");
    expect(faint.getAttribute("aria-label")).toBe("afk's status couldn't be read. afk answered 504: upstream request timeout. It may still go through.");
    fireEvent.click(screen.getByRole("button", { name: "Unfold Alpha" }));
    const words = document.querySelector('li[data-todo="FIX-22"] [data-state] [role="status"]')!;
    expect(words.textContent).toBe("afk's status couldn't be read. afk answered 504: upstream request timeout. It may still go through.");
    expect(words.className).toContain("text-muted-foreground");
  });

  it("fetches a row's todos only as it unfolds, and again whenever the reading above it moves (AFK-4525)", () => {
    server.set({ ...before(), readAt: local(20, 8, 59) });
    render(<PlanView productId="p" />);
    expect(server.asked.some((u) => u.includes("/plan/todos"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Unfold Alpha" }));
    expect(server.asked).toContain("/api/products/p/plan/todos?row=todo%3Aa");
    const calls = server.refresh.mock.calls.length;
    act(() => server.set({ ...before(), readAt: local(20, 8, 59) }));
    expect(server.refresh.mock.calls.length).toBe(calls);
    act(() => server.set({ ...before(), readAt: local(20, 9) }));
    expect(server.refresh.mock.calls.length).toBe(calls + 1);
  });

  it("opens upkeep's fold to the last 7 days' done todos, fetched as it opens (AFK-3814)", async () => {
    const base = before();
    server.set({ ...base, upkeep: { ...base.upkeep, doneCount: 2 } });
    render(<PlanView productId="p" />);
    fireEvent.click(screen.getByRole("button", { name: "Unfold upkeep" }));
    const show = screen.getByRole("button", { name: "Show 2 done in the last 7 days" });
    expect(server.asked.some((u) => u.includes("/plan/done"))).toBe(false);
    fireEvent.click(show);
    // Its line until the answer comes, then the done todos newest first.
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(server.asked).toContain("/api/products/p/plan/done?row=upkeep");
    act(() =>
      server.folds.set("/api/products/p/plan/done?row=upkeep", {
        done: [
          { ref: "FIX-71", title: "Newer", closedAt: local(19, 10) },
          { ref: "FIX-70", title: "Older", closedAt: local(18, 10) },
        ],
      }),
    );
    // A nudge draws the fold again from its GET.
    act(() => server.set({ ...server.get()! as PlanPayload }));
    expect([...document.querySelectorAll("li[data-done]")].map((li) => li.getAttribute("data-done"))).toEqual(["FIX-71", "FIX-70"]);
    await expectAccessible(document.body, "PlanView");
  });

  it("says under the toolbar until when and why a hold delays the first start, linking a pool's to Model accounts", async () => {
    server.set({
      ...before(),
      hold: { kind: "meter", untilAt: local(20, 14, 38), clause: "Fixture Ltd's subscriptions are 12.3 points ahead of their weeks" },
    });
    const { unmount } = render(<PlanView productId="p" />);
    const line = document.querySelector("[data-hold]")!;
    // The same day as NOW in the run's zone, so the line says no weekday.
    expect(line.textContent).toBe(`New starts wait until about 14:40: Fixture Ltd's subscriptions are 12.3 points ahead of their weeks.Model accounts`);
    const accounts = screen.getByRole("link", { name: "Model accounts" });
    expect(accounts.getAttribute("href")).toBe("/settings#model-accounts");
    // 44pt below lg, claiming the line's own padding; 24px from lg (AFK-3681).
    expect(accounts.className.split(/\s+/)).toEqual(expect.arrayContaining(["min-h-11", "-my-1.5", "lg:my-0", "lg:min-h-6"]));
    expect(line.className.split(/\s+/)).toContain("py-1.5");
    await expectAccessible(document.body, "PlanView");
    unmount();

    // A pace's hold is lifted by the pace in the toolbar, so it has no link.
    server.set({ ...before(), hold: { kind: "pace", untilAt: null, clause: "the last 7 days spent $70, a week at $10 a day" } });
    render(<PlanView productId="p" />);
    expect(document.querySelector("[data-hold]")!.textContent).toBe("Nothing new starts: the last 7 days spent $70, a week at $10 a day.");
    expect(screen.queryByRole("link", { name: "Model accounts" })).toBeNull();

    // No hold, no line.
    cleanup();
    server.set(before());
    render(<PlanView productId="p" />);
    expect(document.querySelector("[data-hold]")).toBeNull();
  });
});

describe("PlanView on a phone (AFK-3148)", () => {
  const as = (key: string, kind: PlanRow["kind"], ref: string, extra: Partial<PlanRow>, state: PlanRow["state"] = "placed") =>
    ({
      ...row(key, `Row ${ref}`, state),
      kind,
      ref,
      ...(kind === "epic" ? { epic: { ref, label: "Fixture", colour: "blue", title: `Epic ${ref}`, href: `/epics/${ref}`, homeName: null } } : {}),
      ...extra,
    }) as PlanRow;
  // Ends 27 hours after NOW, at 12:00 on Wed 21 Oct in the run's zone; a row's default bar ends at 13:00 on Tue 20 Oct.
  const ends = { segments: [{ kind: "work" as const, fromH: 0, toH: 27 }], beganBefore: false, runningNow: false, waits: [], ifPlacedLast: null };
  const phone = () =>
    page([
      as("epic:a", "epic", "FIX-1", { bar: ends }),
      as("journey:w", "journey", "FIX-2", { waitingOn: ["waits until 2 Nov"] }),
      as("todo:y", "todo", "FIX-3", { needsYou: ["FIX-3", "FIX-31"], bar: ends }),
      as("todo:h", "todo", "FIX-4", {}, "held"),
      as("todo:i", "todo", "FIX-5", {}, "iced"),
    ]);
  const li = (key: string) => document.querySelector(`li[data-row="${key}"]`) as HTMLElement;
  // A phone row's line: the date, then the bar's count, then what a waiting row waits on, each apart.
  const line = (key: string) =>
    [...(li(key).querySelector("[data-line]")?.querySelectorAll(":scope > span:not([data-wait]) > span, :scope > [data-wait]") ?? [])].map((p) => p.textContent).join(" · ");

  beforeEach(() => {
    server.compact = true;
    server.set(phone());
  });

  it("draws each row as its handle, its marker and title, its done-by day and its todos by status, and its ⋯ (AFK-3592)", async () => {
    render(<PlanView productId="p" />);

    // No chart, key, cell, costs or unfolding.
    expect(screen.queryByLabelText("Key")).toBeNull();
    expect(document.querySelector("[data-bar]")).toBeNull();
    // Every control that expands opens a menu, the share picker or a folded section: none unfolds an item's row.
    // Upkeep's title alone unfolds its todos, where Backlog was (AFK-3593).
    expect([...document.querySelectorAll("[aria-expanded]:not([aria-haspopup])")].every((b) => b.closest("h2") || b.closest('li[data-row="upkeep"]'))).toBe(true);
    expect(screen.queryByText(/spent|\$\d+ left/)).toBeNull();

    const epic = li("epic:a");
    expect(epic.querySelector("button[aria-label='Drag Row FIX-1']")!.className).toContain("size-11");
    expect(epic.querySelector("a")!.getAttribute("href")).toBe("/epics/FIX-1");
    // The title and its lines are one link.
    expect(epic.querySelector("a > span")!.textContent).toBe("FixtureRow FIX-1");
    expect(epic.querySelector("a [data-line]")).toBeTruthy();
    expect(line("epic:a")).toBe("Wed 21 Oct · 0 of 1");
    expect(screen.getByRole("button", { name: "More for Row FIX-1" })).toBeTruthy();

    expect(line("journey:w")).toBe("Tue 20 Oct · 0 of 1");
    expect(li("journey:w").querySelector("a")!.getAttribute("href")).toBe("/todos/FIX-2");
    expect(li("todo:y").querySelector("[data-you]")!.textContent).toBe("Needs you: FIX-3 +1");
    expect(li("todo:y").querySelector("[data-you]")!.className).toContain("text-warning");
    // Not placed yet and Iced are folded, and their rows have no date.
    expect(li("todo:h")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Not placed yet/ }));
    expect(line("todo:h")).toBe("0 of 1");

    // Upkeep has no handle, and a tap on its title unfolds its todos in place (AFK-3593, where it opened Backlog).
    const upkeep = li("upkeep");
    expect(upkeep.querySelector("button[aria-label^='Drag']")).toBeNull();
    expect(upkeep.querySelector("a")).toBeNull();
    expect(upkeep.textContent).toContain("20% of the starts");
    // Upkeep keeps its words on a phone too, after its share (AFK-6133).
    expect(upkeep.querySelector("[data-status]")!.textContent).toBe("1 running · 4 ready · 2 waiting");
    expect(upkeep.querySelector("[data-bar-todos]")).toBeNull();
    const unfold = within(upkeep).getByRole("button", { name: "Upkeep Work nobody owns" });
    expect(unfold.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("list", { name: "Upkeep's todos" })).toBeNull();
    fireEvent.click(unfold);
    expect(unfold.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("list", { name: "Upkeep's todos" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "More for Work nobody owns" })).toBeTruthy();

    // The pace stays in the header.
    expect(document.querySelector("header")!.textContent).toContain("$10 a day");
    await expectAccessible(document.body, "PlanView");
  });

  it("keeps a waiting row at its place, its line the unbolded date and its bar, then what it waits on beneath (AFK-4029, AFK-6133)", async () => {
    server.set(
      page([
        as("epic:a", "epic", "FIX-1", { bar: ends }),
        as("epic:k", "epic", "FIX-6", {
          band: "waiting",
          lead: { kind: "needs", ref: "FIX-62", more: 3 },
          status: { done: 7, proof: 1, proofRunning: 0, running: 0, ready: 0, waiting: 4 },
          bar: { segments: [], beganBefore: false, runningNow: false, waits: [], ifPlacedLast: null },
        }),
        as("todo:y", "todo", "FIX-3", { bar: ends }),
      ]),
    );
    render(<PlanView productId="p" />);
    const rows = [...screen.getByRole("list", { name: "Your Plan" }).querySelectorAll(":scope > li[data-row]")].map((r) => r.getAttribute("data-row"));
    expect(rows).toEqual(["upkeep", "epic:a", "epic:k", "todo:y"]);
    expect(screen.queryByRole("list", { name: "Waiting" })).toBeNull();
    expect(line("epic:k")).toBe("Later · 7 of 12 · Needs FIX-62 +3");
    // The date is unbolded, and the ref is text inside the row's one link.
    const date = li("epic:k").querySelector("[data-line] > span > span")!;
    expect(date.textContent).toBe("Later");
    expect(date.className).not.toContain("font-medium");
    expect(li("epic:k").querySelectorAll("a")).toHaveLength(1);
    expect(li("epic:a").querySelector("[data-line] > span > span")!.className).toContain("font-medium");
    await expectAccessible(document.body, "PlanView");
  });

  it("says a waiting row's needs in the desk's words, its refs text in the row's link (AFK-4280)", () => {
    const needing = (ref: string, refs: string[], more: number) => ({
      kind: "state" as const,
      todo: { ref, title: "A todo", kind: "defect", size: "S", state: { kind: "needs" as const, refs, more }, bar: null },
    });
    server.set(
      page([
        as("epic:k", "epic", "FIX-6", { band: "waiting", lead: needing("FIX-60", ["FIX-62", "FIX-63"], 0) as PlanRow["lead"] }),
        as("epic:m", "epic", "FIX-7", { band: "waiting", lead: needing("FIX-70", ["FIX-72", "FIX-73"], 1) as PlanRow["lead"] }),
        as("epic:n", "epic", "FIX-8", { band: "waiting", lead: needing("FIX-80", [], 3) as PlanRow["lead"] }),
      ]),
    );
    render(<PlanView productId="p" />);
    const lead = (key: string) => li(key).querySelector('[data-lead="state"]')!;
    expect(lead("epic:k").textContent).toBe("Needs FIX-62 and FIX-63");
    expect(lead("epic:m").textContent).toBe("Needs FIX-72 and 2 more");
    expect(lead("epic:n").textContent).toBe("Needs 3 items on products you can't see");
    expect(li("epic:m").querySelectorAll("a")).toHaveLength(1);
  });

  it("puts the hold line beneath the header, outside the page's scroll", () => {
    server.set({ ...phone(), hold: { kind: "meter", untilAt: null, clause: "Fixture Ltd's subscriptions are 12.3 points ahead of their weeks" } });
    render(<PlanView productId="p" />);
    const hold = document.querySelector("[data-hold]")!;
    expect(hold.closest("[aria-busy]")).toBeNull();
    expect(document.querySelector("header")!.compareDocumentPosition(hold) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("opens the same menu on a long press as on the ⋯, and moves the row from it", async () => {
    render(<PlanView productId="p" />);
    const items = () => [...document.querySelectorAll("[role=menuitem]")].map((i) => i.textContent);

    fireEvent.contextMenu(li("epic:a").querySelector("a")!);
    const pressed = items();
    expect(pressed).toEqual(["Move to top", "Move up one", "Move down one", "Move to bottom", "Back to Not placed yet", "Open the epic", "Ice"]);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: "More for Row FIX-1" }));
    await act(async () => {});
    expect(items()).toEqual(pressed);

    answerLater();
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to bottom" }));
    expect(server.mutate).toHaveBeenCalledWith("/api/products/p/plan?rows=folded", expect.objectContaining({ body: { place: ["epic:a"] } }));
  });
});

describe("PlanView's upkeep, opened from a link (AFK-3593)", () => {
  afterEach(() => {
    search = new URLSearchParams();
  });

  it("opens with upkeep unfolded where the link says ?unfold=upkeep, and offers no Backlog in its menu", async () => {
    search = new URLSearchParams("unfold=upkeep");
    render(<PlanView productId="p" />);
    expect(screen.getByRole("button", { name: "Fold upkeep" }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "More for upkeep" }));
    const items = [...document.querySelectorAll("[role=menuitem]")].map((i) => i.textContent);
    expect(items).toEqual(["Change upkeep's share…"]);
  });
});

// AFK-2771: every move on Plan is a Member's, as POST …/plan's need says: a Viewer reads the order with nothing to press.
describe("PlanView by role", () => {
  const as = (role: "viewer" | "member") => ({ all: null, clients: {}, products: { p: role } });
  it("draws a Member the handles, the share and upkeep's menu", () => {
    render(
      <SightProvider sight={as("member")}>
        <PlanView productId="p" />
      </SightProvider>,
    );
    expect(screen.getByRole("button", { name: "Drag Alpha" })).toBeTruthy();
    expect(screen.getByTitle("Change upkeep's share of the starts")).toBeTruthy();
    expect(screen.getByRole("button", { name: "More for upkeep" })).toBeTruthy();
  });
  it("draws a Viewer the order and none of them", () => {
    render(
      <SightProvider sight={as("viewer")}>
        <PlanView productId="p" />
      </SightProvider>,
    );
    expect(placedTitles()).toEqual(["Alpha", "Bravo", "Charlie"]);
    expect(screen.queryByRole("button", { name: "Drag Alpha" })).toBeNull();
    expect(screen.queryByTitle("Change upkeep's share of the starts")).toBeNull();
    expect(screen.queryByRole("button", { name: "More for upkeep" })).toBeNull();
  });
  // AFK-5740: the share yields first, wrapping under the title where it can't sit beside it whole, for both readers.
  it.each(["member", "viewer"] as const)("sets upkeep's share to wrap under its whole title for a %s", (role) => {
    render(
      <SightProvider sight={as(role)}>
        <PlanView productId="p" />
      </SightProvider>,
    );
    const title = document.querySelector('li[data-row="upkeep"] [data-upkeep-title]')!;
    for (const c of ["flex-wrap", "flex-1", "min-w-0"]) expect(title.classList).toContain(c);
    const [words, share] = [...title.children] as HTMLElement[];
    expect(words.textContent).toBe("Work nobody owns: loose ends, findings, debt and security");
    for (const c of ["max-w-full", "truncate"]) expect(words.classList).toContain(c);
    expect(share.textContent).toContain("20% of the starts");
    expect(share.classList).toContain("shrink-0");
    expect(title.children).toHaveLength(2);
  });
});

describe("PlanView's upkeep: Lift N stops (AFK-5674)", () => {
  const todo = (ref: string, state: Record<string, unknown>) => ({ ref, title: ref, kind: "debt", size: "S", state, bar: null });
  const withStops = () => {
    const base = before();
    server.set({
      ...base,
      upkeep: {
        ...base.upkeep,
        todos: [
          todo("FIX-80", { kind: "queued", startsAt: NOW }),
          todo("FIX-81", { kind: "stopped", words: "stopped by Ada" }),
          todo("FIX-82", { kind: "stopped", words: "stopped" }),
          todo("FIX-83", { kind: "iced" }),
        ],
      },
    } as PlanPayload);
  };
  const items = () => [...document.querySelectorAll("[role=menuitem]")].map((i) => i.textContent);

  it("offers Lift N stops counting the stopped todos upkeep lists, and lifts exactly those", async () => {
    withStops();
    const out = answerLater();
    server.refresh.mockResolvedValue(undefined);
    render(<PlanView productId="p" />);
    fireEvent.click(screen.getByRole("button", { name: "More for upkeep" }));
    expect(items()).toEqual(["Change upkeep's share…", "Lift 2 stops"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Lift 2 stops" }));
    expect(server.mutate).toHaveBeenCalledWith("/api/todos/bulk", expect.objectContaining({ body: { ids: ["FIX-81", "FIX-82"], stopped: false } }));
    // While it is out, the item says so and takes no second press.
    fireEvent.click(screen.getByRole("button", { name: "More for upkeep" }));
    const lifting = screen.getByRole("menuitem", { name: "Lifting 2 stops…" });
    expect(lifting.getAttribute("aria-disabled")).toBe("true");
    await out.settle({ ok: true, status: 200, data: {} });
    await waitFor(() => expect(server.refresh).toHaveBeenCalled());
  });

  // AFK-5854: the press's word holds until Plan has read the lift, so a row never reads Stopped between the two.
  it("holds each lifted row's Lifting the stop… until Plan, read again ?fresh, draws it queued", async () => {
    search = new URLSearchParams("unfold=upkeep");
    try {
      withStops();
      const out = answerLater();
      let caughtUp: () => void = () => {};
      const fresh = vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>((r) => (caughtUp = () => r(new Response("{}")))));
      server.refresh.mockResolvedValue(undefined);
      render(<PlanView productId="p" />);
      const said = (ref: string) => document.querySelector(`li[data-todo="${ref}"]`)?.textContent ?? "";
      fireEvent.click(screen.getByRole("button", { name: "More for upkeep" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Lift 2 stops" }));
      expect(said("FIX-81")).toContain("Lifting the stop…");
      await out.settle({ ok: true, status: 200, data: {} });
      // The write has answered, and the kept reading hasn't caught up: the word stands, and no Stopped shows.
      expect(fresh).toHaveBeenCalledWith("/api/products/p/plan?rows=folded&fresh", { cache: "no-store" });
      expect(server.refresh).not.toHaveBeenCalled();
      expect(said("FIX-81")).toContain("Lifting the stop…");
      expect(said("FIX-82")).toContain("Lifting the stop…");
      expect(said("FIX-81")).not.toMatch(/stopped/i);
      // Plan's reading caught up: the page and upkeep's unfolded row read it, then the word goes.
      const base = before();
      await act(async () => {
        server.set({ ...base, upkeep: { ...base.upkeep, todos: [todo("FIX-81", { kind: "queued", startsAt: NOW }), todo("FIX-82", { kind: "queued", startsAt: NOW })] } } as PlanPayload);
        caughtUp();
      });
      await waitFor(() => expect(said("FIX-81")).not.toContain("Lifting the stop…"));
      expect(server.refresh.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(said("FIX-81")).not.toMatch(/stopped/i);
      expect(said("FIX-82")).not.toMatch(/stopped/i);
    } finally {
      search = new URLSearchParams();
    }
  });

  it("holds a todo menu's Lifting the stop… until Plan, read again ?fresh, draws it queued", async () => {
    search = new URLSearchParams("unfold=upkeep");
    try {
      withStops();
      const out = answerLater();
      let caughtUp: () => void = () => {};
      const fresh = vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>((r) => (caughtUp = () => r(new Response("{}")))));
      server.refresh.mockResolvedValue(undefined);
      render(<PlanView productId="p" />);
      const said = () => document.querySelector(`li[data-todo="FIX-81"]`)?.textContent ?? "";
      fireEvent.contextMenu(document.querySelector(`li[data-todo="FIX-81"] a`)!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Lift the stop" }));
      expect(server.mutate).toHaveBeenCalledWith("/api/todos/id-FIX-81", expect.objectContaining({ body: { stopped: false } }));
      await out.settle({ ok: true, status: 200, data: {} });
      expect(fresh).toHaveBeenCalledWith("/api/products/p/plan?rows=folded&fresh", { cache: "no-store" });
      expect(said()).toContain("Lifting the stop…");
      expect(said()).not.toMatch(/stopped/i);
      const base = before();
      await act(async () => {
        server.set({ ...base, upkeep: { ...base.upkeep, todos: [todo("FIX-81", { kind: "queued", startsAt: NOW })] } } as PlanPayload);
        caughtUp();
      });
      await waitFor(() => expect(said()).not.toContain("Lifting the stop…"));
      expect(said()).not.toMatch(/stopped/i);
    } finally {
      search = new URLSearchParams();
    }
  });

  // AFK-11246: a press from a todo's menu that fails reads on every row that draws the todo, where its word stood.
  it("reads a failed Lift the stop on every row that draws the todo, until the next press on it", async () => {
    search = new URLSearchParams("unfold=upkeep");
    try {
      withStops();
      const base = server.get() as PlanPayload;
      const bar = { spans: [], startH: 0, endH: 0, underWay: false, running: false };
      server.set({ ...base, incidents: [{ ref: "FIX-81", title: "FIX-81", line: "Stopped mid-incident", markedAt: NOW, epic: null, stands: { kind: "waiting", words: "Stopped by Ada" }, bar }] } as PlanPayload);
      server.refresh.mockResolvedValue(undefined);
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
      server.mutate.mockResolvedValueOnce({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." });
      render(<PlanView productId="p" />);
      const upkeepRow = () => document.querySelector(`li[data-todo="FIX-81"]`) as HTMLElement;
      const incidentRow = () => document.querySelector(`li[data-incident="FIX-81"]`) as HTMLElement;
      fireEvent.contextMenu(upkeepRow().querySelector("a")!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Lift the stop" }));
      const line = "Could not lift the stop: afk couldn't be reached.";
      expect((await within(upkeepRow()).findByRole("alert")).textContent).toBe(line);
      expect(within(incidentRow()).getByRole("alert").textContent).toBe(line);
      expect(window.alert).not.toHaveBeenCalled();
      // Pressed again, the line goes while the press is out, and the word stands in its place.
      const out = answerLater();
      fireEvent.contextMenu(upkeepRow().querySelector("a")!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Lift the stop" }));
      await waitFor(() => expect(within(upkeepRow()).queryByRole("alert")).toBeNull());
      expect(within(incidentRow()).queryByRole("alert")).toBeNull();
      expect(upkeepRow().textContent).toContain("Lifting the stop…");
      await out.settle({ ok: true, status: 200, data: {} });
    } finally {
      search = new URLSearchParams();
    }
  });

  it("offers it while a move is out, since a lift moves no row", () => {
    withStops();
    answerLater();
    render(<PlanView productId="p" />);
    moveToTop("Charlie");
    fireEvent.click(screen.getByRole("button", { name: "More for upkeep" }));
    expect(screen.getByRole("menuitem", { name: "Lift 2 stops" }).getAttribute("aria-disabled")).not.toBe("true");
  });

  it("offers no such item while upkeep holds no stopped todo", () => {
    render(<PlanView productId="p" />);
    fireEvent.click(screen.getByRole("button", { name: "More for upkeep" }));
    expect(items()).toEqual(["Change upkeep's share…"]);
  });
});

describe("PlanView's upkeep on a phone, unfolded (AFK-3593)", () => {
  afterEach(() => {
    server.compact = false;
  });

  it("lists upkeep's todos with their state and no size, which a phone shows only on the todo", () => {
    server.compact = true;
    const base = page([]);
    server.set({
      ...base,
      upkeep: {
        ...base.upkeep,
        todos: [{ ref: "FIX-70", title: "Sized upkeep", kind: "debt", size: "L", state: { kind: "queued", startsAt: NOW }, bar: null }],
      },
    } as PlanPayload);
    render(<PlanView productId="p" />);
    fireEvent.click(screen.getByRole("button", { name: "Upkeep Work nobody owns" }));
    const list = screen.getByRole("list", { name: "Upkeep's todos" });
    expect(list.textContent).toContain("Sized upkeep");
    expect(list.textContent).toContain("Queued, starts");
    expect(within(list).queryByText("Size")).toBeNull();
    expect(list.textContent).not.toMatch(/\bL\b/);
  });

  it("wraps a todo's needs rather than truncating them, each ref whole on its line (AFK-4280)", () => {
    server.compact = true;
    const base = page([]);
    server.set({
      ...base,
      upkeep: {
        ...base.upkeep,
        todos: [{ ref: "FIX-71", title: "Held upkeep", kind: "debt", size: "S", state: { kind: "needs", refs: ["FIX-72", "FIX-73"], more: 2 }, bar: null }],
      },
    } as PlanPayload);
    render(<PlanView productId="p" />);
    fireEvent.click(screen.getByRole("button", { name: "Upkeep Work nobody owns" }));
    const state = screen.getByRole("list", { name: "Upkeep's todos" }).querySelector('[data-state="needs"]')!;
    expect(state.textContent).toBe("Needs FIX-72 and 3 more");
    expect(state.querySelector(".truncate")).toBeNull();
    const ref = [...state.querySelectorAll("a")].find((a) => a.textContent === "FIX-72")!;
    expect(ref.closest(".whitespace-nowrap")).not.toBeNull();
  });
});

describe("PlanView's stacked rows read whole (AFK-14062)", () => {
  afterEach(() => {
    server.compact = false;
  });

  it("wraps a long moved-back note, a long written wait and a long upkeep title whole, with no clamp on them", () => {
    server.compact = true;
    const why =
      "Placed behind the menus work, since the loyalty card reads the menu's prices and FIX-9 changes how they are stored; the card would be drawn against a shape that is about to move, and every screen it shows would need drawing again once the menus work lands, so it waits for that first.";
    const words =
      "on the fixture's payment provider confirming the new account, which the person who holds the company's bank details has to finish in their own browser before any card can take a payment";
    const title = "Make the till's receipt printer retry a job it lost while the network dropped, rather than printing it twice";
    expect(why.length).toBeGreaterThan(280);
    expect(title.length).toBeGreaterThan(100);
    const moved = { ...row("epic:l", "A loyalty card for regulars", "placed"), kind: "epic", movedBack: { why, at: NOW } } as PlanRow;
    const waiting = {
      ...row("todo:d", "Blockers", "placed"),
      band: "waiting",
      lead: { kind: "state", todo: { ref: "FIX-81", title: "Waits on the provider", kind: "feature", size: "M", state: { kind: "until", words, at: null }, bar: null } },
    } as PlanRow;
    const base = page([moved, waiting]);
    server.set({
      ...base,
      upkeep: { ...base.upkeep, todos: [{ ref: "FIX-70", title, kind: "debt", size: "S", state: { kind: "queued", startsAt: NOW }, bar: null }] },
    } as PlanPayload);
    render(<PlanView productId="p" />);
    fireEvent.click(screen.getByRole("button", { name: "Upkeep Work nobody owns" }));
    const clamped = (el: Element) =>
      [el, ...el.querySelectorAll("*")].some((e) => /\b(line-clamp-\d+|truncate)\b/.test(e.getAttribute("class") ?? ""));

    const note = document.querySelector('li[data-row="epic:l"] [data-moved-back]')!;
    expect(note.textContent).toBe(`Moved back by the product manager: ${why}`);
    expect(clamped(note)).toBe(false);
    expect(note.className).toContain("wrap-anywhere");

    const wait = document.querySelector('li[data-row="todo:d"] [data-wait]')!;
    expect(wait.textContent).toBe(`Waits ${words}`);
    expect(clamped(wait)).toBe(false);
    expect(wait.className).toContain("wrap-anywhere");

    const link = within(screen.getByRole("list", { name: "Upkeep's todos" })).getByRole("link", { name: title });
    expect(link.textContent).toBe(title);
    expect(clamped(link)).toBe(false);
    expect(link.querySelector("span")!.className).toContain("wrap-anywhere");
  });
});

/* AFK-4027: the Incidents band at the head, at the desk and on a phone. */
describe("PlanView's Incidents band (AFK-4027)", () => {
  const bar = { spans: [{ kind: "work" as const, fromH: 0, toH: 2 }], startH: 0, endH: 2, underWay: true, running: true };
  const incidents: PlanPayload["incidents"] = [
    {
      ref: "FIX-90",
      title: "The board is down",
      line: "Every page returns 502 since the deploy",
      markedAt: local(20, 8),
      epic: null,
      stands: { kind: "working", since: local(20, 8, 19) },
      bar,
    },
    {
      ref: "FIX-91",
      title: "Every landing fails",
      line: "The lander refuses every branch",
      markedAt: local(20, 8, 30),
      epic: { ref: "FIX-E1", label: "Docs", colour: "green", title: "Docs", href: "/epics/FIX-E1", homeName: null },
      stands: { kind: "waiting", words: "All 6 of Fixture's Do slots are in use" },
      bar: { ...bar, underWay: false, running: false },
    },
  ];
  const band = () => screen.getByRole("region", { name: "Incidents" });
  const rowOf = (ref: string) => document.querySelector(`li[data-incident="${ref}"]`) as HTMLElement;
  afterEach(() => {
    server.compact = false;
    // A failed press's line outlives the render, in todo-press's store for the page (AFK-11246).
    failTodo("FIX-91", null);
  });

  it("draws no band while no incident is open", () => {
    render(<PlanView productId="p" />);
    expect(screen.queryByRole("region", { name: "Incidents" })).toBeNull();
  });

  it("heads the desk's table, above upkeep, oldest mark first, each with its badge, pill, line, where it stands, done-by and bar, and no handle", async () => {
    server.set({ ...before(), incidents });
    render(<PlanView productId="p" />);
    expect(band().textContent).toContain("Incidents · 2");
    expect(band().textContent).toContain("They start ahead of everything else");
    // Above upkeep and every item.
    const upkeep = document.querySelector('li[data-row="upkeep"]')!;
    expect(band().compareDocumentPosition(upkeep) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([...band().querySelectorAll("li[data-incident]")].map((li) => li.getAttribute("data-incident"))).toEqual(["FIX-90", "FIX-91"]);
    const working = rowOf("FIX-90");
    expect(working.textContent).toContain("incident");
    expect(working.textContent).toContain("Every page returns 502 since the deploy");
    expect(working.querySelector("[data-stands]")!.textContent).toBe("Working · 41 min");
    expect(within(working).queryByRole("button", { name: /Start now/ })).toBeNull();
    expect(working.querySelector("[data-bar]")).not.toBeNull();
    const waiting = rowOf("FIX-91");
    expect(waiting.textContent).toContain("Docs");
    expect(waiting.querySelector("[data-stands]")!.className).toContain("text-warning");
    expect(waiting.querySelector("[data-stands]")!.textContent).toBe("All 6 of Fixture's Do slots are in use");
    expect(within(band()).queryByRole("button", { name: /^Drag/ })).toBeNull();
    await expectAccessible(document.body, "PlanView's Incidents band");
  });

  it("starts a waiting incident's Do from Start now", async () => {
    server.set({ ...before(), incidents });
    server.mutate.mockResolvedValue({ ok: true, status: 201, data: { id: "s1" } });
    render(<PlanView productId="p" />);
    await act(async () => fireEvent.click(within(rowOf("FIX-91")).getByRole("button", { name: /Start now/ })));
    expect(server.mutate).toHaveBeenCalledWith("/api/todos/FIX-91/sessions", expect.objectContaining({ body: { mode: "do" } }));
    expect(server.refresh).toHaveBeenCalled();
  });

  it("unlocks Start now and says so in afk's words when the start never reaches afk (AFK-4706)", async () => {
    server.set({ ...before(), incidents });
    const { mutate } = await vi.importActual<typeof import("@/lib/client-data")>("@/lib/client-data");
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Load failed"))));
    server.mutate.mockImplementationOnce((url: string, opts: Parameters<typeof mutate>[1]) => mutate(url, opts));
    render(<PlanView productId="p" />);
    await act(async () => fireEvent.click(within(rowOf("FIX-91")).getByRole("button", { name: /Start now/ })));
    // The failure reads on the incident's row, where it stands, with no browser dialog (AFK-11246).
    expect((await within(rowOf("FIX-91")).findByRole("alert")).textContent).toBe("Could not start FIX-91: afk couldn't be reached.");
    expect(window.alert).not.toHaveBeenCalled();
    const again = within(rowOf("FIX-91")).getByRole("button", { name: /Start now/ });
    expect(again).toHaveProperty("disabled", false);
    vi.unstubAllGlobals();
  });

  it("heads a phone's list the same way, with a 44pt Start now on one that waits", async () => {
    server.compact = true;
    server.set({ ...before(), incidents });
    render(<PlanView productId="p" />);
    expect(band().textContent).toContain("Incidents · 2");
    expect(rowOf("FIX-90").textContent).toContain("Working · 41 min");
    expect(rowOf("FIX-91").textContent).toContain("All 6 of Fixture's Do slots are in use");
    const start = within(rowOf("FIX-91")).getByRole("button", { name: /Start now/ });
    expect(start.className).toContain("h-11");
    expect(within(rowOf("FIX-90")).queryByRole("button", { name: /Start now/ })).toBeNull();
    await expectAccessible(document.body, "PlanView's Incidents band on a phone");
  });
});

/* AFK-9831: on a phone the pace sits in the header unless the terminal or the back crowds it, then on a row of its own. */
describe("PlanView's pace on a phone (AFK-9831)", () => {
  const adminAll = { all: "admin" as const, clients: {}, products: {} };
  const member = { all: null, clients: {}, products: { p: "member" as const } };
  const link = { href: "/p/p/todos", label: "Todos" };
  const pace = () => screen.getByRole("button", { name: /^\$10 a day/ });

  it.each([
    { who: "an Admin at All", sight: adminAll, back: null, width: 360, row: true },
    { who: "an Admin at All", sight: adminAll, back: null, width: 384, row: false },
    { who: "a Member arrived at by a link", sight: member, back: link, width: 360, row: true },
    { who: "a Member arrived at by a link", sight: member, back: link, width: 384, row: false },
    { who: "an Admin at All arrived at by a link", sight: adminAll, back: link, width: 414, row: true },
    { who: "an Admin at All arrived at by a link", sight: adminAll, back: link, width: 432, row: false },
    { who: "a Member arrived at cold", sight: member, back: null, width: 320, row: false },
  ])("draws the pace for $who at $width px on a row of its own: $row", async ({ sight, back, width, row }) => {
    server.compact = true;
    server.back = back;
    server.width = width;
    render(
      <SightProvider sight={sight}>
        <PlanView productId="p" />
      </SightProvider>,
    );
    expect(document.querySelector("header")!.contains(pace())).toBe(!row);
    if (row) {
      expect(pace().parentElement!.className).toContain("justify-end");
      await expectAccessible(document.body, "PlanView's pace on its own row");
    }
  });
});

describe("PlanView in a desk column narrower than its grid (AFK-14029)", () => {
  // The column's width inside its scroller, as a ResizeObserver reports it to the page.
  let width = 0;
  let observers: (() => void)[] = [];
  const resized = () => observers.forEach((o) => o());
  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly callback: ResizeObserverCallback) {}
        observe() {
          observers.push(() => this.callback([], this as unknown as ResizeObserver));
        }
        unobserve() {}
        disconnect() {}
      },
    );
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    observers = [];
  });

  // The desk grid, by its chart's head: the phone's list is a region named Plan too.
  const grid = () => document.querySelector("[data-chart-head]")?.closest("section") ?? null;
  const column = () => document.querySelector("[aria-busy]") as HTMLElement;

  it("draws the grid in a column as wide as its floors, and the phone's list a pixel under them", () => {
    width = planFloor();
    render(<PlanView productId="p" />);
    expect(grid()).not.toBeNull();
    expect(screen.queryByLabelText("Key")).not.toBeNull();

    width = planFloor() - 1;
    act(() => resized());
    expect(grid()).toBeNull();
    expect(document.querySelector("[data-bar]")).toBeNull();
    expect(document.querySelector('li[data-row="todo:a"]')!.textContent).toContain("Alpha");
    // The key to a chart that isn't drawn goes; the stacked rows keep the single column's width.
    expect(screen.queryByLabelText("Key")).toBeNull();
    expect(column().firstElementChild!.className).toContain("max-w-3xl");

    width = planFloor();
    act(() => resized());
    expect(grid()).not.toBeNull();
  });

  it("draws no selection bar over the stacked rows, which offer no selection", () => {
    width = planFloor();
    render(<PlanView productId="p" />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Alpha" }));
    expect(screen.queryByRole("button", { name: "Move to top" })).not.toBeNull();

    width = planFloor() - 1;
    act(() => resized());
    expect(screen.queryByRole("button", { name: "Move to top" })).toBeNull();
  });

  it("draws its column to scroll only down, at desk as on a phone", () => {
    width = planFloor();
    render(<PlanView productId="p" />);
    expect(column().className).toContain("overflow-y-auto");
    expect(column().className).not.toMatch(/(^|\s)overflow-auto/);
    expect(grid()!.className).not.toContain("min-w-");
  });

  it("keeps the window's choice until the column is read", () => {
    width = 0;
    render(<PlanView productId="p" />);
    expect(grid()).not.toBeNull();
  });
});
