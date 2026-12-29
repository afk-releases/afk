// @vitest-environment jsdom
//
// The Inbox pane (AFK-763, M2 of AFK-759's plan): a question's or a stuck
// item's pane is the asking session itself, under a header saying who it is
// from, what it is and when it asked. The Inbox no longer draws a stored
// question a second way; the session's own card is the one answered. Below
// `lg` the item opens full screen, and a back arrow returns to the list.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { format } from "date-fns/format";
import type { InboxItem, InboxPayload } from "@/lib/domain/activity";
import InboxView, { AmendmentRead } from "./InboxView";
import { SightProvider } from "./SightProvider";
import { YouProvider } from "./you-context";
import { ALL_SCOPE } from "@/lib/scope";
import { expectAccessible } from "./test-a11y";
import { aMinuteOn, expectFailureLine, FAILURES } from "./test-failures";
import { PermissionBody } from "./PermissionBody";
import { expectHere, expectNewTab } from "./test-link-marks";
import { NOTE_MAX, tooLongWords } from "@/lib/typed-bounds";

// The transcript is not under test: only which session the pane mounts, and whether it can be written to.
vi.mock("./SessionPanel", () => ({
  default: ({ sessionId, readOnly }: { sessionId: string; readOnly?: boolean }) => (
    <div data-testid="panel" data-read-only={readOnly ? "true" : undefined}>
      {sessionId}
    </div>
  ),
}));

// An ask's pane is the todo pane, with its Done; what it was handed is kept, to see what it reads for itself.
const handed: { todo: unknown; reading?: unknown; behind?: unknown; behindFailure?: unknown }[] = [];
vi.mock("./TodoDetail", () => ({
  default: (props: { todo: unknown; reading?: unknown; behind?: unknown; behindFailure?: unknown }) => {
    handed.push({ todo: props.todo, reading: props.reading, behind: props.behind, behindFailure: props.behindFailure });
    return <button type="button">Done</button>;
  },
}));

vi.mock("./PageHeader", () => ({ default: ({ title }: { title: string }) => <h1>{title}</h1> }));

let search = "";
vi.mock("next/navigation", () => ({
  usePathname: () => "/inbox",
  useSearchParams: () => new URLSearchParams(search),
  useRouter: () => ({ push: (href: string) => pushed.push(href), back: vi.fn() }),
}));
// Where a press sends the reader on, in a recorder the tests own (AFK-11892).
const pushed: string[] = [];

// As the provider answers: null until the first read, with `failure` once that read failed (AFK-8506).
let inbox: InboxPayload | null = { items: [] };
let inboxFailure: string | null = null;
// The Inbox's read a press starts after it lands (AFK-11246): a test may hold it.
let inboxRead: () => Promise<void> = async () => {};
vi.mock("./InboxProvider", () => ({
  useInbox: () => ({ inbox, failure: inboxFailure, refresh: () => inboxRead() }),
}));

const NOW = new Date();

function item(over: Partial<InboxItem>): InboxItem {
  return {
    key: "questions:t1",
    kind: "question",
    ref: "AFK-1",
    title: "Which vault?",
    product: { id: "p1", name: "afk" },
    client: null,
    from: { lead: "AFK-1", trail: "afk Do" },
    subject: "Vault",
    snippet: "Which vault?",
    count: 2,
    at: NOW.toISOString(),
    due: null,
    unblocks: [],
    behind: 0,
    unread: false,
    settled: null,
    ...over,
  };
}

const question = item({
  question: {
    id: "q1",
    question: "Which vault holds the key?",
    header: "Vault",
    multiSelect: false,
    options: [{ label: "Yes" }, { label: "No" }],
    sessionId: "s1",
    sessionHref: "/activity?todo=AFK-1",
    todoId: "t1",
  } as InboxItem["question"],
  session: { id: "s1", title: "The todo's own title", href: "/activity?todo=AFK-1" },
});

/** A by-eye check on its checkout, waiting, as the presses' tests read it. */
function checkoutCheck() {
  return {
    id: "b1",
    productId: "p1",
    item: "checkout",
    title: "The checkout's confirm",
    question: "Does the confirm read clearly on a phone?",
    bring: [],
    steps: ["Open the checkout"],
    picture: null,
    surfaceRef: null,
    line: null,
    environment: "integration",
    setUp: "ux_manager",
    setUpAskedAt: null,
    setUpAt: null,
    setUpNote: null,
    outcome: null,
    note: null,
    settledAt: null,
    settledBy: null,
    sessionId: null,
    createdAt: NOW.toISOString(),
  };
}

function setUrl(next: string) {
  search = next;
}

/** Fixture's kick-off, ready in the Inbox and open in its pane. */
function showKickOff() {
  inbox = {
    items: [
      item({
        key: "demo:p1",
        kind: "demo",
        ref: null,
        title: "Fixture's kick-off is ready: 3 slides",
        from: { lead: "Fixture product manager", trail: null },
        subject: "Kick-off ready",
        count: 1,
        demo: { slides: 3 } as InboxItem["demo"],
      }),
    ],
  };
  search = "item=demo:p1";
}

let compact = false;

beforeEach(() => {
  search = "";
  compact = false;
  inboxFailure = null;
  inboxRead = async () => {};
  vi.stubGlobal("matchMedia", () => ({
    matches: compact,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })));
  vi.spyOn(window.history, "pushState").mockImplementation((_s, _t, url) => setUrl(String(url).split("?")[1] ?? ""));
  vi.spyOn(window.history, "replaceState").mockImplementation((_s, _t, url) => setUrl(String(url).split("?")[1] ?? ""));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("the Inbox pane", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    inbox = { items: [question] };
    render(<InboxView scope={ALL_SCOPE} />);
    await expectAccessible(document.body, "InboxView");
  });

  /* AFK-7220: a command the ops manager placed reads as a Command from it,
     for the Do, whose ref keeps its icon and is never cut. */
  it("draws a placed command as a Command from the ops manager, for its Do's whole ref", () => {
    const placed = item({
      key: "questions:t1:placed",
      count: 1,
      from: { lead: "afk ops manager", trail: "for AFK-1" },
      subject: "Read the log",
      question: {
        ...question.question!,
        forwardedBy: "the ops manager",
        command: { title: "Read the log", why: "w", command: "kubectl logs x", productId: "p1", ref: "AFK-1" },
      } as InboxItem["question"],
      session: question.session,
    });
    inbox = { items: [placed] };
    render(<InboxView scope={ALL_SCOPE} />);
    const row = screen.getByRole("link", { name: /^afk ops manager for AFK-1: Read the log/ });
    const trail = [...row.parentElement!.querySelectorAll("span")].find((e) => e.textContent === "for AFK-1")!;
    expect(trail.className).toContain("shrink-0");
    expect(trail.className).not.toContain("truncate");
    expect(trail.className).toContain("font-mono");
    expect(screen.getAllByText("Command").length).toBeGreaterThan(0);
  });

  it("opens nothing until an item is named", () => {
    inbox = { items: [question] };
    render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.queryByTestId("panel")).toBeNull();
    expect(screen.getByText("Choose an item to open it.")).toBeTruthy();
  });

  /* AFK-8506: until the list is in, the pane beside it says nothing of it,
     and a `?item=` opens once the list holds it. */
  describe("before the list is in (AFK-8506)", () => {
    it("draws no empty words in the pane while the list is held, then opens ?item= once the list holds it", async () => {
      inbox = null;
      search = "item=questions:t1";
      const { rerender } = render(<InboxView scope={ALL_SCOPE} />);
      expect(await screen.findByText("Loading…")).toBeTruthy();
      expect(screen.queryByText("Nothing is waiting on you.")).toBeNull();
      expect(screen.queryByText("Choose an item to open it.")).toBeNull();
      expect(screen.queryByTestId("panel")).toBeNull();
      expect(search).toBe("item=questions:t1");
      inbox = { items: [question] };
      rerender(<InboxView scope={ALL_SCOPE} />);
      expect(screen.getByTestId("panel").textContent).toBe("s1");
      expect(search).toBe("item=questions:t1");
    });

    it("draws no empty words for Unclaimed while the list is held, an old Your groups link opening it", async () => {
      inbox = null;
      search = "tab=groups";
      render(<InboxView scope={ALL_SCOPE} />);
      expect(await screen.findByText("Loading…")).toBeTruthy();
      expect(screen.queryByText("Nothing is waiting for someone to take it.")).toBeNull();
      expect(screen.getByRole("tab", { name: /^Unclaimed/ }).getAttribute("aria-selected")).toBe("true");
    });

    it("draws only the list's failure line once the list's read failed, and no empty words in the pane", () => {
      inbox = null;
      inboxFailure = "afk couldn't be reached.";
      render(<InboxView scope={ALL_SCOPE} />);
      const line = screen.getByRole("status");
      expect(line.textContent).toBe("This couldn't be read. afk couldn't be reached.");
      expect(line.className).toContain("text-muted-foreground");
      expect(screen.queryByText("Nothing is waiting on you.")).toBeNull();
      expect(screen.queryByText("Choose an item to open it.")).toBeNull();
    });
  });

  it("names the tab after the open item, the Inbox's count first, and lets it go when the item closes (AFK-867)", () => {
    inbox = { items: [question] };
    search = "item=questions:t1";
    const { unmount } = render(<InboxView scope={ALL_SCOPE} />);
    expect(document.title).toBe(`(1) ${question.subject}`);
    unmount();
    expect(document.title).toBe("");
  });

  it("is a question's asking session, headed by From, its title and when it asked, with Open session", () => {
    inbox = { items: [question] };
    search = "item=questions:t1";
    render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByTestId("panel").textContent).toBe("s1");
    expect(screen.getByTestId("panel").dataset.readOnly).toBeUndefined();
    const pane = screen.getByRole("complementary");
    expect(pane.querySelector("h2")!.textContent).toBe("The todo's own title");
    expect(pane.textContent).toMatch(/asked you 2 questions at \d\d:\d\d · you weren't in the conversation/);
    expect(screen.getByRole("link", { name: /Open session/ }).getAttribute("href")).toBe("/activity?todo=AFK-1");
    expectHere(screen.getByRole("link", { name: /Open session/ }));
    // The Inbox's own second drawing of the question is gone.
    expect(screen.queryByRole("button", { name: "Answer" })).toBeNull();
    expect(screen.queryByText("Which vault holds the key?")).toBeNull();
  });

  it("heads a stored delivery chain's card with the word its badge draws (AFK-3533)", () => {
    const proposal = { kind: "chain", action: "change", name: "hub", product: "acme", current: ["hub: soak"], proposed: ["hub: soak, window"] };
    inbox = { items: [item({ count: 1, question: { ...question.question!, card: { tool: "mcp__harness__delivery", proposal } } })] };
    search = "item=questions:t1";
    render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByRole("complementary").textContent).toContain("Delivery chain · from ");
    cleanup();
    render(<PermissionBody toolName="mcp__harness__delivery" input={proposal} />);
    expect(document.querySelector('[data-slot="badge"]')!.textContent).toBe("Delivery chain");
  });

  it("counts what waits further down after the chip's own, italic and worded, and lists it under Behind it as the pane opens (AFK-1021, AFK-1774)", async () => {
    const need = (ref: string) => ({
      ref, id: ref, title: `${ref}'s title`, state: "open" as const, outcome: null, productId: "p1", productName: "afk",
    });
    const asked: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      asked.push(String(url));
      return new Response(JSON.stringify({ behind: [need("AFK-2"), need("AFK-3")] }), { headers: { "content-type": "application/json" } });
    }));
    // Without its session, so the pane is the item's own, where Unblocks is listed (an ask's is TodoDetail's).
    inbox = { items: [{ ...question, session: undefined, unblocks: [need("AFK-1")], behind: 2 }] };
    search = "item=questions:t1";
    render(<InboxView scope={ALL_SCOPE} />);
    const chip = screen.getAllByText(/^unblocks 1/)[0];
    expect(chip.textContent).toBe("unblocks 1 · +2 behind");
    expect(chip.querySelector("i")!.textContent).toBe("+2 behind");
    expect(chip.getAttribute("title")).toBeNull();
    const pane = screen.getByRole("complementary");
    expect(pane.textContent).toContain("Unblocks · 1");
    expect(await screen.findByText(/Behind it · 2/)).toBeTruthy();
    expect(asked).toContain(`/api/todos/${question.ref}/needs?behind=1`);
    vi.unstubAllGlobals();
  });

  /* AFK-8506: *Behind it* claims nothing before its read answers. */
  describe("Behind it before its read answers (AFK-8506)", () => {
    const need = (ref: string) => ({
      ref, id: ref, title: `${ref}'s title`, state: "open" as const, outcome: null, productId: "p1", productName: "afk",
    });

    it("reads Loading… in Behind it's place while its read is held, and no Behind it", async () => {
      vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
      inbox = { items: [{ ...question, session: undefined, unblocks: [need("AFK-1")], behind: 2 }] };
      search = "item=questions:t1";
      render(<InboxView scope={ALL_SCOPE} />);
      const pane = screen.getByRole("complementary");
      expect(await within(pane).findByText("Loading…")).toBeTruthy();
      expect(pane.textContent).toContain("Unblocks · 1");
      expect(pane.textContent).not.toContain("Behind it");
    });

    it("reads the shared line in Behind it's place once its first read failed", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
      inbox = { items: [{ ...question, session: undefined, unblocks: [need("AFK-1")], behind: 2 }] };
      search = "item=questions:t1";
      render(<InboxView scope={ALL_SCOPE} />);
      const pane = screen.getByRole("complementary");
      const line = await within(pane).findByRole("status");
      expect(line.textContent).toBe("What it unblocks couldn't be read. afk couldn't be reached.");
      expect(line.className).toContain("text-muted-foreground");
      expect(pane.textContent).not.toContain("Behind it");
      expect(within(pane).queryByText("Loading…")).toBeNull();
    });

    it("hands an ask's pane a null behind until its read answers, and why once it failed", async () => {
      const ask = item({ key: "ask:t3", kind: "ask", ref: "AFK-3", title: "Grant the App", subject: "Grant the App", count: 1, behind: 2 });
      inbox = { items: [{ ...ask, ask: { raisedAt: null } } as unknown as InboxItem] };
      search = "item=ask:t3";
      handed.length = 0;
      vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
      render(<InboxView scope={ALL_SCOPE} />);
      expect(handed.at(-1)).toMatchObject({ behind: null, behindFailure: null });
      await waitFor(() => expect(handed.at(-1)).toMatchObject({ behind: null, behindFailure: "afk couldn't be reached." }));
    });
  });

  it("reads unblocks as before where nothing waits further down", () => {
    inbox = { items: [{ ...question, unblocks: [{ ref: "AFK-1", id: "AFK-1", title: "t", state: "open", outcome: null, productId: "p1", productName: "afk" }] }] };
    render(<InboxView scope={ALL_SCOPE} />);
    const chip = screen.getAllByText(/^unblocks 1/)[0];
    expect(chip.textContent).toBe("unblocks 1");
    expect(chip.getAttribute("title")).toBeNull();
  });

  it("is a stuck item's session, with Revive and End it in its header", () => {
    inbox = {
      items: [
        item({
          key: "stuck:t2",
          kind: "stuck",
          ref: "AFK-2",
          title: "Parked Do",
          from: { lead: "AFK-2", trail: "afk Do" },
          subject: "Parked, nothing will wake it",
          count: 1,
          stuck: { why: "parked", sessionId: "s2", todoId: "t2", live: false, href: "/activity?todo=AFK-2", lastSaid: null, line: null },
          session: { id: "s2", title: "Parked Do", href: "/activity?todo=AFK-2" },
        }),
      ],
    };
    search = "item=stuck:t2";
    render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByTestId("panel").textContent).toBe("s2");
    // AFK-7231: the byline names no card.
    expect(document.body.textContent).toContain("no rest, no wait, and no question for you");
    expect(document.body.textContent).not.toMatch(/\bcards?\b/i);
    expect(screen.getByRole("button", { name: "Revive" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "End it" })).toBeTruthy();
  });

  // AFK-5675: End it takes the todo off with no stop, and its hint says what comes next, in the header and the body.
  it("says where End it leaves a stuck Do's todo, by whether it has a place, and sends no stop", async () => {
    const stuck = (placed: boolean, sessionId: string | null) =>
      item({
        key: "stuck:t6",
        kind: "stuck",
        ref: "AFK-6",
        title: "Lost Do",
        from: { lead: "AFK-6", trail: "afk Do" },
        subject: "Parked, nothing will wake it",
        count: 1,
        stuck: { why: "parked", sessionId, todoId: "t6", live: false, href: null, lastSaid: null, line: null, placed },
        ...(sessionId ? { session: { id: sessionId, title: "Lost Do", href: "/activity?todo=AFK-6" } } : {}),
      });
    const placedHint = "End it takes the todo off Activity, and the sweep starts it again where it stands in the order.";
    const unplacedHint = "End it takes the todo off Activity, open: nothing starts it until it is placed.";
    search = "item=stuck:t6";
    // The session pane's header.
    inbox = { items: [stuck(true, "s6")] };
    const { unmount } = render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByRole("complementary").textContent).toContain(`Revive starts it again where it stopped. ${placedHint}`);
    unmount();
    inbox = { items: [stuck(false, "s6")] };
    const again = render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByRole("complementary").textContent).toContain(unplacedHint);
    again.unmount();
    // The pane's body, with no session on record to show.
    inbox = { items: [stuck(true, null)] };
    const body = render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByRole("complementary").textContent).toContain(placedHint);
    body.unmount();
    inbox = { items: [stuck(false, null)] };
    render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByRole("complementary").textContent).toContain(unplacedHint);
    const fetched: { url: string; method?: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      fetched.push({ url, method: init?.method });
      return { ok: true, status: 200, json: async () => ({}) };
    }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "End it" }));
    });
    expect(fetched).toContainEqual({ url: "/api/todos/AFK-6/activity?stop=false", method: "DELETE" });
  });

  // AFK-13839: an exploration afk ended while it asked you keeps End it, which ends it for good, and no Revive: a reply revives it.
  it("offers End it on an exploration that ended asking you, and ends it by its session", async () => {
    inbox = {
      items: [
        item({
          key: "stuck:s9",
          kind: "stuck",
          ref: "AFK-9",
          title: "Which layout",
          from: { lead: "afk", trail: "AFK-9" },
          subject: "Asking you",
          count: 1,
          stuck: { why: "asking", sessionId: "s9", todoId: null, live: false, href: "/explorations?session=s9", lastSaid: "A or B?", line: null },
          session: { id: "s9", title: "Which layout", href: "/explorations?session=s9" },
        }),
      ],
    };
    search = "item=stuck:s9";
    render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.queryByRole("button", { name: "Revive" })).toBeNull();
    // An exploration's ref is its own, so its byline names no Do.
    expect(document.body.textContent).toContain("this session asking you");
    expect(document.body.textContent).not.toContain("the Do asking you");
    const fetched: { url: string; method?: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      fetched.push({ url, method: init?.method });
      return { ok: true, status: 200, json: async () => ({}) };
    }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "End it" }));
    });
    expect(fetched).toContainEqual({ url: "/api/sessions/s9/end", method: "POST" });
  });

  // AFK-2973: a Do afk parked after an hour on a background task says so.
  it("says a parked Do was parked after waiting an hour on a background task", () => {
    inbox = {
      items: [
        item({
          key: "stuck:t4",
          kind: "stuck",
          ref: "AFK-4",
          title: "Hung Do",
          from: { lead: "AFK-4", trail: "afk Do" },
          subject: "Parked, nothing will wake it",
          count: 1,
          stuck: { why: "parked", sessionId: "s4", todoId: "t4", live: false, href: null, lastSaid: "Polling the fixture session.", line: null, parkedBy: "waiting" },
        }),
      ],
    };
    search = "item=stuck:t4";
    render(<InboxView scope={ALL_SCOPE} />);
    const pane = screen.getByRole("complementary");
    expect(pane.textContent).toContain("Then it waited an hour on a background task, and afk parked it to give the slot back.");
    expect(pane.textContent).not.toContain("nothing scheduled to bring it back");
    expect(pane.textContent).toContain("the Do parked by afk");
    expect(pane.textContent).toContain(", after waiting an hour on a background task");
    expect(screen.getByRole("button", { name: "Revive" })).toBeTruthy();
  });

  // AFK-7028: a park that left a branch and document edits ahead of main says so, and Revive tells the Do.
  it("says what a parked Do left ahead of main, and Revive tells it", async () => {
    const ahead = { branches: [{ repo: "app", branch: "s/AFK-7/helper", head: "abc1234def" }], docs: [{ id: "d1", title: "Testing", version: 12 }], moreDocs: 0 };
    inbox = {
      items: [
        item({
          key: "stuck:t7",
          kind: "stuck",
          ref: "AFK-7",
          title: "Flaky test",
          from: { lead: "AFK-7", trail: "afk Do" },
          subject: "Parked, nothing will wake it",
          count: 1,
          stuck: { why: "parked", sessionId: "s7", todoId: "t7", live: false, href: null, lastSaid: "Twenty shard runs started.", line: null, parkedBy: "waiting", ahead },
        }),
      ],
    };
    search = "item=stuck:t7";
    render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByRole("complementary").textContent).toContain(
      "It left work ahead of main: s/AFK-7/helper on app at abc1234 waits unlanded, and Testing (v12) describes that work rather than main until it lands.",
    );
    // The tip reads short, with the whole hash in its title.
    expect(screen.getAllByTitle("abc1234def")[0].textContent).toBe("abc1234");
    const sent: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      sent.push(String(init?.body ?? ""));
      return { ok: true, status: 200, json: async () => ({}) };
    }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Revive" }));
    });
    expect(sent.join("")).toContain("You left s/AFK-7/helper on app at abc1234 unlanded, and document edits ahead of main (Testing (v12)): land it, or put back what won't land.");
  });

  // AFK-4197: a Do afk parked when its cell gateway refused its token says so, and that Revive gives it a new one.
  it("says a parked Do was parked when its cell gateway refused its token", () => {
    inbox = {
      items: [
        item({
          key: "stuck:t5",
          kind: "stuck",
          ref: "AFK-5",
          title: "Refused Do",
          from: { lead: "AFK-5", trail: "afk Do" },
          subject: "Parked, nothing will wake it",
          count: 1,
          stuck: { why: "parked", sessionId: "s5", todoId: "t5", live: false, href: null, lastSaid: "Re-cloning the repo.", line: null, parkedBy: "refused" },
        }),
      ],
    };
    search = "item=stuck:t5";
    render(<InboxView scope={ALL_SCOPE} />);
    const pane = screen.getByRole("complementary");
    expect(pane.textContent).toContain("Then the cell gateway refused the session's token and failed every call from the pod, so afk parked the session at once.");
    expect(pane.textContent).toContain(", after the cell gateway refused the session's token");
    expect(screen.getByRole("button", { name: "Revive" })).toBeTruthy();
  });

  // AFK-6041: a parked Do whose session stopped on an error says so, quotes it, and Revive tells it.
  describe("a parked Do that stopped on an error", () => {
    const stopped = (stopped: NonNullable<InboxItem["stuck"]>["stopped"], withSession: boolean) => {
      inbox = {
        items: [
          item({
            key: "stuck:t8",
            kind: "stuck",
            ref: "AFK-8",
            title: "Dead Do",
            from: { lead: "AFK-8", trail: "afk Do" },
            subject: "Parked, nothing will wake it",
            count: 1,
            stuck: { why: "parked", sessionId: "s8", todoId: "t8", live: false, href: null, lastSaid: "Running the suite.", line: null, ...(stopped ? { stopped } : {}) },
            ...(withSession ? { session: { id: "s8", title: "Dead Do", href: "/activity?todo=AFK-8" } } : {}),
          }),
        ],
      };
      search = "item=stuck:t8";
      render(<InboxView scope={ALL_SCOPE} />);
    };
    const revived = async () => {
      const sent: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
        sent.push(String(init?.body ?? ""));
        return { ok: true, status: 200, json: async () => ({}) };
      }));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Revive" }));
      });
      return sent.join("");
    };

    it("says its runner died, when, and that afk didn't bring it back, quoting the error", async () => {
      stopped({ message: "its runner died", runner: true }, true);
      expect(document.body.textContent).toContain("the Do's runner died just now · afk didn't bring it back");
      expect(document.body.textContent).not.toContain("no rest, no wait");
      expect(document.body.textContent).toContain("The runner died, and afk didn't bring the session back. The error: “its runner died”");
      expect(await revived()).toContain(
        'Revived from the Inbox: your runner died mid-turn (\\"its runner died\\"), and afk didn\'t bring you back, so whatever you were running stopped partway. Check what you were doing when it died',
      );
    });

    it("names a runner that died again soon after its revive, and a revive that gave up", () => {
      stopped({ message: "its pod ran out of memory at 4.5 GiB again, 95s after its revive, so it was not revived again", runner: true, again: 95 }, false);
      expect(screen.getByRole("complementary").textContent).toContain("The runner died 2 minutes after afk had revived the session, so afk didn't bring it back again.");
      expect(screen.getByRole("complementary").textContent).toContain("“its pod ran out of memory at 4.5 GiB again");
      cleanup();
      stopped({ message: "its runner died", runner: true, gaveUp: true }, false);
      expect(screen.getByRole("complementary").textContent).toContain("The runner died, and afk didn't bring the session back: no session could start in the 12 hours afk tries.");
      expect(screen.getByRole("complementary").textContent).not.toContain("nothing scheduled to bring it back");
    });

    it("says another error stopped it, quoting it, and Revive says so", async () => {
      stopped({ message: "Claude.ai has been failing for 4h (8 attempts).", runner: false }, true);
      expect(document.body.textContent).toContain("the Do stopped on an error just now");
      expect(document.body.textContent).not.toContain("runner died");
      expect(document.body.textContent).toContain("It stopped on an error, and nothing will wake it. The error: “Claude.ai has been failing for 4h (8 attempts).”");
      expect(await revived()).toContain('Revived from the Inbox: you stopped on an error (\\"Claude.ai has been failing for 4h (8 attempts).\\"). Check what you were doing when it stopped');
    });

    it("reads as before for a parked Do with no error", async () => {
      stopped(undefined, false);
      const pane = screen.getByRole("complementary");
      expect(pane.textContent).toContain("the Do parked just now · no rest, no wait, and no question for you");
      expect(pane.textContent).toContain("Then the turn ended with nothing scheduled to bring it back.");
      expect(pane.textContent).not.toContain("The error:");
      expect(await revived()).toContain("Revived from the Inbox: your last turn ended with nothing scheduled to bring you back");
    });
  });

  // AFK-304: its pane is the loose end it took, with Revive and Let it go, and no End it.
  it("shows a session that ended holding a loose end with what it took, Revive and Let it go", () => {
    inbox = {
      items: [
        item({
          key: "stuck:s3",
          kind: "stuck",
          ref: "AFK-3",
          title: "afk exploration",
          from: { lead: "afk exploration", trail: "AFK-3" },
          subject: "Ended holding a loose end",
          count: 1,
          stuck: {
            why: "holding",
            sessionId: "s3",
            todoId: null,
            live: false,
            href: "/explorations?session=s3",
            lastSaid: null,
            line: null,
            finding: { todo: "AFK-9", text: "The footer clips at 320." },
          },
        }),
      ],
    };
    search = "item=stuck:s3";
    render(<InboxView scope={ALL_SCOPE} />);
    const pane = screen.getByRole("complementary");
    expect(pane.textContent).toContain("The loose end it took over");
    expect(pane.textContent).toContain("The footer clips at 320.");
    expect(pane.textContent).toContain("Stuck · it ended holding a loose end");
    expect(pane.textContent).toContain("ended holding a loose end from AFK-9");
    expect(pane.textContent).toContain("It ended before asking you or filing it.");
    expect(pane.textContent).toContain("Let it go clears it here without waking the session.");
    expect(screen.getByRole("button", { name: "Revive" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Let it go" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "End it" })).toBeNull();
  });

  it("keeps an item open in the pane listed, its session writable, after it stops needing you, until you open something else", () => {
    const other = item({ key: "questions:t9", ref: "AFK-9", from: { lead: "AFK-9", trail: "afk Do" }, subject: "Other", session: { id: "s9", title: "Other", href: null } });
    inbox = { items: [question, other] };
    search = "item=questions:t1";
    const { rerender } = render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByRole("tab", { name: "Yours · 2" })).toBeTruthy();
    // Answered: the server no longer lists it.
    inbox = { items: [other] };
    rerender(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByRole("link", { name: /^AFK-1 afk Do: Vault/ })).toBeTruthy();
    expect(screen.getByTestId("panel").textContent).toBe("s1");
    expect(screen.getByTestId("panel").dataset.readOnly).toBeUndefined();
    expect(screen.getByRole("complementary").textContent).toContain("It moves to History when you open something else.");
    expect(screen.getByRole("tab", { name: "Yours · 1" })).toBeTruthy();
    // Opening another lets it go.
    fireEvent.click(screen.getByRole("link", { name: /^AFK-9 / }));
    rerender(<InboxView scope={ALL_SCOPE} />);
    expect(screen.queryByRole("link", { name: /^AFK-1 afk Do: Vault/ })).toBeNull();
  });

  /* AFK-3103: a link to an item no longer open ends on the list's URL, by a
     replace, and the list says where it went until you open something. */
  it("drops ?item= naming an item no longer open by a replace, and says it is in History until you open one", async () => {
    inbox = { items: [question] };
    search = "item=stuck:gone";
    const { rerender } = render(<InboxView scope={ALL_SCOPE} />);
    await waitFor(() => expect(search).toBe(""));
    expect(window.history.replaceState).toHaveBeenCalled();
    expect(window.history.pushState).not.toHaveBeenCalled();
    rerender(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByText("That item is no longer waiting on you: it is in History.")).toBeTruthy();
    expect(screen.getByText("Choose an item to open it.")).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: /^AFK-1 afk Do: Vault/ }));
    rerender(<InboxView scope={ALL_SCOPE} />);
    expect(screen.queryByText("That item is no longer waiting on you: it is in History.")).toBeNull();
  });

  it.each([404, 403])("drops an old question key no question has, the same way (%i)", async (status) => {
    inbox = { items: [question] };
    search = "item=question:gone";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (String(url).startsWith("/api/inbox/asker") ? { ok: false, status, json: async () => ({}) } : { ok: true, status: 200, json: async () => ({}) })));
    const { rerender } = render(<InboxView scope={ALL_SCOPE} />);
    await waitFor(() => expect(search).toBe(""));
    rerender(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByText("That item is no longer waiting on you: it is in History.")).toBeTruthy();
  });

  /* AFK-8509: any other failure keeps ?item= and says why, in the desk pane
     and, on a phone, above the list, until a read answers and opens it. */
  it.each(FAILURES)("keeps an old question key whose read fails with $name, says why in the pane, and opens it once a read answers", async ({ reply, words }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let failing = true;
    inbox = { items: [question] };
    search = "item=question:q1";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).startsWith("/api/inbox/asker") ? (failing ? reply() : Response.json({ key: "questions:t1" })) : { ok: true, status: 200, json: async () => ({}) },
      ),
    );
    const { rerender } = render(<InboxView scope={ALL_SCOPE} />);
    const line = await screen.findByText(`This item couldn't be read. ${words}`);
    expectFailureLine(line);
    expect(screen.getByRole("complementary").contains(line)).toBe(true);
    expect(screen.queryByText("Choose an item to open it.")).toBeNull();
    expect(search).toBe("item=question:q1");
    failing = false;
    await aMinuteOn();
    await waitFor(() => expect(decodeURIComponent(search)).toBe("item=questions:t1"));
    rerender(<InboxView scope={ALL_SCOPE} />);
    expect(screen.queryByText(/couldn't be read/)).toBeNull();
  });

  it("says why above the list on a phone, where the gone line stands", async () => {
    compact = true;
    inbox = { items: [question] };
    search = "item=question:q1";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (String(url).startsWith("/api/inbox/asker") ? FAILURES[0].reply() : { ok: true, status: 200, json: async () => ({}) })));
    render(<InboxView scope={ALL_SCOPE} />);
    const line = await screen.findByText(`This item couldn't be read. ${FAILURES[0].words}`);
    expectFailureLine(line);
    expect(line.compareDocumentPosition(screen.getByRole("list")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  /* AFK-13836: a push's link names its item, not its tab, so the Inbox
     opens on the tab holding it, by a replace, and stays there. */
  it("opens an Unclaimed item a link names on Unclaimed, its row marked, and stays when its tab changes", async () => {
    const shared = { ...question, place: "unclaimed" as const, why: "Waiting on anyone who steers afk" };
    const other = item({ key: "questions:t9", ref: "AFK-9", from: { lead: "AFK-9", trail: "afk Do" }, subject: "Other", tab: "you" });
    inbox = { items: [other, shared] };
    search = "item=questions:t1";
    // The setter builds on the page's own location, which the spies leave alone: give it the link.
    History.prototype.replaceState.call(window.history, null, "", `/inbox?${search}`);
    onTestFinished(() => History.prototype.replaceState.call(window.history, null, "", "/"));
    // Every history entry the page adds, so the move is seen to add none.
    const entries: string[] = [];
    vi.spyOn(window.history, "pushState").mockImplementation((_s, _t, url) => {
      entries.push(String(url));
      setUrl(String(url).split("?")[1] ?? "");
    });
    const { rerender } = render(<InboxView scope={ALL_SCOPE} />);
    await waitFor(() => expect(new URLSearchParams(search).get("tab")).toBe("unclaimed"));
    expect(new URLSearchParams(search).get("item")).toBe("questions:t1");
    expect(entries).toEqual([]);
    rerender(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByRole("tab", { name: /^Unclaimed/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("link", { name: /^AFK-1 afk Do: Vault/ }).getAttribute("aria-current")).toBe("true");
    expect(screen.queryByRole("link", { name: /^AFK-9 / })).toBeNull();
    expect(screen.getByTestId("panel").textContent).toBe("s1");
    // Its tab changing while it is open moves nothing under you (AFK-790).
    inbox = { items: [other, { ...shared, place: "yours" as const }] };
    rerender(<InboxView scope={ALL_SCOPE} />);
    await act(async () => {});
    expect(new URLSearchParams(search).get("tab")).toBe("unclaimed");
  });

  it("opens Unclaimed again for a second link to the same item, once the first was left (AFK-13836)", async () => {
    const shared = { ...question, place: "unclaimed" as const, why: "Waiting on anyone who steers afk" };
    inbox = { items: [shared] };
    search = "item=questions:t1";
    History.prototype.replaceState.call(window.history, null, "", `/inbox?${search}`);
    onTestFinished(() => History.prototype.replaceState.call(window.history, null, "", "/"));
    const { rerender } = render(<InboxView scope={ALL_SCOPE} />);
    await waitFor(() => expect(new URLSearchParams(search).get("tab")).toBe("unclaimed"));
    // Left for Yours, as switching tabs leaves it, with nothing open.
    search = "";
    History.prototype.replaceState.call(window.history, null, "", "/inbox");
    rerender(<InboxView scope={ALL_SCOPE} />);
    await act(async () => {});
    // The same item's push, tapped in the same window.
    search = "item=questions:t1";
    History.prototype.replaceState.call(window.history, null, "", `/inbox?${search}`);
    rerender(<InboxView scope={ALL_SCOPE} />);
    await waitFor(() => expect(new URLSearchParams(search).get("tab")).toBe("unclaimed"));
    expect(new URLSearchParams(search).get("item")).toBe("questions:t1");
  });

  it("leaves History where a link names an item still open (AFK-13836)", async () => {
    inbox = { items: [{ ...question, place: "unclaimed" as const }] };
    search = "tab=history&item=questions:t1";
    render(<InboxView scope={ALL_SCOPE} />);
    await act(async () => {});
    expect(new URLSearchParams(search).get("tab")).toBe("history");
  });

  it("keeps ?item= naming an open item, and one that stopped needing you while open", async () => {
    inbox = { items: [question] };
    search = "item=questions:t1";
    const { rerender } = render(<InboxView scope={ALL_SCOPE} />);
    await act(async () => {});
    inbox = { items: [] };
    rerender(<InboxView scope={ALL_SCOPE} />);
    await act(async () => {});
    expect(search).toBe("item=questions:t1");
    expect(window.history.replaceState).not.toHaveBeenCalled();
    expect(screen.queryByText("That item is no longer waiting on you: it is in History.")).toBeNull();
  });

  it("makes a row a link to its source's own page, which only a plain click opens here (AFK-835)", () => {
    const other = item({ key: "questions:t9", ref: "AFK-9", from: { lead: "AFK-9", trail: "afk Do" }, subject: "Other", session: { id: "s9", title: "Other", href: null } });
    inbox = { items: [question, other] };
    search = "item=questions:t1";
    const { rerender } = render(<InboxView scope={ALL_SCOPE} />);
    const row = screen.getByRole("link", { name: /^AFK-9 / });
    expect(row.getAttribute("href")).toBe("/sessions/s9");
    // ⌘-click and a middle click are the browser's: a tab, and the pane stays where it was.
    expect(fireEvent.click(row, { metaKey: true })).toBe(true);
    expect(fireEvent.click(row, { button: 1 })).toBe(true);
    rerender(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByTestId("panel").textContent).toBe("s1");
    // A plain click opens it here, and the link does not go.
    expect(fireEvent.click(row)).toBe(false);
    rerender(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByTestId("panel").textContent).toBe("s9");
  });

  it("swaps a settled ask's actions for a line saying so while it stays open", () => {
    const ask = item({ key: "ask:t3", kind: "ask", ref: "AFK-3", title: "Grant the App", subject: "Grant the App", count: 1, ask: {} as InboxItem["ask"] });
    inbox = { items: [ask] };
    search = "item=ask:t3";
    const { rerender } = render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
    inbox = { items: [] };
    rerender(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByRole("complementary").textContent).toContain("This is no longer waiting on you.");
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
  });

  it("keeps Click op in the chip at the head of a click op's pane once it leaves the Inbox, and Ask on a plain ask's (AFK-10492)", () => {
    for (const [clickOp, word, not] of [[true, "Click op", "Ask"], [false, "Ask", "Click op"]] as const) {
      const ask = item({ key: "ask:t3", kind: "ask", ref: "AFK-3", title: "Grant the App", subject: "Grant the App", count: 1, ask: (clickOp ? { raisedAt: null, clickOp: true } : { raisedAt: null }) as unknown as InboxItem["ask"] });
      inbox = { items: [ask] };
      search = "item=ask:t3";
      const { rerender, unmount } = render(<InboxView scope={ALL_SCOPE} />);
      inbox = { items: [] };
      rerender(<InboxView scope={ALL_SCOPE} />);
      const pane = screen.getByRole("complementary");
      expect(pane.textContent).toContain("This is no longer waiting on you.");
      expect(within(pane).getByText(word, { selector: "span" })).toBeTruthy();
      expect(within(pane).queryByText(not, { selector: "span" })).toBeNull();
      unmount();
    }
  });

  it("hands an ask's pane only its ref and title, so it reads the todo and its reading as it opens (AFK-2116)", () => {
    const ask = item({ key: "ask:t3", kind: "ask", ref: "AFK-3", title: "Grant the App", subject: "Grant the App", count: 1 });
    inbox = { items: [{ ...ask, ask: { raisedAt: null } } as unknown as InboxItem] };
    search = "item=ask:t3";
    handed.length = 0;
    render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
    expect(handed.at(-1)).toEqual({ todo: { ref: "AFK-3", title: "Grant the App" }, reading: undefined, behind: [], behindFailure: null });
  });

  it("reads an amendment's edit and why as its pane opens, from the amendment's own GET (AFK-2116)", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      asked.push(String(url));
      return new Response(
        JSON.stringify({
          id: "a1",
          document: "ops_manager",
          oldString: "kubectl logs and get.",
          newString: "kubectl logs, get and events.",
          replaceAll: false,
          why: "The Do needs events to see why a pod restarts.",
          writes: [],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }));
    const amendment = item({ key: "amendment:a1", kind: "amendment", ref: "AFK-4", title: "Read events on stg", subject: "Ops policy amendment", snippet: "Read events on stg", count: 1 });
    inbox = { items: [{ ...amendment, amendment: { id: "a1", document: "ops_manager" } } as unknown as InboxItem] };
    search = "item=amendment:a1";
    render(<InboxView scope={ALL_SCOPE} />);
    const pane = screen.getByRole("complementary");
    expect(await screen.findByText("kubectl logs, get and events.")).toBeTruthy();
    expect(pane.textContent).toContain("kubectl logs and get.");
    expect(pane.textContent).not.toMatch(/classifier/i);
    expect(pane.textContent).toContain("The Do needs events to see why a pod restarts.");
    expect(asked).toContain("/api/products/p1/amendments/a1");
    vi.unstubAllGlobals();
  });

  it("words a first draft's row First draft, and a change's row Amendment (AFK-3641)", () => {
    const draft = item({ key: "amendment:a3", kind: "amendment", ref: "AFK-6", title: "Security standard", subject: "Security standard, first draft", snippet: "Security standard", count: 1 });
    const change = item({ key: "amendment:a4", kind: "amendment", ref: "AFK-7", title: "Read events on stg", subject: "Ops policy amendment", snippet: "Read events on stg", count: 1 });
    inbox = { items: [
      { ...draft, amendment: { id: "a3", document: "security_lead", creates: true } } as unknown as InboxItem,
      { ...change, amendment: { id: "a4", document: "ops_manager" } } as unknown as InboxItem,
    ] };
    render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getAllByText("First draft").length).toBeGreaterThan(0);
    expect(screen.getAllByRole("img", { name: "First draft" })).toHaveLength(1);
    expect(screen.getAllByText("Amendment").length).toBeGreaterThan(0);
    expect(screen.getAllByRole("img", { name: "Amendment" })).toHaveLength(1);
  });

  it("lists on a Security standard's first draft the held changes waiting on it, judged once it is accepted (AFK-5356)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({
        id: "a6",
        document: "security_lead",
        creates: true,
        oldString: "",
        newString: "## The fence\n\n### Egress\n\n- A payment API by name.",
        replaceAll: false,
        why: "Drawn from the product's repos.",
        held: [{ ref: "FIX-12", change: "Adds api.example.com:443 to Fixture's allow-list" }],
      }),
      { headers: { "content-type": "application/json" } },
    )));
    const draft = item({ key: "amendment:a6", kind: "amendment", ref: "FIX-6", title: "Fixture's Security standard", subject: "Security standard, first draft", snippet: "Fixture's Security standard", count: 1 });
    inbox = { items: [{ ...draft, amendment: { id: "a6", document: "security_lead", creates: true } } as unknown as InboxItem] };
    search = "item=amendment:a6";
    render(<InboxView scope={ALL_SCOPE} />);
    const list = await screen.findByRole("list", { name: "Held changes waiting on it" });
    expect(list.textContent).toBe("FIX-12: Adds api.example.com:443 to Fixture's allow-list");
    const pane = screen.getByRole("complementary");
    expect(pane.textContent).toContain("The Security lead judges nothing until the Security standard is accepted, so this change waits on it. Accept, and the Security lead judges it under it.");
    expect(pane.textContent).not.toMatch(/what the amendment would let|Decline, and/);
    vi.unstubAllGlobals();
  });

  it("words a rewrite's row Rewrite, brought by its role, and its pane reads the version line above the new text, never the old text (AFK-6983)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({
        id: "a5",
        document: "ops_manager",
        rewrite: true,
        rewrites: { docId: "d1", version: 72, wrote: null },
        oldString: "",
        newString: "## Production\n\nProduction changes only by delivery.",
        replaceAll: false,
        why: "Part 2 maps every section.",
        held: [],
      }),
      { headers: { "content-type": "application/json" } },
    )));
    const rewrite = item({ key: "amendment:a5", kind: "amendment", ref: "AFK-8", title: "A shorter Ops policy", subject: "Ops policy, rewrite", snippet: "A shorter Ops policy", count: 1 });
    inbox = { items: [{ ...rewrite, amendment: { id: "a5", document: "ops_manager", rewrite: true } } as unknown as InboxItem] };
    search = "item=amendment:a5";
    render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getAllByRole("img", { name: "Rewrite" }).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Ops policy, rewrite").length).toBeGreaterThan(0);
    const pane = screen.getByRole("complementary");
    expect(pane.textContent).toMatch(/brought by the ops manager/);
    const link = await screen.findByRole("link", { name: "Read version 72 →" });
    expect(link.getAttribute("href")).toBe("/docs/d1?history=72");
    expect(link.getAttribute("target")).toBeNull();
    const text = pane.textContent!;
    const order = ["What it would write", "In place of version 72, the whole of it.", "Production changes only by delivery.", "Part 2 maps every section.", "Accept makes this text afk's Ops policy in place of version 72, signed by you"];
    for (let i = 1; i < order.length; i++) expect(text.indexOf(order[i]), order[i]).toBeGreaterThan(text.indexOf(order[i - 1]));
    expect(screen.queryByLabelText("removed")).toBeNull();
    vi.unstubAllGlobals();
  });

  /** An Architecture change carrying a relationship, and who was asked about it (AFK-2429), as its own GET sends it. */
  async function openConsulted(consulted: object[]) {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({
        id: "a2",
        document: "architect",
        oldString: 'System(till, "Till", "another product")',
        newString: 'System(till, "Till", "reads its own logs, kept 30 days")',
        replaceAll: false,
        why: "Loki keeps logs for 30 days.",
        writes: [],
        held: [],
        relationships: [{
          write: { action: "set", providerId: "p1", consumerId: "p2", kind: "data", crosses: "Its own logs, kept 30 days", contract: "", evidence: [], roles: ["architect", "security_lead"] },
          provider: "Platform",
          consumer: "Till",
          current: null,
          providerHasArchitect: true,
        }],
        consulted,
      }),
      { headers: { "content-type": "application/json" } },
    )));
    const amendment = item({ key: "amendment:a2", kind: "amendment", ref: "AFK-5", title: "Logs: kept for 30 days", subject: "Architecture change", snippet: "Logs", count: 1 });
    inbox = { items: [{ ...amendment, amendment: { id: "a2", document: "architect" } } as unknown as InboxItem] };
    search = "item=amendment:a2";
    render(<InboxView scope={ALL_SCOPE} />);
    return await screen.findByRole("list", { name: "Who was asked" });
  }

  const ask = (role: string, state: string, verdict: string | null, words: string | null, productName = "Till") => ({
    productId: "p2", productName, role, state, verdict, words, askedAt: "2026-10-29T04:00:00.000Z", answeredAt: verdict ? "2026-10-29T04:05:00.000Z" : null,
  });

  it("shows who was asked about a relationship's change, an objection first, and whom Accept overrules (AFK-2429)", async () => {
    const list = await openConsulted([
      ask("architect", "asked", "agree", "Its privacy notice says 30 days."),
      ask("security_lead", "asked", "object", "The read reaches every namespace."),
      ask("ops_manager", "off", null, null),
      ask("delivery_lead", "unreachable", null, null),
    ]);
    const rows = [...list.querySelectorAll("li")].map((li) => li.textContent);
    expect(rows[0]).toContain("Till security lead");
    expect(rows[0]).toContain("Objects. The read reaches every namespace.");
    expect(rows[1]).toContain("Agrees. Its privacy notice says 30 days.");
    expect(rows).toContain("Till ops managerNot asked: Till has no ops manager switched on.");
    expect(rows).toContain("Till delivery leadNot asked: it could not be reached.");
    expect(screen.getByRole("note").textContent).toBe("Till's Security lead objects to this change. Who was asked says why; Accept overrules it.");
    expect(screen.getByRole("complementary").textContent).toContain("It overrules Till's Security lead, who objects.");
    await expectAccessible(document.body, "InboxView");
    vi.unstubAllGlobals();
  });

  it("names every objector, and no note where all agree (AFK-2429)", async () => {
    await openConsulted([ask("architect", "asked", "object", "No."), ask("security_lead", "asked", "object", "Nor here.")]);
    expect(screen.getByRole("note").textContent).toBe("Till's Architect and Till's Security lead object to this change. Who was asked says why; Accept overrules them.");
    expect(screen.getByRole("complementary").textContent).toContain("It overrules Till's Architect and Till's Security lead, who object.");
    cleanup();
    await openConsulted([ask("architect", "asked", "agree", "Fine.")]);
    expect(screen.queryByRole("note")).toBeNull();
    expect(screen.getByRole("complementary").textContent).not.toContain("overrules");
    vi.unstubAllGlobals();
  });

  it("says in words that an Architecture change no longer applies, never a bare diff, and draws no Accept (AFK-10265)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({
        id: "a3",
        document: "architect",
        oldString: "| celldev_checkpool | the lander's checks |",
        newString: "| celldev_checkpool | the lander's checks, on arm64 |",
        replaceAll: false,
        why: "The check pool moved to arm64.",
        writes: [],
        held: [],
        stale: "the amendment does not apply to the Architecture as it stands: old_string not found",
      }),
      { headers: { "content-type": "application/json" } },
    )));
    const amendment = item({ key: "amendment:a3", kind: "amendment", ref: "AFK-6", title: "The check pool is arm64", subject: "Architecture change", snippet: "arm64", count: 1 });
    inbox = { items: [{ ...amendment, amendment: { id: "a3", document: "architect" } } as unknown as InboxItem] };
    search = "item=amendment:a3";
    render(<InboxView scope={ALL_SCOPE} />);
    const note = await screen.findByRole("note");
    expect(note.textContent).toContain("It can't be drawn: the Architecture has changed since the architect drew it, so it no longer applies.");
    const pane = screen.getByRole("complementary");
    // The diff sits folded under the words, never drawn bare.
    expect(pane.querySelector("details")?.textContent).toContain("The text, line by line");
    expect(pane.querySelector("details")?.open).toBe(false);
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    expect(pane.textContent).not.toContain("Accept writes it");
    expect(screen.getByRole("button", { name: "Decline…" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Change it…" })).toBeTruthy();
    await expectAccessible(document.body, "InboxView");
    vi.unstubAllGlobals();
  });

  it("keeps a settled Architecture change's text folded on its trust todo's page, saying why it wasn't written (AFK-10265)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ id: "a4", document: "architect", oldString: "a", newString: "b", replaceAll: false, why: "", writes: [], held: [] }),
      { headers: { "content-type": "application/json" } },
    )));
    render(<AmendmentRead product={{ id: "p1", name: "Fixture" }} amendmentId="a4" onActed={() => {}} why={false} settled="Not written: the Architecture had moved since it was drafted" />);
    expect(await screen.findByText("Not written: the Architecture had moved since it was drafted. It no longer waits for an answer.")).toBeTruthy();
    expect(document.querySelector("details")?.open).toBe(false);
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    vi.unstubAllGlobals();
  });

  it("lists History a page at a time, and opens a row's session read-only, saying how it was settled", async () => {
    inbox = { items: [] };
    const settled = item({
      key: "stay:a",
      question: undefined,
      count: 1,
      settled: { how: "Answered by you", at: null, then: " (No)" },
      session: { id: "s1", title: "The todo's own title", href: null },
    });
    const older = item({ key: "stay:b", subject: "Older", settled: { how: "Withdrawn by the Do", at: null, then: ": overtaken" } });
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      fetched.push(url);
      const page = url.includes("before=") ? { items: [older], next: null } : { items: [settled], next: "cursor~1" };
      return { ok: true, status: 200, json: async () => page };
    }));
    search = "tab=history&item=stay:a";
    render(<InboxView scope={ALL_SCOPE} />);
    await act(async () => {});
    expect(screen.getByTestId("panel").dataset.readOnly).toBe("true");
    expect(screen.getByRole("complementary").textContent).toContain("Answered by you (No).");
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await act(async () => {});
    expect(fetched).toEqual(["/api/inbox/history", "/api/inbox/history?before=cursor~1"]);
    expect(screen.getAllByText("Withdrawn by the Do: overtaken").length).toBeGreaterThan(0);
  });

  // AFK-3452: a settled ask's page goes back to its History row, which may
  // sit pages down; History reads that one row by its stay and opens it,
  // without loading every page before it.
  it("opens a named History row with more than 50 newer rows, reading it alone in the scope", async () => {
    inbox = { items: [] };
    const newer = Array.from({ length: 50 }, (_, i) => item({ key: `stay:n${i}`, subject: `Newer ${i}`, settled: { how: "Done", at: null, then: "" } }));
    const named = item({
      key: "stay:old",
      count: 1,
      subject: "The settled ask",
      settled: { how: "Done by you", at: null, then: "" },
      session: { id: "s1", title: "The todo's own title", href: null },
    });
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      fetched.push(url);
      const page = url.includes("stay=") ? { items: [named], next: null } : { items: newer, next: "cursor~50" };
      return new Response(JSON.stringify(page), { status: 200, headers: { "content-type": "application/json" } });
    }));
    search = "tab=history&item=stay:old";
    render(<InboxView scope={{ ...ALL_SCOPE, productIds: ["p1"] }} />);
    await act(async () => {});
    await act(async () => {});
    expect(fetched).toEqual(["/api/inbox/history?product=p1", "/api/inbox/history?stay=old&product=p1"]);
    expect(screen.getByRole("complementary").textContent).toContain("Done by you.");
    expect(screen.getByTestId("panel").dataset.readOnly).toBe("true");
    // Nothing past the first page was read to find it.
    expect(fetched.some((u) => u.includes("before="))).toBe(false);
  });

  // AFK-4708: while the named row's own read is out, the pane says Loading…, never that nothing is named;
  // a read that fails says so in afk's words, and a row no longer in History says that.
  describe("a named History row before its read lands (AFK-4708)", () => {
    const newer = () => [item({ key: "stay:n0", subject: "Newer", settled: { how: "Done", at: null, then: "" } })];
    function serve(named: () => Promise<Response>) {
      vi.stubGlobal("fetch", vi.fn(async (url: string) =>
        url.includes("stay=") ? named() : new Response(JSON.stringify({ items: newer(), next: null }), { status: 200, headers: { "content-type": "application/json" } }),
      ));
    }

    it("reads Loading… while the row is read, and none of the pane's claims", async () => {
      inbox = { items: [] };
      serve(() => new Promise<Response>(() => {}));
      search = "tab=history&item=stay:old";
      render(<InboxView scope={ALL_SCOPE} />);
      const pane = screen.getByRole("complementary");
      expect(await within(pane).findByText("Loading…")).toBeTruthy();
      expect(pane.textContent).not.toContain("Choose an item to see how it settled.");
    });

    it("says why a read that failed failed, in afk's words", async () => {
      inbox = { items: [] };
      serve(async () => new Response("upstream request timeout", { status: 504, headers: { "content-type": "text/plain" } }));
      search = "tab=history&item=stay:old";
      render(<InboxView scope={ALL_SCOPE} />);
      const pane = screen.getByRole("complementary");
      expect(await within(pane).findByText("This item couldn't be read. afk answered 504: upstream request timeout. It may still go through.")).toBeTruthy();
    });

    it("says why History's first page failed, rather than Loading… for good", async () => {
      inbox = { items: [] };
      vi.stubGlobal("fetch", vi.fn(async () => new Response("upstream request timeout", { status: 504, headers: { "content-type": "text/plain" } })));
      search = "tab=history&item=stay:old";
      render(<InboxView scope={ALL_SCOPE} />);
      const pane = screen.getByRole("complementary");
      expect(await within(pane).findByText(/couldn't be read\. afk answered 504: upstream request timeout\. It may still go through\./)).toBeTruthy();
      expect(within(pane).queryByText("Loading…")).toBeNull();
    });

    it("says a row its read didn't find is no longer in History", async () => {
      inbox = { items: [] };
      serve(async () => new Response(JSON.stringify({ items: [], next: null }), { status: 200, headers: { "content-type": "application/json" } }));
      search = "tab=history&item=stay:old";
      render(<InboxView scope={ALL_SCOPE} />);
      const pane = screen.getByRole("complementary");
      expect(await within(pane).findByText("That item is no longer in History.")).toBeTruthy();
    });
  });

  it("draws a History row as From and time, then its subject and how it settled, with no snippet (AFK-904)", async () => {
    inbox = { items: [item({ key: "question:s9", subject: "Open one", snippet: "The open question" })] };
    const settled = item({
      key: "stay:a",
      count: 1,
      subject: "Asking you",
      snippet: "Shall I wait?",
      settled: { how: "Resumed by you", at: null, then: "" },
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [settled], next: null }) })));
    search = "tab=history";
    const { container } = render(<InboxView scope={ALL_SCOPE} />);
    await act(async () => {});
    const row = container.querySelector("li[data-settled]")!;
    const lines = [...row.querySelectorAll(":scope > * > span > span")].map((l) => l.textContent);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe("Asking youResumed by you");
    expect(row.textContent).not.toContain("Shall I wait?");
    expect(screen.queryByText("Subject")).toBeNull();
  });

  it("draws a Needs you row as From, chips and time, then its whole subject and the snippet, with no column header (AFK-942)", () => {
    const subject = "Create the hub's Azure service principal, scoped to its resource group, and leave its secret in the vault";
    inbox = { items: [item({ key: "question:s9", subject, snippet: "The open question" })] };
    const { container } = render(<InboxView scope={ALL_SCOPE} />);
    expect(container.querySelector("li[data-settled]")).toBeNull();
    const desktop = container.querySelector("li > span > span")!;
    const lines = [...desktop.querySelectorAll(":scope > span")];
    expect(lines).toHaveLength(2);
    const [subjectSpan, snippetSpan] = [...lines[1].querySelectorAll(":scope > span > span")];
    expect(subjectSpan.textContent).toBe(subject);
    expect(subjectSpan.className).not.toContain("truncate");
    expect(snippetSpan.textContent).toBe("The open question");
    expect(snippetSpan.className).toContain("truncate");
    expect(screen.queryByText("Subject")).toBeNull();
  });

  // AFK-2088: a row's link is stretched over the row and shows nothing
  // itself, so its name is free to start with what the row shows, From and
  // the subject, whatever its state; the state is hidden words after them.
  it("names a row's link by From and its subject, its state after them, and keeps the rest outside it", async () => {
    const unread = item({ key: "question:s8", ref: "AFK-8", from: { lead: "AFK-8", trail: "afk Do" }, subject: "Which vault?", unread: true, count: 2 });
    const read = item({ key: "question:s9", ref: "AFK-9", from: { lead: "Sam Okafor", trail: "AFK-9" }, subject: "Pick a name" });
    inbox = { items: [unread, read] };
    const { container } = render(<InboxView scope={ALL_SCOPE} />);
    const first = screen.getByRole("link", { name: "AFK-8 afk Do: Which vault?, unread" });
    screen.getByRole("link", { name: "Sam Okafor AFK-9: Pick a name" });
    // The time, the snippet and the chips are the row's, never the link's.
    expect(first.textContent).toBe("AFK-8 afk Do: Which vault?, unread");
    expect(container.querySelector("li")!.textContent).toContain("2 questions");
    await expectAccessible(document.body, "InboxView");
  });

  it("names a History row's link by From and its subject, then settled", async () => {
    const settled = item({ key: "stay:a", count: 1, subject: "Asking you", settled: { how: "Resumed by you", at: null, then: "" } });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [settled], next: null }) })));
    search = "tab=history";
    render(<InboxView scope={ALL_SCOPE} />);
    await act(async () => {});
    screen.getByRole("link", { name: "AFK-1 afk Do: Asking you, settled" });
  });

  it("keeps a kick-off's own pane, with Start the kick-off on it (AFK-1955)", () => {
    inbox = {
      items: [
        item({
          key: "demo:p1",
          kind: "demo",
          ref: null,
          title: "afk's kick-off is ready: 3 slides",
          from: { lead: "afk product manager", trail: null },
          subject: "Kick-off ready",
          count: 1,
          demo: { slides: 3 } as InboxItem["demo"],
        }),
      ],
    };
    search = "item=demo:p1";
    render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.queryByTestId("panel")).toBeNull();
    expect(screen.getByRole("button", { name: "Start the kick-off" })).toBeTruthy();
    expect(screen.queryByText("Demo")).toBeNull();
  });

  it("says at a by-eye Redirect's box when its words run past their most, and sends nothing until they don't (AFK-8984)", async () => {
    const check = checkoutCheck();
    const posted: { url: string; body: unknown }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      // Only the check's own presses: the Inbox posts what it saw, and the session pane its ticket.
      if (init?.method === "POST" && String(url).startsWith("/api/by-eye/")) posted.push({ url: String(url), body: JSON.parse(String(init.body ?? "{}")) });
      const body = String(url) === "/api/by-eye/b1" ? { check, reachedAt: null, before: [] } : {};
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    }));
    const byEye = item({ key: "by_eye:b1", kind: "by_eye", ref: null, title: "The checkout's confirm", subject: "The checkout's confirm", count: 1 });
    inbox = { items: [{ ...byEye, byEye: { id: "b1", environment: "integration" } } as unknown as InboxItem] };
    search = "item=by_eye:b1";
    render(<InboxView scope={ALL_SCOPE} />);
    fireEvent.click(await screen.findByRole("button", { name: /Redirect…/ }));
    const box = screen.getByRole("textbox", { name: "What you found" });
    fireEvent.change(box, { target: { value: "x".repeat(NOTE_MAX + 1) } });
    expect(screen.getByText(tooLongWords(NOTE_MAX + 1, NOTE_MAX)!)).toBeTruthy();
    const send = screen.getByRole("button", { name: "Send to the UX manager" }) as HTMLButtonElement;
    // Locked but focusable (AFK-10591): aria-disabled, not the native disabled.
    expect(send.getAttribute("aria-disabled")).toBe("true");
    await expectAccessible(document.body, "InboxView");
    fireEvent.click(send);
    expect(posted).toEqual([]);
    fireEvent.change(box, { target: { value: "The confirm is cut off." } });
    expect(screen.queryByText(/Shorten it to send it/)).toBeNull();
    fireEvent.click(send);
    await waitFor(() => expect(posted).toEqual([{ url: "/api/by-eye/b1/redirect", body: { words: "The confirm is cut off." } }]));
  });

  it("opens full screen on a phone over the list, and the back returns to it", async () => {
    compact = true;
    inbox = { items: [question] };
    const { rerender } = render(<InboxView scope={ALL_SCOPE} />);
    // Let the media query settle on compact.
    await act(async () => {});
    fireEvent.click(screen.getByRole("link", { name: /^AFK-1 / }));
    rerender(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByTestId("panel").textContent).toBe("s1");
    // The list stays laid out under the item, out of reach, so its scroll
    // is where it was (AFK-986).
    expect(screen.getByRole("list").closest("[inert]")).toBeTruthy();
    // `pushState` is stubbed here, so the open records no step: the back
    // goes up to the list with a push, as from a cold link.
    fireEvent.click(screen.getByRole("link", { name: "Back to Inbox" }));
    expect(window.history.pushState).toHaveBeenCalledTimes(2);
    expect(search).toBe("");
    rerender(<InboxView scope={ALL_SCOPE} />);
    expect(screen.queryByTestId("panel")).toBeNull();
    expect(screen.getByRole("list").closest("[inert]")).toBeNull();
  });
});

/* AFK-1983's Verify, F1 (rule 2.5): a tab keeps the release it loaded, so it
   reads a later release's items. A kind it doesn't know draws as an item, never
   a throw. An account's credential item is an alert, so the release before
   draws it as one, and this release draws its own pane from `credential`. */
describe("an item this release doesn't know, and an account's credential", () => {
  it("draws a kind it doesn't know as an item, in the list and the pane", () => {
    const later = item({ key: "later:1", kind: "later-kind" as InboxItem["kind"], title: "Something new", subject: "Something new", product: null });
    inbox = { items: [later] };
    search = "item=later:1";
    render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getAllByText("Something new").length).toBeGreaterThan(0);
    expect(screen.getByRole("complementary").textContent).toContain("Item");
  });

  const credential = item({
    key: "alert:credential:a1",
    kind: "alert",
    ref: null,
    product: null,
    title: "Northwind's Claude token can't be read",
    subject: "Northwind's Claude token can't be read",
    snippet: "3 todos waiting",
    from: { lead: "Northwind", trail: "model account" },
    alert: { id: "credential:a1", body: ["afk couldn't read Northwind's Claude token, so nothing on it can start.", "Northwind's Claude token file /x is empty."] },
    credential: { accountId: "a1", accountName: "Northwind", provider: "subscription", why: "unreadable", detail: "Northwind's Claude token file /x is empty.", waiting: 3 },
  });

  it("draws its own pane, with its press to Model accounts, where this release knows it", async () => {
    inbox = { items: [credential] };
    search = "item=alert:credential:a1";
    render(<InboxView scope={ALL_SCOPE} />);
    const pane = screen.getByRole("complementary");
    expect(pane.textContent).toContain("Model account");
    expect(pane.textContent).toContain("pauses in place rather than failing todo by todo");
    expect(pane.textContent).toContain("/x is empty");
    expect(screen.getByRole("link", { name: "Open Model accounts" }).getAttribute("href")).toBe("/settings#model-account-a1");
    await expectAccessible(document.body, "InboxView credential");
  });

  /* AFK-15210: a failing trade's item carries no `credential`, so it draws as an alert, its words as sent, wearing the credential item's key. */
  it("draws a failing trade's item as its words say, as a model account's", () => {
    const subject = "The gateway in Fixture cell can't get AWS credentials for Northwind";
    const why = "getaddrinfo EAI_AGAIN rolesanywhere.eu-west-2.amazonaws.com";
    inbox = { items: [{ ...credential, title: subject, subject, credential: undefined, alert: { id: "credential:a1", body: ["The gateway in Fixture cell can't trade Northwind's IAM Roles Anywhere certificate for AWS credentials.", why] } }] };
    search = "item=alert:credential:a1";
    render(<InboxView scope={ALL_SCOPE} />);
    const pane = screen.getByRole("complementary");
    expect(pane.textContent).toContain("Model account");
    expect(pane.textContent).toContain(why);
    expect(pane.textContent).not.toContain("refused");
  });

  /* AFK-10028: a platform alert's commands, between backticks, are set as code. */
  it("sets a platform alert's backticked commands as code", async () => {
    const disk = item({
      key: "alert:node-disk",
      kind: "alert",
      ref: null,
      product: null,
      title: "The hub's node disk is 88% full",
      subject: "Node disk 88% full",
      from: { lead: "afk", trail: null },
      alert: { id: "node-disk", body: ["`kubectl get pvc -A` lists them, and `docker buildx du` reads it."] },
    });
    inbox = { items: [disk] };
    search = "item=alert:node-disk";
    render(<InboxView scope={ALL_SCOPE} />);
    const pane = screen.getByRole("complementary");
    expect([...pane.querySelectorAll("code")].map((c) => c.textContent)).toEqual(["kubectl get pvc -A", "docker buildx du"]);
    expect(pane.textContent).toContain("kubectl get pvc -A lists them, and docker buildx du reads it.");
    expect(pane.textContent).not.toContain("`");
    await expectAccessible(document.body, "InboxView platform alert");
  });

  /* AFK-8032: a Kiro sign-in that Identity Center ended, its holder's alone, and one the renewal couldn't renew. */
  const kiro = (why: "signedOut" | "renewal" | "unreadable", detail: string | null, subject: string) =>
    item({
      key: "alert:credential:k1",
      kind: "alert",
      ref: null,
      product: null,
      title: subject,
      subject,
      snippet: "2 todos waiting",
      from: { lead: "Seat", trail: "Kiro account" },
      alert: { id: "credential:k1", body: [subject] },
      credential: { accountId: "k1", accountName: "Seat", provider: "kiro", why, noun: "sign-in", signIn: true, holder: { id: "p1", name: "Ada" }, detail, waiting: 2 },
    });

  it.each([
    ["desk", false],
    ["phone", true],
  ])("draws an ended sign-in's pane, sending its holder to sign in again on the account's row, at %s", async (_at, phone) => {
    compact = phone;
    inbox = { items: [kiro("signedOut", null, "Seat needs Ada to sign in again")] };
    search = "item=alert:credential:k1";
    render(<InboxView scope={ALL_SCOPE} />);
    // On a phone the pane is the whole screen rather than a side pane.
    const pane = document.body;
    expect(pane.textContent).toContain(
      "Identity Center ended Ada’s sign-in to Seat, so nothing on it can start. Clients’ work on it waits in place and starts by itself once Ada signs in again in Settings › Model accounts.",
    );
    expect(screen.getAllByText("Kiro account").length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: "Open Model accounts" }).getAttribute("href")).toBe("/settings#model-account-k1");
    // The browser tab names it by its subject.
    expect(document.title).toContain("Seat needs Ada to sign in again");
    await expectAccessible(document.body, "InboxView signed out");
  });

  it("draws a renewal's defect with what Identity Center answered, and asks nobody to sign in", () => {
    inbox = { items: [kiro("renewal", "Identity Center answered http_503", "Seat's sign-in couldn't be renewed")] };
    search = "item=alert:credential:k1";
    render(<InboxView scope={ALL_SCOPE} />);
    const pane = screen.getByRole("complementary").textContent!;
    expect(pane).toContain("afk couldn’t renew Seat’s sign-in, so nothing on it can start.");
    expect(pane).toContain("starts by itself at the next renewal that works, every ten minutes, or press Check on it");
    expect(pane).toContain("Identity Center answered http_503");
    expect(pane).not.toContain("sign in again");
    expect(pane).not.toContain("signs in again");
  });

  it("calls a Kiro sign-in that can't be read the Kiro sign-in, mended by its holder signing in again", () => {
    inbox = { items: [kiro("unreadable", null, "Seat's Kiro sign-in can't be read")] };
    search = "item=alert:credential:k1";
    render(<InboxView scope={ALL_SCOPE} />);
    const pane = screen.getByRole("complementary").textContent!;
    expect(pane).toContain("afk couldn’t read Seat’s Kiro sign-in");
    expect(pane).toContain("Ada signs in again in Settings.");
    expect(pane).not.toContain("Claude");
    expect(pane).not.toContain("paste");
  });

  it("sets a word trail in From's own sans, and only a ref in mono (AFK-1991)", () => {
    const exploration = item({ key: "question:e3", ref: null, from: { lead: "afk exploration", trail: "AFK-3" }, subject: "Pick a name" });
    inbox = { items: [credential, exploration] };
    search = "item=alert:credential:a1";
    render(<InboxView scope={ALL_SCOPE} />);
    const words = screen.getAllByText(/^model account$/i);
    expect(words.length).toBeGreaterThan(1);
    for (const w of words) expect(w.className).not.toContain("font-mono");
    const refs = screen.getAllByText("AFK-3").map((r) => r.closest("span")!);
    expect(refs.length).toBeGreaterThan(0);
    for (const r of refs) expect(r.className).toContain("font-mono");
  });

  it("is an alert whose body says it all, as the release before draws it", () => {
    const { credential: _, ...asBefore } = credential;
    inbox = { items: [asBefore as InboxItem] };
    search = "item=alert:credential:a1";
    render(<InboxView scope={ALL_SCOPE} />);
    const pane = screen.getByRole("complementary");
    // From AFK-15210 this release wears an alert under a credential item's id the key, as a failing trade's item is sent.
    expect(pane.textContent).toContain("Model account");
    expect(pane.textContent).toContain("afk couldn't read Northwind's Claude token");
  });
});

/* AFK-4643: at desk width the shared divider sizes the list, and the item
   pane takes the rest; a list narrowed below 25rem lays its rows out as a
   phone's. */
describe("the Inbox's divider", () => {
  const KEY = "afk.inboxListWidth";
  const divider = () => screen.getByRole("separator", { name: "Resize the Inbox list" });
  const list = () => screen.getByRole("region", { name: "Inbox items" });
  const listWidth = () => list().style.getPropertyValue("--inbox-list-w");

  beforeEach(() => localStorage.clear());

  async function renderDesk() {
    inbox = { items: [question] };
    render(<InboxView scope={ALL_SCOPE} />);
    await act(async () => {});
  }

  function drag(from: number, to: number) {
    fireEvent.pointerDown(divider(), { button: 0, clientX: from, pointerId: 1 });
    act(() => {
      window.dispatchEvent(new MouseEvent("pointermove", { clientX: to }));
      window.dispatchEvent(new MouseEvent("pointerup"));
    });
  }

  it("sits between the list and the pane, and a drag sets the list between 300 and 720px while the pane takes the rest (1)", async () => {
    await renderDesk();
    const sep = divider();
    expect(sep.previousElementSibling).toBe(list());
    expect(sep.nextElementSibling?.tagName).toBe("ASIDE");
    expect([sep.getAttribute("aria-valuemin"), sep.getAttribute("aria-valuemax")]).toEqual(["300", "720"]);
    expect(listWidth()).toBe("420px");
    // The divider's hairline is the seam; the list draws no border of its own.
    expect(list().className).not.toMatch(/border-r/);
    expect(list().className).toMatch(/lg:w-\[var\(--inbox-list-w\)\]/);
    expect(sep.nextElementSibling?.className).toMatch(/\bflex-1\b/);
    expect(sep.nextElementSibling?.className).not.toMatch(/w-\[/);
    drag(420, 560);
    expect(listWidth()).toBe("560px");
    drag(560, 100);
    expect(listWidth()).toBe("300px");
    drag(300, 2000);
    expect(listWidth()).toBe("720px");
  });

  it("keeps the list's width across a reload under its own key (2)", async () => {
    await renderDesk();
    drag(420, 500);
    expect(localStorage.getItem(KEY)).toBe("500");
    cleanup();
    await renderDesk();
    expect(listWidth()).toBe("500px");
    expect(divider().getAttribute("aria-valuenow")).toBe("500");
  });

  it("returns the list to 420px on a double-click (3)", async () => {
    localStorage.setItem(KEY, "640");
    await renderDesk();
    expect(listWidth()).toBe("640px");
    fireEvent.doubleClick(divider());
    expect(listWidth()).toBe("420px");
    expect(localStorage.getItem(KEY)).toBe("420");
  });

  it("never leaves the item pane narrower than 480px (4)", async () => {
    await renderDesk();
    // A 1000px-wide Inbox leaves the list at most 519px: the divider's
    // hairline takes 1px, and the pane the 480px left.
    vi.spyOn(list().parentElement!, "clientWidth", "get").mockReturnValue(1000);
    drag(420, 900);
    expect(listWidth()).toBe("519px");
    fireEvent.keyDown(divider(), { key: "End" });
    expect(listWidth()).toBe("519px");
    // A window narrowed after the drag still leaves the pane its 480px.
    expect(list().className).toMatch(/lg:max-w-\[calc\(100%-481px\)\]/);
  });

  it("is a separator a keyboard reaches, moved by the arrows, Home and End (5)", async () => {
    await renderDesk();
    const sep = divider();
    expect(sep.tabIndex).toBe(0);
    expect(sep.getAttribute("aria-orientation")).toBe("vertical");
    fireEvent.keyDown(sep, { key: "ArrowRight" });
    expect(listWidth()).toBe("436px");
    fireEvent.keyDown(sep, { key: "ArrowLeft", shiftKey: true });
    expect(listWidth()).toBe("372px");
    fireEvent.keyDown(sep, { key: "Home" });
    expect(listWidth()).toBe("300px");
    fireEvent.keyDown(sep, { key: "End" });
    expect(listWidth()).toBe("720px");
    expect(sep.getAttribute("aria-valuenow")).toBe("720");
  });

  /** The CSS Tailwind writes for these classes, so the layout rule is read as the browser gets it. */
  async function cssOf(classes: string[]): Promise<string> {
    const { compile } = await import("tailwindcss");
    const fs = await import("node:fs");
    const path = await import("node:path");
    const theme = fs.readFileSync(path.join(process.cwd(), "node_modules/tailwindcss/index.css"), "utf8");
    return (await compile(theme.replace(/@import[^;]*;/g, ""), {})).build(classes);
  }

  function layouts() {
    const row = screen.getByRole("link", { name: /^AFK-1 / }).closest("li")!;
    const desk = row.querySelector<HTMLElement>("[data-layout=desk]")!;
    const stacked = row.querySelector<HTMLElement>("[data-layout=stacked]")!;
    return { desk, stacked };
  }

  it("lays a row out as a phone's in a list narrower than 25rem: From and time, then subject and snippet, then kind and chips (6)", async () => {
    await renderDesk();
    expect(list().className).toMatch(/@container\/list/);
    const { desk, stacked } = layouts();
    // Below 25rem of list, only the stacked layout shows, at any window width.
    expect(desk.classList).toContain("hidden");
    expect(stacked.classList).toContain("flex");
    const css = await cssOf(["@container/list", ...desk.classList, ...stacked.classList]);
    expect(css).toMatch(/container-type: inline-size;\s*container-name: list;/);
    expect(css).toMatch(/@media \(width >= 64rem\) \{[\s\S]*@container list \(width >= 25rem\) \{[\s\S]*\\@min-\\\[25rem\\\]\\\/list\\:flex \{\s*display: flex;[\s\S]*\\@min-\\\[25rem\\\]\\\/list\\:hidden \{\s*display: none;/);
    const [first, second, third] = [...stacked.children].map((c) => c.textContent);
    expect(first).toMatch(/^AFK-1.*afk Do.*/);
    expect(first).toMatch(/now|\d/);
    expect(second).toContain("Vault");
    expect(second).toContain("Which vault?");
    expect(third).toMatch(/question/i);
  });

  it("keeps today's two-line desk row in a list at least 25rem wide (7)", async () => {
    await renderDesk();
    const { desk, stacked } = layouts();
    expect(desk.classList).toContain("lg:@min-[25rem]/list:flex");
    expect(stacked.classList).toContain("lg:@min-[25rem]/list:hidden");
    // The glyph, From, chips and time on the first line, then the subject.
    const [first, second] = [...desk.children];
    expect(first.querySelector("[role=img]")).toBeTruthy();
    expect(first.textContent).toMatch(/^AFK-1/);
    expect(second.textContent).toContain("Vault");
  });

  it("shows no divider below desk width, and opens an item over the list as today (8)", async () => {
    compact = true;
    inbox = { items: [question] };
    const { rerender } = render(<InboxView scope={ALL_SCOPE} />);
    await act(async () => {});
    expect(screen.queryByRole("separator")).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: /^AFK-1 / }));
    rerender(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByTestId("panel").textContent).toBe("s1");
    expect(screen.getByRole("list", { hidden: true }).closest("[inert]")).toBeTruthy();
  });
});

describe("the Inbox's sight of what it lists (AFK-2806)", () => {
  it("tells each appearance once, and tells again a new batch under the same key and a key that left and is back", async () => {
    const told: string[][] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/inbox/seen") told.push((JSON.parse(String(init?.body)) as { keys: string[] }).keys);
      return { ok: true, status: 200, json: async () => ({}) };
    }));
    inbox = { items: [question] };
    const { rerender } = render(<InboxView scope={ALL_SCOPE} />);
    await act(async () => {});
    expect(told).toEqual([[question.key]]);
    // Refetched as it was: nothing new to tell.
    inbox = { items: [{ ...question }] };
    rerender(<InboxView scope={ALL_SCOPE} />);
    await act(async () => {});
    expect(told).toHaveLength(1);
    // The asker's new batch, on the page already open.
    inbox = { items: [{ ...question, at: new Date(NOW.getTime() + 60_000).toISOString() }] };
    rerender(<InboxView scope={ALL_SCOPE} />);
    await act(async () => {});
    expect(told).toEqual([[question.key], [question.key]]);
    // Gone, then back as it was.
    inbox = { items: [] };
    rerender(<InboxView scope={ALL_SCOPE} />);
    await act(async () => {});
    inbox = { items: [{ ...question, at: new Date(NOW.getTime() + 60_000).toISOString() }] };
    rerender(<InboxView scope={ALL_SCOPE} />);
    await act(async () => {});
    expect(told).toHaveLength(3);
  });
});

/*
 * AFK-7227 (design 2a3b018a, boards 1 to 5): a Security standard change afk's
 * judge found only narrows is a notice in History. Unread, it makes the tab
 * read "History · 1 new" and counts in Yours nowhere; its pane draws the
 * diff whole, the judge's line, the why and Undo…, which opens in place.
 */
describe("a notice", () => {
  const noticeRow = item({
    key: "stay:n1",
    kind: "amendment",
    ref: "AFK-9",
    title: "Known exceptions: the M5's two exceptions are retired",
    from: { lead: "afk security lead", trail: null },
    subject: "Security standard narrowed",
    snippet: "Known exceptions: the M5's two exceptions are retired",
    count: 1,
    notice: { id: "n1" },
    settled: { how: "Written · Undo available", at: null, then: "" },
  });
  // You, a Policy approver of p1, who may Undo it (AFK-7550).
  const YOU = { id: "p-laurence", name: "Laurence Hartgill", signIn: "laurence@example.com", signOut: null };
  const detail = (undo: "available" | "gone" | "undone") => ({
    id: "n1",
    document: "security_lead",
    oldString: "- **The M5's Mac agent** may read the login Keychain.\n- **The M5's launchd jobs** may restart afk's server.\n",
    newString: "",
    replaceAll: false,
    why: "Both exceptions covered the Mac agent on the M5, which stopped serving the board on 9 Nov.",
    held: [],
    notice: { at: "2026-11-15T14:52:00.000Z", judged: "It retires two exceptions.", undo, approvers: [{ id: YOU.id, name: YOU.name }], ...(undo === "undone" ? { undone: { at: "2026-11-15T15:04:00.000Z", by: null } } : {}) },
  });
  const serve = (d: ReturnType<typeof detail>, posted: { url: string; body: unknown }[] = []) =>
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") posted.push({ url: String(url), body: JSON.parse(String(init.body)) });
      const body = String(url).startsWith("/api/inbox/history") ? { items: [noticeRow], next: null } : String(url).startsWith("/api/products/") ? d : { ok: true, opened: true };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    }));

  it("makes History read 1 new in the scope's products, and counts in Yours nowhere (board 1)", () => {
    inbox = { items: [question], notices: [{ key: "notice:n1", productId: "p1" }] };
    render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByRole("tab", { name: "History · 1 new" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Yours · 1" })).toBeTruthy();
    cleanup();
    render(<InboxView scope={{ ...ALL_SCOPE, productIds: ["p2"] }} />);
    expect(screen.getByRole("tab", { name: "History" })).toBeTruthy();
  });

  it("opens from History as Notice, with the diff whole, the judge's line, the why and Undo…, and marks itself read (board 2)", async () => {
    inbox = { items: [], notices: [{ key: "notice:n1", productId: "p1" }] };
    const posted: { url: string; body: unknown }[] = [];
    serve(detail("available"), posted);
    search = "tab=history&item=stay:n1";
    render(
      <YouProvider you={YOU}>
        <InboxView scope={ALL_SCOPE} />
      </YouProvider>,
    );
    await act(async () => {});
    await act(async () => {});
    expect(screen.getAllByRole("img", { name: "Notice" }).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Written · Undo available").length).toBeGreaterThan(0);
    const pane = screen.getByRole("complementary");
    expect(pane.textContent).toContain("Notice · Security standard narrowed");
    expect(pane.textContent).toContain("- **The M5's launchd jobs** may restart afk's server.");
    expect(pane.textContent).toContain("afk's judge found that it only narrows what the standard allows.");
    expect(pane.textContent).toContain("Both exceptions covered the Mac agent");
    expect(posted).toContainEqual({ url: "/api/inbox/opened", body: { key: "notice:n1" } });
    await expectAccessible(document.body, "InboxView notice");

    // Undo… opens in place: a reason, then Undo the change and Cancel (board 3).
    fireEvent.click(screen.getByRole("button", { name: "Undo…" }));
    expect(screen.getByLabelText("Why undo it? The Security lead hears your reason.")).toBeTruthy();
    expect(pane.textContent).toContain("Undo writes the two lines back into the Security standard, and the Security lead judges by them again.");
    const press = screen.getByRole("button", { name: "Undo the change" }) as HTMLButtonElement;
    expect(press.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Why undo it? The Security lead hears your reason."), { target: { value: "The rehearsal Mac still runs the agent." } });
    fireEvent.click(press);
    await act(async () => {});
    expect(posted).toContainEqual({ url: "/api/products/p1/amendments/n1", body: { outcome: "undone", note: "The rehearsal Mac still runs the agent." } });
  });

  it("ends on the settled line once undone, and shows no Undo once its lines changed again (boards 4 and 2)", async () => {
    inbox = { items: [] };
    serve(detail("undone"));
    search = "tab=history&item=stay:n1";
    render(<InboxView scope={ALL_SCOPE} />);
    await act(async () => {});
    await act(async () => {});
    const pane = screen.getByRole("complementary");
    expect(pane.textContent).toMatch(/You undid it at \d\d:\d\d\. The Security standard reads as it did before, and the Security lead has your reason\./);
    expect(pane.textContent).toMatch(/undone by you · \d\d:\d\d/);
    expect(screen.queryByRole("button", { name: "Undo…" })).toBeNull();
    cleanup();
    serve(detail("gone"));
    render(<InboxView scope={ALL_SCOPE} />);
    await act(async () => {});
    await act(async () => {});
    expect(screen.getByRole("complementary").textContent).toContain("afk's judge found that it only narrows");
    expect(screen.queryByRole("button", { name: "Undo…" })).toBeNull();
  });
});

// AFK-2771: a stuck item's Revive and End it are a Member's of its product, as the routes' needs say.
describe("a stuck item's presses by role", () => {
  const stuckItem = () =>
    item({
      key: "stuck:t9",
      kind: "stuck",
      ref: "AFK-9",
      title: "Parked Do",
      from: { lead: "AFK-9", trail: "afk Do" },
      subject: "Parked, nothing will wake it",
      count: 1,
      stuck: { why: "parked", sessionId: "s9", todoId: "t9", live: false, href: "/activity?todo=AFK-9", lastSaid: null, line: null },
      session: { id: "s9", title: "Parked Do", href: "/activity?todo=AFK-9" },
    });
  const as = (role: "viewer" | "member") => ({ all: null, clients: {}, products: { p1: role } });

  it("draws a Member Revive and End it", () => {
    inbox = { items: [stuckItem()] };
    search = "item=stuck:t9";
    render(
      <SightProvider sight={as("member")}>
        <InboxView scope={ALL_SCOPE} />
      </SightProvider>,
    );
    expect(screen.getByRole("button", { name: "Revive" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "End it" })).toBeTruthy();
  });

  it("draws a Viewer neither", () => {
    inbox = { items: [stuckItem()] };
    search = "item=stuck:t9";
    render(
      <SightProvider sight={as("viewer")}>
        <InboxView scope={ALL_SCOPE} />
      </SightProvider>,
    );
    expect(screen.getByTestId("panel").textContent).toBe("s9");
    expect(screen.queryByRole("button", { name: "Revive" })).toBeNull();
    expect(screen.queryByRole("button", { name: "End it" })).toBeNull();
  });
});

// AFK-10591. Each press that sends turns to the act's own word while its
// write is out, locked but keeping focus, as the UX standard's *A press says
// what it is doing until afk answers* has it.
describe("a held setting's, a by-eye check's and a role-off change's presses while their write is out (AFK-10591)", () => {
  const YOU = { id: "p-approver", name: "Example Approver", signIn: "approver@acme.test", signOut: null };
  const ASKER = { id: "p-asker", name: "Example Asker" };
  let answer = () => {};
  /** Serves every read at once, but holds the item's own writes until `answer`. */
  function hold() {
    const held = new Promise<void>((resolve) => (answer = resolve));
    const check = checkoutCheck();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      const writes = (init?.method === "POST" && (u.startsWith("/api/held-settings/") || /^\/api\/by-eye\/b1\/./.test(u))) || init?.method === "DELETE" || init?.method === "PATCH";
      if (writes) await held;
      const body = u === "/api/by-eye/b1" ? { check, reachedAt: null, before: [] } : {};
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    }));
  }
  async function press(target: string | HTMLElement, word: string, what: string) {
    const button = typeof target === "string" ? screen.getByRole("button", { name: target }) : target;
    // Pressed by keyboard: Enter on the focused button, then the click a browser fires for it, which jsdom doesn't.
    button.focus();
    await act(async () => {
      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.click(button);
      fireEvent.keyUp(button, { key: "Enter" });
    });
    expect(button.textContent?.trim()).toBe(word);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    await expectAccessible(document.body, `${what} ${word}`);
    await act(async () => answer());
  }

  const heldItem = (askedBy: { id: string; name: string }) =>
    ({
      ...item({ key: "held:h1", kind: "held", ref: null, title: "Allow-list addition", subject: "Allow-list addition", count: 1 }),
      held: {
        id: "h1",
        what: "egress_add",
        group: null,
        value: "",
        was: "",
        scope: "Fixture",
        askedBy: { kind: "person", ...askedBy },
        askedByName: askedBy.name,
        state: { needed: 1, approvals: [], approvers: [{ id: YOU.id, name: YOU.name }, ASKER] },
        egress: { host: "api.example.com", port: 443, lines: ["Reads the example API"], why: "" },
      },
    }) as unknown as InboxItem;
  const showHeld = (askedBy: { id: string; name: string }) => {
    inbox = { items: [heldItem(askedBy)] };
    search = "item=held:h1";
    render(
      <YouProvider you={YOU}>
        <InboxView scope={ALL_SCOPE} />
      </YouProvider>,
    );
  };

  it("reads Approving… on a held setting's Approve", async () => {
    hold();
    showHeld(ASKER);
    await press("Approve", "Approving…", "HeldBody");
  });

  it("reads Declining… on a held setting's Decline", async () => {
    hold();
    showHeld(ASKER);
    fireEvent.click(screen.getByRole("button", { name: "Decline…" }));
    fireEvent.change(screen.getByPlaceholderText("Why not"), { target: { value: "Not this host" } });
    await press("Decline", "Declining…", "HeldBody");
  });

  it("reads Withdrawing… on a held setting's Withdraw, to its asker", async () => {
    hold();
    showHeld({ id: YOU.id, name: YOU.name });
    await press("Withdraw", "Withdrawing…", "HeldBody");
  });

  const showByEye = async () => {
    const byEye = item({ key: "by_eye:b1", kind: "by_eye", ref: null, title: "The checkout's confirm", subject: "The checkout's confirm", count: 1 });
    inbox = { items: [{ ...byEye, byEye: { id: "b1", environment: "integration" } } as unknown as InboxItem] };
    search = "item=by_eye:b1";
    render(<InboxView scope={ALL_SCOPE} />);
    await screen.findByRole("button", { name: /Accept/ });
  };

  it("reads Setting it up… on a by-eye check's Set it up", async () => {
    hold();
    await showByEye();
    await press("Set it up on integration", "Setting it up…", "ByEyeBody");
  });

  it("reads Accepting… on a by-eye check's Accept", async () => {
    hold();
    await showByEye();
    await press("Accept", "Accepting…", "ByEyeBody");
  });

  it("reads Sending… on a by-eye check's Send to the UX manager", async () => {
    hold();
    await showByEye();
    fireEvent.click(screen.getByRole("button", { name: /Redirect…/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "What you found" }), { target: { value: "The confirm is cut off." } });
    await press("Send to the UX manager", "Sending…", "ByEyeBody");
  });

  it("reads Switching on… on a role-off change's Switch on", async () => {
    hold();
    inbox = {
      items: [
        {
          ...item({ key: "guardrail:g1", kind: "guardrail", ref: "AFK-7", title: "A held change", subject: "A held change", count: 1 }),
          guardrail: { id: "g1", productId: "p1", change: "Adds api.example.com:443 to the allow-list" },
        } as unknown as InboxItem,
      ],
    };
    search = "item=guardrail:g1";
    render(<InboxView scope={ALL_SCOPE} />);
    await press("Switch on", "Switching on…", "RoleOffBody");
  });
});

/* AFK-10638: a subscription's reset to use, from its account, with the one press to Model accounts. */
describe("a reset to use", () => {
  const WEEK = "2026-11-27T08:00:00.000Z";
  const reset = (when: "now" | "today", waiting: { ref: string; title: string; href: string }[], subject: string, snippet: string, holds = waiting.length > 0) =>
    item({
      key: when === "today" ? "reset:a1:today" : "reset:a1",
      kind: "reset",
      ref: null,
      product: null,
      title: subject,
      subject,
      snippet,
      from: { lead: "ops@acme", trail: "model account" },
      reset: { accountId: "a1", accountName: "ops@acme", holder: null, when, weekResetsAt: WEEK, percent: 98, held: 2, until: "2026-12-10", holds, waiting },
    });
  // The pane says the reset in the reader's own clock, as Out of usage does.
  const back = format(new Date(WEEK), "HH:mm, EEE d MMM");

  it.each([
    ["desk", false],
    ["phone", true],
  ])("lists it as Use a reset and draws the work waiting where the guard holds, at %s", async (_at, phone) => {
    compact = phone;
    const subject = "Use a reset on ops@acme now: the week is used up until Fri 27 Nov 08:00";
    inbox = { items: [reset("now", [{ ref: "ACME-7", title: "Waits on the guard", href: "/todos/ACME-7" }], subject, "1 new start waiting")] };
    search = "item=reset:a1";
    render(<InboxView scope={ALL_SCOPE} />);
    const pane = document.body;
    expect(pane.textContent).toContain("Use a reset");
    expect(pane.textContent).toContain(
      `ops@acme has used the week, which resets at ${back}. The other subscriptions’ room won’t last until then at the last 3 hours’ rate, so new work waits. A reset gives the week back now: sign in to claude.ai as ops@acme, open Settings › Usage, press Reset for free, then press it again to confirm. afk sees it within 15 minutes and starts the work waiting. 2 in hand, usable until Thu 10 Dec.`,
    );
    expect(pane.textContent).toContain("Waiting · 1");
    expect(screen.getByRole("link", { name: "Waits on the guard" }).getAttribute("href")).toBe("/todos/ACME-7");
    expect(screen.getByRole("link", { name: "claude.ai" }).getAttribute("href")).toBe("https://claude.ai/settings/usage");
    expectNewTab(screen.getByRole("link", { name: /claude\.ai/ }));
    expect(screen.getByRole("link", { name: "Open Model accounts" }).getAttribute("href")).toBe("/settings#model-accounts");
    await expectAccessible(document.body, "InboxView reset to use");
    compact = false;
  });

  it("says afk is counting the reset as room, with no Waiting list, where new work starts on it", () => {
    inbox = { items: [reset("now", [], "Use a reset on ops@acme now: the week is used up until Fri 27 Nov 08:00", "gives back 98% of a week")] };
    search = "item=reset:a1";
    render(<InboxView scope={ALL_SCOPE} />);
    const pane = screen.getByRole("complementary");
    expect(pane.textContent).toContain(
      `ops@acme has used the week, which resets at ${back}. At the last 3 hours’ rate, the other subscriptions’ room won’t last until then. afk is counting this reset as room, so new work keeps starting; if it isn’t used, sessions stop when the room runs out. To use it, sign in to claude.ai as ops@acme, open Settings › Usage, press Reset for free, then press it again to confirm. afk sees it within 15 minutes. 2 in hand, usable until Thu 10 Dec.`,
    );
    expect(pane.textContent).not.toContain("Waiting ·");
  });

  it("says new work waits wherever the guard holds even counting resets, though no todo is read waiting yet", () => {
    inbox = { items: [reset("now", [], "Use a reset on ops@acme now: the week is used up until Fri 27 Nov 08:00", "gives back 98% of a week", true)] };
    search = "item=reset:a1";
    render(<InboxView scope={ALL_SCOPE} />);
    const pane = screen.getByRole("complementary");
    expect(pane.textContent).toContain("so new work waits. A reset gives the week back now");
    expect(pane.textContent).not.toContain("afk is counting this reset as room");
    expect(pane.textContent).not.toContain("Waiting ·");
  });

  it("asks for it today on the last day", () => {
    inbox = { items: [reset("today", [], "Use ops@acme's reset today: the offer ends after today", "gives back 98% of a week")] };
    search = "item=reset:a1:today";
    render(<InboxView scope={ALL_SCOPE} />);
    expect(screen.getByRole("complementary").textContent).toContain(
      `ops@acme’s reset can be used only today. Used now, it gives back 98% of a week that would reset at ${back}: sign in to claude.ai as ops@acme, open Settings › Usage, press Reset for free, then press it again to confirm.`,
    );
  });
});

// AFK-11246. A press's refusal reads in the pane beside its control, as
// `role="alert"`, never the browser's alert(); a stuck item's presses hold
// their word until the Inbox's read after them lands.
describe("a press's refusal in the Inbox pane (AFK-11246)", () => {
  const unreachable = () => vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
  const stuck = () =>
    item({
      key: "stuck:t6",
      kind: "stuck",
      ref: "AFK-6",
      title: "Lost Do",
      from: { lead: "AFK-6", trail: "afk Do" },
      subject: "Parked, nothing will wake it",
      count: 1,
      stuck: { why: "parked", sessionId: "s6", todoId: "t6", live: false, href: null, lastSaid: null, line: null, placed: true },
    });

  it("says Start the kick-off's refusal under it", async () => {
    const browserAlert = vi.spyOn(window, "alert").mockImplementation(() => {});
    showKickOff();
    render(<InboxView scope={ALL_SCOPE} />);
    unreachable();
    fireEvent.click(screen.getByRole("button", { name: "Start the kick-off" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not start the kick-off: afk couldn't be reached.");
    expect(line.previousElementSibling?.textContent).toBe("Start the kick-off");
    expect(browserAlert).not.toHaveBeenCalled();
  });

  it("says End it's refusal to take the todo off Activity under a stuck item's actions", async () => {
    const browserAlert = vi.spyOn(window, "alert").mockImplementation(() => {});
    inbox = { items: [stuck()] };
    search = "item=stuck:t6";
    render(<InboxView scope={ALL_SCOPE} />);
    unreachable();
    fireEvent.click(screen.getByRole("button", { name: "End it" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not take AFK-6 off Activity: afk couldn't be reached.");
    expect(within(line.parentElement!).getByRole("button", { name: "End it" })).toBeTruthy();
    expect(browserAlert).not.toHaveBeenCalled();
  });

  it("says Revive's refusal under a stuck item's actions", async () => {
    const browserAlert = vi.spyOn(window, "alert").mockImplementation(() => {});
    inbox = { items: [stuck()] };
    search = "item=stuck:t6";
    render(<InboxView scope={ALL_SCOPE} />);
    unreachable();
    fireEvent.click(screen.getByRole("button", { name: "Revive" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("afk couldn't be reached.");
    expect(within(line.parentElement!).getByRole("button", { name: "Revive" })).toBeTruthy();
    expect(browserAlert).not.toHaveBeenCalled();
  });

  it("holds Ending… until the Inbox's read after End it lands", async () => {
    let land = () => {};
    inboxRead = () => new Promise<void>((resolve) => (land = resolve));
    inbox = { items: [stuck()] };
    search = "item=stuck:t6";
    render(<InboxView scope={ALL_SCOPE} />);
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      fetched.push(url);
      return { ok: true, status: 200, json: async () => ({}) };
    }));
    fireEvent.click(screen.getByRole("button", { name: "End it" }));
    await waitFor(() => expect(fetched).toContain("/api/todos/AFK-6/activity?stop=false"));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Ending…" })).toBeTruthy();
    await act(async () => land());
    expect(await screen.findByRole("button", { name: "End it" })).toBeTruthy();
  });
});

describe("a device check's pane and row (AFK-11897, design 1028bc4a)", () => {
  // The block's clock is pinned to midday, so a run across midnight still reads each time as today's (AFK-12578).
  const PINNED = new Date(2026, 11, 1, 12, 0);
  const AT = new Date(PINNED.getTime() - 5 * 60_000).toISOString();
  beforeEach(() => {
    vi.useFakeTimers({ now: PINNED, shouldAdvanceTime: true });
  });
  type SetUp = NonNullable<NonNullable<InboxItem["byEye"]>["setUp"]>;
  function show(opts: { setUp?: SetUp; own?: boolean; steps?: string[]; note?: string | null; others?: InboxItem[] }) {
    const check = {
      id: "b1",
      productId: "p1",
      item: "long press",
      title: "Plan's long press",
      question: "Does a long press open the row's menu?",
      bring: ["Your iPhone"],
      steps: opts.steps ?? ["On your iPhone, open [Fixture's Plan](https://stg.example/p/fixture/plan) on stg-hub."],
      picture: null,
      surfaceRef: null,
      line: "AFK-3592 landed it as 1074f51",
      environment: "stg-hub",
      setUp: opts.own ? "steps" : "ux_manager",
      setUpAskedAt: opts.setUp ? AT : null,
      setUpAt: opts.setUp?.state === "ready" ? opts.setUp.at : null,
      setUpNote: opts.note ?? null,
      outcome: null,
      note: null,
      settledAt: null,
      settledBy: null,
      sessionId: null,
      createdAt: AT,
    };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const body = String(url) === "/api/by-eye/b1" ? { check, reachedAt: null, before: [], environmentUrl: "https://stg.example/" } : {};
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    }));
    const row = item({ key: "by_eye:b1", kind: "by_eye", ref: null, title: check.title, subject: check.title, count: 1, unread: opts.setUp?.state === "ready" });
    inbox = { items: [{ ...row, byEye: { id: "b1", environment: "stg-hub", ...(opts.setUp ? { setUp: opts.setUp } : {}) } } as unknown as InboxItem, ...(opts.others ?? [])] };
    search = "item=by_eye:b1";
    render(<InboxView scope={ALL_SCOPE} />);
  }

  it("links where it looks and each web link in its steps, and offers no set-up where its own steps set it up", async () => {
    show({ own: true, steps: ["Open [stg-hub](https://stg.example/) in Safari.", "Press [this](javascript:alert) and nothing runs."] });
    // The line under the title, and the first step's link.
    const links = await screen.findAllByRole("link", { name: "stg-hub" });
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://stg.example/", "https://stg.example/"]);
    for (const a of links) expectNewTab(a);
    expect(screen.queryByRole("link", { name: "this" })).toBeNull();
    expect(screen.getByText(/and nothing runs/).textContent).toContain("Press this and nothing runs.");
    expect(screen.queryByRole("button", { name: /Set it up/ })).toBeNull();
    expect(screen.queryByText("Not set up yet")).toBeNull();
    expect(screen.getByText("Accept, and it's marked checked on a device. Redirect goes to the UX manager, which files what you found.")).toBeTruthy();
    await expectAccessible(document.body, "ByEyeBody, its steps setting it up");
  });

  it("offers Set it up where the UX manager sets it up, saying the item stops counting meanwhile", async () => {
    show({});
    expect(await screen.findByRole("button", { name: "Set it up on stg-hub" })).toBeTruthy();
    expect(screen.getByText(/this item stops counting as waiting on you until it's ready/)).toBeTruthy();
    expect(screen.getByRole("img", { name: "Device check" })).toBeTruthy();
  });

  it("lists one being set up at the foot of its tab, out of the counts, its pane blue with no press", async () => {
    const other = item({ key: "questions:q9", subject: "Something else" });
    show({ setUp: { state: "being_set_up", at: AT }, others: [other] });
    expect(await screen.findByRole("status")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toMatch(/^Being set up, asked 11:55The UX manager is setting it up on stg-hub\./);
    expect(screen.queryByRole("button", { name: /Set it up/ })).toBeNull();
    expect(screen.getByRole("tab", { name: "Yours · 1" })).toBeTruthy();
    const foot = screen.getByRole("list", { name: "Being set up" });
    expect(within(foot).getByText(/The UX manager is setting it up on stg-hub, asked/)).toBeTruthy();
    await expectAccessible(document.body, "ByEyeBody, being set up");
  });

  it("opens a ready one on the green box with the note, Open stg-hub and Set it up again", async () => {
    const ready = new Date(PINNED.getTime() - 60_000).toISOString();
    show({ setUp: { state: "ready", at: ready }, note: "Fixture's Plan on stg-hub has six rows." });
    expect(await screen.findByText("Ready to check")).toBeTruthy();
    expect(screen.getByText(`Set up at ${format(new Date(ready), "HH:mm")}: Fixture's Plan on stg-hub has six rows.`)).toBeTruthy();
    const open = screen.getByText("Open stg-hub", { exact: false }).closest("a")!;
    expect(open.getAttribute("href")).toBe("https://stg.example/");
    expectNewTab(open);
    expect(screen.getByRole("button", { name: "Set it up again" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Yours · 1" })).toBeTruthy();
    await expectAccessible(document.body, "ByEyeBody, ready");
  });

  it("says so where the set-up ended without a stamp, offering it again", async () => {
    show({ setUp: { state: "not_set_up", at: new Date(PINNED.getTime() - 60_000).toISOString() } });
    expect(await screen.findByText("Not set up: the UX manager didn't finish setting it up. Set it up again, or follow the steps yourself.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Set it up again" })).toBeTruthy();
  });
});

// AFK-11892. A press keeps its act's word after afk answers the write, until
// the Inbox's read after it lands; Start the kick-off keeps Starting… while
// its stage opens.
describe("a press's word after afk answers it (AFK-11892)", () => {
  const YOU = { id: "p-approver", name: "Example Approver", signIn: "approver@acme.test", signOut: null };
  const ASKER = { id: "p-asker", name: "Example Asker" };
  let land = () => {};
  /** Answers every write at once, and holds the Inbox's read after it until `land`. */
  function answerAtOnceHoldRead() {
    const sent: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      // The pane's own seen mark is not the press's write.
      const seen = String(url).startsWith("/api/inbox/");
      if (method !== "GET" && !seen) sent.push(`${method} ${String(url)}`);
      return new Response(JSON.stringify({}), { headers: { "content-type": "application/json" } });
    }));
    inboxRead = () => new Promise<void>((resolve) => (land = resolve));
    return sent;
  }
  const showHeld = (askedBy: { id: string; name: string }) => {
    inbox = {
      items: [
        {
          ...item({ key: "held:h1", kind: "held", ref: null, title: "Allow-list addition", subject: "Allow-list addition", count: 1 }),
          held: {
            id: "h1",
            what: "egress_add",
            group: null,
            value: "",
            was: "",
            scope: "Fixture",
            askedBy: { kind: "person", ...askedBy },
            askedByName: askedBy.name,
            state: { needed: 1, approvals: [], approvers: [{ id: YOU.id, name: YOU.name }, ASKER] },
            egress: { host: "api.example.com", port: 443, lines: ["Reads the example API"], why: "" },
          },
        } as unknown as InboxItem,
      ],
    };
    search = "item=held:h1";
    render(
      <YouProvider you={YOU}>
        <InboxView scope={ALL_SCOPE} />
      </YouProvider>,
    );
  };

  // AFK-11892: Approving… stands after afk answers the approval, until the Inbox is read back.
  it("keeps Approving… on a held setting's Approve until the Inbox's read after it lands", async () => {
    const sent = answerAtOnceHoldRead();
    showHeld(ASKER);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Approve" })));
    await waitFor(() => expect(sent).toEqual(["POST /api/held-settings/h1"]));
    await act(async () => {});
    const press = screen.getByRole("button", { name: "Approving…" });
    expect(press.getAttribute("aria-disabled")).toBe("true");
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    await act(async () => land());
    expect(screen.queryByText("Approving…")).toBeNull();
    expect(screen.getByRole("button", { name: "Approve" }).getAttribute("aria-disabled")).not.toBe("true");
  });

  // AFK-11892: Withdrawing… stands after afk answers the withdrawal, until the Inbox is read back.
  it("keeps Withdrawing… on a held setting's Withdraw until the Inbox's read after it lands", async () => {
    const sent = answerAtOnceHoldRead();
    showHeld({ id: YOU.id, name: YOU.name });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Withdraw" })));
    await waitFor(() => expect(sent).toHaveLength(1));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Withdrawing…" }).getAttribute("aria-disabled")).toBe("true");
    await act(async () => land());
    expect(screen.queryByText("Withdrawing…")).toBeNull();
    expect(screen.getByRole("button", { name: "Withdraw" })).toBeTruthy();
  });

  // AFK-11892: Switching on… stands after afk answers the switch, until the Inbox is read back.
  it("keeps Switching on… on a role-off change's Switch on until the Inbox's read after it lands", async () => {
    const sent = answerAtOnceHoldRead();
    inbox = {
      items: [
        {
          ...item({ key: "guardrail:g1", kind: "guardrail", ref: "AFK-7", title: "A held change", subject: "A held change", count: 1 }),
          guardrail: { id: "g1", productId: "p1", change: "Adds api.example.com:443 to the allow-list" },
        } as unknown as InboxItem,
      ],
    };
    search = "item=guardrail:g1";
    render(<InboxView scope={ALL_SCOPE} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Switch on" })));
    await waitFor(() => expect(sent).toHaveLength(1));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Switching on…" }).getAttribute("aria-disabled")).toBe("true");
    await act(async () => land());
    expect(screen.queryByText("Switching on…")).toBeNull();
    expect(screen.getByRole("button", { name: "Switch on" })).toBeTruthy();
  });

  // AFK-11892: Starting… stands after afk starts the kick-off, while its stage opens.
  it("keeps Starting… on Start the kick-off once afk starts it, and opens its stage", async () => {
    const sent = answerAtOnceHoldRead();
    pushed.length = 0;
    showKickOff();
    render(<InboxView scope={ALL_SCOPE} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Start the kick-off" })));
    await waitFor(() => expect(pushed).toEqual([expect.stringContaining("/products/p1")]));
    await act(async () => {});
    expect(sent).toEqual(["POST /api/products/p1/sittings"]);
    expect(screen.getByRole("button", { name: "Starting…" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start the kick-off" })).toBeNull();
  });
});

/*
 * AFK-13843, design ae11eb34@3: the Inbox for a team. Yours, Unclaimed and
 * Others', each with its count, then History; every row's last line names
 * who it waits on, and a shared one who has opened it and how long it has
 * waited; an item in Others' not addressed to the reader reads only.
 */
describe("the team Inbox (AFK-13843)", () => {
  const YOU = { id: "p-laurence", name: "Laurence Hartgill", signIn: "laurence@example.com", signOut: null };
  const JO = { id: "p-jo", name: "Jo Bell" };
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const to = (over: Partial<NonNullable<InboxItem["to"]>>): InboxItem["to"] => ({ kind: "group", owner: null, group: "policy", scope: "acme-shop", unowned: false, people: [YOU.id, JO.id], ...over });
  const mine = item({ key: "questions:t1", place: "yours", tab: "you", why: "Waiting on you · you own AFK-1" });
  const shared = item({
    key: "questions:t2",
    ref: "AFK-2",
    from: { lead: "AFK-2", trail: "afk Do" },
    subject: "Shared",
    at: ago(40),
    place: "unclaimed",
    tab: "groups",
    why: "Waiting on Policy approvers: you, Jo Bell",
    to: to({ who: [YOU, JO], seenBy: [JO] }),
  });
  const theirs = item({ key: "questions:t3", ref: "AFK-3", from: { lead: "AFK-3", trail: "afk Do" }, subject: "Theirs", place: "others", tab: "groups", onlyReads: true, why: "Waiting on Jo Bell · owns AFK-3" });
  const draw = () =>
    render(
      <YouProvider you={YOU}>
        <InboxView scope={ALL_SCOPE} />
      </YouProvider>,
    );

  it("has Yours, Unclaimed and Others', each counted, then History, each listing its own", () => {
    inbox = { items: [mine, shared, theirs] };
    search = "";
    draw();
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Yours · 1", "Unclaimed · 1", "Others’ · 1", "History"]);
    expect(screen.getByRole("link", { name: /^AFK-1 / })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /^AFK-2 / })).toBeNull();
    cleanup();
    search = "tab=others";
    draw();
    expect(screen.getByRole("link", { name: /^AFK-3 / })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /^AFK-1 / })).toBeNull();
    expect(document.body.textContent).toContain("Waiting on Jo Bell · owns AFK-3");
  });

  it("ends a shared row with who it waits on, who has opened it and how long it has waited", () => {
    inbox = { items: [shared] };
    search = "tab=unclaimed";
    draw();
    expect(document.body.textContent).toContain("Waiting on Policy approvers: you, Jo Bell · seen by Jo Bell · 40 min");
  });

  it("reads an old server's `tab` where it sends no place", () => {
    const { place: _p, ...old } = shared;
    inbox = { items: [old] };
    search = "";
    draw();
    expect(screen.getByRole("tab", { name: "Unclaimed · 1" })).toBeTruthy();
  });

  it("draws an item in Others' that isn't the reader's read-only: no Approve, a line saying who acts, and its why in grey", () => {
    const held = {
      ...item({ key: "held:h1", kind: "held", ref: null, title: "Allow-list addition", subject: "Allow-list addition", count: 1, place: "others", tab: "groups", onlyReads: true, why: "Waiting on Guardrail approvers but Jo Bell: Pat Lee" }),
      held: {
        id: "h1",
        what: "egress_add",
        group: null,
        value: "",
        was: "",
        scope: "Fixture",
        askedBy: { kind: "person", ...JO },
        askedByName: JO.name,
        state: { needed: 1, approvals: [], approvers: [{ id: "p-pat", name: "Pat Lee" }, JO] },
        egress: { host: "api.example.com", port: 443, lines: ["Reads the example API"], why: "" },
      },
    } as unknown as InboxItem;
    inbox = { items: [held] };
    search = "tab=others&item=held:h1";
    draw();
    const pane = screen.getByRole("complementary");
    expect({
      presses: within(pane).queryAllByRole("button", { name: /^(Approve|Decline…)$/ }).length,
      text: pane.textContent,
      chip: within(pane).getByText("Waiting on Guardrail approvers but Jo Bell: Pat Lee").className,
    }).toMatchObject({
      presses: 0,
      text: expect.stringContaining("Waiting on Guardrail approvers but Jo Bell: Pat Lee. You can read it here; only they can act on it."),
      chip: expect.stringContaining("text-muted-foreground"),
    });
  });

  it("says whom a question in Others' asked, and leaves who was in the conversation to its addressee", () => {
    inbox = { items: [{ ...theirs, count: 1, question: question.question, session: question.session, to: to({ kind: "owner", owner: JO, group: null, who: [JO], people: [JO.id] }) }] };
    search = "tab=others&item=questions:t3";
    draw();
    expect(within(screen.getByRole("complementary")).getByText(/^asked Jo Bell a question /).textContent).not.toContain("you weren't in the conversation");
  });

  it("keeps the presses on an item in Others' the reader can still act on", () => {
    const held = {
      ...item({ key: "held:h1", kind: "held", ref: null, title: "Allow-list addition", subject: "Allow-list addition", count: 1, place: "others", tab: "groups", why: "Assigned to Pat Lee by Jo Bell" }),
      held: {
        id: "h1",
        what: "egress_add",
        group: null,
        value: "",
        was: "",
        scope: "Fixture",
        askedBy: { kind: "person", ...JO },
        askedByName: JO.name,
        state: { needed: 1, approvals: [], approvers: [{ id: YOU.id, name: YOU.name }, JO] },
        egress: { host: "api.example.com", port: 443, lines: ["Reads the example API"], why: "" },
      },
    } as unknown as InboxItem;
    inbox = { items: [held] };
    search = "tab=others&item=held:h1";
    draw();
    expect(within(screen.getByRole("complementary")).getByRole("button", { name: "Approve" })).toBeTruthy();
  });
});
