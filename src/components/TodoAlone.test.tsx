// @vitest-environment jsdom
//
// AFK-2052, Q8. A todo on its own page — an open todo in its product, its
// pane whole with its actions, and "Show in Todos" in the header — reads as
// accessible to axe.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocMeta } from "@/lib/domain/documents";
import type { TodoPane } from "@/lib/domain/route-contracts";
import type { Todo, TodoEpic, TodoNeed } from "@/lib/domain/todos";
import type { DesignCard } from "@/lib/design-ref";
import { NO_NEEDS, NO_PLACING } from "@/lib/todo-reading";
import type { Scope } from "@/lib/scope";
import { expectAccessible } from "./test-a11y";

function todo(n: number, over: Partial<Todo> = {}): Todo {
  return {
    id: `id-FIX-${n}`,
    ref: `FIX-${n}`,
    productId: "p1",
    title: `Fixture todo ${n}`,
    body: `What fixture todo ${n} asks for.`,
    acceptance: null,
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
    onActivityAt: null,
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
    sentBackReason: null,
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

const epic: TodoEpic = {
  ref: "FIX-90",
  title: "A fixture epic",
  productId: "p1",
  label: "Fixture",
  colour: "blue",
  href: "/p/fixture-shop/todos?epic=FIX-90",
  members: 2,
  done: 1,
  acceptance: null,
};

const pane: TodoPane = {
  todo: todo(7, { epicId: "e1", acceptance: "The fixture page says so." }),
  session: null,
  attachments: [],
  filedBy: null,
  epic,
  needs: NO_NEEDS,
  placing: { ...NO_PLACING, row: { key: "r1", name: "Fixture stream", state: "placed", place: 2 }, queued: true },
  classifying: false,
  verify: null,
};

function need(n: number, over: Partial<TodoNeed> = {}): TodoNeed {
  return { ref: `FIX-${n}`, id: `id-FIX-${n}`, title: `Fixture todo ${n}`, state: "open", outcome: null, productId: "p1", productName: "Fixture shop", ...over };
}

// AFK-3451: a todo whose side column holds every section the page draws.
const full: TodoPane = {
  ...pane,
  todo: todo(8, { epicId: "e1", state: "closed", outcome: "done", closedAt: "2026-10-22T09:00:00.000Z", updatedAt: "2026-10-21T08:00:00.000Z" }),
  attachments: [{ id: "doc-1", title: "Fixture checkout's design notes", folder: "" } as DocMeta],
  needs: { needs: [need(3, { state: "closed", outcome: "done" })], neededBy: [need(9)] },
};

// An open todo in no epic, with nothing beside it: only Details draws.
const bare: TodoPane = { ...pane, todo: todo(6), epic: null, placing: NO_PLACING };

const design: DesignCard = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "Fixture checkout",
  version: 1,
  latest: 1,
  pinned: false,
  board: { file: "basket.html", title: "Basket", w: 390, h: 844 },
  boards: 2,
  still: null,
  href: "/designs/11111111-1111-4111-8111-111111111111",
  updatedAt: "2026-10-20T08:00:00.000Z",
};

// What each read of the page answers, by a part of its URL; null elsewhere.
let details: Record<string, unknown> = {};
// Why each read's first answer failed, by a part of its URL, as the hook says it; null elsewhere (AFK-8506).
let failures: Record<string, string> = {};
// Each write the page sends.
const mutated: { url: string; method: string; body?: unknown }[] = [];

vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  useDetail: (url: string | null) => ({
    data: Object.entries(details).find(([part]) => url?.includes(part))?.[1] ?? null,
    failure: Object.entries(failures).find(([part]) => url?.includes(part))?.[1] ?? null,
    missing: false,
    setData: () => {},
    refresh: async () => {},
  }),
  mutate: async (url: string, init: { method: string; body?: unknown }) => {
    mutated.push({ url, ...init });
    return { ok: true, status: 200, data: {} };
  },
}));
vi.mock("@/lib/todo-pane-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/todo-pane-client")>()),
  useTodoPane: (ref: string | null) => ({ pane: ({ "FIX-7": pane, "FIX-8": full, "FIX-6": bare } as Record<string, TodoPane>)[ref ?? ""] ?? null, missing: false, refresh: async () => {} }),
  prefetchTodo: () => {},
}));
// Where a section's page goes at desk (AFK-3454).
const replaced: string[] = [];
const router = { back: vi.fn(), push: vi.fn(), replace: (to: string) => void replaced.push(to), refresh: vi.fn() };
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => router,
  usePathname: () => "/todos/FIX-7",
}));
// Below `lg` or not (AFK-3454): the page draws its phone form while this is true.
let phone = false;
vi.mock("@/hooks/use-below-lg", () => ({ useBelowLg: () => phone, belowLgNow: () => phone }));
vi.mock("./you-context", () => ({ useYou: () => null }));
// The header carries the sidebar toggle, the gauge and the terminal button,
// each wanting the app's providers; it draws the title, actions and controls it is given.
vi.mock("./PageHeader", () => ({
  default: ({ title, actions, controls, parent }: { title: string; actions?: React.ReactNode; controls?: React.ReactNode; parent?: { href: string; label: string } }) => (
    <header data-parent={parent ? `${parent.label} ${parent.href}` : undefined}>
      <h1>{title}</h1>
      {actions}
      {controls}
    </header>
  ),
}));

const { default: TodoAlone } = await import("./TodoAlone");

let designs: DesignCard[] = [];

beforeEach(() => {
  details = {};
  failures = {};
  designs = [];
  phone = false;
  replaced.length = 0;
  // The designs read is a fetch of its own; nothing else on the page fetches.
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      String(url).startsWith("/api/designs?todo=id-FIX-8")
        ? new Response(JSON.stringify({ designs }), { status: 200, headers: { "content-type": "application/json" } })
        : new Response("{}", { status: 404 }),
    ),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const scope: Scope = { kind: "product", id: "p1", slug: "fixture-shop", name: "Fixture shop", clientId: "c1", clientName: "Fixture client" };

describe("a todo on its own page", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(<TodoAlone refId="FIX-7" scope={scope} todosHref="/p/fixture-shop/todos/FIX-7" />);
    expect(screen.getAllByText("Fixture todo 7")).not.toHaveLength(0);
    expect(screen.getAllByRole("button", { name: "Show in Todos" })).not.toHaveLength(0);
    await expectAccessible(document.body, "TodoAlone");
  });

  // AFK-3451: the card is gone, the ref shows once, in the header, and its
  // acts sit there beside Show in Todos.
  it("draws no card and no key: the ref is the header's alone", () => {
    const { container } = render(<TodoAlone refId="FIX-7" scope={scope} todosHref="/p/fixture-shop/todos/FIX-7" />);
    expect(container.querySelector(".rounded-lg.border.bg-card")).toBeNull();
    expect(screen.getAllByText("FIX-7")).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 2, name: "Fixture todo 7" })).toBeTruthy();
    expect(screen.getByRole("complementary", { name: "About FIX-7" })).toBeTruthy();
  });

  it("draws each side section where it holds something, and passes axe", async () => {
    details = {
      "/spend": { spend: { costUsd: 3.4, percent: null, approx: false, sessions: 1, thisWeek: true } },
      "/references": {
        mentions: [{ kind: "todo", id: "m1", token: "FIX-11", title: "Fixture todo 11", meta: "", href: "/todos/FIX-11", external: false, at: null }],
        work: [{ kind: "session", id: "w1", token: "Do", title: "Do FIX-8: Fixture todo 8", meta: "", href: "/sessions/s1", external: false, at: "2026-10-21T09:00:00.000Z" }],
        scan: "settled",
        gaps: [],
      },
    };
    designs = [design];
    render(<TodoAlone refId="FIX-8" scope={scope} todosHref="/p/fixture-shop/todos/FIX-8" />);
    const side = screen.getByRole("complementary", { name: "About FIX-8" });
    await screen.findByText("Fixture checkout");
    const text = side.textContent ?? "";
    for (const said of ["Details", "Owner", "Closed", "Done ·", "Spend", "$3.40", "Epic", "Needs1", "Needed by1", "Mentioned in1", "Work1", "1 attachment", "1 design"]) {
      expect(text).toContain(said);
    }
    // In the side column, not under the body.
    expect(side.textContent).toContain("Fixture todo 9");
    expect(screen.getAllByRole("navigation", { name: "Where FIX-8 is" })).not.toHaveLength(0);
    await expectAccessible(document.body, "TodoAlone with every side section");
  });

  it("draws no side section while it is empty", () => {
    render(<TodoAlone refId="FIX-6" scope={scope} todosHref="/p/fixture-shop/todos/FIX-6" />);
    const text = screen.getByRole("complementary", { name: "About FIX-6" }).textContent ?? "";
    expect(text).toContain("Owner");
    for (const absent of ["Spend", "Closed", "Waiting", "Epic", "Needs", "Needed by", "Behind it", "Mentioned in", "Work", "attachment", "design"]) {
      expect(text).not.toContain(absent);
    }
  });
});

// AFK-3452: an ask's, a trust todo's and a milestone's pages lead with what each is for.
const ask: TodoPane = {
  ...pane,
  todo: todo(20, {
    hold: "ask",
    kind: null,
    title: "Press the fixture button",
    body: "Only a hand reaches the fixture button.",
    askSteps: [{ text: "Walk to the fixture." }, { text: "Press its button." }],
    askWorking: { wall: "physical", platform: "The fixture", why: "a hand on it", tried: "no route reaches a hand" },
    askRaisedAt: "2026-10-20T08:00:00.000Z",
  }),
  epic: null,
  placing: NO_PLACING,
  needs: { needs: [], neededBy: [need(21)] },
};
const trust: TodoPane = {
  ...pane,
  todo: todo(30, { hold: "trust", kind: null, title: "Dos may deliver to stg", body: "**Why.** Dos wait a day for each delivery." }),
  epic: null,
  placing: NO_PLACING,
  amends: "ops_manager",
  needs: { needs: [], neededBy: [need(31)] },
  holdInbox: {
    stay: { id: "st1", key: "amendment:a1", arrivedAt: "2026-10-20T08:00:00.000Z", open: true, settled: null },
    amendment: { id: "a1", pending: true },
  },
};
const settledTrust: TodoPane = {
  ...trust,
  todo: { ...trust.todo, id: "id-FIX-32", ref: "FIX-32" },
  holdInbox: { stay: { ...trust.holdInbox!.stay!, open: false, settled: "Changes asked by you" }, amendment: { id: "a1", pending: false } },
};
/* AFK-11833. The ops manager's trust todo on a product afk doesn't manage, whose document is its Working agreement. */
const agreementTrust: TodoPane = { ...trust, todo: { ...trust.todo, id: "id-FIX-33", ref: "FIX-33" }, agreement: true };
const milestone: TodoPane = {
  ...pane,
  todo: todo(40, { milestoneAt: "2026-10-20T08:00:00.000Z", title: "The fixture opens", body: "A milestone's own words." }),
  epic: null,
  placing: NO_PLACING,
  needs: { needs: [need(41), need(42, { state: "closed", outcome: "done" }), need(43, { state: "closed", outcome: "done" })], neededBy: [] },
};
const AMENDMENT = {
  id: "a1",
  document: "ops_manager",
  oldString: "Only the ops manager delivers to stg.",
  newString: "A Do delivers its own change to stg.",
  replaceAll: false,
  why: "**Why.** Dos wait a day for each delivery.",
  writes: [],
  held: [],
};
const STANDING = {
  ref: "FIX-40",
  title: "The fixture opens",
  row: "placed",
  left: 1,
  spark: [],
  movement: { became: null, was: 3, closed: 2, joined: 0 },
  date: { kind: "none", why: null },
  pace: { perDay: 1000, chosen: false },
  inFlight: 0,
  iced: 0,
  questions: 0,
  asks: 0,
  next: null,
  joined: [{ ref: "FIX-41", title: "Fixture todo 41", state: "open", at: "2026-10-21T08:00:00.000Z", adder: null }],
  apart: [],
};

describe("an ask's, a trust todo's and a milestone's own pages", () => {
  const panes: Record<string, TodoPane> = { "FIX-20": ask, "FIX-30": trust, "FIX-32": settledTrust, "FIX-33": agreementTrust, "FIX-40": milestone };
  beforeEach(async () => {
    const client = await import("@/lib/todo-pane-client");
    vi.spyOn(client, "useTodoPane").mockImplementation((ref: string | null) => ({ pane: panes[ref ?? ""] ?? null, missing: false, refresh: async () => {} }) as ReturnType<typeof client.useTodoPane>);
  });

  it("leads an ask's main column with its steps, Done when and outcomes, then its why, and reads Behind it", async () => {
    details = { "needs?behind=1": { behind: [need(22, { title: "Work behind the ask" })] } };
    render(<TodoAlone refId="FIX-20" scope={scope} todosHref="/p/fixture-shop/todos/FIX-20" inboxHref="/p/fixture-shop/inbox?item=ask%3Aid-FIX-20" />);
    // Arrived at cold, its back goes to its Inbox item (Decided 7).
    expect(document.querySelector("header")!.dataset.parent).toBe("Inbox /p/fixture-shop/inbox?item=ask%3Aid-FIX-20");
    const main = screen.getByRole("article").textContent ?? "";
    expect(main.indexOf("Walk to the fixture.")).toBeGreaterThan(-1);
    expect(main.indexOf("Done when")).toBeGreaterThan(main.indexOf("Press its button."));
    expect(main.indexOf("Only a hand reaches")).toBeGreaterThan(main.indexOf("Done when"));
    const side = screen.getByRole("complementary", { name: "About FIX-20" }).textContent ?? "";
    for (const said of ["Waiting", "Unblocks1", "Behind it1", "Work behind the ask"]) expect(side).toContain(said);
    await expectAccessible(document.body, "An ask's page");
  });

  it("leads a trust todo's main column with its amendment and its answers, then its body, once", async () => {
    details = { "/amendments/a1": AMENDMENT };
    render(<TodoAlone refId="FIX-30" scope={scope} todosHref="/p/fixture-shop/todos/FIX-30" inboxHref="/p/fixture-shop/inbox?item=amendment%3Aa1" />);
    const main = screen.getByRole("article").textContent ?? "";
    expect(main).toContain("Trust · waiting on an Ops policy amendment");
    expect(main.indexOf("A Do delivers its own change to stg.")).toBeLessThan(main.indexOf("Dos wait a day"));
    expect(main.split("Dos wait a day")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
    const side = screen.getByRole("complementary", { name: "About FIX-30" }).textContent ?? "";
    for (const said of ["Waiting", "Amends", "Ops policy", "Unblocks1"]) expect(side).toContain(said);
    await expectAccessible(document.body, "A trust todo's page");
  });

  it("names a Working agreement's trust todo by its document, on its waiting line and its Amends row", async () => {
    details = { "/amendments/a1": AMENDMENT };
    render(<TodoAlone refId="FIX-33" scope={scope} todosHref="/p/fixture-shop/todos/FIX-33" inboxHref="/p/fixture-shop/inbox?item=amendment%3Aa1" />);
    expect(screen.getByRole("article").textContent).toContain("Trust · waiting on a Working agreement amendment");
    const side = screen.getByRole("complementary", { name: "About FIX-33" }).textContent ?? "";
    expect(side).toContain("AmendsWorking agreement");
    expect(side).not.toContain("Ops policy");
  });

  // Accept on the page is the Inbox pane's own: the same amendment, through the same route.
  it("answers Accept through the Inbox's amendment route, so it settles that item", async () => {
    details = { "/amendments/a1": AMENDMENT };
    mutated.length = 0;
    render(<TodoAlone refId="FIX-30" scope={scope} todosHref="/p/fixture-shop/todos/FIX-30" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    });
    expect(mutated).toEqual([{ url: "/api/products/p1/amendments/a1", method: "POST", body: { outcome: "accepted" }, errorAlert: undefined }]);
  });

  it("draws a settled amendment read only, with how it settled in place of the answers", () => {
    details = { "/amendments/a1": AMENDMENT };
    render(<TodoAlone refId="FIX-32" scope={scope} todosHref="/p/fixture-shop/todos/FIX-32" inboxHref="/p/fixture-shop/inbox?tab=history&item=stay%3Ast1" />);
    expect(screen.getByRole("article").textContent).toContain("Changes asked by you. It no longer waits for an answer.");
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
  });

  // AFK-3454: what a person acts on stays on the phone's summary.
  it("keeps an ask's steps and outcomes on its phone summary, its why a row, and passes axe", async () => {
    phone = true;
    details = { "needs?behind=1": { behind: [] } };
    render(<TodoAlone refId="FIX-20" scope={scope} todosHref="/p/fixture-shop/todos/FIX-20" inboxHref="/p/fixture-shop/inbox?item=ask%3Aid-FIX-20" />);
    expect(screen.getByText("Walk to the fixture.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Done/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: /^Why/ }).getAttribute("href")).toBe("/todos/FIX-20/description");
    expect(screen.getByRole("link", { name: /^Unblocks/ }).textContent).toBe("Unblocks1");
    await expectAccessible(document.body, "An ask's page on a phone");
  });

  // AFK-8506: the count leaves out what stands behind the ask until its read answers.
  it("reads an ask's Unblocks row with no count, Loading… in its place, until Behind it answers", async () => {
    phone = true;
    render(<TodoAlone refId="FIX-20" scope={scope} todosHref="/p/fixture-shop/todos/FIX-20" />);
    const row = () => screen.getByRole("link", { name: /^Unblocks/ });
    expect(row().textContent).toBe("Unblocks");
    await screen.findAllByText("Loading…");
    expect(row().textContent).toBe("UnblocksLoading…");
  });

  // AFK-9161: the line stands under the row, inside its item and outside its link.
  it("says an ask's Unblocks couldn't be read under the row where Behind it failed", () => {
    phone = true;
    failures = { "needs?behind=1": "afk couldn't be reached." };
    render(<TodoAlone refId="FIX-20" scope={scope} todosHref="/p/fixture-shop/todos/FIX-20" />);
    const row = screen.getByRole("link", { name: "Unblocks" });
    expect(row.querySelector('[role="status"]')).toBeNull();
    expect(row.textContent).not.toMatch(/\d/);
    const line = row.closest("li")!.querySelector('[role="status"]')!;
    expect(line.textContent).toBe("What it unblocks couldn't be read. afk couldn't be reached.");
    expect(line.className).toContain("text-muted-foreground");
  });

  // AFK-8506: at desk, the side column's Unblocks claims nothing behind the ask until its read answers.
  it("reads Loading… where an ask's Behind it rows would go at desk, until its read answers", async () => {
    render(<TodoAlone refId="FIX-20" scope={scope} todosHref="/p/fixture-shop/todos/FIX-20" />);
    const side = screen.getByRole("complementary", { name: "About FIX-20" });
    expect(side.textContent).toContain("Unblocks1");
    expect(await within(side).findByText("Loading…")).toBeTruthy();
    expect(side.textContent).not.toContain("Behind it");
  });

  it("says what an ask unblocks couldn't be read where its Behind it rows would go at desk, once the read failed", () => {
    failures = { "needs?behind=1": "afk couldn't be reached." };
    render(<TodoAlone refId="FIX-20" scope={scope} todosHref="/p/fixture-shop/todos/FIX-20" />);
    const side = screen.getByRole("complementary", { name: "About FIX-20" });
    const line = within(side).getByRole("status");
    expect(line.textContent).toBe("What it unblocks couldn't be read. afk couldn't be reached.");
    expect(line.className).toContain("text-muted-foreground");
    expect(side.textContent).not.toContain("Behind it");
  });

  it("keeps a trust todo's amendment and Accept on its phone summary", () => {
    phone = true;
    details = { "/amendments/a1": AMENDMENT };
    render(<TodoAlone refId="FIX-30" scope={scope} todosHref="/p/fixture-shop/todos/FIX-30" />);
    expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
    expect(screen.getByRole("link", { name: /^Description/ }).textContent).toContain("Dos wait a day");
  });

  it("leads a milestone's main column with where it stands and its needs, the done folded, and moves Joined to the side", async () => {
    details = { "/plan?milestones": { milestones: [STANDING], slug: "fixture-shop", standing: STANDING } };
    render(<TodoAlone refId="FIX-40" scope={scope} todosHref="/p/fixture-shop/todos/FIX-40" />);
    const main = screen.getByRole("article").textContent ?? "";
    expect(main).toContain("Where it stands");
    expect(main.indexOf("Needs3")).toBeLessThan(main.indexOf("A milestone's own words."));
    expect(main).toContain("Fixture todo 41");
    expect(main).not.toContain("Fixture todo 42");
    expect(screen.getByRole("button", { name: "Show 2 done" })).toBeTruthy();
    expect(main).not.toContain("Joined in the last 7 days");
    const side = screen.getByRole("complementary", { name: "About FIX-40" }).textContent ?? "";
    expect(side).toContain("Joined in the last 7 days1");
    expect(side).not.toContain("Needs");
    await expectAccessible(document.body, "A milestone's page");
  });

  it("says its date's age above where it stands once the kept schedule is past its backstop (AFK-5094)", async () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    details = { "/plan?milestones": { milestones: [STANDING], slug: "fixture-shop", standing: STANDING, age: { readAt: ago(30), oldAt: ago(15) } } };
    render(<TodoAlone refId="FIX-40" scope={scope} todosHref="/p/fixture-shop/todos/FIX-40" />);
    const main = screen.getByRole("article").textContent ?? "";
    const line = "Not read for 30m: this date is from the last reading, since a fresh one hasn't come back.";
    expect(main).toContain(line);
    expect(main.indexOf(line)).toBeLessThan(main.indexOf("Where it stands"));
    await expectAccessible(document.body, "A milestone's page with an old reading");
  });

  /* AFK-13313: the line under its title says it is in the Plan only while placed, and the movement line dates from its mark. */
  it.each([
    ["placed", "Milestone in the Plan", true],
    ["not_placed", "Milestone, not placed yet in the Plan", true],
    ["iced", "Milestone, iced in the Plan", true],
    ["waiting", "Milestone waiting for work", false],
  ] as const)("says a milestone whose row is %s reads %s under its title", async (row, words, linked) => {
    // Marked two days back with no needs: level since that day, never earlier today.
    const became = { day: "2026-12-04", daysAgo: 2 };
    const standing = { ...STANDING, row, left: 0, movement: { became, was: 0, closed: 0, joined: 0 }, joined: [] };
    details = { "/plan?milestones": { milestones: [standing], slug: "fixture-shop", standing } };
    render(<TodoAlone refId="FIX-40" scope={scope} todosHref="/p/fixture-shop/todos/FIX-40" />);
    const header = document.querySelector("header")!.parentElement!;
    const line = within(header).getByText((_, el) => el?.tagName === "SPAN" && el.textContent === words);
    expect(within(line).queryByRole("link", { name: "Plan" })?.getAttribute("href") ?? null).toBe(linked ? "/p/fixture-shop/plan" : null);
    for (const other of ["Milestone in the Plan", "Milestone, not placed yet in the Plan", "Milestone, iced in the Plan", "Milestone waiting for work"].filter((w) => w !== words))
      expect(document.body.textContent).not.toContain(other);
    const main = screen.getByRole("article").textContent ?? "";
    expect(main).toContain("Level at 0 since Friday, when it became a milestone.");
    expect(main).not.toContain("earlier today");
  });

  // AFK-8506: a milestone's Where it stands reads Loading… until /plan?milestones answers, never nothing.
  it("reads Loading… where a milestone's Where it stands goes until its read answers", async () => {
    render(<TodoAlone refId="FIX-40" scope={scope} todosHref="/p/fixture-shop/todos/FIX-40" />);
    const main = screen.getByRole("article");
    await within(main).findByText("Loading…");
    expect(main.textContent).not.toContain("Where it stands");
  });

  it("says Where it stands couldn't be read where the milestones' first read failed", () => {
    failures = { "/plan?milestones": "afk couldn't be reached." };
    render(<TodoAlone refId="FIX-40" scope={scope} todosHref="/p/fixture-shop/todos/FIX-40" />);
    const line = within(screen.getByRole("article")).getByRole("status");
    expect(line.textContent).toBe("Where it stands couldn't be read. afk couldn't be reached.");
    expect(line.className).toContain("text-muted-foreground");
  });
});

// AFK-3454: below `lg` a todo's page is a summary whose rows open each section.
describe("a todo's page on a phone", () => {
  // The panes the module's mock answers, not the hold pages' spy above.
  beforeEach(() => void vi.restoreAllMocks());
  const FULL_DETAILS = {
    "/spend": { spend: { costUsd: 3.4, percent: null, approx: false, sessions: 1, thisWeek: true } },
    "/references": {
      mentions: [{ kind: "todo", id: "m1", token: "FIX-11", title: "Fixture todo 11", meta: "", href: "/todos/FIX-11", external: false, at: null }],
      work: [{ kind: "session", id: "w1", token: "Do", title: "Do FIX-8: Fixture todo 8", meta: "", href: "/sessions/s1", external: false, at: "2026-10-21T09:00:00.000Z" }],
      scan: "settled",
      gaps: [],
    },
  };

  it("draws a summary of rows, each opening its section, and no side column, and passes axe", async () => {
    phone = true;
    details = FULL_DETAILS;
    designs = [design];
    render(<TodoAlone refId="FIX-8" scope={scope} todosHref="/p/fixture-shop/todos/FIX-8" />);
    await screen.findByRole("link", { name: /Attachments/ });
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(screen.getByRole("heading", { level: 2, name: "Fixture todo 8" })).toBeTruthy();
    // The path is a row, not six rows before the body (the todo's Why).
    expect(screen.queryByRole("navigation", { name: "Where FIX-8 is" })).toBeNull();
    const row = (name: RegExp) => screen.getByRole("link", { name });
    expect(row(/^Path/).getAttribute("href")).toBe("/todos/FIX-8/path");
    expect(row(/^Description/).getAttribute("href")).toBe("/todos/FIX-8/description");
    expect(row(/^Description/).textContent).toContain("What fixture todo 8 asks for.");
    expect(row(/^Epic/).textContent).toContain("1 of 2 done");
    expect(row(/^Epic/).getAttribute("href")).toBe(epic.href);
    expect(row(/^Needs/).textContent).toBe("Needs1 · needed by 1");
    expect(row(/^Needs/).getAttribute("href")).toBe("/todos/FIX-8/needs");
    expect(row(/^Mentioned in/).getAttribute("href")).toBe("/todos/FIX-8/mentions");
    expect(row(/^Work/).textContent).toContain("$3.40");
    expect(row(/^Attachments/).textContent).toBe("Attachments2");
    // Every row is at least 48pt.
    for (const link of screen.getAllByRole("link").filter((l) => l.closest("ul"))) expect(link.className).toContain("min-h-12");
    await expectAccessible(document.body, "TodoAlone on a phone");
  });

  it("keeps an open todo's Owner on the summary, with its Change", () => {
    phone = true;
    render(<TodoAlone refId="FIX-7" scope={scope} todosHref="/p/fixture-shop/todos/FIX-7" />);
    expect(screen.getByText("Owner").closest("li")!.querySelector("a")).toBeNull();
    expect(screen.getByRole("link", { name: /^Done when/ }).textContent).toBe("Done when1");
  });

  it("draws one section on a page of its own, its back up to the ref's page, and passes axe", async () => {
    phone = true;
    render(<TodoAlone refId="FIX-8" scope={scope} todosHref="/p/fixture-shop/todos/FIX-8" section="needs" />);
    expect(screen.getByRole("heading", { level: 1, name: "Needs" })).toBeTruthy();
    expect(document.querySelector("header")!.dataset.parent).toBe("FIX-8 /todos/FIX-8");
    expect(document.body.textContent).toContain("Fixture todo 9");
    expect(document.body.textContent).not.toContain("What fixture todo 8 asks for.");
    expect(replaced).toEqual([]);
    await expectAccessible(document.body, "A todo's section on a phone");
  });

  it("says a section holds nothing rather than drawing an empty page", () => {
    phone = true;
    details = { "/references": { mentions: [], work: [], scan: "settled", gaps: [] } };
    render(<TodoAlone refId="FIX-6" scope={scope} todosHref="/p/fixture-shop/todos/FIX-6" section="mentions" />);
    expect(screen.getByText("Nothing here yet.")).toBeTruthy();
  });

  // AFK-8506: a section's page, an ask's Unblocks and the Path row say nothing before their reads answer.
  for (const section of ["mentions", "work"] as const) {
    it(`reads Loading… on its ${section} page until the references answer, never Nothing here yet`, async () => {
      phone = true;
      render(<TodoAlone refId="FIX-8" scope={scope} todosHref="/p/fixture-shop/todos/FIX-8" section={section} />);
      // *Nothing here yet.* shows only while its body is :empty, through Loading's first hush too.
      expect(document.querySelector(".peer")!.matches(":empty")).toBe(false);
      expect(await screen.findByText("Loading…")).toBeTruthy();
    });

    it(`says its ${section} page couldn't be read where the references' first read failed`, () => {
      phone = true;
      failures = { "/references": "afk couldn't be reached." };
      render(<TodoAlone refId="FIX-8" scope={scope} todosHref="/p/fixture-shop/todos/FIX-8" section={section} />);
      const line = screen.getByRole("status");
      expect(line.textContent).toBe(`${section === "mentions" ? "Mentioned in" : "Work"} couldn't be read. afk couldn't be reached.`);
      expect(line.className).toContain("text-muted-foreground");
      expect(screen.queryByText("Loading…")).toBeNull();
    });
  }

  it("reads the Path row as Loading… until the journey answers, never Filed as where it is", async () => {
    phone = true;
    render(<TodoAlone refId="FIX-8" scope={scope} todosHref="/p/fixture-shop/todos/FIX-8" />);
    const path = () => screen.getByRole("link", { name: /^Path/ });
    expect(path().textContent).not.toContain("Filed");
    await screen.findAllByText("Loading…");
    expect(path().textContent).toBe("PathLoading…");
  });

  // AFK-9161: the line stands under the row, inside its item and outside its link.
  it("says the Path row couldn't be read under the row where the journey's first read failed", () => {
    phone = true;
    failures = { "/journey": "afk couldn't be reached." };
    render(<TodoAlone refId="FIX-8" scope={scope} todosHref="/p/fixture-shop/todos/FIX-8" />);
    const path = screen.getByRole("link", { name: "Path" });
    expect(path.querySelector('[role="status"]')).toBeNull();
    const line = path.closest("li")!.querySelector('[role="status"]')!;
    expect(line.textContent).toBe("The path couldn't be read. afk couldn't be reached.");
    expect(line.className).toContain("text-muted-foreground");
  });

  it("replaces a section's URL with the ref's page at desk", () => {
    render(<TodoAlone refId="FIX-8" scope={scope} todosHref="/p/fixture-shop/todos/FIX-8" section="description" />);
    expect(replaced).toEqual(["/todos/FIX-8"]);
  });
});
