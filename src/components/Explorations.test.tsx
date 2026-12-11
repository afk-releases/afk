// @vitest-environment jsdom
//
// AFK-2804, Q8. Explorations' column reads as accessible to axe: the
// composer, the Open / Delivering / Done chips and search, a row in each of
// its states — working, needing you, waiting on someone else, woken by a
// Do's question, ended and stalled, a client's — with one open beside its
// transcript and its details pane; Delivering's rows; Done with nothing in
// it; and the screen with no exploration yet.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WhereClient } from "@/lib/domain/activity";
import type { Exploration, ExplorationPlace, SessionRest } from "@/lib/domain/sessions";
import type { LiveSessionView } from "@/lib/session-client";
import type { PageScope } from "@/lib/scope";
import { expectAccessible } from "./test-a11y";
import { stubViewport } from "./test-viewport";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => window.location.pathname,
}));
vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  // The composer's models read answers only where a test asks it to, so Start can be pressed (AFK-11246).
  useDetail: (url: string) => ({
    data: press.models && url.startsWith("/api/models") ? { models: [], default: null, defaultEffort: null } : null,
    failure: null,
    missing: false,
    // The stage's read after a sitting's message waits on `press.stageRead` where a test sets it (AFK-11892).
    refresh: async () => {
      if (url.endsWith("/decks")) await press.stageRead;
    },
    setData: () => {},
  }),
  useDelayed: () => true,
  mutate: async () => {
    await held;
    return press.refuse ? { ok: false, status: 0, data: {}, line: "afk couldn't be reached." } : { ok: true, status: 200, data: { id: "s-new" } };
  },
}));
/** Where set, a write waits on it, so a test reads the press while the write is out. */
let held: Promise<void> | null = null;
/** `refuse`: every write is refused as unreachable; `models`: the composer's models read has answered; `stageRead`: the stage's reread waits on it. */
const press: { refuse: boolean; models: boolean; stageRead: Promise<void> | null } = { refuse: false, models: false, stageRead: null };
vi.mock("@/lib/screens-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/screens-client")>()),
  useScreens: () => [],
}));
/** Who reads the page: no sign-out, as on a Mac, unless a test signs them in on a hub. */
const reader = vi.hoisted(() => ({ you: { id: "person-1", name: "Example Person" } as { id: string; name: string; signOut?: string } }));
vi.mock("./you-context", () => ({ useYou: () => reader.you }));
// The transcript is SessionPanel's own, live and held by its own test; the
// column's part is what sits round it.
vi.mock("./SessionPanel", () => ({
  default: () => <p>Transcript</p>,
}));

const live = {
  items: [{ kind: "user", text: "Why do basket totals round differently on the till?" }],
  itemsVersion: 1,
  status: "running",
  model: null,
  engine: null,
  startedOn: null,
  models: [],
  selectedModel: null,
  effort: null,
  contextRemaining: null,
  compaction: null,
  usage: { totalTokens: 0, contextWindow: 0, maxOutputTokens: 0 },
  redactions: 0,
  here: [{ id: "person-1", name: "Example Person", role: "Admin" }],
  loading: false,
  heard: true,
  failure: null,
  live: true,
} as unknown as LiveSessionView;
// Which sessions the column opened a live view of: a live view streams, and
// a stream marks the session's rest read (AFK-2000).
const streamed: string[] = [];
vi.mock("@/lib/session-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/session-client")>()),
  useLiveSession: (id: string) => {
    streamed.push(id);
    return live;
  },
}));

const { default: Explorations, StageSession } = await import("./Explorations");

const you = { id: "person-1", name: "Example Person" };
const sam = { id: "person-2", name: "Sam Okafor" };
const rest = (state: SessionRest["state"]): SessionRest => ({ state, line: "", read: false });

let n = 0;
const exploration = (over: Partial<Exploration>): Exploration => {
  n += 1;
  return {
    id: `s${n}`,
    altitude: "product",
    attachId: "p1",
    ref: `FIX-${100 + n}`,
    title: "Fixture basket totals",
    status: "idle",
    rest: null,
    cliSessionId: null,
    mode: null,
    job: "explore",
    createdAt: "2026-10-20T08:00:00.000Z",
    owner: you,
    where: { id: "p1", name: "Fixture product", altitude: "product" },
    asks: 0,
    prompt: null,
    lastActivityAt: "2026-10-20T09:00:00.000Z",
    epics: [],
    filed: [],
    created: [],
    place: "open",
    lastRest: null,
    here: [],
    wake: null,
    wokenBy: null,
    ...over,
  };
};

const rows: Exploration[] = [
  exploration({
    id: "s-working",
    title: "Why do basket totals round differently?",
    prompt: "Why do basket totals round differently on the till than on the web?",
    status: "running",
    here: [you, sam],
  }),
  exploration({ id: "s-asks", title: "Receipt layout for Acme", asks: 1, status: "idle", rest: rest("waiting") }),
  exploration({ id: "s-sam", title: "A loyalty stamp card", owner: sam, status: "idle", rest: rest("needs_you") }),
  exploration({
    id: "s-woken",
    title: "Refund path on the till",
    status: "running",
    wake: { kind: "question", ref: "FIX-41", at: "2026-10-20T09:10:00.000Z" },
  }),
  exploration({ id: "s-stalled", title: "Printer pairing", status: "ended", lastRest: "stalled" }),
  exploration({
    id: "s-client",
    altitude: "client",
    attachId: "c1",
    ref: null,
    title: "A new product for Acme's kitchen",
    where: { id: "c1", name: "Acme", altitude: "client" },
    owner: null,
  }),
  exploration({ id: "s-delivering", title: "Totals the till and web agree on", status: "ended", place: "delivering", filed: ["FIX-21"] }),
];

const places: WhereClient[] = [
  { id: "c1", name: "Acme", products: [{ id: "p1", name: "Fixture product" }] },
];

const scope = { scope: { kind: "all" } } as PageScope;

function draw(
  sessions: Exploration[],
  counts: Record<ExplorationPlace, number>,
  read: { loaded: boolean; failure: string | null; search?: string } = { loaded: true, failure: null },
) {
  render(
    <Explorations
      scope={scope}
      sessions={sessions}
      places={places}
      counts={counts}
      search={{ value: read.search ?? "", onChange: () => {}, active: false, unmatched: new Set() }}
      more={{ delivering: null, done: null }}
      loaded={read.loaded}
      failure={read.failure}
      refresh={() => {}}
      doc={null}
      onSelectDoc={() => {}}
    />,
  );
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  // Delivering and Done are windowed (AFK-725), and virtua needs a viewport.
  stubViewport();
});
afterEach(() => {
  cleanup();
  held = null;
  press.refuse = false;
  press.models = false;
  press.stageRead = null;
  streamed.length = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/explorations");
  reader.you = { id: "person-1", name: "Example Person" };
});

describe("Explorations", () => {
  it("reads as accessible to axe: Open's rows, one open with its details (Q8)", async () => {
    window.history.replaceState(null, "", "/explorations?session=s-working");
    draw(rows, { open: 6, delivering: 1, done: 0 });
    const list = screen.getAllByRole("link").filter((a) => a.getAttribute("href")?.startsWith("/sessions/"));
    expect(list).toHaveLength(6);
    expect(screen.getByRole("link", { current: true }).getAttribute("href")).toBe("/sessions/s-working");
    screen.getByRole("button", { name: "Close details" });
    expect(screen.getByTitle("Hide details").textContent).toBe("Details");
    await expectAccessible(document.body, "Explorations");
  });

  it("reads as accessible to axe: Delivering's rows (Q8)", async () => {
    window.history.replaceState(null, "", "/explorations?explorations=delivering");
    draw(rows, { open: 6, delivering: 1, done: 0 });
    // virtua lays out a tick after its first render.
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
    screen.getByRole("link", { name: /Totals the till and web agree on/ });
    await expectAccessible(document.body, "Explorations delivering");
  });

  it("reads as accessible to axe: Done with nothing in it (Q8)", async () => {
    window.history.replaceState(null, "", "/explorations?explorations=done");
    draw(rows, { open: 6, delivering: 1, done: 0 });
    screen.getByText("Nothing done yet.");
    // Nothing beside an empty half can be picked, so the pane keeps the hint.
    expect(screen.queryByText("Pick an exploration to read it.")).toBeNull();
    screen.getAllByText(/An exploration starts from a prompt/);
    await expectAccessible(document.body, "Explorations empty");
  });

  // AFK-2000: opening the page reads nothing for you, at any width.
  it("selects nothing and opens no transcript with nothing named", () => {
    const fetches = vi.fn((_url: RequestInfo | URL) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetches);
    draw(rows, { open: 6, delivering: 1, done: 0 });
    expect(screen.queryByRole("link", { current: true })).toBeNull();
    expect(streamed).toEqual([]);
    expect(screen.queryByText("Transcript")).toBeNull();
    expect(fetches.mock.calls.map(([url]) => String(url)).filter((u) => u.includes("/stream"))).toEqual([]);
    screen.getByText("Pick an exploration to read it.");
    expect(screen.queryByTitle("Hide details")).toBeNull();
  });

  // AFK-4708: one opened by `?session=` before its row is listed is judged at the page's scope as the server
  // resolved it, so a Member of the product finds End before the chrome's status gives the switcher an id.
  it("offers End on a product's page to its Member before the row is listed", async () => {
    const { SightProvider } = await import("./SightProvider");
    window.history.replaceState(null, "", "/p/fixture/explorations?session=s-unlisted");
    const product = { scope: { kind: "product", id: "p1", slug: "fixture", name: "Fixture product", clientId: "c1", clientName: "Acme" }, productIds: ["p1"] } as PageScope;
    render(
      <SightProvider sight={{ all: null, clients: {}, products: { p1: "member" } }}>
        <Explorations
          scope={product}
          sessions={[]}
          places={places}
          counts={{ open: 0, delivering: 0, done: 0 }}
          search={{ value: "", onChange: () => {}, active: false, unmatched: new Set() }}
          more={{ delivering: null, done: null }}
          loaded={false}
          refresh={() => {}}
          doc={null}
          onSelectDoc={() => {}}
        />
      </SightProvider>,
    );
    expect(screen.getAllByRole("button", { name: /^End/ }).length).toBeGreaterThan(0);
  });

  it("opens the exploration ?session= names", () => {
    window.history.replaceState(null, "", "/explorations?session=s-asks");
    draw(rows, { open: 6, delivering: 1, done: 0 });
    expect(screen.getByRole("link", { current: true }).getAttribute("href")).toBe("/sessions/s-asks");
    expect(streamed).toContain("s-asks");
    expect(streamed.filter((id) => id !== "s-asks")).toEqual([]);
    expect(screen.queryByText("Pick an exploration to read it.")).toBeNull();
  });

  // AFK-3243: the row's link covers the avatar, so a title on it never shows.
  it("names a row's owner by their avatar, here now while they have it open", () => {
    draw(rows, { open: 6, delivering: 1, done: 0 });
    const here = screen.getByRole("img", { name: "Example Person, here now" });
    expect(here.hasAttribute("title")).toBe(false);
    expect(screen.getByRole("img", { name: "Sam Okafor" }).hasAttribute("title")).toBe(false);
    expect(screen.getAllByRole("img", { name: "Example Person" }).length).toBeGreaterThan(0);
    expect(screen.queryByTitle(/^Last active/)).toBeNull();
  });

  it("reads as accessible to axe with no exploration yet (Q8)", async () => {
    draw([], { open: 0, delivering: 0, done: 0 });
    screen.getAllByText(/An exploration starts from a prompt/);
    await expectAccessible(document.body, "Explorations none");
  });
});

// AFK-8506: before the host's first answer the column counts nothing and says nothing of the lists, with a
// search in the link or none, and once that read fails it says why.
describe("Explorations before its list answers", () => {
  const none = { open: 0, delivering: 0, done: 0 };
  it("leaves the chips' counts out and reads Loading… under a search opened by a link", () => {
    draw([], none, { loaded: false, failure: null, search: "totals" });
    for (const name of ["Open", "Delivering", "Done"]) expect(screen.getByRole("button", { name }).textContent).toBe(name);
    // The list's own, beside the composer's for its models.
    expect(screen.getAllByText("Loading…").some((el) => el.tagName === "P")).toBe(true);
    expect(screen.queryByText(/Nothing open/)).toBeNull();
    expect(screen.queryByText(/matches that search/)).toBeNull();
  });

  it("reads Loading… with no search, and no hint yet", () => {
    draw([], none, { loaded: false, failure: null });
    expect(screen.getAllByText("Loading…").some((el) => el.tagName === "P" && el.className.includes("px-1"))).toBe(true);
    expect(screen.queryByText(/An exploration starts from a prompt/)).toBeNull();
  });

  it("says why the first read failed, search or none", () => {
    for (const search of ["totals", undefined]) {
      draw([], none, { loaded: false, failure: "afk couldn't be reached.", search });
      const line = screen.getAllByRole("status").find((el) => el.textContent?.startsWith("Explorations couldn't be read."));
      expect(line?.textContent).toBe("Explorations couldn't be read. afk couldn't be reached.");
      expect(line?.className).toContain("text-muted-foreground");
      expect(screen.queryByText(/Nothing open/)).toBeNull();
      cleanup();
    }
  });
});

// AFK-8427: the list, the chat and Details share the page by the divider's
// rule. The list counts Details at its chosen width, so it gives way first;
// Details counts the list as drawn; and on a page too narrow for all three
// the list shows one at a time with the session, by a container query.
describe("Explorations' three columns", () => {
  let width = 1184;
  const watches: (() => void)[] = [];
  beforeEach(() => {
    width = 1184;
    localStorage.clear();
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly read: () => void) {}
        observe() {
          watches.push(this.read);
          this.read();
        }
        unobserve() {}
        disconnect() {}
      },
    );
  });
  afterEach(() => {
    watches.length = 0;
    localStorage.clear();
  });
  const narrowTo = (w: number) => {
    width = w;
    act(() => watches.forEach((read) => read()));
  };
  const list = () => screen.getByRole("separator", { name: "Resize the explorations list" });
  const details = () => screen.getByRole("separator", { name: "Resize the details pane" });
  const now = (el: HTMLElement) => Number(el.getAttribute("aria-valuenow"));
  const listColumn = () => list().parentElement!.previousElementSibling!.firstElementChild as HTMLElement;

  async function cssOf(classes: string[]): Promise<string> {
    const { compile } = await import("tailwindcss");
    const fs = await import("node:fs");
    const path = await import("node:path");
    const theme = fs.readFileSync(path.join(process.cwd(), "node_modules/tailwindcss/index.css"), "utf8");
    return (await compile(theme.replace(/@import[^;]*;/g, ""), {})).build(classes);
  }

  it("stops End on the list where Details keeps the width chosen for it, and the chat 360", () => {
    window.history.replaceState(null, "", "/explorations?session=s-working");
    draw(rows, { open: 6, delivering: 1, done: 0 });
    expect(now(list())).toBe(300);
    expect(now(details())).toBe(300);
    act(() => void fireEvent.keyDown(list(), { key: "End" }));
    // 1184 less the chat's 360, Details' 300 and the two hairlines.
    expect(now(list())).toBe(522);
    expect(now(details())).toBe(300);
    expect(localStorage.getItem("afk.explorationsWidth")).toBe("522");
    expect(localStorage.getItem("afk.explorationDetailsWidth")).toBeNull();
  });

  it("narrows the list to 220 before Details narrows, and brings both back as the page widens", () => {
    localStorage.setItem("afk.explorationsWidth", "640");
    localStorage.setItem("afk.explorationDetailsWidth", "640");
    window.history.replaceState(null, "", "/explorations?session=s-working");
    draw(rows, { open: 6, delivering: 1, done: 0 });
    narrowTo(1400);
    expect([now(list()), now(details())]).toEqual([398, 640]);
    narrowTo(1100);
    expect([now(list()), now(details())]).toEqual([220, 518]);
    narrowTo(802);
    expect([now(list()), now(details())]).toEqual([220, 220]);
    narrowTo(1440);
    expect([now(list()), now(details())]).toEqual([438, 640]);
    expect(localStorage.getItem("afk.explorationsWidth")).toBe("640");
    expect(localStorage.getItem("afk.explorationDetailsWidth")).toBe("640");
  });

  it("shows one at a time with Details open on a page under 802px, and Details then counts only the chat", () => {
    localStorage.setItem("afk.explorationDetailsWidth", "640");
    width = 768;
    window.history.replaceState(null, "", "/explorations?session=s-working");
    draw(rows, { open: 6, delivering: 1, done: 0 });
    expect(listColumn().classList).toContain("lg:@max-[802px]/explorations:hidden");
    expect(list().parentElement!.classList).toContain("lg:@max-[802px]/explorations:hidden");
    // The chat and Details fill the page: 768 less the chat's 360 and a hairline.
    expect(now(details())).toBe(407);
    const back = screen.getByRole("link", { name: "Back to Explorations" });
    expect(back.classList).toContain("lg:@min-[802px]/explorations:hidden");
    expect(back.classList).not.toContain("lg:hidden");
  });

  it("keeps the list beside the session with Details closed, and with nothing open", () => {
    localStorage.setItem("afk.explorationDetailsOpen", "false");
    width = 768;
    window.history.replaceState(null, "", "/explorations?session=s-working");
    draw(rows, { open: 6, delivering: 1, done: 0 });
    expect(listColumn().classList).not.toContain("lg:@max-[802px]/explorations:hidden");
    expect(screen.getByRole("link", { name: "Back to Explorations" }).classList).toContain("lg:hidden");
    cleanup();
    localStorage.clear();
    window.history.replaceState(null, "", "/explorations");
    draw(rows, { open: 6, delivering: 1, done: 0 });
    expect(listColumn().classList).not.toContain("lg:@max-[802px]/explorations:hidden");
  });

  it("compiles the switch as a container query on the page's own width, inside the desk breakpoint", async () => {
    const css = await cssOf([
      "@container/explorations",
      "lg:@max-[802px]/explorations:hidden",
      "lg:@min-[802px]/explorations:hidden",
    ]);
    expect(css).toMatch(/container-type: inline-size;\s*container-name: explorations;/);
    expect(css).toMatch(/@media \(width >= 64rem\) \{[\s\S]*@container explorations \(width < 802px\) \{[\s\S]*display: none;/);
    expect(css).toMatch(/@media \(width >= 64rem\) \{[\s\S]*@container explorations \(width >= 802px\) \{[\s\S]*display: none;/);
  });
});

// AFK-10591. A demo's own message box, with no product manager live, sends
// its words on Enter: while that write is out the box locks, keeping focus
// and its name, with Sending… beneath it, as the UX standard's *A press says
// what it is doing until afk answers* has it.
describe("the sitting's message box while its write is out (AFK-10591)", () => {
  it("reads Sending… on Enter, the box read-only and still focused", async () => {
    let answer = () => {};
    held = new Promise((resolve) => (answer = resolve));
    render(<StageSession sessionId={null} productId="p1" chatClassName="flex" header={() => null} onRevived={() => {}} />);
    const box = screen.getAllByRole("textbox", { name: "Message the product manager" })[0] as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Show me the refund path" } });
    box.focus();
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
      fireEvent.keyUp(box, { key: "Enter" });
    });
    expect(screen.getByRole("status").textContent).toBe("Sending…");
    expect(box.readOnly).toBe(true);
    expect(document.activeElement).toBe(box);
    expect(screen.getAllByRole("textbox", { name: "Message the product manager" })[0]).toBe(box);
    await expectAccessible(document.body, "SittingComposer Sending…");
    await act(async () => answer());
    expect(box.readOnly).toBe(false);
  });

  // AFK-11892: Sending… holds past the message's answer until the stage's read after it lands.
  it("holds Sending… until the stage's read after the message lands, then clears the box (AFK-11892)", async () => {
    let land = () => {};
    press.stageRead = new Promise((resolve) => (land = resolve));
    render(<StageSession sessionId={null} productId="p1" chatClassName="flex" header={() => null} onRevived={() => {}} />);
    const box = screen.getAllByRole("textbox", { name: "Message the product manager" })[0] as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Show me the refund path" } });
    await act(async () => fireEvent.keyDown(box, { key: "Enter" }));
    // The message's write has answered ok; the stage's read is still out.
    expect(screen.getByRole("status").textContent).toBe("Sending…");
    expect(box.readOnly).toBe(true);
    expect(box.value).toBe("Show me the refund path");
    await act(async () => land());
    await waitFor(() => expect(screen.queryByText("Sending…")).toBeNull());
    expect(box.readOnly).toBe(false);
    expect(box.value).toBe("");
  });
});

// AFK-11246. Start's refusal reads under the composer, and the sitting's
// message box's under the box, as `role="alert"`, never the browser's
// alert(); Starting… holds until the list's read after a start lands.
describe("a press's refusal and the read after it (AFK-11246)", () => {
  const product = { scope: { kind: "product", id: "p1", slug: "fixture", name: "Fixture product", clientId: "c1", clientName: "Acme" }, productIds: ["p1"] } as PageScope;
  async function drawStart(refresh: () => unknown = () => {}) {
    const { SightProvider } = await import("./SightProvider");
    press.models = true;
    render(
      <SightProvider sight={{ all: null, clients: {}, products: { p1: "member" } }}>
        <Explorations
          scope={product}
          sessions={[]}
          places={places}
          counts={{ open: 0, delivering: 0, done: 0 }}
          search={{ value: "", onChange: () => {}, active: false, unmatched: new Set() }}
          more={{ delivering: null, done: null }}
          loaded
          refresh={refresh}
          doc={null}
          onSelectDoc={() => {}}
        />
      </SightProvider>,
    );
    fireEvent.change(screen.getByPlaceholderText("Explore an idea, a question, a hunch…"), { target: { value: "Why do fixture totals round?" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Start session" })));
  }

  it("says Start's refusal under the composer, keeping what was typed", async () => {
    const browserAlert = vi.spyOn(window, "alert").mockImplementation(() => {});
    press.refuse = true;
    await drawStart();
    const line = await screen.findByRole("alert");
    const box = screen.getByPlaceholderText("Explore an idea, a question, a hunch…") as HTMLTextAreaElement;
    expect({ line: line.textContent, under: line.previousElementSibling!.contains(box), kept: box.value, alerted: browserAlert.mock.calls.length }).toEqual({
      line: "Could not start the exploration: afk couldn't be reached.",
      under: true,
      kept: "Why do fixture totals round?",
      alerted: 0,
    });
  });

  it("holds Starting… until the list's read after the start lands", async () => {
    let land = () => {};
    const read = new Promise<void>((resolve) => (land = resolve));
    await drawStart(() => read);
    // The composer's own word, not the opened session's header, which says Starting… of the session itself.
    const composer = () => screen.getByPlaceholderText("Explore an idea, a question, a hunch…").closest(".cc-composer") as HTMLElement;
    expect(within(composer()).getByText("Starting…")).toBeTruthy();
    await act(async () => land());
    await waitFor(() => expect(within(composer()).queryByText("Starting…")).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says the sitting's message box's refusal under the box, keeping the words", async () => {
    const browserAlert = vi.spyOn(window, "alert").mockImplementation(() => {});
    press.refuse = true;
    render(<StageSession sessionId={null} productId="p1" chatClassName="flex" header={() => null} onRevived={() => {}} />);
    const box = screen.getAllByRole("textbox", { name: "Message the product manager" })[0] as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Show me the refund path" } });
    await act(async () => fireEvent.keyDown(box, { key: "Enter" }));
    const line = await screen.findByRole("alert");
    expect({ line: line.textContent, beside: line.parentElement!.contains(box), kept: box.value, alerted: browserAlert.mock.calls.length }).toEqual({
      line: "Couldn't send that: afk couldn't be reached.",
      beside: true,
      kept: "Show me the refund path",
      alerted: 0,
    });
  });
});

// AFK-13950: an exploration whose stored question names someone says, on its
// row, in its header and in Details' status, that it waits on them, and its
// Owner row still names its owner.
describe("an exploration whose stored question names someone", () => {
  const bo = { id: "person-3", name: "Bo Lind" };
  const ownerRow = () => screen.getByText("Owner", { selector: "dt" }).nextElementSibling!.textContent;
  const asked = (askee: Exploration["askee"]) => [
    exploration({ id: "s-asked", title: "A loyalty stamp card", owner: sam, asks: 1, askee, status: "idle", rest: rest("waiting") }),
  ];

  it("reads waiting on that person to the owner, everywhere it says whom it waits on", () => {
    reader.you = { ...sam, signOut: "/sign-out" };
    window.history.replaceState(null, "", "/explorations?session=s-asked");
    draw(asked(bo), { open: 1, delivering: 0, done: 0 });
    // The row, the header and Details' status.
    expect(screen.getAllByText(/waiting on Bo Lind/)).toHaveLength(3);
    expect(screen.queryByText(/waiting on Sam Okafor/)).toBeNull();
    expect(ownerRow()).not.toContain("Bo Lind");
  });

  it("reads needs you to the person it names", () => {
    reader.you = { ...bo, signOut: "/sign-out" };
    window.history.replaceState(null, "", "/explorations?session=s-asked");
    draw(asked(bo), { open: 1, delivering: 0, done: 0 });
    expect(screen.queryByText(/waiting on/)).toBeNull();
    expect(screen.getAllByText(/needs you/).length).toBeGreaterThanOrEqual(3);
    expect(ownerRow()).toContain("Sam Okafor");
  });

  it("names the owner as before where it names nobody", () => {
    reader.you = { ...bo, signOut: "/sign-out" };
    window.history.replaceState(null, "", "/explorations?session=s-asked");
    draw(asked(null), { open: 1, delivering: 0, done: 0 });
    expect(screen.getAllByText(/waiting on Sam Okafor/)).toHaveLength(3);
  });
});
