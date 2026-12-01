// @vitest-environment jsdom
//
// AFK-2052, Q8. A product's Todos with open todos listed — one in an epic,
// one with a session on it — and the first selected, its pane beside the
// list, reads as accessible to axe: the header, the board's search and
// filters, its rows and the pane.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EpicSummary, ProductTodos, TodoPane } from "@/lib/domain/route-contracts";
import type { Todo } from "@/lib/domain/todos";
import { NO_NEEDS, NO_PLACING } from "@/lib/todo-reading";
import { stubViewport } from "./test-viewport";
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

const epic: EpicSummary = {
  id: "e1",
  ref: "FIX-90",
  productId: "p1",
  title: "A fixture epic",
  label: "Fixture",
  colour: "blue",
  creatorSessionId: null,
  createdAt: "2026-10-19T08:00:00.000Z",
  updatedAt: "2026-10-19T08:00:00.000Z",
  productName: "Fixture shop",
  progress: { members: 2, open: 1, done: 1, inFlight: 0 },
};

const todos = [todo(1), todo(2, { epicId: "e1" }), todo(3, { onActivityAt: "2026-10-21T08:00:00.000Z" })];

const listed: ProductTodos = {
  todos,
  closedCount: 4,
  epics: [epic],
  todoSessions: { "FIX-3": { id: "s3", status: "running", mode: "do", rest: null, asks: 0 } },
  todoDocs: {},
  todoNeeds: {},
  todoPlacing: { "FIX-1": { row: { key: "r1", name: "Fixture stream", state: "placed", place: 1 }, queued: true, stopped: false, stalled: false } },
  todoFiledBy: {},
  todosClassifying: [],
  todoEpic: {
    "FIX-2": {
      ref: "FIX-90",
      title: "A fixture epic",
      productId: "p1",
      label: "Fixture",
      colour: "blue",
      href: "/p/fixture-shop/todos?epic=FIX-90",
      members: 2,
      done: 1,
      acceptance: null,
    },
  },
} as ProductTodos;

const pane = (ref: string): TodoPane | null => {
  const t = todos.find((x) => x.ref === ref);
  return t
    ? { todo: t, session: null, attachments: [], filedBy: null, epic: null, needs: NO_NEEDS, placing: NO_PLACING, classifying: false, verify: null }
    : null;
};

vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  useDetail: (endpoint: string) => ({
    data: endpoint === "/api/products/p1/todos?rows=lean" ? listed : null,
    missing: false,
    refresh: async () => {},
  }),
  mutate: async () => null,
}));
vi.mock("@/lib/todo-pane-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/todo-pane-client")>()),
  useTodoPane: (ref: string | null) => ({ pane: ref ? pane(ref) : null, missing: false, refresh: async () => {} }),
  prefetchTodo: () => {},
}));
vi.mock("@/lib/live-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/live-client")>()),
  useLive: () => true,
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/p/fixture-shop/todos/FIX-1",
}));
vi.mock("./you-context", () => ({ useYou: () => null }));
// The header carries the sidebar toggle, the gauge and the terminal button,
// each wanting the app's providers; it draws the title it is given.
vi.mock("./PageHeader", () => ({ default: ({ title }: { title: string }) => <header><h1>{title}</h1></header> }));

const { default: TodosScreen } = await import("./TodosScreen");

beforeEach(() => {
  // The todo pane's own reads (references, designs, spend) find nothing.
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
  // A desktop, where the pane opens beside the list.
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  stubViewport();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a product's Todos", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(<TodosScreen productId="p1" path="/p/fixture-shop/todos" />);
    expect(await screen.findAllByText("Fixture todo 3")).not.toHaveLength(0);
    // The selected todo's pane, its title read (TODO-73).
    expect(screen.getAllByText("Fixture todo 1").length).toBeGreaterThan(1);
    await expectAccessible(document.body, "TodosScreen");
  });
});
