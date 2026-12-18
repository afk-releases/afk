// @vitest-environment jsdom
//
// A todo's buttons are the board's one irreversible act: each starts a session
// on that todo. Until the POST returns there is no session for the "In flight"
// marker to report, so the strip itself has to hold the door — a second press
// in that window would start a second session on the same piece of intent, two
// agents shaping it in different directions.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocMeta } from "@/lib/domain/documents";
import type { EpicSummary, ProductTodoMaps } from "@/lib/domain/route-contracts";
import type { ExplorationYield, ProductEpic, Todo, TodoCreator, TodoEpic, TodoFiledBySession, TodoKind, TodoNeed } from "@/lib/domain/todos";
import TodoBoard from "./TodoBoard";
import { useClosedHalf } from "./ProductTodosTab";
import { aMinuteOn, expectFailureLine, FAILURES } from "./test-failures";
import { YouProvider } from "./you-context";
import { stubViewport } from "./test-viewport";
import type { TodoPlacing } from "@/lib/domain/todos";
import { yieldPlacing } from "@/lib/todo-reading";
import { epicPlace } from "@/lib/place-steps";
import { expectAccessible } from "./test-a11y";
import { momentWords } from "@/lib/moment-words";

/** A todo's placing (AFK-1184): outside every order unless the test says. */
function placing(over: Partial<TodoPlacing> = {}): TodoPlacing {
  return { row: null, queued: false, stopped: false, marks: [], blockedBy: [], stalled: false, ...over };
}

// The board's selections live in the URL, so the tests need a URL that
// behaves like the one the app runs against. Next patches history so a
// replaceState re-renders every useSearchParams reader; jsdom does not, so
// that patch is stood in for here — without it nothing the board writes
// (the todo in the path, ?doc=) could ever be read back.
const url = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    snapshot: () => window.location.search,
    path: () => window.location.pathname,
    notify: () => listeners.forEach((fn) => fn()),
  };
});

const nativeReplaceState = window.history.replaceState.bind(window.history);
window.history.replaceState = ((...args: Parameters<History["replaceState"]>) => {
  nativeReplaceState(...args);
  url.notify();
}) as History["replaceState"];
const nativePushState = window.history.pushState.bind(window.history);
window.history.pushState = ((...args: Parameters<History["pushState"]>) => {
  nativePushState(...args);
  url.notify();
}) as History["pushState"];

vi.mock("next/navigation", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useSearchParams: () =>
      new URLSearchParams(useSyncExternalStore(url.subscribe, url.snapshot, url.snapshot)),
    usePathname: () => useSyncExternalStore(url.subscribe, url.path, url.path),
    useRouter: () => ({ back: vi.fn() }),
  };
});

const DO_TITLE =
  "Start a session that grills, implements in its own worktree, lands and closes it";

function todo(
  ref: string,
  title: string,
  creator: TodoCreator | null = null,
  kind: TodoKind | null = null,
): Todo {
  return {
    id: `id-${ref}`,
    ref,
    productId: "p1",
    title,
    body: "",
    state: "open",
    outcome: null,
    creator,
    creatorSessionId: null,
    filerPart: null,
    kind,
    size: null,
    landsCode: null,
    kindAt: null,
    kindReason: null,
    kindModel: null,
    createdAt: "2026-08-28T00:00:00.000Z",
    // Exactly equal, as the store guarantees for an untouched row — the
    // byline reads strict inequality as "edited", so this is the quiet state.
    updatedAt: "2026-08-28T00:00:00.000Z",
    rankedAt: "2026-08-28T00:00:00.000Z",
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

function doc(id: string, title: string): DocMeta {
  return {
    acceptedAt: null,
    id,
    productId: null,
    clientId: null,
    todoId: "id-TODO-1",
    sessionId: null,
    creatorSessionId: null,
    roleJob: null,
    record: false,
    plan: false,
    artefact: false,
    title,
    description: "",
    folder: "",
    createdAt: "2026-08-28T00:00:00.000Z",
    updatedAt: "2026-08-28T00:00:00.000Z",
  };
}

/** The board with one todo, nothing in flight and nothing attached. */
function board(props: Partial<React.ComponentProps<typeof TodoBoard>> = {}) {
  return (
    <TodoBoard
      productId="p1"
      base="/t"
      todos={[todo("TODO-1", "The top todo")]}
      todoSessions={{}}
      todoDocs={{}}
      todoFiledBy={{}}
      todoNeeds={{}}
      todosClassifying={[]}
      epics={[]}
      todoEpic={{}}
      onChanged={() => {}}
      {...props}
    />
  );
}

/**
 * The epic `/api/epics/[id]` answers with, where a test has one: the board's
 * containers carry only an epic's counts, and its pane reads it whole
 * (AFK-724).
 */
let servedEpic: ProductEpic | null = null;

/** A stubbed fetch that answers an epic's read with `servedEpic`, and the rest as `fallback` does. */
function epicAware(fallback: (url: string, init?: RequestInit) => Promise<unknown>) {
  return async (url: string, init?: RequestInit) =>
    servedEpic && url.startsWith("/api/epics/")
      ? { ok: true, json: async () => servedEpic }
      : fallback(url, init);
}

/** An epic as the board's container is sent it. */
function summaryOf({ body: _b, acceptance: _a, ...epic }: ProductEpic): EpicSummary {
  return {
    id: epic.id,
    ref: epic.ref,
    productId: epic.productId,
    title: epic.title,
    label: epic.label,
    colour: epic.colour,
    creatorSessionId: epic.creatorSessionId,
    createdAt: epic.createdAt,
    updatedAt: epic.updatedAt,
    productName: epic.productName,
    progress: epic.progress,
  };
}

/** Serve this epic's pane, and give the board its container. */
function serving(epic: ProductEpic): EpicSummary[] {
  servedEpic = epic;
  return [summaryOf(epic)];
}

beforeEach(() => {
  window.history.replaceState(null, "", "/t");
  // jsdom has no layout, so it has no scrollIntoView; the board calls it to
  // bring a URL-named attachment into view.
  Element.prototype.scrollIntoView = vi.fn();
  servedEpic = null;
  vi.stubGlobal("fetch", vi.fn(epicAware(async () => ({ ok: true, json: async () => ({}) }))));
  // A desktop: selecting is a replace, not a drill-in.
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  // The closed half is windowed (AFK-725), and virtua needs a viewport.
  stubViewport();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Let the windowed closed half mount its rows: virtua lays out a tick after its first render. */
async function windowed() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/**
 * What the board actually asked the server for.
 *
 * The pane's acts went through an `onStart` prop until AFK-85 and now go
 * through `useTodoActions`, which is shared with Activity — so the assertion
 * that a press starts the right thing has to be made against the request,
 * which is the only thing both surfaces have in common.
 */
function posted(): { url: string; method: string; body: Record<string, unknown> }[] {
  return (vi.mocked(fetch).mock.calls as unknown as [string, RequestInit | undefined][])
    // A fetch with no method is a GET, such as a read carrying only its signal (AFK-9351).
    .filter(([, init]) => init && (init.method ?? "GET") !== "GET")
    // Every rendered view opens the live channel, and its door is a POST
    // (AFK-274) — a request the board makes to *listen*, not an act anyone
    // pressed a button for.
    .filter(([url]) => url !== "/api/terminal/ticket")
    .map(([url, init]) => ({
      url,
      method: init!.method ?? "POST",
      body: init!.body ? JSON.parse(init!.body as string) : {},
    }));
}

/** The modes the board asked to start, in order. */
function startedModes(): unknown[] {
  return posted()
    .filter((r) => r.url.endsWith("/sessions"))
    .map((r) => r.body.mode);
}

/**
 * Start now and the acts that end something live behind the pane's `⋯`,
 * and only Ready — or Start, on a parked card — sits beside it (AFK-154,
 * AFK-254). Opening it is what the tests have to do that
 * a user does.
 */
async function openMoreMenu() {
  fireEvent.click(screen.getByLabelText("More"));
  await waitFor(() => expect(screen.getAllByRole("menuitem").length).toBeGreaterThan(0));
}

/** The open menu's items, as the user reads them. */
function menuItems(): string[] {
  return screen.getAllByRole("menuitem").map((el) => el.textContent ?? "");
}

/*
 * AFK-153. A scheduled todo is off Open until its day, so the board has a
 * third half for it — drawn only while something is in it — and the pane's
 * `⋯` is where a day is set, changed, or taken off.
 */

/** The epic's pane is open with its title: read in the pane, never typed into (TODO-73). */
async function epicPaneOpen(title: string) {
  await waitFor(() =>
    expect(screen.getAllByText(title).some((el) => el.closest("[class*='@container']") !== null)).toBe(true),
  );
}

describe("a scheduled todo on the board", () => {
  const scheduledFor = (ref: string, title: string, day: string): Todo => ({
    ...todo(ref, title),
    surfacesOn: day,
  });
  const three = [
    todo("TODO-1", "The top todo"),
    scheduledFor("TODO-2", "Later one", "2999-12-01"),
    scheduledFor("TODO-3", "Sooner one", "2999-01-01"),
  ];

  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(board());
    await expectAccessible(document.body, "TodoBoard");
  });

  it("draws no Scheduled chip while nothing is scheduled", () => {
    render(board());
    expect(screen.queryByText("Scheduled")).toBeNull();
  });

  it("keeps scheduled todos off Open, and lists them soonest first under Scheduled", async () => {
    render(board({ todos: three }));
    expect(screen.queryByText("Sooner one")).toBeNull();
    // A glyph on the strip (AFK-402): the word is its name, not its text.
    fireEvent.click(screen.getByRole("button", { name: /^Scheduled \d+$/ }));
    // The selected todo's title also renders in the pane, so the rows' order
    // is read off where each title first appears — the list comes first.
    await waitFor(() => {
      const texts = screen.getAllByText(/^(Sooner|Later) one$/).map((el) => el.textContent);
      expect(texts).toContain("Later one");
      expect(texts.indexOf("Sooner one")).toBeLessThan(texts.indexOf("Later one"));
    });
    // Its own line under the byline, not a badge in the header (AFK-215).
    expect(screen.getByText(/^Surfaces 1 Jan 2999 · /)).toBeTruthy();
  });

  /* A pasted ref lands on the thing it names, whichever half that is. */
  it("follows a named scheduled todo to Scheduled, and offers its day's acts", async () => {
    window.history.replaceState(null, "", "/t/TODO-3");
    render(board({ todos: three }));
    await openMoreMenu();
    expect(menuItems()).toEqual([
      "Start now",
      "Make it a milestone",
      "Surface now",
      "Change date…",
      "Done",
      "Won't do",
    ]);
    fireEvent.click(screen.getByText("Surface now"));
    await waitFor(() =>
      expect(posted()).toContainEqual({
        url: "/api/todos/id-TODO-3",
        method: "PATCH",
        body: { surfacesOn: null },
      }),
    );
  });

  it("schedules an open todo for the day picked in Schedule…", async () => {
    render(board());
    await openMoreMenu();
    fireEvent.click(screen.getByText("Schedule…"));
    const input = await waitFor(() => {
      const found = document.querySelector<HTMLInputElement>('input[type="date"]');
      expect(found).not.toBeNull();
      return found!;
    });
    fireEvent.change(input, { target: { value: "2999-08-11" } });
    fireEvent.click(screen.getByRole("button", { name: "Schedule" }));
    await waitFor(() =>
      expect(posted()).toContainEqual({
        url: "/api/todos/id-TODO-1",
        method: "PATCH",
        body: { surfacesOn: "2999-08-11" },
      }),
    );
  });
});

/*
 * AFK-201. An iced todo is off Open with no day, so the board has a fourth
 * half for it, between Open and Scheduled and drawn only while something is
 * iced; Ice and Thaw are in the pane's `⋯`, beside Schedule….
 */
describe("an iced todo on the board", () => {
  const icedAs = (ref: string, title: string): Todo => ({
    ...todo(ref, title),
    icedAt: "2026-09-01T00:00:00.000Z",
  });
  const three = [
    todo("TODO-1", "The top todo"),
    icedAs("TODO-2", "Upper iced"),
    icedAs("TODO-3", "Lower iced"),
  ];

  it("draws no Icebox chip while nothing is iced", () => {
    render(board());
    expect(screen.queryByText("Icebox")).toBeNull();
  });

  it("keeps iced todos off Open, and lists them in the order they arrive under the Icebox", async () => {
    render(board({ todos: three }));
    expect(screen.queryByText("Upper iced")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Icebox \d+$/ }));
    await waitFor(() => {
      const texts = screen.getAllByText(/^(Upper|Lower) iced$/).map((el) => el.textContent);
      expect(texts).toContain("Lower iced");
      expect(texts.indexOf("Upper iced")).toBeLessThan(texts.indexOf("Lower iced"));
    });
    expect(screen.getAllByText(/^iced ·/).length).toBeGreaterThan(0);
  });

  it("falls back to Open from a link to an empty Icebox, and says so in its URL (AFK-2722)", async () => {
    window.history.replaceState(null, "", "/t?todos=iced&from=link");
    render(board());
    expect(screen.getAllByText("The top todo").length).toBeGreaterThan(0);
    await waitFor(() => expect(window.location.search).toBe("?from=link"));
  });

  it("keeps a link to the Icebox while it holds a todo", async () => {
    window.history.replaceState(null, "", "/t?todos=iced");
    render(board({ todos: three }));
    await waitFor(() => expect(screen.getAllByText(/^(Upper|Lower) iced$/).length).toBeGreaterThan(0));
    expect(window.location.search).toBe("?todos=iced");
  });

  it("thaws a named iced todo from its ⋯", async () => {
    window.history.replaceState(null, "", "/t/TODO-2");
    render(board({ todos: three }));
    await openMoreMenu();
    expect(menuItems()).toEqual([
      "Start now",
      "Make it a milestone",
      "Thaw",
      "Schedule…",
      "Done",
      "Won't do",
    ]);
    fireEvent.click(screen.getByText("Thaw"));
    await waitFor(() =>
      expect(posted()).toContainEqual({
        url: "/api/todos/id-TODO-2",
        method: "PATCH",
        body: { iced: false },
      }),
    );
  });

  /* A parked card offers no Ice: its menu is held below, in "the todo's buttons". */
  it("ices an open todo", async () => {
    render(board());
    await openMoreMenu();
    fireEvent.click(screen.getByText("Ice"));
    await waitFor(() =>
      expect(posted()).toContainEqual({
        url: "/api/todos/id-TODO-1",
        method: "PATCH",
        body: { iced: true },
      }),
    );
  });
});

describe("the todo's buttons", () => {
  const parked: Todo = {
    ...todo("TODO-1", "The top todo"),
    onActivityAt: "2026-08-29T00:00:00.000Z",
  };
  const running = { id: "s1", status: "running", mode: "do", rest: null, asks: 0 } as const;

  /* One filled button, and it queues the todo for the sweep (AFK-254); a Do
     now is the ⋯'s first item, past the cap. */
  /* AFK-3594: the one filled button opens Place's menu, where the press is; placed, the menu also takes it out. */
  it("places its item from the one filled button's menu, and takes it out again", async () => {
    render(board());
    fireEvent.click(screen.getByRole("button", { name: "Place TODO-1" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "At the end" }));
    await waitFor(() =>
      expect(posted()).toContainEqual({ url: "/api/products/p1/place", method: "POST", body: { item: "todo:id-TODO-1", at: "end" } }),
    );
    cleanup();
    render(board({ todoPlacing: { "TODO-1": placing({ queued: true, row: { key: "todo:id-TODO-1", name: "TODO-1, filed by hand", state: "placed", place: 1 } }) } }));
    fireEvent.click(screen.getByRole("button", { name: "In your Plan, TODO-1" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Take out of the Plan" }));
    await waitFor(() =>
      expect(posted()).toContainEqual({ url: "/api/todos/id-TODO-1/place", method: "DELETE", body: {} }),
    );
  });

  /* AFK-5674: a stop keeps its place, and the pressed Place says who stopped it and what lifts it. */
  it("says a stop's whole sentence in the pressed Place's title, and offers Lift the stop in its ⋯", async () => {
    const stopped: Todo = { ...todo("TODO-1", "The top todo"), stoppedAt: "2026-08-29T00:00:00.000Z", stoppedBy: { id: "p-l", name: "Laurence Hartgill" } };
    render(
      board({
        todos: [stopped],
        todoPlacing: { "TODO-1": placing({ queued: true, stopped: true, row: { key: "todo:id-TODO-1", name: "TODO-1, filed by hand", state: "placed", place: 1 } }) },
      }),
    );
    expect(screen.getByRole("button", { name: "In your Plan, TODO-1" }).getAttribute("title")).toBe(
      "In your Plan: TODO-1, filed by hand — move it, or take it out. Stopped by Laurence: nothing starts it until a person lifts the stop or starts it.",
    );
    await openMoreMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Lift the stop" }));
    await waitFor(() => expect(posted()).toContainEqual({ url: "/api/todos/id-TODO-1", method: "PATCH", body: { stopped: false } }));
  });

  it("starts a Do session from Start now in its ⋯", async () => {
    render(board());
    await openMoreMenu();
    expect(screen.getByTitle(`${DO_TITLE} — now, past the cap on Do sessions`)).toBeTruthy();
    fireEvent.click(screen.getByText("Start now"));
    await waitFor(() => expect(startedModes()).toEqual(["do"]));
  });

  /* What starts something, when it is work, then what ends something. Done
     left the row for the menu with AFK-154, Schedule… joined it with AFK-153,
     Add a need… came with AFK-170 and went with AFK-2904, since sessions add
     needs, and Take off Activity is absent because nothing has put this todo
     on Activity. */
  it("keeps Start now, Ice, Schedule…, Done and Won't do behind the ⋯, in that order, and no Add a need…", async () => {
    render(board());
    expect(screen.queryByTitle("Close it — the work landed")).toBeNull();
    await openMoreMenu();
    expect(menuItems()).toEqual(["Start now", "Make it a milestone", "Ice", "Schedule…", "Done", "Won't do"]);
  });

  /* On Activity with nothing running. Starting again is what you do about
     one, so Start keeps the slot and says why; taking it off without closing
     it is in the menu, among the acts that end something. */
  it("offers Start on a parked card, and Take off Activity beside Done, but no Ice", async () => {
    render(board({ todos: [parked] }));
    // No Do on it can be resumed, so Start begins a fresh one (AFK-11146).
    expect((screen.getByText("Start").closest("button") as HTMLButtonElement).title).toBe(
      "No Do on it can be resumed, so Start begins a new Do session on it.",
    );
    await openMoreMenu();
    expect(menuItems()).toEqual([
      "Make it a milestone",
      "Schedule…",
      "Done",
      "Take off Activity",
      "Won't do",
    ]);
  });

  it("says a parked card is starting, and holds the whole row until the session exists", async () => {
    let release: () => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ ok: true, json: async () => ({ id: "s1" }) });
          }),
      ),
    );

    render(board({ todos: [parked] }));
    const start = screen.getByText("Start").closest("button") as HTMLButtonElement;
    fireEvent.click(start);

    await waitFor(() => expect(start.textContent).toBe("Starting…"));
    expect(start.disabled).toBe(true);

    // A second press lands in the window before the POST returns.
    fireEvent.click(start);
    // Counted over the writes: the pane also GETs this todo's references on
    // mount, and that is not a press.
    expect(posted()).toHaveLength(1);

    release();
    await waitFor(() => expect(start.textContent).toBe("Start"));
    expect(start.disabled).toBe(false);
  });

  it("comes back from a failed start, rather than sticking on Starting…", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("no"))));
    render(board({ todos: [parked] }));

    const button = screen.getByText("Start").closest("button") as HTMLButtonElement;
    fireEvent.click(button);

    await waitFor(() => expect(button.disabled).toBe(false));
    expect(button.textContent).toBe("Start");
  });

  it("replaces the primary slot with the live session once one is in flight", async () => {
    render(board({ todoSessions: { "TODO-1": running } }));

    expect(screen.getByText("In flight ›")).toBeTruthy();
    expect(screen.queryByText("Start")).toBeNull();
    expect(screen.queryByText("Ready")).toBeNull();
    // Done is still offered: closing a todo is the human's act, not a session's.
    await openMoreMenu();
    expect(menuItems()).toContain("Done");
  });

  /* One todo, one session, whichever job it is doing — and coming off while
     one runs is conversational (`end_session({ stop: true })`), so the menu
     offers it only with nothing live. */
  it("offers no Take off while a session is on it", async () => {
    render(board({ todos: [parked], todoSessions: { "TODO-1": running } }));

    await openMoreMenu();
    expect(menuItems()).not.toContain("Take off Activity");
  });

  it("names which job is in flight, so the marker says what is happening", () => {
    render(
      board({
        todoSessions: { "TODO-1": { id: "s1", status: "running", mode: "chat", rest: null, asks: 0 } },
      }),
    );

    // The pane's marker alone since AFK-186: the row says a session is on it
    // by its wash, and which job it is is the pane's to name.
    expect(
      screen.getAllByTitle("Chat session is on this one right now (running) — open it"),
    ).toHaveLength(1);
  });
});

/**
 * TODO-24: a closed todo's body is the why-it-closed, and it had no detail
 * view at all — a ?todo= naming one landed on "not an open todo here".
 */
/*
 * AFK-170. A todo with a need that is not done keeps its place in Open but is
 * not started from Start: the pane says why where it can be seen, the ⋯ offers
 * Start anyway, and the row's band names what it needs.
 *
 * AFK-189 moved the edges themselves out of the header and into titled rows at
 * the foot, so what the pane says above the body is only the gating sentence.
 */
describe("a todo with needs", () => {
  const need = (
    ref: string,
    state: "open" | "closed" = "open",
    outcome: "done" | "wont_do" | null = null,
    productId = "p1",
  ) => ({
    ref,
    id: `id-${ref}`,
    title: `Need ${ref}`,
    state,
    outcome,
    incident: null,
    incidentAt: null,
    milestoneAt: null,
    productId,
    productName: productId === "p1" ? "P" : "Acme Platform",
  });
  const needing = (...needs: ReturnType<typeof need>[]) => ({ "TODO-1": { needs, neededBy: [] } });

  const parkedNeeding = { ...todo("TODO-1", "The top todo"), onActivityAt: "2026-08-29T00:00:00.000Z" };

  it("holds a parked card's Start back while a need is unmet, and says why", () => {
    render(board({ todos: [parkedNeeding], todoNeeds: needing(need("TODO-9")) }));
    const start = screen.getByText("Start").closest("button") as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    // A disabled button takes no pointer, so the reason rides its wrapper.
    expect((start.closest("span[title]") as HTMLElement).title).toBe(
      "Needs TODO-9 (open) done first — Start anyway is in ⋯",
    );
    // Once on the row's mark, once on the row at the foot of the pane.
    expect(screen.getAllByText("TODO-9")).toHaveLength(2);
  });

  /* AFK-1921: a Do parked on its needs is revived by Start, so nothing greys
     it, but the row still shows the need it waits on. */
  it("leaves a need-parked card's Start free, and still marks the need it waits on", () => {
    render(board({ todos: [{ ...parkedNeeding, waitOn: { kind: "needs" }, restWhy: "Needs TODO-9" }], todoNeeds: needing(need("TODO-9")) }));
    const start = screen.getByText("Start").closest("button") as HTMLButtonElement;
    expect(start.disabled).toBe(false);
    expect(screen.getByTitle("Needs TODO-9 (open) done first")).toBeTruthy();
  });

  it("starts a Do past its needs from Start anyway, and says so to the server", async () => {
    render(board({ todoNeeds: needing(need("TODO-9")) }));
    await openMoreMenu();
    expect(menuItems()).toEqual([
      "Start anyway",
      "Make it a milestone",
      "Ice",
      "Schedule…",
      "Done",
      "Won't do",
    ]);
    fireEvent.click(screen.getByText("Start anyway"));
    await waitFor(() =>
      expect(posted().filter((r) => r.url.endsWith("/sessions")).map((r) => r.body)).toEqual([
        { mode: "do", despiteNeeds: true },
      ]),
    );
  });

  /* AFK-2088: its name leads with what it shows, then whose it is. */
  it("names an iced row's button by the Thaw row it shows", () => {
    render(board({ todoPlacing: { "TODO-1": placing({ row: { key: "todo:id-TODO-1", name: "TODO-1, filed by hand", state: "iced", place: null } }) } }));
    expect(screen.getByRole("button", { name: "Thaw row of TODO-1" }).textContent).toBe("Thaw row");
  });

  /* AFK-254: the press names what comes with it, and a need that takes a
     decision is listed with its word, the press placing all the same (AFK-12885). */
  it("offers Place +N, lists the needs under its caret, and places them with it", async () => {
    render(
      board({
        todoNeeds: needing(need("TODO-9")),
        todoPlacing: { "TODO-1": placing({ marks: [need("TODO-9")] }) },
      }),
    );
    const ready = screen.getByRole("button", { name: "Place +1, TODO-1 and the 1 it needs" });
    expect(ready.textContent).toBe("Place +1");
    // Place's menu (AFK-3594) lists what comes with it, and the press places the item with its needs ahead.
    fireEvent.click(ready);
    await waitFor(() => expect(screen.getByTitle("Need TODO-9 (P)")).toBeTruthy());
    fireEvent.click(screen.getByRole("menuitem", { name: "At the end" }));
    await waitFor(() =>
      expect(posted()).toContainEqual({
        url: "/api/products/p1/place",
        method: "POST",
        body: { item: "todo:id-TODO-1", at: "end" },
      }),
    );
  });

  /* AFK-12885: until then the button was disabled while a need was iced. */
  it("places with Place +N while a need is iced, listing it apart with its word and what the press leaves it", async () => {
    render(
      board({
        todoNeeds: needing(need("TODO-9")),
        todoPlacing: {
          "TODO-1": placing({ blockedBy: [{ ...need("TODO-9"), why: "iced" }] }),
        },
      }),
    );
    const ready = screen.getByRole("button", { name: "Place +1, TODO-1 and the 1 it needs" }) as HTMLButtonElement;
    expect(ready.disabled).toBe(false);
    fireEvent.click(ready);
    await waitFor(() => expect(screen.getByText("iced")).toBeTruthy());
    expect(screen.getByText("Needs a person's decision")).toBeTruthy();
    expect(screen.queryByText("Comes with it")).toBeNull();
    expect(screen.getByText("Placed, it starts once a person decides each need marked here; placing leaves them as they are.")).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "At the end" }));
    await waitFor(() =>
      expect(posted()).toContainEqual({ url: "/api/products/p1/place", method: "POST", body: { item: "todo:id-TODO-1", at: "end" } }),
    );
  });

  /* AFK-12976: until then a scheduled need read as one a person decides. */
  it("says a scheduled need comes back on its day, and names a person's decision only beside a need that takes one", async () => {
    const menuFor = async (...words: [string, TodoPlacing["blockedBy"][number]["why"]][]) => {
      cleanup();
      const blockedBy = words.map(([ref, why]) => ({ ...need(ref), why }));
      render(board({ todoNeeds: needing(...words.map(([ref]) => need(ref))), todoPlacing: { "TODO-1": placing({ blockedBy }) } }));
      fireEvent.click(screen.getByRole("button", { name: `Place +${words.length}, TODO-1 and the ${words.length} it needs` }));
      await waitFor(() => expect(screen.getByText("scheduled")).toBeTruthy());
    };

    await menuFor(["TODO-8", "scheduled"]);
    expect(screen.getByText("Comes back on the day set")).toBeTruthy();
    expect(
      screen.getByText("Placed, it starts once each need marked here comes back on the day set for it, or a person surfaces it sooner; placing leaves them as they are."),
    ).toBeTruthy();
    expect(screen.queryByText(/decide/)).toBeNull();

    await menuFor(["TODO-8", "scheduled"], ["TODO-9", "iced"]);
    expect(screen.getByText("Needs a person's decision, or a set day")).toBeTruthy();
    expect(
      screen.getByText("Placed, it starts once a person decides each need marked here, and each scheduled one's day comes; placing leaves them as they are."),
    ).toBeTruthy();
  });

  /* Only done meets a need, and a met one stays listed until it is cut. */
  it("is not held back by a need that closed as done, which stays in the pane", () => {
    render(board({ todos: [parkedNeeding], todoNeeds: needing(need("TODO-9", "closed", "done")) }));
    expect((screen.getByText("Start").closest("button") as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getAllByText("TODO-9")).toHaveLength(1);
    expect(screen.getByText("done")).toBeTruthy();
  });

  /*
   * AFK-189: the row carries the title, which is the whole reason the edges
   * left the header — a chip's `title=` does not exist on a phone, so you hop
   * blind. The row is the link, and it is spelled the one way a link to a todo
   * is spelled.
   */
  it("gives each edge a titled row at the foot, under its own heading", () => {
    render(
      board({
        // A todo held whole, with its pane's maps: both ways (AFK-1769).
        todoNeeds: {
          "TODO-1": { needs: [need("TODO-9")], neededBy: [need("TODO-4")] },
        } as ProductTodoMaps["todoNeeds"],
      }),
    );
    expect(screen.getByText("Needs")).toBeTruthy();
    expect(screen.getByText("Needed by")).toBeTruthy();
    const row = screen.getAllByText("Need TODO-9")[0].closest("a") as HTMLAnchorElement;
    expect(row.getAttribute("href")).toBe("/todos/TODO-9");
    expect(within(row).getByText("TODO-9")).toBeTruthy();
    // The edge belongs to the todo that has the need, so the other direction
    // is read-only from here.
    expect(screen.queryByLabelText("Cut the need on TODO-4")).toBeNull();
  });

  /*
   * A need closed as won't do can never be met on its own, so it says so in
   * words — peach, in the meta column, which is where every coloured word on
   * a row lives — and a foreign need names the product it is on beside it.
   */
  it("says won't do in peach, with a foreign need's product beside it", () => {
    render(board({ todoNeeds: needing(need("TODO-9", "closed", "wont_do", "p2")) }));
    const meta = screen.getByText("Acme Platform · won't do");
    expect(meta.className).toContain("text-warning");
    // Not struck: an abandoned need is unmet, and something has to be done
    // about it.
    const row = screen.getAllByText("Need TODO-9")[0];
    expect(row.className).not.toContain("line-through");
  });

  it("marks the row with the first unmet need, a won't-do first and in peach, and counts the rest", () => {
    render(
      board({
        todoNeeds: needing(
          need("TODO-7"),
          need("TODO-8", "closed", "wont_do"),
          need("TODO-9", "closed", "done"),
        ),
      }),
    );
    const mark = screen.getByTitle("Needs TODO-8 (won't do) and TODO-7 (open) done first");
    expect(mark.textContent).toBe("TODO-8+1");
    expect(mark.className).toContain("text-warning");
  });

  it("cuts a need from the × on its row", async () => {
    render(board({ todoNeeds: needing(need("TODO-9")) }));
    fireEvent.click(screen.getByLabelText("Cut the need on TODO-9"));
    await waitFor(() =>
      expect(posted()).toContainEqual({
        url: "/api/todos/TODO-1/needs?ref=TODO-9",
        method: "DELETE",
        body: {},
      }),
    );
  });
});

describe("closed todos", () => {
  const shut: Todo = {
    ...todo("TODO-2", "Something decided against"),
    state: "closed",
    outcome: "wont_do",
    closedAt: "2026-08-28T01:00:00.000Z",
  };

  it("shows the one the URL names, whichever list it is on", async () => {
    window.history.replaceState(null, "", "/t/TODO-2");
    stubJourney();
    render(board({ todos: [todo("TODO-1", "The top todo"), shut] }));

    // The journey says the outcome (AFK-1663); the header carries no badge (AFK-215).
    await waitFor(() => expect(journeyLine("TODO-2").textContent).toContain("Closed as won't do"));
    expect(screen.getByText("Reopen")).toBeTruthy();
    // No session may be started on a closed todo, and Done is already done.
    expect(screen.queryByTitle(DO_TITLE)).toBeNull();
  });

  it("keeps the todo in the pane after it is closed, rather than dropping it", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
    /** `fetch` is stubbed globally, so its arguments arrive untyped here. */
    const calls = () => fetchMock.mock.calls as unknown as [string, RequestInit][];
    vi.stubGlobal("fetch", fetchMock);
    render(board());

    await openMoreMenu();
    fireEvent.click(screen.getByTitle("Close it — the work landed"));

    await waitFor(() =>
      expect(window.location.pathname).toBe("/t/TODO-1"),
    );
  });
});

/** Answers the journey's read (AFK-1663) with nothing run, landed or released yet; every other read with `{}`. */
function stubJourney(): void {
  const empty = { dos: null, landings: [], released: [], projectedStart: null, releasesHref: "/p/p/releases", roadmapHref: "/p/p/roadmap" };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => ({ ok: true, status: 200, headers: new Headers(), json: async () => (String(url).endsWith("/journey") ? empty : {}) })),
  );
}

/** The journey line under the pane's title, as a desk draws it (AFK-1663); a phone's list carries the same steps. */
function journeyLine(ref: string): HTMLElement {
  return screen.getAllByRole("navigation", { name: `Where ${ref} is` })[0];
}

/**
 * The journey line under the pane's title, where the byline was (AFK-1663):
 * Filed always, then what is to come; edited only when the text has
 * actually changed since filing, on the line beneath. The strict-equality
 * quiet state is the one worth pinning: a blanket "edited" on every row is
 * exactly the lie AFK-95 exists to avoid.
 */
describe("the journey line", () => {
  it("leads with when an untouched todo was filed, and says no edited", () => {
    render(board());
    expect(journeyLine("TODO-1").textContent).toMatch(/^Filed/);
    expect(screen.queryByText(/^edited /)).toBeNull();
    expect(journeyLine("TODO-1").textContent).not.toContain("Closed");
  });

  it("grows an edited segment once updated differs from created", () => {
    const edited: Todo = {
      ...todo("TODO-1", "The top todo"),
      updatedAt: "2026-08-30T00:00:00.000Z",
    };
    render(board({ todos: [edited] }));
    expect(screen.getByText(/^edited /)).toBeTruthy();
  });

  it("ends a closed todo with no landing at Closed, and the filed by line is gone", async () => {
    const shut: Todo = {
      ...todo("TODO-1", "The top todo"),
      state: "closed",
      outcome: "done",
      updatedAt: "2026-08-30T00:00:00.000Z",
      closedAt: "2026-09-01T00:00:00.000Z",
    };
    // A closed todo is never auto-selected; name it, as a reader would.
    window.history.replaceState(null, "", "/t/TODO-1");
    stubJourney();
    render(board({ todos: [shut] }));
    await waitFor(() => expect(journeyLine("TODO-1").textContent).toMatch(/^Filed.+Closed.+$/));
    expect(screen.queryByText(/^filed/)).toBeNull();
  });

  it("carries the absolute moment as the Filed step's tooltip, in afk's own words (AFK-1991)", () => {
    render(board());
    const filed = within(journeyLine("TODO-1")).getByText("Filed").closest("[title]")!;
    expect(filed.getAttribute("title")).toContain(`Filed ${momentWords("2026-08-28T00:00:00.000Z")}`);
    expect(filed.getAttribute("title")).toMatch(/^Filed \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2}/);
  });
});

/** Which document bodies a stubbed fetch was asked for, and nothing else. */
function docFetches(mock: { mock: { calls: unknown[][] } }): string[] {
  return mock.mock.calls
    .map((call) => String(call[0]))
    .filter((url) => url.startsWith("/api/docs/doc"));
}

describe("attachments", () => {
  it("says nothing at all for a todo with none", () => {
    render(board());
    expect(screen.queryByText(/attachment/)).toBeNull();
  });

  it("lists them, and fetches a body only once one is expanded", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ doc: { content: "## The seam" } }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    render(board({ todoDocs: { "TODO-1": [doc("d1", "TODO-1 architecture")] } }));

    expect(screen.getByText("1 attachment", { exact: false })).toBeTruthy();
    // No *document* is fetched until one is expanded — an OpenAPI spec is not
    // something to ship with the board on the chance someone opens it. The
    // references section beneath does read its own endpoint on mount, which
    // is a different question and not this test's.
    expect(docFetches(fetchMock)).toEqual([]);

    fireEvent.click(screen.getByText("TODO-1 architecture"));

    await waitFor(() => expect(screen.getByText("The seam")).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledWith("/api/docs/doc?id=d1", expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  // What TODO-128 was about: a [the seam](doc:<id>) link resolves to this
  // board, and landing on the todo with the document still collapsed leaves
  // the reader a click short of the thing they asked for.
  it("opens the attachment the URL names, expanded, without a click", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ doc: { content: "## The seam" } }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    window.history.replaceState(null, "", "/t/TODO-1?doc=d1");

    render(board({ todoDocs: { "TODO-1": [doc("d1", "TODO-1 architecture")] } }));

    await waitFor(() => expect(screen.getByText("The seam")).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledWith("/api/docs/doc?id=d1", expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it("leaves the list alone when ?doc= names a document attached elsewhere", () => {
    window.history.replaceState(null, "", "/t/TODO-1?doc=somewhere-else");

    render(board({ todoDocs: { "TODO-1": [doc("d1", "TODO-1 architecture")] } }));

    expect(screen.getByText("TODO-1 architecture")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
  });
});

/**
 * AFK-186: the row as Jira lays a card.
 *
 * AFK-54 gave the row three readouts about its sessions — a pill per job that
 * had run, the lit pill of the live one, and the sentence it last said — and
 * AFK-186 took all three off again, with the creator's face and `needs you`:
 * the row is its title and a band, and a session on it is its ground. Every
 * assertion below is about the master row, not the detail pane, so each one
 * reads the row it belongs to.
 */
describe("the row", () => {
  /**
   * TODO-1's master row, as text. The title also renders in the detail pane
   * beside it, so the row is picked out by its own surface — and since AFK-79
   * that is one of three, because a live session paints the card it is
   * working on. All three are named here: a row that fell out of the set
   * would silently stop being found rather than fail on what it says.
   */
  const ROW_GROUNDS = "div.bg-secondary, div.bg-primary-wash, div.bg-warning-wash";

  function row(): HTMLElement {
    const found = screen
      .getAllByText("The top todo")
      .map((el) => el.closest(ROW_GROUNDS))
      .find((el): el is HTMLElement => el !== null);
    if (!found) throw new Error("no master row for TODO-1");
    return found;
  }

  function rowMarks(): string {
    return row().textContent ?? "";
  }

  /* Liveness is the card's ground and selection is its border — two channels,
     so a selected live row shows both and neither is ambiguous. Nothing here
     tints a border and nothing here paints a selected card. (AFK-79) */
  describe("the card's ground", () => {
    const running = { id: "s1", status: "running", mode: "do", rest: null, asks: 0 } as const;
    const blocked = { id: "s1", status: "idle", mode: "do", rest: null, asks: 0 } as const;

    it("leaves a row nothing is working on at the raised row's own base", () => {
      render(board());

      expect(row().className).toContain("bg-secondary");
    });

    it("washes the whole card mauve while a session is working on it", () => {
      render(board({ todoSessions: { "TODO-1": running } }));

      expect(row().className).toContain("bg-primary-wash");
      expect(row().className).not.toContain("bg-secondary");
    });

    it("washes it peach instead when that session needs you", () => {
      render(board({ todoSessions: { "TODO-1": blocked } }));

      expect(row().className).toContain("bg-warning-wash");
    });

    /* The wash must not reach the border, or selecting a live row would have
       nowhere left to say so. */
    it("keeps selection on the border, so a selected live row says both", () => {
      window.history.replaceState(null, "", "/t/TODO-1");
      render(board({ todoSessions: { "TODO-1": running } }));

      expect(row().className).toContain("bg-primary-wash");
      expect(row().className).toContain("border-primary");
    });

    /* A closed todo can still have a Chat running on it, and the wash is the
       only thing that says so. It sits under whatever `opacity` the closed row
       already wears, which is none here — the row has to be the selected one
       to be on screen at all, and a selected closed row is at full strength. */
    it("washes a closed row too", async () => {
      const done: Todo = { ...todo("TODO-1", "The top todo"), state: "closed", outcome: "done" };
      // The board opens on the open list, so a closed row is only on screen
      // when it is the selected one — the same reach the marks test uses.
      window.history.replaceState(null, "", "/t/TODO-1");
      render(
        board({
          todos: [done],
          todoSessions: {
            "TODO-1": { id: "s1", status: "running", mode: "chat", rest: null, asks: 0 },
          },
        }),
      );
      await windowed();

      expect(row().className).toContain("bg-primary-wash");
      // Struck through, so it is unmistakably the closed row being washed.
      expect(screen.getAllByText("The top todo")[0].className).toContain("line-through");
    });
  });

  /* The band every row carries whether anything has run on it or not: the
     glyph and the ref are what it is *for*, so it is never empty and never
     grows. There is no drag handle (AFK-200); the glyph has no text of its own
     and is named for a screen reader instead. */
  it("draws the title, then the glyph and the ref, and nothing else", () => {
    render(board());

    expect(rowMarks()).toBe("The top todoTODO-1");
    // A mark, not a control (AFK-3404): no button, and out of the tab order.
    expect(within(row()).getByRole("img", { name: "No kind" })).toBeTruthy();
    expect(within(row()).queryByRole("button", { name: "No kind" })).toBeNull();
  });

  /* The wash says a session is on the row and which way; what has ever run
     is the pane's sessions list. So a live row carries no pill, no word and
     no sentence from the session — the same two lines as any other. */
  it("puts no words on a row a session is working on", () => {
    render(
      board({
        todoSessions: {
          "TODO-1": { id: "s1", status: "running", mode: "do", rest: null, asks: 0 },
        },
      }),
    );

    expect(rowMarks()).toBe("The top todoTODO-1");
  });

  /* Peach is the word. `SessionsList` and the bell keep theirs, where there
     is no wash; `needsYou` is still the whole rule, so an idle turn that
     ended on a question in prose washes peach as a permission prompt does. */
  it("says a session needs you by its peach ground alone", () => {
    render(
      board({
        todoSessions: {
          "TODO-1": { id: "s1", status: "idle", mode: "do", rest: null, asks: 0 },
        },
      }),
    );

    expect(row().className).toContain("bg-warning-wash");
    expect(rowMarks()).toBe("The top todoTODO-1");
  });

  /* The named trade: a parked on-Activity row, nothing live and nothing
     queued, no longer reads apart from any other row here (AFK-145 added a
     play glyph for that). It still shows on Activity. */
  it("draws no mark for a todo that is on Activity", () => {
    render(
      board({
        todos: [{ ...todo("TODO-1", "The top todo"), onActivityAt: "2026-08-29T00:00:00.000Z" }],
      }),
    );

    expect(rowMarks()).toBe("The top todoTODO-1");
  });

  /* Human or agent is no longer the first cut. The filter panel and the
     pane's filed-by chip are where who filed it is still asked. */
  it("carries no face for who filed it", () => {
    render(board({ todos: [todo("TODO-1", "The top todo", "agent")] }));

    expect(within(row()).queryByTitle(/^Filed by/)).toBeNull();
    expect(rowMarks()).toBe("The top todoTODO-1");
  });

  /* AFK-208. The pill is the epic's. In the flat halves a row in an epic
     wears it on a line of its own, between the title and the band, and its
     glyph drops to grey so the row carries one colour; a press on it opens
     the epic's pane here and does not also select the row. */
  describe("the pill of its epic, in a flat half", () => {
    const closedInEpic = () => ({
      todos: [{ ...todo("TODO-1", "The top todo", "agent", "feature"), state: "closed" as const }],
      todoEpic: { "TODO-1": EPIC_OF },
      epics: serving(productEpic()),
    });
    const glyphClasses = () =>
      screen
        .getAllByRole("img", { name: "Feature" })
        .map((button) => button.querySelector("svg")!.getAttribute("class") ?? "");

    it("wears it on a line of its own, between the title and the band", async () => {
      window.history.replaceState(null, "", "/t?todos=closed");
      render(board(closedInEpic()));
      await windowed();

      const pill = within(row()).getByText("Pills");
      // The epic's stored colour, in its own ink — nothing reads the ref (AFK-617).
      expect(pill.className).toContain("bg-pill-blue");
      expect(pill.className).toContain("text-pill-blue-foreground");
      expect(pill.title).toBe("AFK-184 · Exploration pills on todo rows — click to open");
      expect(pill.closest("a")?.getAttribute("href")).toBe(EPIC_OF.href);
      expect(rowMarks()).toBe("The top todoPillsTODO-1");
    });

    it("greys the glyph beside it, on the row and in the pane", async () => {
      window.history.replaceState(null, "", "/t/TODO-1");
      render(board(closedInEpic()));
      // The windowed row mounts a tick after the pane does.
      await waitFor(() => expect(glyphClasses()).toHaveLength(2));

      const classes = glyphClasses();
      for (const c of classes) {
        expect(c).toContain("text-muted-foreground");
        expect(c).not.toContain("text-kind-feature");
      }
    });

    it("opens the epic's pane in place, without also selecting the row", async () => {
      window.history.replaceState(null, "", "/t?todos=closed");
      render(board(closedInEpic()));
      await windowed();

      fireEvent.click(within(row()).getByText("Pills"));
      expect(window.location.search).toContain("epic=AFK-184");
      expect(window.location.pathname).toBe("/t");
      await epicPaneOpen("Exploration pills on todo rows");
    });

    it("draws no pill line for a row in no epic, whoever filed it", () => {
      render(
        board({
          todos: [{ ...todo("TODO-1", "The top todo", "agent", "feature"), creatorSessionId: "s1" }],
          todoFiledBy: { "TODO-1": FILED_BY },
        }),
      );

      expect(rowMarks()).toBe("The top todoTODO-1");
      for (const c of glyphClasses()) expect(c).toContain("text-kind-feature");
    });
  });
});

/* ---------------------------------------------------------------------------
 * Epics in the Todos pane (AFK-208)
 *
 * In the Open half an epic with an open member here is a container at the
 * place of the first of them, its members inside in the order they arrive, without
 * their pill line. `?epic=` selects it and swaps the pane for the epic's.
 * ------------------------------------------------------------------------- */
const EPIC_OF: TodoEpic = {
  ref: "AFK-184",
  title: "Exploration pills on todo rows",
  productId: "p1",
  label: "Pills",
  colour: "blue",
  href: "/products/p1?tab=todos&epic=AFK-184",
  members: 3,
  done: 1,
  acceptance: null,
};

const FILED_BY: TodoFiledBySession = {
  ref: "AFK-182",
  sessionId: "s1",
  title: "Pills and kinds",
  href: "/products/p1?tab=explorations&session=s1",
};

/** An epic's members as the server sends them (AFK-1773): each row's closure counted, and their union in the epic's one Place. */
function asServed(rows: (Omit<ExplorationYield, "placing"> & { placing: TodoPlacing })[]): Pick<ProductEpic, "todos" | "place"> {
  return { todos: rows.map((r) => ({ ...r, placing: yieldPlacing(r.placing, r.needs) })), place: epicPlace(rows) };
}

function productEpic(over: Partial<ProductEpic> = {}): ProductEpic {
  return {
    id: "epic-1",
    ref: "AFK-184",
    productId: "p1",
    title: "Exploration pills on todo rows",
    label: "Pills",
    colour: "blue",
    body: null,
    creatorSessionId: "s1",
    createdAt: "2026-09-16T00:00:00.000Z",
    updatedAt: "2026-09-16T00:00:00.000Z",
    acceptance: null,
    productName: "afk",
    members: { open: [], closed: [] },
    progress: { members: 5, open: 4, done: 1, inFlight: 1 },
    createdBy: FILED_BY,
    todos: [],
    place: { count: 0, steps: [], extra: [], blockedBy: [] },
    drawnBy: [{ ...FILED_BY, plans: [{ id: "d1", title: "The plan" }], designs: [] }],
    neighbours: [],
    ...over,
  };
}

describe("an epic in the Todos pane", () => {
  /** Three open todos, the first and third in the epic. */
  const three = (over: Partial<ProductEpic> = {}) => ({
    todos: [
      todo("TODO-1", "First member", "agent", "feature"),
      todo("TODO-2", "Loose todo", "human", "defect"),
      todo("TODO-3", "Second member", "agent", "feature"),
    ],
    todoEpic: { "TODO-1": EPIC_OF, "TODO-3": EPIC_OF },
    epics: serving(productEpic(over)),
  });
  const container = () =>
    screen.getAllByText("Exploration pills on todo rows").find((el) => el.tagName === "P")!
      .parentElement!.parentElement!;

  beforeEach(() => localStorage.clear());

  it("holds its open members at the place of the first, without their pill line", () => {
    render(board(three()));

    const box = container();
    expect(box.className).toContain("bg-card");
    expect(box.textContent).toBe(
      "Exploration pills on todo rowsPillsAFK-1841 of 5 done · 1 in flight" +
        "First memberTODO-1Second memberTODO-3",
    );
    // The container sits where TODO-1 would, before the loose todo.
    const order = screen
      .getAllByText(/^(First member|Loose todo|Exploration pills on todo rows)$/)
      .map((el) => el.textContent);
    expect(order.slice(0, 2)).toEqual(["Exploration pills on todo rows", "First member"]);
    expect(order.indexOf("Loose todo")).toBeGreaterThan(order.indexOf("First member"));
    // Members keep their glyph's hue: the container already says which epic.
    const glyph = within(box).getAllByRole("img", { name: "Feature" })[0];
    expect(glyph.querySelector("svg")!.getAttribute("class")).toContain("text-kind-feature");
  });

  it("names its home where that is another product", () => {
    render(board(three({ productId: "p2", productName: "acme" })));

    expect(container().textContent).toContain("1 in flight · on acme");
  });

  it("is not drawn where no member matches the filter", () => {
    window.history.replaceState(null, "", "/t?kind=bug");
    render(board(three()));

    expect(screen.queryByText("First member")).toBeNull();
    expect(screen.queryAllByText("Exploration pills on todo rows")).toHaveLength(0);
    expect(screen.getAllByText("Loose todo").length).toBeGreaterThan(0);
  });

  it("is selected by a press on its head, and the pane becomes the epic's", async () => {
    render(board(three({ body: "Why these belong together" })));

    fireEvent.click(container().firstElementChild!.querySelector("p")!);
    expect(window.location.search).toContain("epic=AFK-184");
    expect(container().className).toContain("border-primary");
    await epicPaneOpen("Exploration pills on todo rows");
    expect(screen.getByText("Why these belong together")).toBeTruthy();
    // Created by the exploration, said in the byline as a todo's filer is,
    // with its progress on a line of its own below (AFK-228).
    // It also drew it, so it is named twice: the byline comes first.
    const by = screen.getAllByText("Pills and kinds")[0].closest("a")!;
    expect(by.getAttribute("href")).toBe(FILED_BY.href);
    expect(by.textContent).toBe("AFK-182Pills and kinds");
    const byline = by.closest("p")!;
    expect(byline.textContent).toMatch(/^created by AFK-182Pills and kinds \S/);
    expect(byline.nextElementSibling!.textContent).toBe("1 of 5 done · 1 in flight");
    // The header row is the glyph, the ref and the actions; the pill has a
    // line of its own, and still opens the label editor.
    const pill = screen.getByRole("button", { name: "Pills" });
    expect(pill.className).toContain("wrap-anywhere");
    expect(pill.parentElement!.previousElementSibling!.textContent).toBe("AFK-184");
    // Drawn by (AFK-1318): the session that filed its members, linked, with
    // the plan it made beneath.
    const drawnBy = screen.getByText("Drawn by").closest("div")!;
    expect(within(drawnBy).getByText("The plan")).toBeTruthy();
    expect(within(drawnBy).getByText("Pills and kinds").closest("a")!.getAttribute("href")).toBe(FILED_BY.href);
    expect(screen.queryByText("Documents")).toBeNull();
    // An epic is not started (AFK-256), and with no member to ready its
    // header has no button.
    expect(screen.queryByRole("button", { name: /Start|Stop|Ready/ })).toBeNull();
  });

  /* AFK-661: an epic has no Chat any more — nothing starts a session on it. */
  it("offers no Chat on the epic", async () => {
    render(board(three()));
    fireEvent.click(container().firstElementChild!.querySelector("p")!);
    await epicPaneOpen("Exploration pills on todo rows");
    expect(screen.queryByRole("button", { name: "Chat" })).toBeNull();
  });

  /* AFK-256: the header readies the unready open members, naming the needs
     outside the epic that come along, and leaves an iced member out. */
  it("readies its members from the header, with the needs outside it", async () => {
    const fetchMock = vi.fn(epicAware(async () => ({ ok: true, json: async () => ({}) })));
    const calls = () => fetchMock.mock.calls as unknown as [string, RequestInit][];
    vi.stubGlobal("fetch", fetchMock);
    const outside: TodoNeed = {
      ref: "TODO-9",
      id: "id-TODO-9",
      title: "Outside the epic",
      state: "open",
      outcome: null,
      productId: "p1",
      productName: "afk",
    };
    const yieldRow = (t: Todo, reading: TodoPlacing = placing()) => ({
      todo: t,
      product: { id: "p1", name: "afk" },
      href: null,
      line: null,
      live: false,
      needs: reading.marks,
      placing: reading,
    });
    const members = [
      yieldRow(todo("TODO-1", "Already in the order"), placing({ queued: true })),
      yieldRow(todo("TODO-3", "Needs the outside"), placing({ marks: [outside] })),
      yieldRow({ ...todo("TODO-4", "Iced member"), icedAt: "2026-09-17T00:00:00.000Z" }),
      yieldRow(todo("TODO-5", "Plain member")),
    ];
    render(board(three(asServed(members))));
    fireEvent.click(container().firstElementChild!.querySelector("p")!);

    // Place's menu on the epic (AFK-3594): the press places the epic's item, and its needs come ahead of it.
    const ready = await screen.findByRole("button", { name: "Place +1" });
    fireEvent.click(ready);
    fireEvent.click(await screen.findByRole("menuitem", { name: "At the end" }));
    await waitFor(() =>
      expect(calls().filter((c) => c[1]?.method === "POST" && c[0].includes("/place")).map((c) => [c[0], JSON.parse(String(c[1].body))])).toEqual([
        [expect.stringMatching(/^\/api\/products\/[^/]+\/place$/), { item: expect.stringMatching(/^epic:/), at: "end" }],
      ]),
    );
  });

  /* AFK-12885: until then the header's Place was disabled behind such a need. */
  it("places from the header's menu behind a need that takes a decision, listing it with its word", async () => {
    const fetchMock = vi.fn(epicAware(async () => ({ ok: true, json: async () => ({}) })));
    const calls = () => fetchMock.mock.calls as unknown as [string, RequestInit][];
    vi.stubGlobal("fetch", fetchMock);
    const iced: TodoNeed & { why: "iced" } = {
      ref: "TODO-9",
      id: "id-TODO-9",
      title: "Iced need",
      state: "open",
      outcome: null,
      productId: "p1",
      productName: "afk",
      why: "iced",
    };
    render(
      board(
        three(
          asServed([
            {
              todo: todo("TODO-3", "Blocked member"),
              product: { id: "p1", name: "afk" },
              href: null,
              line: null,
              live: false,
              needs: [iced],
              placing: placing({ blockedBy: [iced] }),
            },
          ]),
        ),
      ),
    );
    fireEvent.click(container().firstElementChild!.querySelector("p")!);
    const place = (await screen.findByRole("button", { name: "Place" })) as HTMLButtonElement;
    expect(place.disabled).toBe(false);
    fireEvent.click(place);
    expect(await screen.findByText("Needs a person's decision")).toBeTruthy();
    expect(screen.getByText("iced")).toBeTruthy();
    fireEvent.click(await screen.findByRole("menuitem", { name: "At the end" }));
    await waitFor(() =>
      expect(calls().filter((c) => c[1]?.method === "POST" && c[0].includes("/place")).map((c) => [c[0], JSON.parse(String(c[1].body))])).toEqual([
        [expect.stringMatching(/^\/api\/products\/[^/]+\/place$/), { item: expect.stringMatching(/^epic:/), at: "end" }],
      ]),
    );
  });

  it("lands a pasted epic ref on its container, whatever half the link named", () => {
    window.history.replaceState(null, "", "/t?todos=closed&epic=AFK-184");
    render(board(three()));

    expect(container().className).toContain("border-primary");
    expect(screen.getAllByText("First member").length).toBeGreaterThan(0);
  });

  it("says so when the ref is not an epic here", () => {
    window.history.replaceState(null, "", "/t?epic=AFK-999");
    render(board(three()));

    expect(screen.getByText(/is not an epic on this/)).toBeTruthy();
  });

  it("folds on its twisty, remembers it, and opens while a member is selected", () => {
    const { unmount } = render(board(three()));

    fireEvent.click(screen.getByTitle("Collapse"));
    expect(screen.queryByText("Second member")).toBeNull();
    expect(window.location.search).not.toContain("epic=");
    expect(JSON.parse(localStorage.getItem("afk:epics-collapsed")!)).toEqual(["AFK-184"]);
    unmount();

    window.history.replaceState(null, "", "/t/TODO-3");
    render(board(three()));
    expect(screen.getByTitle("Collapse")).toBeTruthy();
    expect(screen.getAllByText("Second member").length).toBeGreaterThan(0);
  });

  /* AFK-215: who filed it is the byline's, the epic's pill has a line of its
     own above the title, and the epic is named again in the foot's Epic
     section, beside the other relations. Both of the epic's open it in place. */
  it("says who filed the todo in its byline, and opens the epic from its pill", () => {
    window.history.replaceState(null, "", "/t/TODO-1");
    render(
      board({
        ...three(),
        todos: three().todos.map((t) => (t.ref === "TODO-1" ? { ...t, creatorSessionId: "s1" } : t)),
        todoFiledBy: { "TODO-1": FILED_BY },
      }),
    );

    // The journey's Filed step names its filer and opens it (AFK-1663).
    const filed = within(journeyLine("TODO-1")).getByText("Filed").closest("a")!;
    expect(filed.textContent).toMatch(/^Filed.+ · AFK-182,$/);
    expect(filed.getAttribute("href")).toBe(FILED_BY.href);

    const pill = screen.getByTitle("AFK-184 · Exploration pills on todo rows — click to open");
    expect(pill.textContent).toBe("Pills");
    expect(pill.getAttribute("href")).toBe(EPIC_OF.href);

    fireEvent.click(pill);
    expect(window.location.search).toContain("epic=AFK-184");
    expect(window.location.pathname).toBe("/t");
  });

  it("names the epic in an Epic section, with how far it has come, and opens it from there", () => {
    window.history.replaceState(null, "", "/t/TODO-1");
    render(board(three()));

    const heading = screen.getByText("Epic");
    // One row by nature, so no count beside the heading.
    expect(heading.textContent).toBe("Epic");
    const row = heading.parentElement!.querySelector("a")!;
    expect(row.getAttribute("href")).toBe(EPIC_OF.href);
    expect(row.textContent).toContain("AFK-184");
    expect(row.textContent).toContain("Exploration pills on todo rows");
    expect(row.textContent).toContain("1 of 3 done");

    fireEvent.click(row);
    expect(window.location.search).toContain("epic=AFK-184");
    expect(window.location.pathname).toBe("/t");
  });
});

/* ---------------------------------------------------------------------------
 * The kind glyph and the filter behind it (AFK-69, AFK-186)
 *
 * The glyph is the one mark on the row that a model wrote, so what matters is
 * that it can be argued with: it says what it says, it can be corrected, and
 * a correction pins. The filter is where a 319-row board becomes readable, so
 * what matters is that it narrows, that it survives being written to the URL,
 * and that a value nothing carries is not silently a filter for everything.
 * ------------------------------------------------------------------------- */
describe("the kind glyph", () => {
  /**
   * The marks on the master rows and the pane's header, in document order, by
   * the name they carry for a screen reader — a glyph has no text to read.
   */
  function marks(): string[] {
    return screen.getAllByRole("img", { name: /^(Defect|Feature|No kind|Being read)$/ }).map((el) => el.getAttribute("aria-label") ?? "");
  }

  it("says what each todo is, on the row and in the pane, with afk's reason on hover in the pane", () => {
    render(board({ todos: [{ ...todo("TODO-1", "The top todo", null, "defect"), kindReason: "The build fails" }] }));
    // Once on the row, once before the ref in the detail pane, in sentence case (AFK-2088).
    expect(marks()).toEqual(["Defect", "Defect"]);
    const [row, pane] = screen.getAllByRole("img", { name: "Defect" });
    expect(pane.getAttribute("title")).toBe("afk reads this as a defect: the build fails.");
    // On the row it sits under the row's link, never raised above it for a
    // title that would leave a spot opening nothing (AFK-3243).
    expect(row.closest(".pointer-events-auto")).toBeNull();
  });

  /* AFK-3404: nobody sets a kind, so the mark is no control. */
  it("is a mark with no picker behind it, out of the tab order", () => {
    render(board({ todos: [todo("TODO-1", "The top todo", null, "defect")] }));
    for (const mark of screen.getAllByRole("img", { name: "Defect" })) {
      expect(mark.closest("button")).toBeNull();
      expect(mark.hasAttribute("tabindex")).toBe(false);
    }
  });

  /* Between the filing and afk's answer: the answer is on its way. */
  it("says afk is reading it while a call is in flight", () => {
    render(board({ todosClassifying: ["TODO-1"] }));
    expect(marks()[0]).toBe("Being read");
  });

  it("says `no kind` for a row nothing has answered for", () => {
    render(board());
    expect(marks()[0]).toBe("No kind");
  });
});

describe("the filter", () => {
  /**
   * The titles on the master rows only. Read off the row containers rather
   * than by text, because the same words appear again in the detail pane and
   * the row's own title span carries the ref and the chip alongside them.
   */
  function titles(): string[] {
    return [...document.querySelectorAll("div.bg-secondary")]
      .map((row) => /(A bug|A want|A chore|Unanswered)/.exec(row.textContent ?? "")?.[1])
      .filter((title): title is string => title !== undefined);
  }

  function rows() {
    return [
      todo("TODO-1", "A bug", "human", "defect"),
      todo("TODO-2", "A want", "agent", "feature"),
      todo("TODO-3", "A chore", "agent", "debt"),
      todo("TODO-4", "Unanswered", "human", null),
    ];
  }

  it("narrows the list to the kinds named in the URL, a saved link's bug read as defect (AFK-3404)", () => {
    window.history.replaceState(null, "", "/t?kind=bug,debt");
    render(board({ todos: rows() }));
    expect(titles().sort()).toEqual(["A bug", "A chore"]);
  });

  /* A row nothing has answered for is matched by `none` and by nothing else.
     "Show me the bugs" must not also show the rows whose kind is unknown —
     that would make the filter a suggestion rather than an answer. */
  it("keeps the unanswered rows out of every kind but `none`", () => {
    window.history.replaceState(null, "", "/t?kind=none");
    render(board({ todos: rows() }));
    expect(titles()).toEqual(["Unanswered"]);
  });

  it("stacks with who filed it rather than replacing it", () => {
    window.history.replaceState(null, "", "/t?kind=bug,feature&by=agent");
    render(board({ todos: rows() }));
    expect(titles()).toEqual(["A want"]);
  });

  /* On a Mac (AFK-1132) the one person filed every todo filed by hand, those
     from before filers were kept included: You selects what Human did. */
  it("counts a Mac's unnamed hand filings as yours", async () => {
    window.history.replaceState(null, "", "/t");
    render(
      <YouProvider you={{ id: "p-mac", name: "Laurence", signIn: "this Mac", signOut: null }}>
        {board({ todos: rows() })}
      </YouProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Filter/ }));
    expect(screen.queryByText("Someone unnamed")).toBeNull();
    const you = screen.getAllByRole("button", { name: /^You/ }).find((b) => !/Yours/.test(b.textContent ?? ""))!;
    expect(within(you).getByText("2")).toBeTruthy();
    fireEvent.click(you);
    await waitFor(() => expect(titles().sort()).toEqual(["A bug", "Unanswered"]));
  });

  /* A link carrying a kind that no longer exists should show the board, not
     an empty column: an unknown word is dropped, not treated as a filter for
     nothing. */
  it("ignores a value it does not recognise", () => {
    window.history.replaceState(null, "", "/t?kind=banana");
    render(board({ todos: rows() }));
    expect(titles()).toHaveLength(4);
  });

  it("shows what is on, and takes it off again", async () => {
    window.history.replaceState(null, "", "/t?kind=defect");
    render(board({ todos: rows() }));
    fireEvent.click(screen.getByTitle("Stop filtering by defect"));
    await waitFor(() => expect(titles()).toHaveLength(4));
    expect(window.location.search).toBe("");
  });

  /* Todos' epic cut and search (AFK-833): `?epics=` names epics, or `none`;
     the search is the server's, handed in as the open ids it keeps. */
  it("narrows by epic, and by the rows the search keeps", () => {
    window.history.replaceState(null, "", "/t?epics=AFK-184");
    const { unmount } = render(board({ todos: rows(), todoEpic: { "TODO-1": EPIC_OF } }));
    expect(titles()).toEqual(["A bug"]);
    unmount();
    window.history.replaceState(null, "", "/t?epics=none");
    const second = render(board({ todos: rows(), todoEpic: { "TODO-1": EPIC_OF } }));
    expect(titles().sort()).toEqual(["A chore", "A want", "Unanswered"]);
    second.unmount();
    window.history.replaceState(null, "", "/t?q=want");
    render(board({ todos: rows(), matching: new Set(["id-TODO-2"]) }));
    expect(titles()).toEqual(["A want"]);
  });

  /* Every row is a link to the todo on its own page (AFK-833): a plain click
     selects it in place, in the path, and a modified one is the link's. */
  it("links each row to the todo alone, and selects in place on a plain click", () => {
    window.history.replaceState(null, "", "/t");
    render(board({ todos: rows() }));
    const link = document.querySelector<HTMLAnchorElement>('a[href="/todos/TODO-3"]')!;
    expect(link).not.toBeNull();
    fireEvent.click(link, { metaKey: true });
    expect(window.location.pathname).toBe("/t");
    fireEvent.click(link);
    expect(window.location.pathname).toBe("/t/TODO-3");
  });
});

/* AFK-9115: below `lg` the list shows alone until a todo is named, so no row is marked open. */
describe("the row marked open", () => {
  const two = [todo("TODO-1", "The top todo"), todo("TODO-2", "The next todo")];
  const phone = () => vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const current = () => Array.from(document.querySelectorAll("[aria-current]"));

  it("marks the top row at desk, where the pane opens on it", () => {
    render(board({ todos: two }));
    expect(current()).toHaveLength(1);
    expect(current()[0].getAttribute("aria-label")).toBe("TODO-1 The top todo");
  });

  it("marks no row on a phone with nothing named", () => {
    phone();
    render(board({ todos: two }));
    expect(current()).toHaveLength(0);
    expect(document.querySelector(".border-primary")).toBeNull();
  });

  it("marks the named row on a phone", () => {
    phone();
    window.history.replaceState(null, "", "/t/TODO-2");
    render(board({ todos: two }));
    expect(current()).toHaveLength(1);
    expect(current()[0].getAttribute("aria-label")).toBe("TODO-2 The next todo");
  });
});

/* AFK-8509: the closed half's first page read through `useClosedHalf`, as
   ProductTodosTab wires it. A failed read says why in place of Loading…, and
   the Filter rows leave their counts out, not zero, until the page answers. */
describe("the closed half whose first read fails (AFK-8509)", () => {
  /** How the closed page's read fails, where it does. */
  let closedFailure: (() => Promise<Response>) | null = null;
  const closedOne = { ...todo("TODO-9", "An old one", null, "feature"), state: "closed" as const, outcome: "done" as const, closedAt: "2026-08-29T00:00:00.000Z" };
  const page = {
    todos: [closedOne],
    next: null,
    counts: { matching: 1, kinds: { feature: 1 }, by: {}, owners: {}, names: {}, epics: { none: 1 } },
    todoSessions: {},
    todoNeeds: {},
    todosClassifying: [],
    todoEpic: {},
  };

  function ClosedHalf() {
    const closed = useClosedHalf("/api/products/p1/todos?half=closed", true);
    return board({
      todos: closed.page?.todos ?? [],
      closedCount: 1,
      closedCounts: closed.page?.counts as never,
      closedPending: !closed.page,
      closedFailure: closed.failure,
    });
  }

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.history.replaceState(null, "", "/t?todos=closed");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => (url.includes("half=closed") && closedFailure ? closedFailure() : Response.json(page))),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    closedFailure = null;
  });

  it.each(FAILURES)("fed $name, says why in Loading…'s place, and swaps the page in once a read answers", async ({ reply, words }) => {
    closedFailure = reply;
    render(<ClosedHalf />);
    const line = await screen.findByText(`The closed todos couldn't be read. ${words}`);
    expectFailureLine(line);
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByText("Nothing closed yet.")).toBeNull();
    closedFailure = null;
    await aMinuteOn();
    await windowed();
    expect((await screen.findAllByText("An old one")).length).toBeGreaterThan(0);
    expect(screen.queryByText(/couldn't be read/)).toBeNull();
  });

  it("leaves the Filter rows' counts out, not zero, until the closed page answers", async () => {
    closedFailure = FAILURES[0].reply;
    render(<ClosedHalf />);
    await screen.findByText(/^The closed todos couldn't be read\./);
    fireEvent.click(screen.getByRole("button", { name: /Filter/ }));
    const feature = screen.getByRole("button", { name: /^Feature/ });
    expect(feature.textContent).not.toMatch(/\d/);
    closedFailure = null;
    await aMinuteOn();
    await waitFor(() => expect(screen.getByRole("button", { name: /^Feature/ }).textContent).toMatch(/1$/));
  });
});
