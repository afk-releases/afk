// @vitest-environment jsdom
//
// AFK-3453: an epic on its own page, laid out as a todo's page is, its acts
// in the header and its progress, details and drawers in the side column,
// held to axe at landing (Q8).

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExplorationYield, ProductEpic, Todo } from "@/lib/domain/todos";
import { yieldPlacing } from "@/lib/todo-reading";
import type { Scope } from "@/lib/scope";
import { expectAccessible } from "./test-a11y";

// What each read of the page answers, by a part of its URL; null elsewhere.
let details: Record<string, unknown> = {};

vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  useDetail: (url: string | null) => ({
    data: Object.entries(details).find(([part]) => url?.includes(part))?.[1] ?? null,
    // As the hook answers: no failure, every read here having answered or still out (AFK-9161).
    failure: null,
    missing: false,
    setData: () => {},
    refresh: async () => {},
  }),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/todos/AFK-184",
}));
vi.mock("./you-context", () => ({ useYou: () => null }));
// The header carries the sidebar toggle, the gauge and the terminal button,
// each wanting the app's providers; it draws the title, actions and controls it is given.
vi.mock("./PageHeader", () => ({
  default: ({ title, actions, controls }: { title: string; actions?: React.ReactNode; controls?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {actions}
      {controls}
    </header>
  ),
}));

const { default: EpicAlone } = await import("./EpicAlone");

function todo(ref: string, title: string): Todo {
  return {
    id: `id-${ref}`,
    ref,
    productId: "p1",
    title,
    body: "",
    state: "open",
    outcome: null,
    creator: "agent",
    creatorSessionId: "s1",
    filerPart: null,
    kind: null,
    size: null,
    landsCode: null,
    kindAt: null,
    kindReason: null,
    kindModel: null,
    createdAt: "2026-09-15T00:00:00.000Z",
    updatedAt: "2026-09-15T00:00:00.000Z",
    rankedAt: "2026-09-15T00:00:00.000Z",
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
    acceptance: null,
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
  };
}

function member(filed: Todo): ExplorationYield {
  return {
    todo: filed,
    product: { id: "p1", name: "afk" },
    href: `/products/p1?todo=${filed.ref}`,
    line: null,
    live: false,
    needs: [],
    placing: yieldPlacing({ row: null, queued: false, stopped: false, marks: [], blockedBy: [], stalled: false }, []),
  };
}

function epic(): ProductEpic {
  return {
    id: "epic-1",
    ref: "AFK-184",
    productId: "p1",
    title: "Exploration pills on todo rows",
    label: "Pills",
    colour: "blue",
    body: "Every todo row wears the pill of the exploration that drew it.",
    creatorSessionId: "s1",
    createdAt: "2026-09-16T00:00:00.000Z",
    updatedAt: "2026-09-16T00:00:00.000Z",
    acceptance: null,
    productName: "afk",
    members: { open: ["AFK-185"], closed: [] },
    progress: { members: 2, open: 2, done: 0, inFlight: 0 },
    createdBy: { ref: "AFK-182", sessionId: "s1", title: "Pills and kinds", href: "/products/p1?tab=explorations&session=s1" },
    todos: [member(todo("AFK-185", "A pill on each row")), member(todo("AFK-186", "A pill in the pane"))],
    place: { count: 2, steps: [{ ref: "AFK-185", with: [] }, { ref: "AFK-186", with: [] }], extra: [], blockedBy: [] },
    drawnBy: [
      {
        ref: "AFK-182",
        sessionId: "s1",
        title: "Pills and kinds",
        href: "/products/p1?tab=explorations&session=s1",
        plans: [{ id: "d1", title: "The plan" }],
        designs: [],
      },
    ],
    neighbours: [],
  };
}

const scope: Scope = { kind: "product", id: "p1", slug: "afk", name: "afk", clientId: "c1", clientName: "Fixture client" };
const todosHref = "/p/afk/todos?epic=AFK-184";

// Below `lg` or not (AFK-3454): the page draws its phone form while this is true.
let phone = false;
vi.mock("@/hooks/use-below-lg", () => ({ useBelowLg: () => phone, belowLgNow: () => phone }));

beforeEach(() => {
  phone = false;
  details = {
    "/spend": { spend: { costUsd: 3.4, percent: null, approx: false, sessions: 1, thisWeek: true } },
    "/api/epics/AFK-184": epic(),
  };
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("an epic on its own page", () => {
  it("reads as accessible to axe: its header, head, members and side column (Q8)", async () => {
    render(<EpicAlone refId="AFK-184" scope={scope} todosHref={todosHref} />);
    expect(screen.getAllByText("A pill on each row").length).toBeGreaterThan(0);
    await expectAccessible(document.body, "EpicAlone");
  });

  it("draws no card: the ref is the header's alone, and Show in Todos selects it there", () => {
    const { container } = render(<EpicAlone refId="AFK-184" scope={scope} todosHref={todosHref} />);
    expect(container.querySelector(".rounded-lg.border.bg-card")).toBeNull();
    expect(screen.getAllByText("AFK-184")).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 2, name: "Exploration pills on todo rows" })).toBeTruthy();
    const shows = screen.getAllByRole("button", { name: "Show in Todos" });
    expect(shows.map((a) => a.getAttribute("href"))).toEqual([todosHref, todosHref]);
    expect(screen.getByRole("button", { name: "Place" })).toBeTruthy();
  });

  it("puts its progress, details and drawers in the side column, and its todos in the main one", () => {
    render(<EpicAlone refId="AFK-184" scope={scope} todosHref={todosHref} />);
    const side = screen.getByRole("complementary", { name: "About AFK-184" });
    const text = side.textContent ?? "";
    for (const said of ["Progress", "0 of 2 done · 2 open", "Details", "Home", "afk", "Created", "Spend", "$3.40", "Drawn by", "The plan"]) {
      expect(text).toContain(said);
    }
    expect(text).not.toContain("A pill on each row");
    expect(screen.getByRole("img", { name: "0 done, 0 in flight, 2 open" })).toBeTruthy();
  });
});

// AFK-3454: below `lg` an epic's page is a summary whose rows open each section.
describe("an epic's page on a phone", () => {
  it("leads with its progress, then rows for its description, todos, drawers and spend, and passes axe", async () => {
    phone = true;
    render(<EpicAlone refId="AFK-184" scope={scope} todosHref={todosHref} />);
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(screen.getByRole("img", { name: "0 done, 0 in flight, 2 open" })).toBeTruthy();
    expect(document.body.textContent).toContain("0 of 2 done · 2 open");
    const row = (name: RegExp) => screen.getByRole("link", { name });
    expect(row(/^Description/).getAttribute("href")).toBe("/todos/AFK-184/description");
    expect(row(/^Description/).textContent).toContain("Every todo row wears the pill");
    expect(row(/^Todos/).textContent).toBe("Todos2");
    expect(row(/^Drawn by/).textContent).toContain("AFK-182");
    expect(row(/^Drawn by/).getAttribute("href")).toBe("/todos/AFK-184/drawn-by");
    // Spend opens nothing.
    expect(screen.getByText("Spend").closest("li")!.querySelector("a")).toBeNull();
    expect(document.body.textContent).toContain("$3.40");
    // Its members wait behind Todos.
    expect(document.body.textContent).not.toContain("A pill on each row");
    await expectAccessible(document.body, "EpicAlone on a phone");
  });

  it("draws its todos on a page of their own, its back up to the epic's page, and passes axe", async () => {
    phone = true;
    render(<EpicAlone refId="AFK-184" scope={scope} todosHref={todosHref} section="todos" />);
    expect(screen.getByRole("heading", { level: 1, name: "Todos" })).toBeTruthy();
    expect(screen.getAllByText("A pill on each row").length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain("Every todo row wears the pill");
    await expectAccessible(document.body, "An epic's todos on a phone");
  });
});
