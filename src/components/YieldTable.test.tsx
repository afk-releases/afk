// @vitest-environment jsdom
//
// AFK-172. A yield table is where a run of todos is launched from, one press
// per row — and a row whose todo needs another done first offered Start as if
// nothing held it, for the server to refuse. Since AFK-254 the press is Ready,
// which names those needs instead. An epic's pane draws it now (AFK-208); it was an
// exploration's yield on Activity until AFK-216.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExplorationYield, Todo, TodoNeed, TodoPlacing } from "@/lib/domain/todos";
import { yieldPlacing } from "@/lib/todo-reading";
import { YieldTable } from "./YieldTable";
import { useTodoActions } from "./useTodoActions";
import { expectAccessible } from "./test-a11y";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn() }),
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

function need(ref: string, state: TodoNeed["state"], outcome: TodoNeed["outcome"] = null): TodoNeed {
  return {
    ref,
    id: `id-${ref}`,
    title: `${ref}'s title`,
    state,
    outcome,
    productId: "p1",
    productName: "afk",
  };
}

/**
 * A yield row, its placing as the list sends it (AFK-1773): the closure
 * counted, and kept whole as its pane reads it, for the row's Place to read.
 */
function row(filed: Todo, needs: TodoNeed[] = [], over: Partial<TodoPlacing> = {}): ExplorationYield {
  const whole = placing(over);
  panes.set(filed.ref, whole);
  return { todo: filed, product: { id: "p1", name: "afk" }, href: null, line: null, live: false, needs, placing: yieldPlacing(whole, needs) };
}

/** A todo's placing (AFK-1184): outside every order unless the test says. */
function placing(over: Partial<TodoPlacing> = {}): TodoPlacing {
  return { row: null, queued: false, stopped: false, marks: [], blockedBy: [], stalled: false, ...over };
}

/** Each row's whole placing, as `GET /api/todos/[ref]` answers its pane. */
const panes = new Map<string, TodoPlacing>();

/** The server: a todo's pane, read when a row's Place is used, and every write an ok. */
async function served(url: string, init?: RequestInit) {
  const ref = decodeURIComponent(url.match(/^\/api\/todos\/([^/?]+)$/)?.[1] ?? "");
  if (!init?.method && panes.has(ref)) {
    return { ok: true, status: 200, json: async () => ({ todo: todo(ref, ""), placing: panes.get(ref) }) };
  }
  return { ok: true, status: 200, json: async () => ({}) };
}

/** The table as a host draws it: its own actions, starting in place. */
function Table({ rows, placing = true }: { rows: ExplorationYield[]; placing?: boolean }) {
  const actions = useTodoActions(() => {}, undefined, { openStarted: false });
  return <YieldTable rows={rows} showProduct={() => false} actions={actions} placing={placing} />;
}

/** The first button in the one row with this title — each row draws its band twice, for desk and phone. */
function readyIn(title: string): HTMLButtonElement {
  const r = screen.getAllByRole("row").find((el) => el.textContent?.includes(title));
  return r!.querySelector("button") as HTMLButtonElement;
}

function readiesPosted(): { url: string; body: unknown }[] {
  return (vi.mocked(fetch).mock.calls as unknown as [string, RequestInit | undefined][])
    .filter(([url, init]) => init?.method === "POST" && url.endsWith("/place"))
    .map(([url, init]) => ({ url, body: JSON.parse(init!.body as string) }));
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(served));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// AFK-254: a row's press is Ready, which names the needs that come with it
// rather than greying while one is unmet; the needs mark still says them.
describe("a yield row whose todo needs another done first", () => {
  it("offers Place +N and places the needs with it, and says what it needs", async () => {
    const held = row(todo("AFK-2", "Held on an open need"), [need("AFK-1", "open")], { marks: [need("AFK-1", "open")] });
    render(<Table rows={[held, row(todo("AFK-3", "Nothing holds it"))]} />);

    const plus = readyIn("Held on an open need");
    expect(plus.textContent).toBe("+1");
    expect(plus.disabled).toBe(false);
    expect(screen.getAllByTitle("Needs AFK-1 (open) done first").length).toBeGreaterThan(0);
    fireEvent.click(plus);
    await waitFor(() =>
      expect(readiesPosted()).toEqual([{ url: "/api/todos/id-AFK-2/place", body: { with: ["AFK-1"] } }]),
    );

    expect(readyIn("Nothing holds it").getAttribute("aria-label")).toBe("Place AFK-3");
  });

  /* AFK-12885: until then a need closed as won't do disabled the row's Place. */
  it("can be placed behind a need closed as won't do, as one whose need is done can", () => {
    const abandoned = row(todo("AFK-4", "Needs abandoned work"), [need("AFK-1", "closed", "wont_do")], {
      blockedBy: [{ ...need("AFK-1", "closed", "wont_do"), why: "won't do" }],
    });
    render(<Table rows={[abandoned, row(todo("AFK-5", "Its need landed"), [need("AFK-1", "closed", "done")])]} />);

    expect(readyIn("Needs abandoned work").disabled).toBe(false);
    expect(screen.getAllByTitle("Needs AFK-1 (won't do) done first").length).toBeGreaterThan(0);

    const free = readyIn("Its need landed");
    expect(free.disabled).toBe(false);
    expect(screen.queryAllByLabelText("Needs")).toHaveLength(2);
  });

  /* AFK-12976: until then the title said a person decides a scheduled need. */
  it("titles a row behind a scheduled need by its day before its caret is read, and names a decision only beside one that takes it", async () => {
    const scheduled = { ...need("AFK-11", "open"), why: "scheduled" as const };
    const iced = { ...need("AFK-12", "open"), why: "iced" as const };
    render(
      <Table
        rows={[
          row(todo("AFK-13", "Behind its day"), [need("AFK-11", "open")], { blockedBy: [scheduled] }),
          row(todo("AFK-14", "Behind both"), [need("AFK-11", "open"), need("AFK-12", "open")], { blockedBy: [scheduled, iced] }),
        ]}
      />,
    );
    expect(readyIn("Behind its day").title).toBe(
      "Place. It starts once each need marked under the caret comes back on the day set for it, or a person surfaces it sooner; placing leaves them as they are.",
    );
    expect(readyIn("Behind both").title).toBe(
      "Place. It starts once a person decides each need marked under the caret, and each scheduled one's day comes; placing leaves them as they are.",
    );

    const caret = screen.getAllByRole("button", { name: "What comes with it" })[0];
    fireEvent.pointerDown(caret);
    fireEvent.click(caret);
    expect(
      await screen.findByText("Placed, it starts once each need marked here comes back on the day set for it, or a person surfaces it sooner; placing leaves them as they are."),
    ).toBeTruthy();
  });

  it("marks a stalled queued row's needs in peach", () => {
    const stalled = row(todo("AFK-9", "Ready, but stuck"), [need("AFK-1", "open")], {
      queued: true,
      marks: [need("AFK-1", "open")],
      stalled: true,
    });
    render(<Table rows={[stalled]} />);
    const mark = screen.getAllByTitle("Needs AFK-1 (open) done first")[0];
    expect(mark.className).toContain("text-warning");
    expect(readyIn("Ready, but stuck").getAttribute("aria-pressed")).toBe("true");
  });

  // AFK-1773: what stalls it can be further down the chain than its own needs.
  it("marks it peach where the stall is further down its chain", () => {
    const deep = { ...need("AFK-30", "open"), why: "iced" as const };
    render(<Table rows={[row(todo("AFK-31", "Stuck further down"), [need("AFK-32", "open")], { queued: true, blockedBy: [deep], stalled: true })]} />);
    expect(screen.getAllByTitle("Needs AFK-32 (open) done first")[0].className).toContain("text-warning");
  });

  // AFK-1773: a row counts what comes along, and reads it from its pane on use.
  it("counts what comes along, and lists it under the caret once read", async () => {
    const chain = [need("AFK-21", "open"), need("AFK-22", "open")];
    render(<Table rows={[row(todo("AFK-20", "On a chain"), [chain[0]], { marks: chain })]} />);
    expect(readyIn("On a chain").textContent).toBe("+2");
    const caret = screen.getAllByRole("button", { name: "What comes with it" })[0];
    fireEvent.pointerDown(caret);
    fireEvent.click(caret);
    expect(await screen.findByText("AFK-22's title")).toBeTruthy();
  });
});

// AFK-256. An epic is not started, so an unstarted row says only that it is
// off Activity, Ready or not, and every press is ghost so the pane's own
// button is the one filled.
describe("a yield row in an epic", () => {
  const rows = () => [
    row(todo("AFK-6", "Ready and waiting"), [], { queued: true }),
    row(todo("AFK-7", "A need holds it"), [need("AFK-6", "open")]),
    row(todo("AFK-8", "Next in line")),
  ];

  it("reads not on Activity on every unstarted row, and every press is ghost", () => {
    render(<Table rows={rows()} />);

    const text = (title: string) =>
      screen.getAllByRole("row").find((el) => el.textContent?.includes(title))!.textContent;
    for (const title of ["Ready and waiting", "A need holds it", "Next in line"]) {
      expect(text(title)).toContain("not on Activity");
    }
    expect(screen.queryAllByText(/waiting for a slot|waiting on its needs/)).toHaveLength(0);
    for (const title of ["Ready and waiting", "A need holds it", "Next in line"]) {
      expect(readyIn(title).className).not.toContain("bg-primary ");
    }
  });
});

// AFK-563: a row on Activity says the card's own word, from the one shared
// map, and spells the two its missing ground would have said.
describe("a yield row on Activity", () => {
  const on = (
    ref: string,
    title: string,
    state: NonNullable<ExplorationYield["line"]>["state"],
    word: NonNullable<ExplorationYield["line"]>["word"],
  ) => ({ ...row(todo(ref, title)), line: { column: "building" as const, state, word } });

  it("says the card's word in the card's colour, and working where no word is", () => {
    render(
      <Table
        rows={[
          on("AFK-11", "Waiting row", "waiting", "waiting"),
          on("AFK-12", "Resting row", "parked", "resting"),
          on("AFK-13", "Compacting row", "working", "compacting"),
          on("AFK-14", "Working row", "working", null),
          on("AFK-15", "Asking row", "needs_you", null),
        ]}
      />,
    );
    const word = (text: string) => screen.getAllByText(`· ${text}`)[0];
    expect(word("waiting").className).toContain("text-muted-foreground");
    expect(word("resting").className).toContain("text-muted-foreground");
    expect(word("compacting").className).toContain("text-muted-foreground");
    expect(word("working").className).toContain("text-primary");
    expect(word("needs you").className).toContain("text-warning");
    // The column word is the board's own (AFK-573).
    expect(screen.getAllByText(/^Building/).length).toBeGreaterThan(0);
  });
});

// AFK-2804: held to axe at landing (Q8), with a held row, a free one and one on Activity.
describe("a yield table", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(
      <Table
        rows={[
          row(todo("AFK-2", "Held on an open need"), [need("AFK-1", "open")], { marks: [need("AFK-1", "open")] }),
          row(todo("AFK-3", "Nothing holds it")),
          { ...row(todo("AFK-4", "On Activity")), line: { column: "building", state: "working", word: null } },
        ]}
      />,
    );
    await expectAccessible(document.body, "YieldTable");
  });
});

// AFK-1186: Backlog is read only, so its epic pane's members carry no Place.
describe("a yield table on Backlog", () => {
  it("offers no member a Place", () => {
    render(<Table rows={[row(todo("AFK-6", "Placeable elsewhere"))]} placing={false} />);
    expect(screen.queryAllByLabelText("Place AFK-6")).toHaveLength(0);
  });
});

// AFK-11246: a row's Place or Thaw that afk never answers reads on the row,
// under the press where its word stood, desk and phone, never in alert().
describe("a yield row whose press fails", () => {
  /** The server, unreachable for every write: a refused press's words come from the client. */
  function unreachable(url: string, init?: RequestInit) {
    return init?.method ? Promise.reject(new TypeError("Failed to fetch")) : served(url, init);
  }

  it.each([
    ["Place", row(todo("AFK-3", "Nothing holds it")), "Could not place AFK-3: afk couldn't be reached."],
    [
      "Thaw",
      row(todo("AFK-40", "An iced row"), [], { row: { key: "todo:id-AFK-40", name: "AFK-40, filed by hand", state: "iced", place: null } }),
      "Could not thaw AFK-40's row: afk couldn't be reached.",
    ],
  ])("says a failed %s under the press, in both bands", async (_press, filed, words) => {
    vi.stubGlobal("fetch", vi.fn(unreachable));
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    render(<Table rows={[filed]} />);

    fireEvent.click(readyIn(filed.todo.title));
    await screen.findAllByRole("alert");
    const lines = screen.getAllByRole("alert");
    expect({
      words: lines.map((l) => l.textContent),
      besidePress: lines.map((l) => !!l.closest('[role="cell"]')?.querySelector("button")),
      alerted: alert.mock.calls.length,
    }).toEqual({ words: [words, words], besidePress: [true, true], alerted: 0 });
  });
});
