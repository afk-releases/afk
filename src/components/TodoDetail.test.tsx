// @vitest-environment jsdom
//
// AFK-1098. The pane takes a todo, its reading and one actions object, so it
// is driven here through a fake `TodoActions`: each press reaches the act it
// names with the todo on show, Place and the row's ice are offered only where
// a surface says it `places`, and null actions read the todo only.

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TodoReading } from "@/lib/domain/activity";
import type { Todo } from "@/lib/domain/todos";
import { NO_NEEDS, NO_PLACING } from "@/lib/todo-reading";
import { useTodoActions, type TodoActions } from "./useTodoActions";
import TodoDetail from "./TodoDetail";
import { YouProvider } from "./you-context";
import { StatusFailureContext } from "./useStatusFailure";
import { expectAccessible } from "./test-a11y";
import { aMinuteOn, expectFailureLine, FAILURES } from "./test-failures";

// Null until a test stands a status in: the chrome's status hasn't answered (AFK-8508).
let status: unknown = null;
vi.mock("./StatusProvider", async (original) => ({ ...(await original<typeof import("./StatusProvider")>()), useAppStatus: () => status }));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/p/afk/todos",
}));

beforeEach(() => {
  vi.spyOn(window, "alert").mockImplementation(() => {});
  // The pane's own reads (references, designs, spend) find nothing.
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  status = null;
});

function todo(over: Partial<Todo> = {}): Todo {
  return {
    id: "id-AFK-1",
    ref: "AFK-1",
    productId: "p1",
    title: "A todo",
    body: "Its words",
    acceptance: null,
    state: "open",
    outcome: null,
    kind: null,
    creator: "human",
    filer: null,
    owner: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    closedAt: null,
    onActivityAt: null,
    surfacesOn: null,
    icedAt: null,
    incidentAt: null,
    awaits: null,
    awaitLifted: null,
    hold: null,
    stoppedAt: null,
    ...over,
  } as unknown as Todo;
}

const reading = (over: Partial<TodoReading> = {}): TodoReading => ({
  session: null,
  attachments: [],
  filedBy: null,
  epic: null,
  needs: NO_NEEDS,
  placing: NO_PLACING,
  classifying: false,
  verify: null,
  ...over,
});

/** Every act, recorded and doing nothing. */
function fakeActions(): TodoActions {
  return {
    setState: vi.fn(async () => {}),
    schedule: vi.fn(async () => {}),
    ice: vi.fn(async () => {}),
    milestone: vi.fn(async () => {}),
    liftStop: vi.fn(async () => {}),
    ready: vi.fn(async () => {}),
    placeItem: vi.fn(async () => {}),
    thawRow: vi.fn(async () => {}),
    iceRow: vi.fn(async () => {}),
    startSession: vi.fn(async () => ({ unresumed: false })),
    cutNeed: vi.fn(async () => {}),
    leaveActivity: vi.fn(async () => {}),
  };
}

describe("the todo pane, driven through its actions", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(<TodoDetail todo={todo()} reading={reading()} actions={fakeActions()} />);
    await expectAccessible(document.body, "TodoDetail");
  });

  it("opens the todo on its own page with a whole-page icon, never ↗ (AFK-3735)", () => {
    render(<TodoDetail todo={todo()} reading={reading()} actions={fakeActions()} openAlone />);
    const open = screen.getByLabelText(/on its own/);
    expect(open.querySelector("svg.lucide-maximize-2")).not.toBeNull();
    expect(open.querySelector("svg.lucide-external-link")).toBeNull();
    expect(open.getAttribute("target")).toBeNull();
  });

  it("reads its title and body, with nothing to type into (TODO-73)", () => {
    render(<TodoDetail todo={todo()} reading={reading()} actions={fakeActions()} />);
    expect(screen.queryByPlaceholderText("Title")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(document.body.textContent).toContain("Its words");
  });

  it("reopens a closed todo through setState", () => {
    const actions = fakeActions();
    const t = todo({ state: "closed", outcome: "done", closedAt: "2026-10-02T00:00:00.000Z" });
    render(<TodoDetail todo={t} reading={reading()} actions={actions} />);
    fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
    expect(actions.setState).toHaveBeenCalledWith(t, "open");
  });

  /* AFK-4707: a close or reopen says its word on the row it acts on until
     afk answers, and a second press sends nothing meanwhile. */
  it("reads Reopening… in place of its actions while the PATCH is out, and sends one", async () => {
    let answer: (r: Response) => void = () => {};
    const patches: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method !== "PATCH") return new Response("{}", { status: 404 });
        patches.push(url);
        return new Promise<Response>((resolve) => (answer = resolve));
      }),
    );
    const changed = vi.fn();
    const { result } = renderHook(() => useTodoActions(changed));
    const t = todo({ state: "closed", outcome: "done", closedAt: "2026-10-02T00:00:00.000Z" });
    render(<TodoDetail todo={t} reading={reading()} actions={result.current} />);
    fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Reopening…"));
    expect(screen.queryByRole("button", { name: "Reopen" })).toBeNull();
    // A second press from anywhere else — a Plan row's menu — sends nothing.
    void result.current.setState(t, "open");
    expect(patches).toHaveLength(1);
    await act(async () => answer(Response.json({})));
    await waitFor(() => expect(screen.getByRole("button", { name: "Reopen" })).toBeTruthy());
    expect(screen.queryByRole("status")).toBeNull();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("unlocks a close whose request never reached afk", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "PATCH" ? Promise.reject(new TypeError("Load failed")) : new Response("{}", { status: 404 }))),
    );
    const { result } = renderHook(() => useTodoActions(() => {}));
    const t = todo();
    render(<TodoDetail todo={t} reading={reading()} actions={result.current} />);
    await act(async () => {
      await result.current.setState(t, "closed", "done").catch(() => {});
    });
    expect(screen.queryByRole("status")).toBeNull();
    // Its failure reads under the title, on the pane as on every row that draws the todo, with no dialog (AFK-11246).
    expect(screen.getByRole("alert").textContent).toBe("Couldn't close it: afk couldn't be reached.");
    expect(window.alert).not.toHaveBeenCalled();
    // The next press on it takes the line away while it is out.
    let answer: (r: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "PATCH" ? new Promise<Response>((r) => (answer = r)) : new Response("{}", { status: 404 }))));
    let again: Promise<void> = Promise.resolve();
    act(() => {
      again = result.current.setState(t, "closed", "done");
    });
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => {
      await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Closing…"));
      answer(Response.json({}));
      await again;
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reads a failed Done on an Ask under its steps, with no dialog and no Close anyway (AFK-11246)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "PATCH" ? Promise.reject(new TypeError("Load failed")) : new Response("{}", { status: 404 }))),
    );
    const ask = todo({ hold: "ask", askSteps: [{ text: "Open the till" }], askTicks: null } as Partial<Todo>);
    render(<TodoDetail todo={ask} reading={reading()} actions={fakeActions()} />);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't close it: afk couldn't be reached.");
    expect({ closeAnyway: screen.queryByRole("button", { name: "Close anyway" }), alerted: vi.mocked(window.alert).mock.calls.length }).toEqual({ closeAnyway: null, alerted: 0 });
    expect(screen.getByRole("button", { name: "Done" })).toHaveProperty("disabled", false);
  });

  it("starts a Do on a parked card through startSession", async () => {
    const actions = fakeActions();
    const t = todo({ onActivityAt: "2026-10-02T00:00:00.000Z" });
    render(<TodoDetail todo={t} reading={reading()} actions={actions} />);
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(actions.startSession).toHaveBeenCalledWith(t, "do", undefined));
  });

  /* AFK-8006: Start lifts a written wait, and the page's read of the todo
     can land while the start's POST is out, before the journey's read
     stops saying it waits. Its Path then reads updating, never a throw. */
  it("draws the page through a ⋯ Start now that lifts a wait, the journey's read behind the todo's", async () => {
    const t = todo({ id: "id-AFK-8006", ref: "AFK-8006", awaits: { kind: "written", condition: "Laurence presses Start" } });
    const journey = { dos: null, landings: [], verify: [], projectedStart: null, releasesHref: "/p/afk/releases", roadmapHref: "/p/afk/plan", standing: { kind: "waiting", on: "awaiting" } };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => (String(url).endsWith(`/api/todos/${t.id}/journey`) ? Response.json(journey) : new Response("{}", { status: 404 }))),
    );
    const page = (parts: { head: ReactNode; actions: ReactNode }) => (
      <div>
        {parts.head}
        {parts.actions}
      </div>
    );
    let answer: () => void = () => {};
    const actions = { ...fakeActions(), startSession: vi.fn(() => new Promise<{ unresumed: boolean }>((resolve) => (answer = () => resolve({ unresumed: false })))) };
    const view = render(<TodoDetail todo={t} reading={reading()} actions={actions} page={page} />);
    expect(await screen.findByText("Laurence presses Start")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "More" })));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Start now" }));
    expect(actions.startSession).toHaveBeenCalledWith(t, "do", undefined);
    // The todo's read lands first: on Activity, its wait lifted.
    view.rerender(<TodoDetail todo={{ ...t, awaits: null, onActivityAt: "2026-10-02T00:00:00.000Z" }} reading={reading()} actions={actions} page={page} />);
    expect(screen.getByText("updating…")).toBeTruthy();
    expect(screen.queryByText("Laurence presses Start")).toBeNull();
    await act(async () => answer());
  });

  /* AFK-3594: Place is a menu of where — the top, after an item, the end,
     or into a milestone — read from the product's Plan when it opens. */
  it("offers Place where the surface places, as a menu of where it goes", async () => {
    const menu = {
      productName: "Dovetail",
      item: null,
      items: [{ key: "epic:e1", kind: "epic", ref: "AFK-9", title: "Docs" }],
      milestones: [{ id: "m1", ref: "AFK-8", title: "The line works" }],
    };
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(menu)));
    try {
      const actions = fakeActions();
      const t = todo();
      render(<TodoDetail todo={t} reading={reading()} actions={actions} places />);
      fireEvent.click(screen.getByRole("button", { name: "Place AFK-1" }));
      expect(await screen.findByText("Place in Dovetail's Plan")).toBeTruthy();
      expect(fetched.mock.calls.map(([url]) => String(url))).toContain(`/api/products/${t.productId}/place?item=${encodeURIComponent(`todo:${t.id}`)}`);
      expect(screen.getByRole("menuitem", { name: "At the top" })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: /After an item/ })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: "The line works" })).toBeTruthy();
      // axe on the open menu, the pane behind it included (done-when 5).
      await expectAccessible(document.body, "TodoDetail, Place's menu open");
      fireEvent.click(screen.getByRole("menuitem", { name: "At the end" }));
      await waitFor(() => expect(actions.placeItem).toHaveBeenCalledWith(t, `todo:${t.id}`, "end"));
      expect(actions.ready).not.toHaveBeenCalled();
    } finally {
      fetched.mockRestore();
    }
  });

  /* AFK-3785: a todo whose epic the reader can't see carries no epic id, so Place names the item by its placing row's opaque key. */
  it("names a hidden epic's item by the key its placing row was sent", async () => {
    const hidden = "hidden:abc";
    const menu = { productName: "Dovetail", item: { key: hidden, kind: "epic", ref: null, title: "An epic on a product you can't see" }, items: [], milestones: [] };
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(menu)));
    try {
      const actions = fakeActions();
      const t = todo({ epicId: null } as Partial<Todo>);
      const placing = { ...NO_PLACING, row: { key: hidden, name: "An epic on a product you can't see", state: "held" as const, place: null } };
      render(<TodoDetail todo={t} reading={reading({ epicHidden: true, placing })} actions={actions} places />);
      fireEvent.click(screen.getByRole("button", { name: /^Place/ }));
      expect(await screen.findByRole("menuitem", { name: "At the end" })).toBeTruthy();
      expect(fetched.mock.calls.map(([url]) => String(url))).toContain(`/api/products/${t.productId}/place?item=${encodeURIComponent(hidden)}`);
      fireEvent.click(screen.getByRole("menuitem", { name: "At the end" }));
      await waitFor(() => expect(actions.placeItem).toHaveBeenCalledWith(t, hidden, "end"));
    } finally {
      fetched.mockRestore();
    }
  });

  /* The trigger is named by the words it shows first (AFK-2088, UX standard): Place +2, then whose. */
  it("names Place +N by what it shows where the todo brings needs", () => {
    const need = (n: number) => ({ ref: `AFK-${10 + n}`, id: `n${n}`, title: `Need ${n}`, state: "open" as const, outcome: null, productId: "p1", productName: "afk" });
    render(<TodoDetail todo={todo()} reading={reading({ placing: { ...NO_PLACING, marks: [need(1), need(2)] } })} actions={fakeActions()} places />);
    expect(screen.getByRole("button", { name: "Place +2, AFK-1 and the 2 it needs" })).toBeTruthy();
  });

  it("offers no Place where the surface does not place", () => {
    render(<TodoDetail todo={todo()} reading={reading()} actions={fakeActions()} />);
    expect(screen.queryByRole("button", { name: "Place AFK-1" })).toBeNull();
  });

  it("reads the todo only with null actions: no title to edit, no Place, no Reopen", () => {
    const { rerender } = render(<TodoDetail todo={todo()} reading={reading()} actions={null} places />);
    expect(screen.queryByPlaceholderText("Title")).toBeNull();
    expect(screen.getByText("A todo")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Place AFK-1" })).toBeNull();
    rerender(<TodoDetail todo={todo({ state: "closed", outcome: "done" })} reading={reading()} actions={null} />);
    expect(screen.queryByRole("button", { name: "Reopen" })).toBeNull();
  });

  it("draws what the reading says: the epic hidden from this reader, named nowhere", () => {
    render(<TodoDetail todo={todo()} reading={reading({ epicHidden: true })} actions={fakeActions()} />);
    expect(screen.getByText("Epic")).toBeTruthy();
  });
});

/* AFK-2289: on Activity the region beside the detail shows the live Verify, so the desk detail drops its button. */
describe("the detail's Verify button", () => {
  const live = reading({
    verify: { round: 1, state: "running", sessionId: "v1", live: true, startedAt: "2026-10-02T00:00:00.000Z", endedAt: null, findings: 0, sessions: 1, startFailedAt: null, startFailures: 0 },
  });

  it("leaves the desk where a session region sits beside it, and stays below lg", () => {
    render(<TodoDetail todo={todo()} reading={live} actions={fakeActions()} sessionBeside />);
    const button = screen.getByRole("button", { name: /Verify · round 1/ });
    expect(button.className.split(" ")).toContain("lg:hidden");
  });

  it("stays at every width on every other surface", () => {
    render(<TodoDetail todo={todo()} reading={live} actions={fakeActions()} />);
    const button = screen.getByRole("button", { name: /Verify · round 1/ });
    expect(button.className.split(" ")).not.toContain("lg:hidden");
  });
});

describe("an ask's or a trust todo's mark (AFK-1837, AFK-3404)", () => {
  it("leads the header with the hold's icon, inert, its hover saying the hold alone", () => {
    render(<TodoDetail todo={todo({ hold: "ask", kind: "proof" })} reading={reading()} actions={fakeActions()} />);
    const mark = screen.getByRole("img", { name: "Ask" });
    expect(mark.getAttribute("title")).toBe("Ask");
    expect(mark.querySelector("svg")!.getAttribute("class")).toContain("text-kind-proof");
    // A hold wears no kind's pill.
    expect(screen.queryByRole("button", { name: /^Kind:/ })).toBeNull();
  });

  it("draws a trust todo's scales grey under its epic's pill", () => {
    const epic = { ref: "AFK-9", title: "An epic", productId: "p1", label: "Epic", colour: "teal", href: "/epics/AFK-9", members: 1, done: 0 } as unknown as TodoReading["epic"];
    render(<TodoDetail todo={todo({ hold: "trust", kind: "feature" })} reading={reading({ epic, amends: "security_lead" })} actions={fakeActions()} />);
    // The mark names the document the reading says it amends (AFK-11181).
    const mark = screen.getByRole("img", { name: "Security standard amendment" });
    expect(mark.querySelector("svg")!.getAttribute("class")).toContain("text-muted-foreground");
  });

  /* AFK-11833. On a product afk doesn't manage, the ops manager's document is its Working agreement. */
  it("names a Working agreement on its mark and its waiting line, where the reading says agreement", () => {
    render(<TodoDetail todo={todo({ hold: "trust", kind: "feature" })} reading={reading({ amends: "ops_manager", agreement: true })} actions={fakeActions()} />);
    expect(screen.getByRole("img", { name: "Working agreement amendment" })).toBeTruthy();
    expect(screen.getByText("Trust · waiting on a Working agreement amendment")).toBeTruthy();
    expect(document.body.textContent).not.toContain("Ops policy");
  });

  it("names the Ops policy on a managed product's, as before", () => {
    render(<TodoDetail todo={todo({ hold: "trust", kind: "feature" })} reading={reading({ amends: "ops_manager" })} actions={fakeActions()} />);
    expect(screen.getByRole("img", { name: "Ops policy amendment" })).toBeTruthy();
    expect(screen.getByText("Trust · waiting on an Ops policy amendment")).toBeTruthy();
    expect(document.body.textContent).not.toContain("Working agreement");
  });

  it("draws a milestone's Flag, and no kind's pill", () => {
    render(<TodoDetail todo={todo({ kind: "feature", milestoneAt: "2026-10-30T00:00:01.000Z" })} reading={reading()} actions={fakeActions()} />);
    expect(screen.getAllByRole("img", { name: "Milestone" }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /^Kind:/ })).toBeNull();
  });
});

/* AFK-9115. The pane's head wraps between its pieces rather than squeezing a badge or pushing ⋯ out. */
describe("the head of a todo's pane at a phone's width", () => {
  it("wraps, and gives the ref's 44pt margin back below lg so no line lies under it", () => {
    render(<TodoDetail todo={todo({ kind: "feature", milestoneAt: "2026-10-30T00:00:01.000Z" })} reading={reading()} actions={fakeActions()} />);
    const ref = screen.getByTitle(/^Open .* on its own$/);
    const head = ref.parentElement!;
    expect(head.className.split(/\s+/)).toContain("flex-wrap");
    expect(ref.className.split(/\s+/)).toContain("max-lg:my-0");
    expect(head.textContent).toContain("milestone");
    expect(screen.getByRole("button", { name: "More" })).toBeTruthy();
  });
});

/* AFK-4028. The pane's incident badge is the shared one, drawn while open and marked. */
describe("the incident badge on a todo's pane", () => {
  it("wears the one incident badge while the todo is open and marked", () => {
    render(<TodoDetail todo={todo({ incident: "stg returns 502", incidentAt: "2026-10-31T00:29:00.000Z" })} reading={reading()} actions={fakeActions()} />);
    const badge = screen.getByText("incident").closest("[title]")!;
    expect(badge.getAttribute("title")).toBe("stg returns 502");
    expect(badge.className).toContain("bg-destructive-badge");
  });

  it("wears none once the todo has closed", () => {
    render(<TodoDetail todo={todo({ state: "closed", outcome: "done", incident: "stg returns 502", incidentAt: "2026-10-31T00:29:00.000Z" })} reading={reading()} actions={null} />);
    expect(screen.queryByText("incident")).toBeNull();
  });
});

describe("a todo's kind (AFK-3404)", () => {
  it("is a mark on the header row, out of the tab order, with no menu behind it", async () => {
    render(<TodoDetail todo={todo({ kind: "defect", kindReason: "The build fails on CI" })} reading={reading()} actions={fakeActions()} />);
    const mark = screen.getByRole("img", { name: "Defect" });
    expect(mark.getAttribute("title")).toBe("afk reads this as a defect: the build fails on CI.");
    expect(mark.closest("button")).toBeNull();
    expect(mark.getAttribute("tabindex")).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "More" })));
    await screen.findByRole("menuitem", { name: "Done" });
    expect(screen.queryByRole("menuitem", { name: "Kind" })).toBeNull();
  });

  it("is a pill above the title whose popover says what afk reads it as, and why", async () => {
    render(<TodoDetail todo={todo({ kind: "research", kindReason: "It ends in a decision" })} reading={reading()} actions={fakeActions()} />);
    const pill = screen.getByRole("button", { name: "Kind: Research. What afk reads this as" });
    expect(pill.textContent).toBe("Research");
    await act(async () => fireEvent.click(pill));
    expect(await screen.findByText("afk reads this as research: it ends in a decision.")).toBeTruthy();
  });

  it("has no pill until afk has read it", () => {
    render(<TodoDetail todo={todo({ kind: null })} reading={reading()} actions={fakeActions()} />);
    expect(screen.queryByRole("button", { name: /^Kind:/ })).toBeNull();
  });
});


// AFK-11146: on a todo on Activity with nothing running, the press reads
// Revive wherever its newest Do can be resumed, and Start where not, with
// Start a fresh Do in the ⋯ beside Revive.
describe("Revive on a todo on Activity", () => {
  // No wait or rest standing, as afk's park leaves it.
  const parked = todo({ onActivityAt: "2026-10-02T00:00:00.000Z", waitOn: null, restAt: null });
  const stalled = reading({ revive: { why: "parked", parked: "stalled" } });
  const need = { ref: "AFK-12", id: "n12", title: "The need", state: "open" as const, outcome: null, productId: "p1", productName: "afk" };
  const needing = (r: TodoReading) => ({ ...r, needs: { ...NO_NEEDS, needs: [need] } as TodoReading["needs"] });

  it("reads Revive with why its Do stopped, and Reviving… while the press is out", async () => {
    let answer: () => void = () => {};
    const actions = { ...fakeActions(), startSession: vi.fn(() => new Promise<{ unresumed: boolean }>((resolve) => (answer = () => resolve({ unresumed: false })))) };
    render(<TodoDetail todo={parked} reading={stalled} actions={actions} />);
    const revive = screen.getByRole("button", { name: "Revive" });
    expect(revive.getAttribute("title")).toBe("afk parked the Do after ten minutes stalled. Revive resumes that conversation; Start a fresh Do in ⋯ begins a new one.");
    fireEvent.click(revive);
    expect(actions.startSession).toHaveBeenCalledWith(parked, "do", { revive: true });
    expect(await screen.findByText("Reviving…")).toBeTruthy();
    await act(async () => answer());
    expect(screen.getByRole("button", { name: "Revive" })).toBeTruthy();
  });

  it("greys no Revive for an unmet need, and offers Start a fresh Do past it under the needs line", async () => {
    const actions = fakeActions();
    render(<TodoDetail todo={parked} reading={needing(stalled)} actions={actions} />);
    expect((screen.getByRole("button", { name: "Revive" }) as HTMLButtonElement).disabled).toBe(false);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "More" })));
    expect(await screen.findByText(/Needs AFK-12 \(open\) done first\. Start a fresh Do begins a Do past it/)).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Start anyway" })).toBeNull();
    const fresh = screen.getByRole("menuitem", { name: "Start a fresh Do" });
    expect(fresh.getAttribute("title")).toBe("Begins a new Do on AFK-1. The parked Do won't come back, and the transcript keeps the conversation readable.");
    fireEvent.click(fresh);
    expect(actions.startSession).toHaveBeenCalledWith(parked, "do", { fresh: true, despiteNeeds: true });
  });

  it("keeps a fresh Start's hold and title where no Do can be resumed, and offers no Start a fresh Do", async () => {
    render(<TodoDetail todo={parked} reading={needing(reading())} actions={fakeActions()} />);
    const start = screen.getByRole("button", { name: "Start" }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    expect(start.getAttribute("title")).toBe("No Do on it can be resumed, so Start begins a new Do session on it.");
    expect(start.parentElement?.getAttribute("title")).toBe("Needs AFK-12 (open) done first — Start anyway is in ⋯");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "More" })));
    expect(await screen.findByRole("menuitem", { name: "Start anyway" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Start a fresh Do" })).toBeNull();
  });

  it("says so where a pressed Revive found its Do couldn't be resumed and a new one started", async () => {
    const actions = { ...fakeActions(), startSession: vi.fn(async () => ({ unresumed: true })) };
    const { rerender } = render(<TodoDetail todo={parked} reading={stalled} actions={actions} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Revive" })));
    const live = reading({ session: { id: "s-new", status: "running", mode: "do", rest: null, asks: 0 } });
    rerender(<TodoDetail todo={parked} reading={live} actions={actions} />);
    expect(screen.getByRole("status").textContent).toBe("The parked Do couldn't be resumed, so a new Do started on AFK-1");
  });

  it("says a paused cell's Revive goes past the pause", () => {
    status = { queue: { cells: [{ id: "cell-1", name: "Fixture cell", pause: { by: "Avery Quinn", at: "2026-10-22T09:00:00.000Z", strength: "todos" } }] } };
    render(<TodoDetail todo={parked} reading={stalled} actions={fakeActions()} />);
    expect(screen.getByRole("button", { name: "Revive" }).getAttribute("title")).toBe("Fixture cell is paused. Revive resumes this Do anyway.");
    expect(screen.getByText("Fixture cell is paused")).toBeTruthy();
  });
});

// AFK-8508: the one cell's pause beside Start waits for the status, and says why where its first read failed.
describe("the paused cell beside Start", () => {
  const parked = todo({ onActivityAt: "2026-10-02T00:00:00.000Z" });
  const paused = { queue: { cells: [{ id: "cell-1", name: "Fixture cell", pause: { by: "Avery Quinn", at: "2026-10-22T09:00:00.000Z", strength: "todos" } }] } };

  it("reads Loading… beside Start until the status answers, then names the paused cell", async () => {
    const { rerender } = render(<TodoDetail todo={parked} reading={reading()} actions={fakeActions()} />);
    // The pause's line is a span beside Start; other reads' Loading… lines are paragraphs (AFK-8506).
    const besideStart = () => screen.queryAllByText("Loading…").filter((e) => e.tagName === "SPAN");
    await screen.findAllByText("Loading…");
    expect(besideStart()).toHaveLength(1);
    expect(screen.queryByText(/is paused/)).toBeNull();
    status = paused;
    rerender(<TodoDetail todo={parked} reading={reading()} actions={fakeActions()} />);
    expect(screen.getByText("Fixture cell is paused")).toBeTruthy();
    expect(besideStart()).toHaveLength(0);
  });

  it("says the status couldn't be read beside Start, muted and as a status, where its first read failed", () => {
    render(
      <StatusFailureContext.Provider value="afk didn't answer.">
        <TodoDetail todo={parked} reading={reading()} actions={fakeActions()} />
      </StatusFailureContext.Provider>,
    );
    const line = screen.getAllByRole("status").find((el) => el.textContent === "afk's status couldn't be read. afk didn't answer.");
    expect(line?.className).toContain("text-muted-foreground");
    expect(line?.closest("button")).toBeNull();
  });
});

// AFK-9161: a phone's summary rows, whose values are drawn only once their
// reads hold, say why under the row, outside its link, where a first read
// failed.
describe("a phone's summary rows where a first read failed", () => {
  const failure = "afk didn't answer in time (HTTP 504).";
  const failed = () => Response.json({ error: failure }, { status: 504 });
  const settled = { mentions: [], work: [], scan: "settled", gaps: [] };

  /**
   * Reads answered by what ends their URL, for a todo of its own ref: the
   * reads' cache outlives a test. Every other read finds nothing.
   */
  function stubReads(answers: Record<string, () => Response | Promise<Response>>) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const hit = Object.entries(answers).find(([end]) => String(url).includes(end));
        return hit ? hit[1]() : new Response("{}", { status: 404 });
      }),
    );
  }
  const never = () => new Promise<Response>(() => {});

  function rows(t: Todo, extra: { behind?: null; behindFailure?: string | null; reading?: TodoReading } = {}) {
    return render(
      <TodoDetail
        todo={t}
        reading={extra.reading ?? reading()}
        actions={fakeActions()}
        behind={extra.behind}
        behindFailure={extra.behindFailure}
        page={(parts) => <div>{parts.phone.rows}</div>}
      />,
    );
  }

  const lineSaying = async (text: string) => {
    const lines = await screen.findAllByRole("status");
    const line = lines.find((l) => l.textContent === text);
    if (!line) throw new Error(`No status reads "${text}": ${lines.map((l) => l.textContent).join(" | ")}`);
    return line;
  };

  it("draws the Path row's line under the row, outside its link, whose name is Path alone", async () => {
    const t = todo({ id: "id-AFK-91611", ref: "AFK-91611" });
    stubReads({ [`/api/todos/${t.id}/journey`]: failed, "/references": () => Response.json(settled) });
    const { container } = rows(t);
    const line = await lineSaying(`The path couldn't be read. ${failure}`);
    expect(line.className).toContain("text-muted-foreground");
    expect(line.closest("a")).toBeNull();
    expect(container.querySelector("a [role=status]")).toBeNull();
    const link = screen.getByRole("link", { name: "Path" });
    expect(link.closest("li")?.contains(line)).toBe(true);
    expect(link.textContent).toBe("Path");
    await expectAccessible(document.body, "TodoDetail phone rows, path read failed");
  });

  it("reads Loading… as the Path row's value, and no line, while the journey is held", async () => {
    const t = todo({ id: "id-AFK-91612", ref: "AFK-91612" });
    stubReads({ [`/api/todos/${t.id}/journey`]: never, "/references": () => Response.json(settled) });
    rows(t);
    const link = screen.getByRole("link", { name: /^Path/ });
    await waitFor(() => expect(link.textContent).toBe("PathLoading…"));
    expect(document.body.textContent).not.toContain("couldn't be read");
  });

  it("draws an ask's Unblocks line under the row, outside its link, named by its label and own needs", async () => {
    const ask = todo({ id: "id-AFK-91613", ref: "AFK-91613", hold: "ask" });
    stubReads({ "/references": () => Response.json(settled) });
    const { container, unmount } = rows(ask, { behind: null, behindFailure: failure });
    const line = await lineSaying(`What it unblocks couldn't be read. ${failure}`);
    expect(line.className).toContain("text-muted-foreground");
    expect(container.querySelector("a [role=status]")).toBeNull();
    const link = screen.getByRole("link", { name: "Unblocks" });
    expect(link.closest("li")?.contains(line)).toBe(true);
    expect(link.contains(line)).toBe(false);
    await expectAccessible(document.body, "TodoDetail phone rows, unblocks read failed");
    unmount();
    // With needs of its own, the row keeps the count it knows.
    const need = { ref: "AFK-10", id: "n1", title: "A need", state: "open" as const, outcome: null, productId: "p1", productName: "afk" };
    const needing = reading({ needs: { ...NO_NEEDS, needs: [need] } as TodoReading["needs"] });
    rows(ask, { behind: null, behindFailure: failure, reading: needing });
    const own = screen.getByRole("link", { name: /^Needs/ });
    expect(own.textContent).toBe("Needs1 · unblocks");
    expect(own.querySelector("[role=status]")).toBeNull();
    expect(own.closest("li")?.contains(await lineSaying(`What it unblocks couldn't be read. ${failure}`))).toBe(true);
  });

  it("reads Loading… as an ask's Unblocks value, and no line, while Behind it is held", async () => {
    const ask = todo({ id: "id-AFK-91614", ref: "AFK-91614", hold: "ask" });
    stubReads({ "/references": () => Response.json(settled) });
    rows(ask, { behind: null, behindFailure: null });
    const link = screen.getByRole("link", { name: /^Unblocks/ });
    await waitFor(() => expect(link.textContent).toBe("UnblocksLoading…"));
    expect(document.body.textContent).not.toContain("What it unblocks couldn't be read");
  });

  it("draws the references' line in an item of the group where their read failed", async () => {
    const t = todo({ id: "id-AFK-91615", ref: "AFK-91615" });
    stubReads({ [`/api/todos/${t.ref}/references`]: failed });
    const { container } = rows(t);
    const line = await lineSaying(`Mentioned in and Work couldn't be read. ${failure}`);
    expect(line.className).toContain("text-muted-foreground");
    expect(line.parentElement?.tagName).toBe("LI");
    expect(line.closest("ul")).toBeTruthy();
    expect(line.closest("a")).toBeNull();
    expect(container.querySelector("a [role=status]")).toBeNull();
    expect(screen.queryByRole("link", { name: /^Mentioned in/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /^Work/ })).toBeNull();
    await expectAccessible(document.body, "TodoDetail phone rows, references read failed");
  });

  it("draws nothing of the references while their read is held", async () => {
    const t = todo({ id: "id-AFK-91616", ref: "AFK-91616" });
    stubReads({ [`/api/todos/${t.ref}/references`]: never, [`/api/todos/${t.id}/spend`]: never });
    rows(t);
    await screen.findByRole("link", { name: /^Path/ });
    expect(screen.queryByRole("link", { name: /^Mentioned in/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /^Work/ })).toBeNull();
    expect(document.body.textContent).not.toContain("couldn't be read");
  });

  it("draws the spend's line under the Work row, outside its link, where Work draws", async () => {
    const t = todo({ id: "id-AFK-91617", ref: "AFK-91617" });
    stubReads({ "/references": () => Response.json({ ...settled, scan: "running" }), [`/api/todos/${t.id}/spend`]: failed });
    const { container } = rows(t);
    const line = await lineSaying(`The spend couldn't be read. ${failure}`);
    expect(line.className).toContain("text-muted-foreground");
    const work = screen.getByRole("link", { name: /^Work/ });
    expect(work.contains(line)).toBe(false);
    expect(work.closest("li")?.contains(line)).toBe(true);
    expect(container.querySelector("a [role=status]")).toBeNull();
    await expectAccessible(document.body, "TodoDetail phone rows, spend read failed under Work");
  });

  it("draws the spend's line in an item of its own where no Work row draws", async () => {
    const t = todo({ id: "id-AFK-91618", ref: "AFK-91618" });
    stubReads({ "/references": () => Response.json(settled), [`/api/todos/${t.id}/spend`]: failed });
    const { container } = rows(t);
    const line = await lineSaying(`The spend couldn't be read. ${failure}`);
    expect(line.parentElement?.tagName).toBe("LI");
    expect(line.closest("a")).toBeNull();
    expect(container.querySelector("a [role=status]")).toBeNull();
    expect(screen.queryByRole("link", { name: /^Work/ })).toBeNull();
    await expectAccessible(document.body, "TodoDetail phone rows, spend read failed alone");
  });
});

describe("a todo pane's reads that fail (AFK-8509)", () => {
  afterEach(() => vi.useRealTimers());

  it.each(FAILURES)("fed $name, its designs say why where they go, and draw once a read answers", async ({ reply, words }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let failing = true;
    const design = { id: "d1", title: "Fixture board", version: 1, latest: 1, pinned: false, board: null, boards: 1, still: null, href: "/designs/d1", updatedAt: "2026-10-01T00:00:00.000Z" };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.startsWith("/api/designs?") ? (failing ? reply() : Response.json({ designs: [design] })) : new Response("{}", { status: 404 }),
      ),
    );
    render(<TodoDetail todo={todo()} reading={reading()} actions={fakeActions()} />);
    expectFailureLine((await screen.findAllByText(`This todo's designs couldn't be read. ${words}`))[0]);
    failing = false;
    await aMinuteOn();
    expect(await screen.findByText("Fixture board")).toBeTruthy();
    expect(screen.queryByText(/designs couldn't be read/)).toBeNull();
  });

  it("names a failed read of the rest of the pane This todo", async () => {
    vi.stubGlobal("fetch", vi.fn(FAILURES[0].reply));
    const { body: _body, ...lean } = todo({ ref: "AFK-8509-lean", id: "id-lean" });
    render(<TodoDetail todo={lean as never} actions={fakeActions()} />);
    const line = await screen.findByText(`This todo couldn't be read. ${FAILURES[0].words}`);
    expectFailureLine(line);
  });
});

// AFK-13961: Revive's title on a Do parked on a stored question names whose answer, as the path reads it for its reader.
describe("Revive's title on a Do parked on a stored question", () => {
  const parked = todo({ id: "id-AFK-31", ref: "AFK-31", onActivityAt: "2026-10-02T00:00:00.000Z", waitOn: { kind: "card" }, restAt: null });
  const journeyOf = (whom: { id: string; name: string } | null) => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      String(url).endsWith("/api/todos/id-AFK-31/journey")
        ? Response.json({ dos: null, landings: [], verify: [], projectedStart: null, releasesHref: "/r", roadmapHref: "/p", whom })
        : new Response("{}", { status: 404 }),
    ));
  };
  const titleAs = async (reader: { id: string; name: string }, whose: RegExp) => {
    render(
      <YouProvider you={{ ...reader, signIn: "x@github", signOut: "/sign-out" }}>
        <TodoDetail todo={parked} reading={reading({ revive: { why: "wait" } })} actions={fakeActions()} />
      </YouProvider>,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Revive" }).getAttribute("title")).toMatch(whose));
  };

  it("reads your answer to its person, their name to anyone else, and an answer where nobody is named", async () => {
    journeyOf({ id: "p-bo", name: "Bo Lind" });
    await titleAs({ id: "p-bo", name: "Bo Lind" }, /^The Do is parked waiting on your answer in the Inbox\./);
    cleanup();
    await titleAs({ id: "p-jo", name: "Jo Park" }, /^The Do is parked waiting on Bo Lind's answer in the Inbox\./);
  });

  it("reads an answer where nobody is named or owns it", async () => {
    journeyOf(null);
    await titleAs({ id: "p-jo", name: "Jo Park" }, /^The Do is parked waiting on an answer in the Inbox\./);
  });
});
