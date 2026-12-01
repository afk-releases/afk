// @vitest-environment jsdom
//
// AFK-2804: an epic's pane as Todos and Backlog draw it, its members and the
// plans of the sessions that drew it, held to axe at landing (Q8).

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExplorationYield, ProductEpic, Todo } from "@/lib/domain/todos";
import { yieldPlacing } from "@/lib/todo-reading";
import EpicPane from "./EpicPane";
import { useTodoActions } from "./useTodoActions";
import { expectAccessible } from "./test-a11y";
import { SightProvider } from "./SightProvider";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => window.location.pathname,
}));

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

function Pane() {
  const actions = useTodoActions(() => {}, undefined, { openStarted: false });
  return <EpicPane epic={epic()} here="p1" actions={actions} onChanged={() => {}} />;
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("an epic's pane", () => {
  it("reads as accessible to axe: its head, members and drawers (Q8)", async () => {
    render(<Pane />);
    expect(screen.getAllByText("A pill on each row").length).toBeGreaterThan(0);
    expect(screen.getByText("The plan")).toBeTruthy();
    await expectAccessible(document.body, "EpicPane");
  });

  it("draws each drawer as a link 44pt tall below lg, its pill and title centred (AFK-3681)", () => {
    render(<Pane />);
    const section = screen.getByText("Drawn by").closest("div")!;
    const drawer = within(section).getByRole("link", { name: /Pills and kinds/ });
    expect(drawer.getAttribute("href")).toBe("/products/p1?tab=explorations&session=s1");
    expect(drawer.className.split(/\s+/)).toEqual(expect.arrayContaining(["max-lg:min-h-11", "items-center", "lg:items-baseline"]));
  });
});

// AFK-9161: a phone's Spend row, drawn only where something is spent, says why where its first read failed.
describe("an epic's phone Spend row where its read failed", () => {
  const failure = "afk didn't answer in time (HTTP 504).";

  // Its phone rows alone, for an epic of its own id: the reads' cache outlives a test.
  function PhoneRows({ id }: { id: string }) {
    const actions = useTodoActions(() => {}, undefined, { openStarted: false });
    return <EpicPane epic={{ ...epic(), id }} here="p1" actions={actions} onChanged={() => {}} page={(parts) => <>{parts.phone.rows}</>} />;
  }

  // The spend read answers as `spend` says; every other read answers {}.
  function stubSpend(spend: () => Promise<unknown>) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => (String(url).endsWith("/spend") ? spend() : { ok: true, status: 200, headers: new Headers(), json: async () => ({}) })),
    );
  }

  it("draws the shared line in an item of its own where the row goes", async () => {
    stubSpend(async () => ({
      ok: false,
      status: 504,
      headers: new Headers({ "content-type": "application/json" }),
      text: async () => JSON.stringify({ error: failure }),
    }));
    render(<PhoneRows id="epic-spend-failed" />);
    const line = await screen.findByRole("status");
    expect(line.textContent).toBe(`The spend couldn't be read. ${failure}`);
    expect(line.className).toContain("text-muted-foreground");
    expect(line.parentElement?.tagName).toBe("LI");
    expect(line.closest("a")).toBeNull();
    // No Spend row claiming a figure.
    expect(screen.queryByText("Spend")).toBeNull();
    await expectAccessible(document.body, "EpicPane phone rows, spend read failed");
  });

  it("draws no Spend row and no line while the read is held", async () => {
    stubSpend(() => new Promise(() => {}));
    render(<PhoneRows id="epic-spend-held" />);
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/spend"))).toBe(true));
    expect(screen.getByText("Drawn by")).toBeTruthy();
    expect(screen.queryByText("Spend")).toBeNull();
    expect(screen.queryByText(/couldn't be read/)).toBeNull();
  });
});

// AFK-11246. Place says what it is doing until the epic has been read back,
// and a refusal reads under the row its menu sits in, never in the browser's alert().
describe("an epic's Place press", () => {
  function Placing({ onChanged, page }: { onChanged: () => unknown; page?: Parameters<typeof EpicPane>[0]["page"] }) {
    const actions = useTodoActions(() => {}, undefined, { openStarted: false });
    return (
      <SightProvider sight={{ all: null, clients: {}, products: { p1: "member" } }}>
        <EpicPane epic={{ ...epic(), place: { count: 0, steps: [], extra: [], blockedBy: [] } }} here="p1" actions={actions} onChanged={onChanged} page={page} />
      </SightProvider>
    );
  }

  // The menu's read answers {}; the place itself answers as `placed` says.
  function stubPlace(placed: () => Promise<unknown>) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) =>
        init?.method === "POST" ? placed() : { ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), json: async () => ({}), text: async () => "{}" },
      ),
    );
  }

  async function placeAtTop() {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /In your Plan/ }));
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "At the top" }));
  }

  it("says a place that never reached afk beside its menu", async () => {
    const said = vi.spyOn(window, "alert").mockImplementation(() => {});
    stubPlace(() => Promise.reject(new TypeError("Load failed")));
    render(<Placing onChanged={() => {}} />);
    await placeAtTop();
    const line = await screen.findByRole("alert");
    // Under the head row, never in its shrink-0 acts, where a sentence can't wrap (AFK-11246).
    expect({
      words: line.textContent,
      inActs: !!line.closest(".shrink-0"),
      underHeadRow: line.previousElementSibling?.contains(screen.getByRole("button", { name: /In your Plan/ })),
      alerted: said.mock.calls.length,
    }).toEqual({ words: "Could not place AFK-184: afk couldn't be reached.", inActs: false, underHeadRow: true, alerted: 0 });
    said.mockRestore();
  });

  it.each(["desk", "phone"] as const)("says it under the page's header on %s, in its head, never among the header's acts", async (shape) => {
    const said = vi.spyOn(window, "alert").mockImplementation(() => {});
    stubPlace(() => Promise.reject(new TypeError("Load failed")));
    render(
      <Placing
        onChanged={() => {}}
        page={(parts) => (
          <>
            <header>{parts.actions}</header>
            <main>{shape === "desk" ? parts.head : parts.phone.head}</main>
          </>
        )}
      />,
    );
    await placeAtTop();
    const line = await screen.findByRole("alert");
    expect({
      words: line.textContent,
      inHeader: !!line.closest("header"),
      inHead: !!line.closest("main"),
      alerted: said.mock.calls.length,
    }).toEqual({ words: "Could not place AFK-184: afk couldn't be reached.", inHeader: false, inHead: true, alerted: 0 });
    said.mockRestore();
  });

  it("pulses Place until the epic has been read back", async () => {
    stubPlace(async () => ({ ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), json: async () => ({}), text: async () => "{}" }));
    let landed: (() => void) | null = null;
    render(<Placing onChanged={() => new Promise<void>((done) => (landed = done))} />);
    await placeAtTop();
    await waitFor(() => expect(landed).not.toBeNull());
    const icon = () => screen.getByRole("button", { name: /In your Plan/ }).querySelector("svg")!;
    expect(icon().getAttribute("class")).toContain("animate-pulse");
    await act(async () => landed!());
    await waitFor(() => expect(icon().getAttribute("class")).not.toContain("animate-pulse"));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
