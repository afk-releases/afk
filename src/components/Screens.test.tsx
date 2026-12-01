// @vitest-environment jsdom
//
// AFK-2804, Q8. A session's screens read as accessible to axe: the header's
// Screens button and strip of thumbnails, a browser, a simulator and a till;
// the desktop view open beside the transcript, watching and in control; and
// the phone's full-screen view, watching and in control with its key bar.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Screen } from "@/lib/screens-client";
import { expectAccessible } from "./test-a11y";
import { aMinuteOn, expectFailureLine, FAILURES } from "./test-failures";
import { ATTEMPT_DEADLINE_MS } from "@/lib/client-data";

const wire = vi.hoisted(() => ({ screens: [] as Screen[] }));
// Whether a picture's stream opens for real, through the ticket's fetch and a stubbed WebSocket (AFK-8509).
const sockets = vi.hoisted(() => ({ real: false }));
// A Take control or Hand back afk refuses: setControl throws its line, as the real one does (AFK-11246).
const control = vi.hoisted(() => ({ refused: null as string | null }));

// A session's own row, whose scope its screen's presses are read at (AFK-2771).
// Its read answers as the hook does (AFK-9161): answered, held (no answer yet), a 404 (`missing`) or failed;
// each ask of the row is kept with the options it was asked with.
const row = vi.hoisted(() => ({
  scope: { kind: "product", id: "p1" } as { kind: string; id?: string },
  read: "answered" as "answered" | "held" | "missing" | "failed",
  asks: [] as unknown[],
}));
vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  useDetail: (url: string, opts?: unknown) => {
    const answer = { data: null, failure: null, missing: false, setData: () => {}, refresh: async () => {} };
    if (!url.startsWith("/api/sessions/")) return answer;
    row.asks.push(opts);
    if (row.read === "answered") return { ...answer, data: { scope: row.scope } };
    if (row.read === "missing") return { ...answer, missing: true };
    if (row.read === "failed") return { ...answer, failure: "afk didn't answer in time (HTTP 504)." };
    return answer;
  },
}));
// The page's own scope is another product's, so a press read at it rather than the session's shows (AFK-2771).
vi.mock("./ScopeProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ScopeProvider")>()),
  useScope: () => ({ scope: { kind: "product", id: "p2", slug: "other", name: "Other", clientId: "c1", clientName: "Fixture client" }, choose: () => {} }),
}));
vi.mock("@/lib/screens-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/screens-client")>();
  return {
  ...actual,
  useScreens: (sessionId: string | null, enabled: boolean) => (sessionId && enabled ? wire.screens : []),
  // No socket in jsdom: every picture stays on Connecting…, save where a test opens one for real.
  openScreenSocket: (...args: Parameters<typeof actual.openScreenSocket>) => (sockets.real ? actual.openScreenSocket(...args) : new Promise<WebSocket>(() => {})),
  setControl: async () => {
    if (control.refused) throw new Error(control.refused);
  },
  rotateScreen: async () => {},
  };
});

const { ScreenHost, ScreensButton, ScreensProvider, ScreenStrip, SignInScreen, useSessionScreens } = await import("./Screens");
const { SightProvider } = await import("./SightProvider");

const browser = (control: boolean): Screen => ({
  id: "browser",
  kind: "browser",
  pages: [
    { id: "page-1", url: "https://shop.example.com/basket", title: "Fixture basket" },
    { id: "page-2", url: "https://acme.example.com/", title: "Acme" },
  ],
  lastAction: { verb: "clicked", at: new Date().toISOString() },
  control,
  waiting: control,
});

const simulator = (control: boolean): Screen => ({
  id: "sim-lease-1",
  kind: "simulator",
  name: "iPhone 17",
  app: "fixture-till",
  size: { w: 402, h: 874 },
  rotation: 0,
  lastAction: null,
  control,
  waiting: false,
});

const till: Screen = {
  id: "till-lease-2",
  kind: "till",
  lease: "lease-2",
  name: "Fixture till",
  model: "iPhone 11",
  lastAction: null,
  control: false,
  waiting: false,
};

/** A session header and the host page's left side, as Explorations draws them. */
function Session() {
  const { screens, folded, toggle } = useSessionScreens("s1", true);
  return (
    <>
      <ScreenHost>
        <ul aria-label="Explorations">
          <li>Fixture basket totals</li>
        </ul>
      </ScreenHost>
      <div>
        <header>
          <ScreensButton count={screens.length} folded={folded} onToggle={toggle} />
        </header>
        <ScreenStrip sessionId="s1" screens={screens} folded={folded} />
      </div>
    </>
  );
}

function draw(screens: Screen[], wide: boolean) {
  wire.screens = screens;
  vi.stubGlobal("matchMedia", () => ({ matches: wide, addEventListener() {}, removeEventListener() {} }));
  render(
    <ScreensProvider>
      <Session />
    </ScreensProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  row.read = "answered";
  row.asks.length = 0;
  vi.useRealTimers();
  sockets.real = false;
  control.refused = null;
});

describe("Screens", () => {
  it("reads as accessible to axe: the header's button and strip (Q8)", async () => {
    draw([browser(false), simulator(false), till], true);
    expect(screen.getByRole("button", { name: /^Screens\s*3$/ }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByTitle("Open this screen")).toHaveLength(3);
    await expectAccessible(document.body, "Screens");
  });

  it("reads as accessible to axe: the desktop view, watching a browser (Q8)", async () => {
    draw([browser(false), simulator(false), till], true);
    fireEvent.click(screen.getAllByTitle("Open this screen")[0]);
    screen.getByRole("region", { name: "Screen" });
    expect(screen.getAllByRole("tab")).toHaveLength(4);
    screen.getByRole("button", { name: "Take control" });
    await expectAccessible(document.body, "Screens desktop");
  });

  it("moves between the screen tabs with Right, behind one Tab stop", async () => {
    draw([browser(false), simulator(false), till], true);
    // The simulator's thumbnail, so the first tab is the picked one, the
    // list's one Tab stop.
    fireEvent.click(screen.getAllByTitle("Open this screen")[1]);
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1, -1]);
    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
    // Base UI moves focus a microtask after the key.
    await act(async () => {});
    expect(document.activeElement).toBe(tabs[1]);
    await expectAccessible(document.body, "Screens desktop keys");
  });

  it("reads as accessible to axe: the desktop view, in control of a simulator (Q8)", async () => {
    draw([simulator(true)], true);
    fireEvent.click(screen.getByTitle("Open this screen"));
    screen.getByRole("button", { name: "Hand back" });
    screen.getByRole("button", { name: "Rotate" });
    await expectAccessible(document.body, "Screens desktop control");
  });

  it("reads as accessible to axe: the phone's view, watching (Q8)", async () => {
    draw([browser(false), simulator(false)], false);
    fireEvent.click(screen.getAllByTitle("Open this screen")[0]);
    screen.getByRole("region", { name: "Screen" });
    // The picker heading the phone's view is the design system's, 44pt tall (AFK-6858), its
    // value wrapping rather than cut, and the bar grows with it (AFK-10157).
    expect(screen.getByRole("combobox", { name: "Screen" }).dataset.slot).toBe("select-trigger");
    expect(screen.getByRole("region", { name: "Screen" }).querySelector("header")!.className.split(/\s+/)).toEqual(expect.arrayContaining(["min-h-13", "py-1"]));
    await expectAccessible(document.body, "Screens phone");
  });

  it("reads as accessible to axe: the phone's view, in control with its key bar (Q8)", async () => {
    draw([simulator(true)], false);
    fireEvent.click(screen.getByTitle("Open this screen"));
    screen.getByRole("toolbar", { name: "Keys" });
    await expectAccessible(document.body, "Screens phone control");
  });
});

// AFK-10221: a click op driver's screen inline in its pane, as desk-signin, desk-control, phone-signin and phone-control draw it.
describe("a click op's sign-in screen", () => {
  const NOTE = "Sign in as fixture-admin, then Hand back. afk waits, and keeps nothing of your sign-in.";
  const signIn = (control: boolean): Screen => ({
    id: "browser",
    kind: "browser",
    pages: [{ id: "page-1", url: "https://do-copy.example.test/stand-in/sign-in?next=1", title: "Sign in" }],
    lastAction: null,
    control,
    waiting: false,
  });
  const drawSignIn = (screens: Screen[], wide: boolean, starting = false) => {
    wire.screens = screens;
    vi.stubGlobal("matchMedia", () => ({ matches: wide, addEventListener() {}, removeEventListener() {} }));
    const ui = () => (
      <ScreensProvider>
        <SignInScreen sessionId="s1" starting={starting} reach="afk's browser goes to Stand-in's own sites only" note={NOTE} />
      </ScreensProvider>
    );
    const r = render(ui());
    return { again: (next: Screen[]) => ((wire.screens = next), r.rerender(ui())) };
  };

  it("shows the page live with Take control beside it at the desk, as desk-signin draws it", async () => {
    drawSignIn([signIn(false)], true);
    const box = screen.getByRole("region", { name: "afk's browser" });
    expect(box.textContent).toContain("do-copy.example.test/stand-in/sign-in");
    expect(box.textContent).toContain("Watching. Take control to use the page yourself.");
    screen.getByRole("button", { name: "Take control" });
    await expectAccessible(document.body, "SignInScreen desk");
  });

  it("says afk waits while you have control, with Hand back and the page ringed, as desk-control draws it", async () => {
    drawSignIn([signIn(true)], true);
    const box = screen.getByRole("region", { name: "afk's browser" });
    expect(box.textContent).toContain("You have control");
    expect(box.textContent).toContain("afk waits while you have control. Hand back once you're signed in.");
    expect(box.textContent).toContain("Your clicks, keys and paste go to the page");
    expect(box.querySelector(".ring-primary")).toBeTruthy();
    expect(screen.getByRole("application", { name: "The page in afk's browser" }).tabIndex).toBe(0);
    screen.getByRole("button", { name: "Hand back" });
    await expectAccessible(document.body, "SignInScreen desk control");
  });

  it("connects with nothing to take while afk's browser is starting, saying where it goes", () => {
    drawSignIn([], true, true);
    const box = screen.getByRole("region", { name: "afk's browser" });
    expect(box.textContent).toContain("Connecting…");
    expect(box.textContent).toContain("afk's browser goes to Stand-in's own sites only");
    expect(screen.queryByRole("button", { name: "Take control" })).toBeNull();
  });

  it("puts Take control under the page on a phone, which opens Screens' sheet with its key bar and the sign-in line, as phone-signin and phone-control draw them", async () => {
    const { again } = drawSignIn([signIn(false)], false);
    const box = screen.getByRole("region", { name: "afk's browser" });
    expect(box.querySelector("button")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Take control" }));
    await act(async () => {});
    again([signIn(true)]);
    const sheet = screen.getByRole("region", { name: "Screen" });
    expect(sheet.textContent).toContain(NOTE);
    screen.getByRole("toolbar", { name: "Keys" });
    await expectAccessible(document.body, "SignInScreen phone control");
    fireEvent.click(within(sheet).getByRole("button", { name: "Hand back" }));
    await act(async () => {});
    expect(screen.queryByRole("region", { name: "Screen" })).toBeNull();
  });
});

// AFK-2771: taking control and turning a screen are a Member's, as the screens routes' needs say.
describe("Screens by role", () => {
  const drawAs = (sight: import("@/lib/sight").Sight) => {
    wire.screens = [browser(false)];
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    render(
      <SightProvider sight={sight}>
        <ScreensProvider>
          <Session />
        </ScreensProvider>
      </SightProvider>,
    );
    fireEvent.click(screen.getAllByTitle("Open this screen")[0]);
  };
  it("offers a Member of the session's product Take control, whatever the page's scope", () => {
    drawAs({ all: null, clients: {}, products: { p1: "member" } });
    expect(screen.getByRole("button", { name: "Take control" })).toBeTruthy();
  });
  it("lets a Viewer of the session's product watch, with nothing to take, though they steer the page's scope", () => {
    drawAs({ all: null, clients: {}, products: { p1: "viewer", p2: "member" } });
    screen.getByRole("region", { name: "Screen" });
    expect(screen.queryByRole("button", { name: "Take control" })).toBeNull();
  });
});

// AFK-9161: where the session's row couldn't be read, who can drive says so in
// the controls' place, and the row is read again every 5 s until it answers.
describe("Screens when the session's row couldn't be read (AFK-9161)", () => {
  const LINE = "Who can drive this screen couldn't be read. afk didn't answer in time (HTTP 504).";
  const line = () => {
    const status = screen.getAllByRole("status").filter((s) => s.textContent?.startsWith("Who can drive this screen"));
    expect(status).toHaveLength(1);
    expect(status[0].classList).toContain("text-muted-foreground");
    expect(status[0].textContent).toBe(LINE);
    return status[0];
  };

  it("says so in the desktop view where Take control goes, with no Take control, asking again every 5 s", async () => {
    row.read = "failed";
    draw([browser(false)], true);
    fireEvent.click(screen.getByTitle("Open this screen"));
    line();
    expect(screen.queryByRole("button", { name: "Take control" })).toBeNull();
    expect(row.asks.length).toBeGreaterThan(0);
    for (const opts of row.asks) expect(opts).toEqual({ pollMs: 5000 });
    await expectAccessible(document.body, "Screens desktop row failed");
  });

  it("says so in the phone's view where Take control goes, watching, with no Take control", async () => {
    row.read = "failed";
    draw([browser(false)], false);
    fireEvent.click(screen.getByTitle("Open this screen"));
    line();
    expect(screen.queryByRole("button", { name: "Take control" })).toBeNull();
    await expectAccessible(document.body, "Screens phone row failed");
  });

  it("says so in the phone's view where Hand back goes, in control, with no Hand back", () => {
    row.read = "failed";
    draw([simulator(true)], false);
    fireEvent.click(screen.getByTitle("Open this screen"));
    line();
    expect(screen.queryByRole("button", { name: "Hand back" })).toBeNull();
  });

  it("says nothing of it while the row is held, asking every 5 s", () => {
    row.read = "held";
    draw([browser(false)], true);
    fireEvent.click(screen.getByTitle("Open this screen"));
    expect(screen.queryByText(/couldn't be read/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Take control" })).toBeNull();
    for (const opts of row.asks) expect(opts).toEqual({ pollMs: 5000 });
  });

  it.each([
    ["it answers", "answered"],
    ["it is a 404", "missing"],
  ] as const)("stops asking once %s", async (_what, read) => {
    row.read = read;
    draw([browser(false)], true);
    fireEvent.click(screen.getByTitle("Open this screen"));
    // Another page picked draws the same view again, past its first answer.
    fireEvent.click(screen.getByRole("tab", { name: /Acme/ }));
    await act(async () => {});
    expect(row.asks[0]).toEqual({ pollMs: 5000 });
    expect(row.asks.at(-1)).toEqual({ pollMs: null });
    expect(screen.queryByText(/couldn't be read/)).toBeNull();
  });
});

/** The stubbed sockets closed, by `close()` (AFK-9351). */
const closed = vi.hoisted(() => ({ count: 0 }));

/** A WebSocket that opens, closes before it opens, or never answers (`"never"`), as `opens` says when it is made. */
function stubSocket(opens: () => boolean | "never") {
  class FakeSocket {
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onmessage: (() => void) | null = null;
    binaryType = "blob";
    readyState = 0;
    constructor() {
      const open = opens();
      if (open === "never") return;
      setTimeout(() => {
        if (open) {
          this.readyState = 1;
          this.onopen?.();
        } else {
          this.onerror?.();
          this.onclose?.();
        }
      }, 0);
    }
    close() {
      closed.count++;
      this.onclose?.();
    }
    send() {}
  }
  vi.stubGlobal("WebSocket", Object.assign(FakeSocket, { OPEN: 1 }));
}

describe("a screen whose stream fails to open (AFK-8509)", () => {
  it.each(FAILURES)("fed $name for its ticket, says why in Connecting…'s place, and connects once a read answers", async ({ reply, words }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    sockets.real = true;
    let failing = true;
    stubSocket(() => true);
    vi.stubGlobal("fetch", vi.fn(async () => (failing ? reply() : Response.json({ ticket: "t", port: 1 }))));
    draw([browser(false)], true);
    const lines = await screen.findAllByText(`This screen couldn't be read. ${words}`);
    expectFailureLine(lines[0]);
    expect(screen.queryByText("This page has closed.")).toBeNull();
    failing = false;
    await aMinuteOn();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.queryByText(/couldn't be read/)).toBeNull();
    expect(screen.getAllByText("Connecting…").length).toBeGreaterThan(0);
  });

  it("reads afk couldn't be reached for a socket that closes before it opens", async () => {
    sockets.real = true;
    stubSocket(() => false);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ticket: "t", port: 1 })));
    draw([browser(false)], true);
    expectFailureLine((await screen.findAllByText("This screen couldn't be read. afk couldn't be reached."))[0]);
    expect(screen.queryByText("Connecting…")).toBeNull();
  });

  // AFK-9351: a socket that never opens holds no try open for ever.
  it("closes a socket that hasn't opened by its deadline, says so, and opens one more a minute on", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    sockets.real = true;
    closed.count = 0;
    let opens: boolean | "never" = "never";
    stubSocket(() => opens);
    const ticket = vi.fn(async () => Response.json({ ticket: "t", port: 1 }));
    vi.stubGlobal("fetch", ticket);
    draw([browser(false)], true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    const asked = ticket.mock.calls.length;
    expect(screen.getAllByText("Connecting…").length).toBeGreaterThan(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ATTEMPT_DEADLINE_MS);
    });
    expect(closed.count).toBeGreaterThan(0);
    expectFailureLine(screen.getAllByText("This screen couldn't be read. afk couldn't be reached.")[0]);
    opens = true;
    await aMinuteOn();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(ticket.mock.calls.length).toBe(asked * 2);
    expect(screen.queryByText(/couldn't be read/)).toBeNull();
  });

  it("asks no ticket more once the screen is gone, its try ended by the clean-up", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    sockets.real = true;
    stubSocket(() => "never");
    const ticket = vi.fn(async () => Response.json({ ticket: "t", port: 1 }));
    vi.stubGlobal("fetch", ticket);
    draw([browser(false)], true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    const asked = ticket.mock.calls.length;
    cleanup();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ATTEMPT_DEADLINE_MS + 3 * 60_000);
    });
    expect(ticket.mock.calls.length).toBe(asked);
  });
});

// AFK-11246: a refused Take control reads in the view, under its controls, as role="alert", never the browser's alert().
describe("a refused Take control (AFK-11246)", () => {
  const UNREACHED = "afk couldn't be reached.";
  /** Presses Take control in the region named `where` and finds the line it leaves. */
  async function refusedIn(where: string) {
    control.refused = UNREACHED;
    const alerted = vi.spyOn(window, "alert").mockImplementation(() => {});
    fireEvent.click(screen.getByRole("button", { name: "Take control" }));
    const line = await screen.findByRole("alert");
    const seen = { words: line.textContent, inView: screen.getByRole("region", { name: where }).contains(line), alerted: alerted.mock.calls.length };
    alerted.mockRestore();
    return seen;
  }

  it("reads in the desktop view, under its header", async () => {
    draw([browser(false)], true);
    fireEvent.click(screen.getByTitle("Open this screen"));
    expect(await refusedIn("Screen")).toEqual({ words: UNREACHED, inView: true, alerted: 0 });
  });

  it("reads in the phone's view, under its header", async () => {
    draw([browser(false)], false);
    fireEvent.click(screen.getByTitle("Open this screen"));
    expect(await refusedIn("Screen")).toEqual({ words: UNREACHED, inView: true, alerted: 0 });
  });

  it("reads under a click op's sign-in screen, beside afk's browser", async () => {
    wire.screens = [{ id: "browser", kind: "browser", pages: [{ id: "page-1", url: "https://fixture.example.test/sign-in", title: "Sign in" }], lastAction: null, control: false, waiting: false }];
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    const { container } = render(
      <ScreensProvider>
        <SignInScreen sessionId="s1" starting={false} reach="afk's browser goes to fixture's own sites only" note="Sign in, then Hand back." />
      </ScreensProvider>,
    );
    control.refused = UNREACHED;
    const alerted = vi.spyOn(window, "alert").mockImplementation(() => {});
    fireEvent.click(screen.getByRole("button", { name: "Take control" }));
    const line = await screen.findByRole("alert");
    const box = screen.getByRole("region", { name: "afk's browser" });
    expect({
      words: line.textContent,
      inScreen: container.contains(line),
      afterBrowser: !!(box.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING),
      alerted: alerted.mock.calls.length,
    }).toEqual({ words: UNREACHED, inScreen: true, afterBrowser: true, alerted: 0 });
    alerted.mockRestore();
  });
});
