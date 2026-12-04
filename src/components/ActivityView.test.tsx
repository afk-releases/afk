// @vitest-environment jsdom
//
// AFK-2052, Q8. Activity at `lg` with cards in its columns and one selected:
// the board's headers and cards, the selected todo's pane under it and the
// session region beside it read as accessible to axe.

import { useCallback, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StatusFailureContext } from "./useStatusFailure";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_URL, UNSENT_ON_ACTIVITY, type ActivityBoard, type ActivityTodoCard, type TodoPane, type UpNext, type UpNextCard } from "@/lib/domain/route-contracts";
import type { ListedTodo, Todo } from "@/lib/domain/todos";
import { cardOnWire } from "@/lib/activity-wire";
import { foldPlan, type PlanPayload, type PlanTodo, type PlanWaiting } from "@/lib/plan-rows";
import { NO_NEEDS, NO_PLACING } from "@/lib/todo-reading";
import { ALL_SCOPE, type PageScope } from "@/lib/scope";
import { expectAccessible } from "./test-a11y";
import { RefPrefixProvider } from "./RefPrefixProvider";

let board: ActivityBoard | null = null;
let selected: string | null = null;
let sessionParam: string | null = null;
/** Each Activity URL the page asked for (AFK-11914), in order. */
let asked: string[] = [];
/** A test's own answer to an Activity URL, where it gives one; otherwise every URL answers `board`. */
let answerFor: ((endpoint: string) => ActivityBoard | null) | null = null;
/** A test's read failure for an Activity URL, where one fails. */
let failFor: ((endpoint: string) => string | null) | null = null;

function activityAnswer(endpoint: string): ActivityBoard | null {
  return answerFor ? answerFor(endpoint) : board;
}

/** Each failed Activity URL's failure as `useDetail`'s keep holds it, until `forget` drops it. */
const keptFailures = new Map<string, string>();

function activityFailure(endpoint: string): string | null {
  const failure = keptFailures.get(endpoint) ?? failFor?.(endpoint) ?? null;
  if (failure !== null) keptFailures.set(endpoint, failure);
  return failure;
}

/** What `useDetail` gives the page for an Activity URL, which the test notes it asked. */
function activityRead(endpoint: string) {
  asked.push(endpoint);
  return { data: activityAnswer(endpoint), missing: false, failure: activityFailure(endpoint), refresh: () => {} };
}

/** What `useDetail` gives the page for Plan's reads, and null for any other URL. */
function planRead(endpoint: string) {
  if (endpoint === "/api/products/p1/plan?rows=folded&reading=say") return planWaiting ?? (plan && foldPlan(plan));
  if (endpoint.startsWith("/api/products/p1/plan/todos?row=")) return rowsRead && plan && { todos: rowTodos(plan, decodeURIComponent(endpoint.split("row=")[1])) };
  return null;
}

/** Each write to the URL a test's page made: the key, its value, and replace or push. */
let urlWrites: [string, string | null, string | undefined][] = [];
let plan: PlanPayload | null = null;
let compactView = false;
/** Plan's GET still reading, or its cold read failed, as after a boot (AFK-8781): null once it answers the page. */
let planWaiting: PlanWaiting | null = null;
/** Whether a Plan row's own GET has answered yet (AFK-4525). */
let rowsRead = true;

/** A Plan row's todos as its own GET sends them (AFK-4525), from the fixture's rows. */
function rowTodos(p: PlanPayload, key: string): PlanTodo[] {
  return key === "upkeep" ? p.upkeep.todos : (p.rows.find((r) => r.key === key)?.todos ?? []);
}

vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  useDetail: (endpoint: string) => (endpoint.startsWith(ACTIVITY_URL) ? activityRead(endpoint) : { data: planRead(endpoint), missing: false, failure: null, refresh: () => {} }),
  forget: (url: string) => keptFailures.delete(url),
  useUrlState: (key: string, fallback: string | null) => {
    const [value, set] = useState(key === "todo" ? selected : key === "session" ? sessionParam : fallback);
    const write = useCallback((next: string | null, mode?: string) => {
      urlWrites.push([key, next, mode]);
      set(next);
    }, [key]);
    return [value, write];
  },
  useCompactViewport: () => compactView,
  isCompactViewport: () => false,
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/activity",
}));
// The pane's read of a todo by its ref: every fixture todo, whole.
vi.mock("@/lib/todo-pane-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/todo-pane-client")>()),
  useTodoPane: (ref: string | null) => ({ pane: ref ? paneOf(ref) : null, missing: false, refresh: async () => {} }),
  prefetchTodo: () => {},
}));
// The chrome's status: answered with no holds unless a test sets it, or holds it unanswered (AFK-4708).
const ANSWERED = { queue: { cells: [], products: [] } };
let status: unknown = ANSWERED;
vi.mock("./StatusProvider", () => ({ useAppStatus: () => status, useStatusRefresh: () => () => {} }));
// The header carries the sidebar toggle, the gauge and the terminal button,
// each wanting the app's providers; it draws the title and meta it is given.
vi.mock("./PageHeader", () => ({
  default: ({ title, meta }: { title: string; meta?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {meta}
    </header>
  ),
}));
// The session region's transcript is the session panel's, with tests of its own.
vi.mock("./ActivitySession", () => ({ default: ({ todoRef }: { todoRef: string }) => <p>{todoRef}'s session</p> }));

const { default: ActivityView, boardFromWire } = await import("./ActivityView");

function paneOf(ref: string): TodoPane {
  const n = Number(ref.split("-")[1]);
  // An Up next todo has never started: it is off Activity.
  const t = todo(n, n >= 10 ? { onActivityAt: null, productId: n >= 20 ? "p2" : "p1" } : {});
  return {
    todo: { ...t, body: "Fixture body", acceptance: null } as unknown as Todo,
    session: null,
    attachments: [],
    filedBy: null,
    epic: null,
    needs: NO_NEEDS,
    placing: NO_PLACING,
    classifying: false,
    verify: null,
  };
}

beforeEach(() => {
  // The todo pane's own reads (references, designs, spend) find nothing.
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
  // jsdom has no media queries: the window is wide, at `lg`.
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("min-width"),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});
afterEach(() => {
  status = ANSWERED;
  sessionParam = null;
  urlWrites = [];
  asked = [];
  answerFor = null;
  failFor = null;
  keptFailures.clear();
  cleanup();
  vi.unstubAllGlobals();
});

function todo(n: number, over: Partial<ListedTodo> = {}): ListedTodo {
  return {
    id: `id-FIX-${n}`,
    ref: `FIX-${n}`,
    productId: "p1",
    title: `Fixture todo ${n}`,
    state: "open",
    outcome: null,
    creator: "human",
    creatorSessionId: null,
    filerPart: null,
    kind: "feature",
    size: null,
    landsCode: null,
    kindAt: null,
    kindReason: null,
    kindModel: null,
    createdAt: "2026-10-20T08:00:00.000Z",
    updatedAt: "2026-10-20T08:00:00.000Z",
    rankedAt: "2026-10-20T08:00:00.000Z",
    closedAt: null,
    onActivityAt: "2026-10-20T08:00:00.000Z",
    restAt: null,
    restWhy: null,
    restFor: null,
    waitOn: null,
    waitMetAt: null,
    parkSurfacedAt: null,
    surfacesOn: null,
    awaits: null,
    awaitSetAt: null,
    awaitRecheckOn: null,
    awaitLiftedAt: null,
    awaitLifted: null,
    icedAt: null,
    stoppedAt: null,
    stoppedBy: null,
    upkeepPosition: null,
    incident: null,
    incidentAt: null,
    milestoneAt: null,
    epicId: null,
    hold: null,
    holdAction: null,
    holdCheck: null,
    issue: null,
    askWorking: null,
    askSteps: null,
    askDue: null,
    handedBackAt: null,
    handedBackBy: null,
    sentBackAt: null,
    sentBackStep: null,
    sentBackBy: null,
    askRaisedAt: null,
    askTicks: null,
    askTicksRewrite: null,
    clickOp: null,
    readinessCheckedAt: null,
    readinessAskedAt: null,
    readinessWokenAt: null,
    startFailedAt: null,
    startFailedWhy: null,
    startFailures: 0,
    filer: null,
    owner: null,
    accountId: null,
    ...over,
  };
}

function card(n: number, over: Partial<ActivityTodoCard>): ActivityTodoCard {
  return {
    kind: "todo",
    todo: todo(n),
    product: { id: "p1", name: "Fixture product" },
    column: "building",
    state: "parked",
    session: null,
    enteredAt: "2026-10-20T08:00:00.000Z",
    quietSince: null,
    unpushed: null,
    classifying: false,
    attachments: [],
    filedBy: null,
    epic: null,
    needs: NO_NEEDS,
    placing: NO_PLACING,
    queued: null,
    chain: null,
    verify: null,
    retryComing: false,
    ...over,
  };
}

describe("Activity", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    board = {
      running: 0,
      cards: [
        card(1, { column: "needs_you", state: "needs_you" }),
        card(2, { column: "blocked", state: "parked", queued: { lead: "Answers saved", reason: "waiting for a slot" } }),
        card(3, { column: "building", state: "parked" }),
        card(4, { column: "done", state: "done", unpushed: { count: 0, repos: [] } }),
      ],
      products: [{ id: "p1", name: "Fixture product", clientId: "c1", count: 4 }],
    };
    selected = "FIX-3";
    render(<ActivityView scope={ALL_SCOPE} />);
    // The board, the selected todo's pane and its session region all drew.
    expect(screen.getAllByText("Fixture todo 3").length).toBeGreaterThan(1);
    expect(screen.getByText("FIX-3's session")).toBeTruthy();
    await expectAccessible(document.body, "ActivityView");
  });
});

describe("Activity's cards as the poll sends them (AFK-8801)", () => {
  const whole = (): ActivityBoard => ({
    running: 0,
    cards: [
      card(1, { column: "needs_you", state: "needs_you", todo: todo(1, { kindReason: "it adds a page", restWhy: "waits on an answer" }) }),
      card(2, { column: "blocked", state: "parked", queued: { lead: "Answers saved", reason: "waiting for a slot" } }),
      card(3, { column: "done", state: "done", unpushed: { count: 0, repos: [] } }),
    ],
    products: [{ id: "p1", name: "Fixture product", clientId: "c1", count: 3 }],
  });
  // What a card's todo holds once drawn: every field Activity sends, its nulls among them.
  const drawnTodo = (t: ActivityTodoCard["todo"]) => {
    const out: Record<string, unknown> = { ...t };
    for (const k of UNSENT_ON_ACTIVITY) delete out[k];
    return out;
  };
  // React's ids count up across renders, so they are read as one.
  const ids = (html: string) => html.replace(/_r_[0-9a-z]+_/g, "_r_");
  const lean = (b: ActivityBoard) => ({ ...b, cards: b.cards.map(cardOnWire) }) as unknown as ActivityBoard;

  it("draws a card as the poll sends it, without its idle fields and its todo's nulls, as it draws the whole card, its pane too, at desk and phone size", () => {
    selected = "FIX-1";
    try {
      for (const compact of [false, true]) {
        compactView = compact;
        board = whole();
        const drawn = render(<ActivityView scope={ALL_SCOPE} />).container.innerHTML;
        cleanup();
        board = lean(whole());
        expect(ids(render(<ActivityView scope={ALL_SCOPE} />).container.innerHTML)).toBe(ids(drawn));
        cleanup();
      }
    } finally {
      compactView = false;
    }
  });

  it("puts what the poll left off back, and gives a card the poll kept the same drawn card, so its memo holds (AFK-725)", () => {
    const wire = lean(whole()) as unknown as Parameters<typeof boardFromWire>[0];
    const first = boardFromWire(wire);
    expect(first.cards).toEqual(whole().cards.map((c) => ({ ...c, todo: drawnTodo(c.todo) })));
    // The next poll as shareEqual leaves it: the first card kept, the second changed.
    const next = boardFromWire({ ...wire, cards: [wire.cards[0], { ...wire.cards[1] }, wire.cards[2]] });
    expect(next.cards[0]).toBe(first.cards[0]);
    expect(next.cards[1]).not.toBe(first.cards[1]);
    expect(next.cards[2]).toBe(first.cards[2]);
  });
});

/** A todo at the head of the order: refs 10 and up are p1's, 20 and up p2's. */
function up(n: number, over: Partial<UpNextCard> = {}): UpNextCard {
  const productId = n >= 20 ? "p2" : "p1";
  return {
    todo: { id: `id-FIX-${n}`, ref: `FIX-${n}`, title: `Fixture next ${n}`, kind: "feature", productId, incident: null },
    product: { id: productId, name: productId === "p1" ? "Fixture product" : "Other product" },
    item: { key: "upkeep", kind: "upkeep", ref: null, title: "Upkeep", epic: null },
    startsAt: null,
    ...over,
  };
}

/** p1 runs in a cell of 2 slots, p2 in one of 1: All shows 2 + 1 + 2. */
const UP_NEXT: UpNext = {
  // The sweep's list across products: p1, p2, p1, p1, p2, p1, p1.
  cards: [up(10), up(20), up(11), up(12), up(21), up(13), up(14)],
  cells: {
    p1: { name: "Fixture cell", slots: 2, inUse: 2, hold: null },
    p2: { name: "Other cell", slots: 1, inUse: 0, hold: { untilAt: null, clause: "the last 7 days spent $70, a week at $10 a day" } },
  },
};

const P1 = { scope: { kind: "product", id: "p1", slug: "fixture", name: "Fixture product", clientId: "c1" }, productIds: ["p1"] } as unknown as PageScope;

function upNextColumn(): string[] {
  return [...document.querySelectorAll("[data-up-next]")].map((el) => el.getAttribute("data-up-next")!);
}

describe("Up next (AFK-3593)", () => {
  beforeEach(() => {
    board = { running: 0, cards: [card(3, { column: "building", state: "parked" })], products: [], upNext: UP_NEXT };
    selected = null;
    plan = null;
  });

  it("leads the board at All with the sweep's list, cut to every cell's slots plus two, each card naming its product", () => {
    render(<ActivityView scope={ALL_SCOPE} />);
    expect(upNextColumn()).toEqual(["FIX-10", "FIX-20", "FIX-11", "FIX-12", "FIX-21"]);
    const head = screen.getByTitle(/What starts next/);
    expect(head.textContent).toContain("Up next");
    expect(head.textContent).toContain("5");
    const first = document.querySelector('[data-up-next="FIX-10"]')!;
    expect(first.textContent).toContain("next");
    expect(first.textContent).toContain("Fixture product");
    expect(document.querySelector('[data-up-next="FIX-11"]')!.textContent).toContain("3rd");
    // The head's product is held by nothing: no hold line.
    expect(screen.queryByText(/New starts wait/)).toBeNull();
  });

  it("at a product, holds its own head alone, cut to its cell's slots plus two, naming no product", () => {
    render(<ActivityView scope={P1} />);
    expect(upNextColumn()).toEqual(["FIX-10", "FIX-11", "FIX-12", "FIX-13"]);
    expect(document.querySelector('[data-up-next="FIX-10"]')!.textContent).not.toContain("Fixture product");
  });

  it("says once what holds its head", () => {
    board = { ...board!, upNext: { ...UP_NEXT, cards: [up(20), up(10)] } };
    render(<ActivityView scope={ALL_SCOPE} />);
    expect(screen.getAllByText(/^Nothing new starts: the last 7 days spent \$70/)).toHaveLength(1);
  });

  it("says it is working out what starts next while the schedule is still being read after a restart, never that nothing can start (AFK-5094)", () => {
    board = { running: 0, cards: [], products: [], upNext: { cards: [], cells: {}, reading: true } };
    render(<ActivityView scope={ALL_SCOPE} />);
    expect(screen.getAllByText("Working out what starts next…").length).toBeGreaterThan(0);
    expect(screen.queryByText("Nothing in your Plan can start.")).toBeNull();
    expect(screen.queryByText(/Nothing on the board/)).toBeNull();
  });

  it("says Up next couldn't be read and when afk reads it again, beside the board's cards, never that it is still working it out (AFK-8807)", async () => {
    const retryAt = new Date(2026, 10, 21, 14, 5).toISOString();
    board = { ...board!, upNext: { cards: [], cells: {}, unread: true, retryAt } };
    render(<ActivityView scope={ALL_SCOPE} />);
    const line = screen.getAllByText("Up next couldn't be read. afk reads it again at 14:05, and it shows here once it's in.")[0];
    expect(line.getAttribute("role")).toBe("status");
    expect(screen.queryByText("Working out what starts next…")).toBeNull();
    expect(screen.getAllByRole("link", { name: /^FIX-3 / }).length).toBeGreaterThan(0);
    await expectAccessible(document.body, "Activity with Up next unread");
  });

  it("counts nothing in Up next's head while its schedule is still being read, or couldn't be (AFK-8807)", () => {
    for (const upNext of [
      { cards: [], cells: {}, reading: true },
      { cards: [], cells: {}, unread: true, retryAt: new Date(Date.now() + 60_000).toISOString() },
    ] satisfies UpNext[]) {
      board = { running: 0, cards: [], products: [], upNext };
      render(<ActivityView scope={ALL_SCOPE} />);
      const head = screen.getByTitle(/What starts next/);
      expect(head.textContent).toBe("Up next");
      expect(screen.queryByText(/Nothing on the board/)).toBeNull();
      cleanup();
    }
    board = { running: 0, cards: [card(3, { column: "building", state: "parked" })], products: [], upNext: { cards: [], cells: {} } };
    render(<ActivityView scope={ALL_SCOPE} />);
    expect(screen.getByTitle(/What starts next/).textContent).toBe("Up next0");
  });

  it("says the kept schedule's age once it is past its backstop, and nothing while it is fresh (AFK-5094)", async () => {
    const fresh = { readAt: new Date().toISOString(), oldAt: new Date(Date.now() + 60_000).toISOString() };
    board = { ...board!, upNext: { ...UP_NEXT, age: fresh } };
    render(<ActivityView scope={ALL_SCOPE} />);
    expect(screen.queryByText(/Not read for/)).toBeNull();
    cleanup();
    const old = { readAt: new Date(Date.now() - 20 * 60_000).toISOString(), oldAt: new Date(Date.now() - 5 * 60_000).toISOString() };
    board = { ...board!, upNext: { ...UP_NEXT, age: old } };
    render(<ActivityView scope={ALL_SCOPE} />);
    expect(screen.getAllByText("Not read for 20m: Up next shows the last reading, since a fresh one hasn't come back.").length).toBeGreaterThan(0);
    await expectAccessible(document.body, "Activity with an old Up next");
  });

  it("titles Blocked's header with its hint, naming a Do's copy in the sandbox and its turn for room in its cell (AFK-11235)", () => {
    board = { running: 0, cards: [], products: [], upNext: UP_NEXT };
    render(<ActivityView scope={ALL_SCOPE} />);
    const titles = screen.getAllByText("Blocked").map((label) => label.closest("[title]")?.getAttribute("title"));
    expect(titles.length).toBeGreaterThan(0);
    for (const title of titles) {
      expect(title).toBe("Waiting on something else: another todo, a peer, a role, a copy in the sandbox, room in the cell for a copy, or the outside world");
    }
  });

  it("draws the columns for Up next alone, on a board with no card", () => {
    board = { running: 0, cards: [], products: [], upNext: UP_NEXT };
    render(<ActivityView scope={ALL_SCOPE} />);
    expect(upNextColumn()).toHaveLength(5);
    expect(screen.queryByText(/Nothing on the board/)).toBeNull();
  });

  it("selected, opens its three facts and its item's todos beside a detail that offers Start now, and reads as accessible to axe (Q8)", async () => {
    selected = "FIX-11";
    plan = {
      product: { id: "p1", name: "Fixture product", slug: "fixture" },
      now: "2026-10-30T09:00:00.000Z",
      incidents: [],
      rows: [],
      hold: null,
      upkeep: {
        share: 20,
        status: { done: 0, running: 0, ready: 2, waiting: 1, proof: 0, proofRunning: 0 },
        todos: [
          { ref: "FIX-10", title: "Fixture next 10", kind: "feature", size: null, state: { kind: "queued", startsAt: "2026-10-30T10:00:00.000Z" }, bar: null },
          { ref: "FIX-11", title: "Fixture next 11", kind: "defect", size: null, state: { kind: "queued", startsAt: "2026-10-30T11:00:00.000Z" }, bar: null },
          { ref: "FIX-12", title: "Fixture next 12", kind: "feature", size: "XL", state: { kind: "queued", startsAt: "2026-10-30T12:00:00.000Z" }, bar: null },
        ],
      },
    } as unknown as PlanPayload;
    render(<ActivityView scope={P1} />);
    const region = screen.getAllByRole("region", { name: "Up next" })[0];
    expect(region.textContent).toContain("In your Plan");
    expect(region.textContent).toContain("20% of the starts");
    // Both of the cell's slots are in use, and its schedule gives it no time: it starts when one frees.
    expect(region.textContent).toContain("when a slot frees · 2 of 2 in use");
    expect(region.textContent).toContain("Held by");
    expect(region.textContent).toContain("nothing");
    expect(region.textContent).toContain("2 ready");
    expect(region.textContent).toContain("Queued, starts");
    // Its own row says its place in the queue.
    expect(within(region).getByText("2nd")).toBeTruthy();
    // The UX standard's size rule: no size beside a queue place, on the todos the region lists.
    expect(region.textContent).toContain("Fixture next 12");
    expect(within(region).queryByText("Size")).toBeNull();
    expect(within(region).queryByText("XL")).toBeNull();
    expect(screen.getByRole("button", { name: /Start now/ })).toBeTruthy();
    expect(within(region).queryByText("Loading…")).toBeNull();
    await expectAccessible(document.body, "ActivityView Up next");
  });

  it("says where the todo sits in your Plan is still being read while Plan's first reading after a boot is under way (AFK-8781)", async () => {
    selected = "FIX-11";
    planWaiting = { reading: true };
    try {
      render(<ActivityView scope={P1} />);
      const line = screen.getAllByText("Where this todo sits in your Plan is still being read. It shows here once it's in.")[0];
      expect(line.getAttribute("role")).toBe("status");
      expect(screen.queryByText("Loading…")).toBeNull();
      await expectAccessible(document.body, "ActivityView Up next reading");
    } finally {
      planWaiting = null;
    }
  });

  it("says a start held for room in a cell placed by Kubernetes, with no time the queue makes wrong (AFK-6585)", async () => {
    selected = "FIX-11";
    const queued = (n: number, h: number) => ({ ref: `FIX-${n}`, title: `Fixture next ${n}`, kind: "feature", size: null, state: { kind: "queued", startsAt: `2026-10-30T${h}:00:00.000Z` }, bar: null });
    plan = {
      product: { id: "p1", name: "Fixture product", slug: "fixture" },
      now: "2026-10-30T09:00:00.000Z",
      incidents: [],
      rows: [],
      hold: null,
      upkeep: { share: 20, status: { done: 0, running: 0, ready: 3, waiting: 0, proof: 0, proofRunning: 0 }, todos: [queued(10, 21), queued(11, 22), queued(12, 23)] },
    } as unknown as PlanPayload;
    const products = [{ productId: "p1", next: { ref: "FIX-10", at: 0 }, roomHold: { cellId: "c1", cell: "Rehearsal cell", ahead: 2 } }];
    status = { queue: { cells: [], products } };
    render(<ActivityView scope={P1} />);
    const region = screen.getAllByRole("region", { name: "Up next" })[0];
    expect(region.textContent).toContain("when room frees in Rehearsal cell");
    expect(region.textContent).toContain("waiting for room in Rehearsal cell, behind FIX-10");
    const state = (ref: string) => region.querySelector(`[data-todo="${ref}"] [data-state]`)!.textContent;
    expect(state("FIX-10")).toBe("Queued, waiting for room in Rehearsal cell, 2 ahead");
    expect(state("FIX-12")).toBe("Queued, after room frees in Rehearsal cell");
    expect(region.textContent).not.toContain("Queued, starts");
    await expectAccessible(document.body, "ActivityView Up next held for room");
  });

  it("marks a click op among the todos left with its own mark, titled Click op, and a plain ask with the ask's (AFK-10492)", async () => {
    selected = "FIX-11";
    const queued = (n: number, h: number) => ({ ref: `FIX-${n}`, title: `Fixture next ${n}`, kind: "feature", size: null, state: { kind: "queued", startsAt: `2026-10-30T${h}:00:00.000Z` }, bar: null });
    const you = (n: number, clickOp: boolean) => ({ ref: `FIX-${n}`, title: `Fixture ask ${n}`, kind: null, size: null, hold: "ask", ...(clickOp ? { clickOp: true } : {}), state: { kind: "you", since: "2026-10-30T08:00:00.000Z" }, bar: null });
    plan = {
      product: { id: "p1", name: "Fixture product", slug: "fixture" },
      now: "2026-10-30T09:00:00.000Z",
      incidents: [],
      rows: [],
      hold: null,
      upkeep: { share: 20, status: { done: 0, running: 0, ready: 2, waiting: 2, proof: 0, proofRunning: 0 }, todos: [queued(10, 21), queued(11, 22), you(30, true), you(31, false)] },
    } as unknown as PlanPayload;
    render(<ActivityView scope={P1} />);
    const region = screen.getAllByRole("region", { name: "Up next" })[0];
    const row = async (ref: string) => (await waitFor(() => region.querySelector(`[data-todo="${ref}"]`)!)) as HTMLElement;
    const op = within(await row("FIX-30")).getByRole("img", { name: "Click op" });
    expect(op.getAttribute("title")).toBe("Click op");
    expect(op.querySelector("svg")!.getAttribute("class")).toContain("lucide-mouse-pointer-click");
    const ask = within(await row("FIX-31")).getByRole("img", { name: "Ask" });
    expect(ask.querySelector("svg")!.getAttribute("class")).toContain("lucide-list-checks");
  });

  // AFK-4708: until the chrome's status answers, nothing says what holds a start or when it starts.
  it("reads Loading… where the status's holds and starts go until it answers, and claims none of them", async () => {
    selected = "FIX-11";
    status = null;
    const queued = (n: number, h: number) => ({ ref: `FIX-${n}`, title: `Fixture next ${n}`, kind: "feature", size: null, state: { kind: "queued", startsAt: `2026-10-30T${h}:00:00.000Z` }, bar: null });
    plan = {
      product: { id: "p1", name: "Fixture product", slug: "fixture" },
      now: "2026-10-30T09:00:00.000Z",
      incidents: [],
      rows: [],
      hold: null,
      upkeep: { share: 20, status: { done: 0, running: 0, ready: 3, waiting: 0, proof: 0, proofRunning: 0 }, todos: [queued(10, 21), queued(11, 22), queued(12, 23)] },
    } as unknown as PlanPayload;
    render(<ActivityView scope={P1} />);
    const region = screen.getAllByRole("region", { name: "Up next" })[0];
    await waitFor(() => expect(within(region).getAllByText("Loading…").length).toBe(4));
    // Starts and Held by, and each other queued todo's words: its own row says its place.
    const facts = region.querySelector("dl")!;
    expect(within(facts).getAllByText("Loading…")).toHaveLength(2);
    expect(region.querySelector('[data-todo="FIX-10"] [data-state]')!.textContent).toBe("Loading…");
    expect(region.textContent).not.toMatch(/Queued, starts|when a slot frees|at the sweep|about |nothing/);
    // The hold line above Up next's cards, at the desk and on a phone, and the header's holds.
    expect(document.body.querySelector("[data-holds-loading]")!.textContent).toContain("Loading…");
    expect(document.body.querySelector("[data-account-hold]")).toBeNull();
  });

  // AFK-8508: where the status's first read failed, those places say so rather than Loading… for good.
  it("says the status couldn't be read where its holds and starts go, where its first read failed", async () => {
    selected = "FIX-11";
    status = null;
    const queued = (n: number, h: number) => ({ ref: `FIX-${n}`, title: `Fixture next ${n}`, kind: "feature", size: null, state: { kind: "queued", startsAt: `2026-10-30T${h}:00:00.000Z` }, bar: null });
    plan = {
      product: { id: "p1", name: "Fixture product", slug: "fixture" },
      now: "2026-10-30T09:00:00.000Z",
      incidents: [],
      rows: [],
      hold: null,
      upkeep: { share: 20, status: { done: 0, running: 0, ready: 3, waiting: 0, proof: 0, proofRunning: 0 }, todos: [queued(10, 21), queued(11, 22), queued(12, 23)] },
    } as unknown as PlanPayload;
    render(
      <StatusFailureContext.Provider value="afk answered 504: upstream request timeout. It may still go through.">
        <ActivityView scope={P1} />
      </StatusFailureContext.Provider>,
    );
    const region = screen.getAllByRole("region", { name: "Up next" })[0];
    const facts = region.querySelector("dl")!;
    await waitFor(() => expect(within(facts).getAllByRole("status").map((l) => l.textContent)).toEqual(["afk's status couldn't be read. afk answered 504: upstream request timeout. It may still go through.", "afk's status couldn't be read. afk answered 504: upstream request timeout. It may still go through."]));
    expect(within(facts).getAllByRole("status")[0].className).toContain("text-muted-foreground");
    expect(document.body.querySelector("[data-holds-loading]")!.textContent).toContain("afk's status couldn't be read. afk answered 504: upstream request timeout. It may still go through.");
    expect(region.textContent).not.toContain("Loading…");
  });

  it("reads Loading… under its item until the item's todos come (AFK-4525)", async () => {
    selected = "FIX-11";
    rowsRead = false;
    plan = { product: { id: "p1", name: "Fixture product", slug: "fixture" }, now: "2026-10-30T09:00:00.000Z", incidents: [], rows: [], hold: null, upkeep: { share: 20, status: { done: 0, running: 0, ready: 2, waiting: 1, proof: 0, proofRunning: 0 }, todos: [] } } as unknown as PlanPayload;
    try {
      render(<ActivityView scope={P1} />);
      const list = screen.getAllByRole("list", { name: "The todos left" })[0];
      // `Loading`'s wait before it says so (AFK-4652).
      await waitFor(() => expect(list.textContent).toBe("Loading…"));
    } finally {
      rowsRead = true;
    }
  });
});

/* AFK-4027: an incident selected in Up next reads as the band does. */
describe("Up next's panel for an incident (AFK-4027)", () => {
  it("says it goes ahead of every item, is held by why it waits, and lists the open incidents oldest mark first", async () => {
    selected = "FIX-11";
    const bar = { spans: [], startH: null, endH: null, underWay: false, running: false };
    plan = {
      product: { id: "p1", name: "Fixture product", slug: "fixture" },
      now: "2026-10-30T09:00:00.000Z",
      incidents: [
        { ref: "FIX-10", title: "Fixture next 10", line: "The board is down", markedAt: "2026-10-30T07:00:00.000Z", epic: null, stands: { kind: "working", since: "2026-10-30T08:00:00.000Z" }, bar },
        { ref: "FIX-11", title: "Fixture next 11", line: "Every landing fails", markedAt: "2026-10-30T08:00:00.000Z", epic: null, stands: { kind: "waiting", words: "All 2 of Fixture cell's Do slots are in use" }, bar },
      ],
      rows: [],
      hold: null,
      upkeep: { share: 20, status: { done: 0, running: 0, ready: 0, waiting: 0, proof: 0, proofRunning: 0 }, todos: [] },
    } as unknown as PlanPayload;
    render(<ActivityView scope={P1} />);
    const region = screen.getAllByRole("region", { name: "Up next" })[0];
    expect(region.textContent).toContain("incident");
    expect(region.textContent).toContain("ahead of every item");
    expect(region.textContent).toContain("all 2 of Fixture cell's Do slots are in use");
    expect(region.textContent).not.toContain("20% of the starts");
    const list = within(region).getByRole("list", { name: "Open incidents" });
    expect([...list.querySelectorAll("[data-incident]")].map((li) => li.getAttribute("data-incident"))).toEqual(["FIX-10", "FIX-11"]);
    expect(list.textContent).toContain("Working · 1 h");
    expect(region.textContent).toContain("Incidents · 2");
    await expectAccessible(document.body, "ActivityView Up next for an incident");
  });
});

describe("Up next's facts (AFK-3593)", () => {
  const now = "2026-10-30T09:00:00.000Z";
  const cell = { name: "Fixture cell", slots: 2, inUse: 1, hold: null };

  it("says when a card starts: at its time, at the sweep's next turn with a slot free, or when one frees", async () => {
    const { startsWords } = await import("./UpNextCard");
    expect(startsWords(up(10, { startsAt: "2026-10-30T13:40:00.000Z" }), cell, now)).toMatch(/^about /);
    expect(startsWords(up(10, { startsAt: now }), cell, now)).toBe("at the sweep's next turn · 1 of 2 in use");
    expect(startsWords(up(10, { startsAt: now }), { ...cell, inUse: 2 }, now)).toBe("when a slot frees · 2 of 2 in use");
    // Held for room in a cell placed by Kubernetes, whose queue the schedule doesn't count (AFK-6585).
    const room = { next: "FIX-10", cell: "Rehearsal cell", ahead: 2 };
    expect(startsWords(up(10, { startsAt: "2026-10-30T21:52:00.000Z" }), cell, now, room)).toBe("when room frees in Rehearsal cell");
  });

  it("says what holds it: its cell's schedule, then its cell paused", async () => {
    const { heldWords } = await import("./UpNextCard");
    const status = (over: object) => ({ queue: { cells: [], ...over } }) as never;
    expect(heldWords(cell, status({}), now)).toBeNull();
    expect(heldWords({ ...cell, hold: { untilAt: null, clause: "the pace" } }, status({}), now)).toBe("Nothing new starts: the pace.");
    const paused = { name: "Fixture cell", pause: { strength: "todos", at: now, by: null } };
    expect(heldWords(cell, status({ cells: [paused] }), now)).toBe("Fixture cell is paused, so no new Do starts there");
  });

  it("says room in a cell placed by Kubernetes after its schedule: the next start with how many wait ahead, a later one behind it (AFK-6585)", async () => {
    const { heldWords } = await import("./UpNextCard");
    const products = [{ productId: "p1", next: { ref: "FIX-10", at: 0 }, roomHold: { cellId: "c1", cell: "Rehearsal cell", ahead: 2 } }];
    const status = { queue: { cells: [], products } } as never;
    expect(heldWords(cell, status, now, up(10))).toBe("waiting for room in Rehearsal cell, 2 ahead");
    expect(heldWords(cell, status, now, up(11))).toBe("waiting for room in Rehearsal cell, behind FIX-10");
    expect(heldWords(cell, status, now, up(20))).toBeNull();
    expect(heldWords({ ...cell, hold: { untilAt: null, clause: "the pace" } }, status, now, up(10))).toBe("Nothing new starts: the pace.");
  });

  it("says room kept on its pool's accounts for the next start alone, and leaves a later card its schedule's words (AFK-12491)", async () => {
    const { heldWords, startsWords } = await import("./UpNextCard");
    const R = "the room left on Acme's accounts is kept for the sessions running there";
    const products = [{ productId: "p1", next: { ref: "FIX-10", at: 0 }, roomKept: { level: "Acme", line: R }, roomHold: null }];
    const status = { queue: { cells: [], products } } as never;
    expect(heldWords(cell, status, now, up(10))).toBe(R);
    expect(heldWords(cell, status, now, up(11))).toBeNull();
    const room = { next: "FIX-10", accounts: "Acme", line: R };
    expect(startsWords(up(10, { startsAt: "2026-10-30T21:52:00.000Z" }), cell, now, room)).toBe("when room frees on Acme's accounts");
    expect(startsWords(up(11, { startsAt: "2026-10-30T13:40:00.000Z" }), cell, now, room)).toMatch(/^about /);
    // All clients' possessive.
    expect(startsWords(up(10), cell, now, { ...room, accounts: "All clients" })).toBe("when room frees on All clients' accounts");
  });
});

// AFK-2712. Below `lg` the header's meta hides whole wherever the row can't
// hold it, so it carries only the count there; the account hold gets a line of
// its own beneath the header.
describe("The holds below `lg` (AFK-2712)", () => {
  beforeEach(() => {
    board = { running: 2, cards: [card(3, { column: "building", state: "parked" })], products: [] };
    selected = null;
  });

  function header() {
    return document.querySelector("header")!;
  }
  function line() {
    return document.querySelector("[data-account-hold]");
  }

  it("with an account hold on, puts it whole on a line of its own beneath the header, drawn below `lg` only", () => {
    status = { queue: { cells: [], heldForAccount: ["FIX-7"] } };
    render(<ActivityView scope={ALL_SCOPE} />);
    const held = line()!;
    expect(held.textContent).toBe("FIX-7 needs an account its owner may use");
    expect(held.className).toContain("lg:hidden");
    expect(held.className).toContain("text-warning");
    // Beneath the header, outside the board.
    expect(header().compareDocumentPosition(held) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(header().contains(held)).toBe(false);
  });

  it("leaves meta with only the count below `lg`: the hold goes with its ' · '", () => {
    status = { queue: { cells: [], heldForAccount: ["FIX-7", "FIX-8"] } };
    render(<ActivityView scope={ALL_SCOPE} />);
    const parts = [...header().querySelectorAll(":scope > span > span")];
    expect(parts.map((p) => p.textContent)).toEqual([
      "2 running",
      " · 2 need an account their owner may use",
    ]);
    // Below `lg` only the count is drawn, so the row is a title and a count,
    // and the title keeps its room.
    expect(parts.map((p) => p.classList.contains("max-lg:hidden"))).toEqual([false, true]);
    expect(line()!.textContent).toBe("2 need an account their owner may use");
  });

  it("draws nothing beneath the header with no account hold on", () => {
    status = { queue: { cells: [], heldForAccount: [] } };
    render(<ActivityView scope={ALL_SCOPE} />);
    expect(line()).toBeNull();
    expect(header().textContent).toBe("Activity2 running");
  });

  it("at `lg` keeps the header's meta as it was: the count, then the hold in amber", () => {
    status = { queue: { cells: [], heldForAccount: ["FIX-7"] } };
    render(<ActivityView scope={ALL_SCOPE} />);
    expect(header().textContent).toMatch(
      /^Activity2 running · FIX-7 needs an account its owner may use$/,
    );
    expect(header().querySelectorAll(".text-warning")).toHaveLength(1);
  });
});

/* AFK-4045. The account hold names only the refs at the page's scope, as the
   board's rows are: at a product, a hold on another product draws nothing. */
describe("the account hold at a scope (AFK-4045)", () => {
  beforeEach(() => {
    board = { running: 2, cards: [card(3, { column: "building", state: "parked" })], products: [] };
    selected = null;
  });

  function line() {
    return document.querySelector("[data-account-hold]");
  }
  function header() {
    return document.querySelector("header")!;
  }

  it("at a product, draws nothing for a hold on another product, and names one on its own", () => {
    status = { queue: { cells: [], heldForAccount: ["FIX-7"], heldForAccountProducts: ["p2"] } };
    render(<ActivityView scope={P1} />);
    expect(line()).toBeNull();
    expect(header().textContent).not.toContain("FIX-7");
    cleanup();
    status = { queue: { cells: [], heldForAccount: ["FIX-7", "FIX-8"], heldForAccountProducts: ["p2", "p1"] } };
    render(<ActivityView scope={P1} />);
    expect(line()!.textContent).toBe("FIX-8 needs an account its owner may use");
    expect(header().textContent).toContain("FIX-8 needs an account its owner may use");
    expect(header().textContent).not.toContain("FIX-7");
  });

  it("at All, names every hold, whatever its product", () => {
    status = { queue: { cells: [], heldForAccount: ["FIX-7", "FIX-8"], heldForAccountProducts: ["p2", "p1"] } };
    render(<ActivityView scope={ALL_SCOPE} />);
    expect(line()!.textContent).toBe("2 need an account their owner may use");
    expect(line()!.getAttribute("title")).toBe("FIX-7, FIX-8");
  });

  it("given a status without products, as from a server of the release before, names the holds at All and none at a product", () => {
    status = { queue: { cells: [], heldForAccount: ["FIX-7"] } };
    render(<ActivityView scope={ALL_SCOPE} />);
    expect(line()!.textContent).toBe("FIX-7 needs an account its owner may use");
    cleanup();
    render(<ActivityView scope={P1} />);
    expect(line()).toBeNull();
    expect(header().textContent).not.toContain("FIX-7");
  });
});

/* AFK-4932. A column holding queued cards counts them in its header, at desk
   and on a phone: the others, then how many are queued. */
describe("a column's count with queued cards (AFK-4932)", () => {
  it("reads N · M queued where any are queued, and the one figure where none is", () => {
    const queued = { lead: "the Verify passed", reason: "every Do slot is taken" };
    board = {
      running: 1,
      cards: [
        card(1, { column: "building", state: "working", session: { id: "s1", status: "running" } as ActivityTodoCard["session"] }),
        card(2, { column: "building", state: "parked", queued }),
        card(3, { column: "building", state: "parked", queued }),
        card(4, { column: "landing", state: "parked", queued }),
        card(5, { column: "blocked", state: "parked" }),
      ],
      products: [{ id: "p1", name: "Fixture product", clientId: "c1", count: 5 }],
    };
    selected = null;
    // At desk, the columns' strip; on a phone, each stacked column's header.
    for (const compact of [false, true]) {
      compactView = compact;
      render(<ActivityView scope={ALL_SCOPE} />);
      expect(screen.getByText("1 · 2 queued")).toBeTruthy();
      expect(screen.getByText("0 · 1 queued")).toBeTruthy();
      expect(screen.getAllByText("queued")).toHaveLength(3);
      cleanup();
    }
    compactView = false;
  });
});

/* AFK-3103. A link to a card the page can't draw ends on the board's URL,
   by a replace, with a line naming the todo above the board. */
describe("a link to a card that isn't here (AFK-3103)", () => {
  beforeEach(() => {
    board = { running: 0, cards: [card(3, { column: "building", state: "parked" })], products: [], upNext: UP_NEXT };
  });
  const view = (scope: PageScope = ALL_SCOPE) => (
    <RefPrefixProvider seed={["FIX"]}>
      <ActivityView scope={scope} />
    </RefPrefixProvider>
  );

  it("drops ?todo= and the ?session= beside it by a replace, and names the todo, linked to its page, until a card is opened", async () => {
    selected = "FIX-99";
    sessionParam = "s9";
    render(view());
    await waitFor(() => expect(urlWrites).toContainEqual(["todo", null, undefined]));
    expect(urlWrites).toContainEqual(["session", null, undefined]);
    expect(urlWrites.every(([, , mode]) => mode !== "push")).toBe(true);
    const line = document.querySelector("[data-no-card]")!;
    expect(line.textContent).toBe("FIX-99 has no card here.");
    expect(within(line as HTMLElement).getByRole("link").getAttribute("href")).toBe("/todos/FIX-99");
    expect(screen.getByText("Pick a card to see what it is.")).toBeTruthy();
    // Opening a card lets the line go.
    fireEvent.click(screen.getByRole("link", { name: "FIX-10 Fixture next 10" }));
    await waitFor(() => expect(document.querySelector("[data-no-card]")).toBeNull());
  });

  it("drops one the board holds at another product only, saying so the same way", async () => {
    selected = "FIX-20";
    render(view(P1));
    await waitFor(() => expect(urlWrites).toContainEqual(["todo", null, undefined]));
    expect(document.querySelector("[data-no-card]")!.textContent).toBe("FIX-20 has no card here.");
  });

  it("keeps a link while Up next is still being read or couldn't be, saying it has no card here only once Up next answers (AFK-8807)", async () => {
    for (const upNext of [
      { cards: [], cells: {}, reading: true },
      { cards: [], cells: {}, unread: true, retryAt: new Date(Date.now() + 60_000).toISOString() },
    ] satisfies UpNext[]) {
      board = { ...board!, upNext };
      selected = "FIX-11";
      urlWrites = [];
      render(view());
      await act(async () => {});
      expect(urlWrites).toEqual([]);
      expect(document.querySelector("[data-no-card]")).toBeNull();
      cleanup();
    }
  });

  it("keeps a link to a card on the board or in Up next, and draws no line", async () => {
    for (const ref of ["FIX-3", "FIX-11"]) {
      selected = ref;
      render(view());
      await act(async () => {});
      expect(urlWrites).toEqual([]);
      expect(document.querySelector("[data-no-card]")).toBeNull();
      cleanup();
    }
  });
});

/* AFK-11914. A column past the cap: its header counts the whole column, its
   foot says how many more, and a press asks for the next of them. */
describe("a column past the cap (AFK-11914)", () => {
  const sent = [card(1, { column: "blocked" }), card(2, { column: "blocked" })];
  const capped: ActivityBoard = {
    running: 0,
    cards: sent,
    products: [{ id: "p1", name: "Fixture product", clientId: "c1", count: 1_205 }],
    columns: { needs_you: { count: 0, queued: 0 }, blocked: { count: 1_205, queued: 0 }, building: { count: 0, queued: 0 }, verifying: { count: 0, queued: 0 }, landing: { count: 0, queued: 0 }, proving: { count: 0, queued: 0 }, done: { count: 0, queued: 0 } },
  };
  const wider: ActivityBoard = { ...capped, cards: [...sent, card(3, { column: "blocked" }), card(4, { column: "blocked" })] };
  const widenedUrl = (u: string) => u.includes("limits=blocked%3A42");

  beforeEach(() => {
    board = capped;
    selected = null;
  });

  it("counts the whole column in its header and says the rest at its foot, named for its column, at desk and phone size", () => {
    for (const compact of [false, true]) {
      compactView = compact;
      render(<ActivityView scope={ALL_SCOPE} />);
      expect(screen.getByText("1,205")).toBeTruthy();
      expect(screen.getByRole("button", { name: "1,203 more in Blocked" })).toBeTruthy();
      cleanup();
    }
    compactView = false;
  });

  it("asks for the next cards of that column on every poll after, says Loading… until they come, then hands focus to the first of them", () => {
    // Until the widened answer comes, the page draws the last answer, as `useDetail` does.
    answerFor = () => capped;
    const { rerender } = render(<ActivityView scope={ALL_SCOPE} />);
    fireEvent.click(screen.getByRole("button", { name: "1,203 more in Blocked" }));
    expect(asked.at(-1)).toContain("limits=blocked%3A42");
    expect(screen.getByRole("button", { name: "Loading…" })).toBeTruthy();
    answerFor = (u) => (widenedUrl(u) ? wider : capped);
    rerender(<ActivityView scope={ALL_SCOPE} />);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("FIX-3 Fixture todo 3");
    expect(screen.getByRole("button", { name: "1,201 more in Blocked" })).toBeTruthy();
  });

  it("says the next cards couldn't be read beside the control, and asks the column's old limit again", () => {
    failFor = (u) => (widenedUrl(u) ? "afk couldn't be reached." : null);
    render(<ActivityView scope={ALL_SCOPE} />);
    fireEvent.click(screen.getByRole("button", { name: "1,203 more in Blocked" }));
    expect(screen.getByText("The next cards in Blocked couldn't be read. afk couldn't be reached.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "1,203 more in Blocked" })).toBeTruthy();
    expect(widenedUrl(asked.at(-1)!)).toBe(false);
  });

  it("asks afk again on a later press, saying Loading… rather than the last failure", () => {
    failFor = (u) => (widenedUrl(u) ? "afk couldn't be reached." : null);
    answerFor = () => capped;
    const { rerender } = render(<ActivityView scope={ALL_SCOPE} />);
    fireEvent.click(screen.getByRole("button", { name: "1,203 more in Blocked" }));
    expect(screen.getByText("The next cards in Blocked couldn't be read. afk couldn't be reached.")).toBeTruthy();
    failFor = null;
    fireEvent.click(screen.getByRole("button", { name: "1,203 more in Blocked" }));
    expect(screen.getByRole("button", { name: "Loading…" })).toBeTruthy();
    expect(screen.queryByText(/couldn't be read/)).toBeNull();
    answerFor = (u) => (widenedUrl(u) ? wider : capped);
    rerender(<ActivityView scope={ALL_SCOPE} />);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("FIX-3 Fixture todo 3");
    expect(screen.getByRole("button", { name: "1,201 more in Blocked" })).toBeTruthy();
  });

  it("asks with the scope's products and the card ?todo= names", () => {
    selected = "FIX-2";
    render(<ActivityView scope={{ ...ALL_SCOPE, productIds: ["p2", "p1"] }} />);
    expect(asked.at(-1)).toBe(`${ACTIVITY_URL}&products=p1%2Cp2&todo=FIX-2`);
  });
});

describe("Up next's N more on a phone (AFK-11914)", () => {
  it("is the shared control, named for Up next, and hands focus to the first card it drew", () => {
    board = { running: 0, cards: [], products: [], upNext: UP_NEXT };
    selected = null;
    plan = null;
    compactView = true;
    render(<ActivityView scope={ALL_SCOPE} />);
    const more = screen.getByRole("button", { name: /more in Up next$/ });
    fireEvent.click(more);
    expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^FIX-\d+ /);
    compactView = false;
  });
});
