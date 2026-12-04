// @vitest-environment jsdom
//
// AFK-2052, Q8. A scoped page as ScopedScreen draws it: Activity at a
// product's scope, inside the Inbox's provider, with cards in its columns
// and one selected, reads as accessible to axe. The other pages it can draw
// have render tests of their own, so they stand in as stubs here.

import { useState } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_URL, type ActivityBoard, type ActivityTodoCard } from "@/lib/domain/route-contracts";
import type { ListedTodo } from "@/lib/domain/todos";
import { NO_NEEDS, NO_PLACING } from "@/lib/todo-reading";
import type { PageScope } from "@/lib/scope";
import { expectAccessible } from "./test-a11y";

let board: ActivityBoard | null = null;
let selected: string | null = null;

vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  // Activity's board, and an Inbox with nothing in it for the provider it sits in.
  useDetail: (endpoint: string) => ({
    data: endpoint.startsWith(ACTIVITY_URL) ? board : endpoint === "/api/inbox" ? { items: [] } : null,
    missing: false,
    refresh: () => {},
  }),
  useUrlState: (key: string, fallback: string | null) => useState(key === "todo" ? selected : fallback),
  useCompactViewport: () => false,
  isCompactViewport: () => false,
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/p/fixture-product/activity",
}));
vi.mock("./StatusProvider", () => ({ useAppStatus: () => null, useStatusRefresh: () => () => {} }));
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
// The other scoped pages, each with a render test of its own.
vi.mock("./InboxView", () => ({ default: () => <p>Inbox</p> }));
vi.mock("./ExplorationsView", () => ({ default: () => <p>Explorations</p> }));
vi.mock("./MetricsView", () => ({ default: () => <p>Metrics</p> }));
vi.mock("./AuditView", () => ({ default: () => <p>Audit</p> }));
vi.mock("./SpendView", () => ({ default: () => <p>Spend</p> }));
// The session region's transcript is the session panel's, with tests of its own.
vi.mock("./ActivitySession", () => ({ default: ({ todoRef }: { todoRef: string }) => <p>{todoRef}'s session</p> }));

const { default: ScopedScreen } = await import("./ScopedScreen");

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

const scope: PageScope = {
  scope: { kind: "product", id: "p1", slug: "fixture-product", name: "Fixture product", clientId: "c1", clientName: "Fixture client" },
  productIds: ["p1"],
};

describe("a scoped page", () => {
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
    render(<ScopedScreen page="activity" scope={scope} />);
    // The board, the selected todo's pane and its session region all drew.
    expect(screen.getAllByText("Fixture todo 3").length).toBeGreaterThan(1);
    expect(screen.getByText("FIX-3's session")).toBeTruthy();
    await expectAccessible(document.body, "ScopedScreen");
  });
});
