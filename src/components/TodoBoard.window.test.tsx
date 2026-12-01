// @vitest-environment jsdom
//
// AFK-725: the closed half is windowed, and its rows are memoised. At the real
// board's scale (about 650 closed on afk) only the rows near the viewport are
// in the DOM, and a re-render that hands the rows what they already had — a
// refetch that changed nothing, as `useDetail`'s structural sharing hands it —
// redraws none of them.

import { cleanup, render, screen, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ListedTodo } from "@/lib/domain/todos";
import { shareEqual } from "@/lib/share-equal";
import TodoBoard from "./TodoBoard";
import { stubViewport } from "./test-viewport";

// Every row draws one kind glyph, so its renders count the rows'.
const glyphRenders = vi.hoisted(() => ({ n: 0 }));
vi.mock("./KindGlyph", async (original) => {
  const real = await original<typeof import("./KindGlyph")>();
  return {
    ...real,
    default: (props: Parameters<typeof real.default>[0]) => {
      glyphRenders.n++;
      return real.default(props);
    },
  };
});

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  usePathname: () => window.location.pathname,
  useRouter: () => ({ back: vi.fn() }),
}));

function closed(i: number): ListedTodo {
  const ref = `AFK-${i}`;
  return {
    id: `id-${ref}`,
    ref,
    productId: "p1",
    title: `Closed todo number ${i}`,
    state: "closed",
    outcome: "done",
    creator: "agent",
    creatorSessionId: null,
    filerPart: null,
    kind: "feature",
    size: null,
    landsCode: null,
    kindAt: null,
    kindReason: null,
    kindModel: null,
    createdAt: "2026-08-28T00:00:00.000Z",
    updatedAt: "2026-08-28T00:00:00.000Z",
    rankedAt: "2026-08-28T00:00:00.000Z",
    closedAt: new Date(Date.UTC(2026, 9, 1) - i * 60_000).toISOString(),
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

const CLOSED = 650;

function board(todos: ListedTodo[], todosClassifying: string[] = []) {
  return (
    <TodoBoard
      productId="p1"
      base="/t"
      todos={todos}
      todoSessions={{}}
      todoDocs={{}}
      todoFiledBy={{}}
      todoNeeds={{}}
      todosClassifying={todosClassifying}
      epics={[]}
      todoEpic={{}}
      onChanged={() => {}}
    />
  );
}

async function tick() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  window.history.replaceState(null, "", "/?todos=closed&todo=AFK-0");
  // The pane's read never answers here: these tests are about the list.
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  stubViewport(800);
  glyphRenders.n = 0;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the closed half, windowed", () => {
  it("keeps a bounded number of rows in the DOM at the real board's scale", async () => {
    const todos = Array.from({ length: CLOSED }, (_, i) => closed(i));
    render(board(todos));
    await tick();

    const mounted = screen.queryAllByText(/^Closed todo number \d+$/);
    expect(mounted.length).toBeGreaterThan(5);
    // An 800px viewport of ~40px rows, plus virtua's buffer either side.
    expect(mounted.length).toBeLessThan(60);
  });

  it("redraws no row for a refetch that changed nothing", async () => {
    const todos = Array.from({ length: CLOSED }, (_, i) => closed(i));
    const { rerender } = render(board(todos));
    await tick();
    const drawn = glyphRenders.n;
    expect(drawn).toBeGreaterThan(0);

    // A refetch's fresh JSON, shared against what the board holds, and a
    // fresh array for everything else the page passes down.
    const refetched = shareEqual(todos, JSON.parse(JSON.stringify(todos)) as ListedTodo[]);
    expect(refetched).toBe(todos);
    rerender(board(refetched, []));
    await tick();
    // The selected row's pane draws its own glyph; no row does.
    const pane = glyphRenders.n - drawn;
    expect(pane).toBeLessThanOrEqual(1);

    // One row's title changes: that row redraws, and only it.
    const changed = JSON.parse(JSON.stringify(todos)) as ListedTodo[];
    changed[3].title = "Retitled";
    const before = glyphRenders.n;
    rerender(board(shareEqual(todos, changed), []));
    await tick();
    expect(glyphRenders.n - before).toBeLessThanOrEqual(1 + pane);
    expect(screen.getByText("Retitled")).toBeTruthy();
  });
});

// AFK-785: a row's day marks are worked out from the clock, not the data, so a
// board left open overnight moves them with nothing refetched — while the
// memoised rows themselves still redraw for nothing.
describe("the day marks, on a board left open", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function put(i: number, fields: Partial<ListedTodo>): ListedTodo {
    return { ...closed(i), state: "open", outcome: null, closedAt: null, title: `Waiting ${i}`, ...fields };
  }

  async function overnight(filter: string, todo: ListedTodo, before: string, after: string, from: Date, to: Date) {
    window.history.replaceState(null, "", `/?todos=${filter}`);
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(from);
    render(board([todo]));
    await tick();
    expect(screen.getByText(before)).toBeTruthy();
    const drawn = glyphRenders.n;

    // Later, and the next minute's tick.
    vi.setSystemTime(new Date(to.getTime() - 60_000));
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText(after)).toBeTruthy();
    expect(glyphRenders.n).toBe(drawn);
  }

  // The board's midnight, London's in the suite (AFK-2778): 23:00 UTC in summer time.
  it("moves a scheduled row's \"in…\" at the board's midnight", async () => {
    const todo = put(1, { surfacesOn: "2026-10-15" });
    await overnight(
      "scheduled",
      todo,
      "15 Oct 2026 · in 3 days",
      "15 Oct 2026 · in 2 days",
      new Date("2026-10-12T22:59:00Z"),
      new Date("2026-10-12T23:00:30Z"),
    );
  });

  it("moves an iced row's \"iced for…\" when the day turns", async () => {
    const todo = put(2, { icedAt: new Date(2026, 9, 9, 10, 0).toISOString() });
    await overnight(
      "iced",
      todo,
      "iced 3 days",
      "iced 4 days",
      new Date(2026, 9, 12, 10, 0),
      new Date(2026, 9, 13, 10, 0),
    );
  });
});
