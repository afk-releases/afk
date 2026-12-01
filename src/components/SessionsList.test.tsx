// @vitest-environment jsdom
//
// AFK-266, AFK-685. Which sessions wait on you: `isBlocked` is `needsYou`
// with a session's stored cards, and Explorations counts only a conversation
// you are in whose turn you started — the rest are the Inbox's.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { explorationsWaiting, type LiveSessionSummary, type RestState, type SessionRest, type SessionStatus } from "@/lib/domain/sessions";
import { isBlocked, PushToggle } from "./SessionsList";
import { expectAccessible } from "./test-a11y";

const rest = (state: RestState, line = "waiting on the baseline sweep"): SessionRest => ({
  state,
  line,
  read: false,
});

function session(
  status: SessionStatus,
  over: Partial<LiveSessionSummary> = {},
): LiveSessionSummary {
  return {
    id: "s1",
    altitude: "todo",
    status,
    title: "Do AFK-247: a baseline for the suite",
    createdAt: new Date().toISOString(),
    where: { ref: "AFK-247", title: "A baseline for the suite" },
    href: "/products/p1?tab=todos&todo=AFK-247",
    rest: null,
    asks: 0,
    userTurn: false,
    ...over,
  };
}

describe("which sessions are blocked on you", () => {
  it("counts a question and a stall, and not a wait or a delivery", () => {
    expect(isBlocked(session("idle", { rest: rest("needs_you") }))).toBe(true);
    expect(isBlocked(session("idle", { rest: rest("stalled") }))).toBe(true);
    expect(isBlocked(session("idle", { rest: rest("waiting") }))).toBe(false);
    expect(isBlocked(session("idle", { rest: rest("finished") }))).toBe(false);
  });

  /* Everything that fails — the twenty seconds before a verdict lands, a turn
     with nothing to classify, a parse failure — arrives as no verdict. */
  it("counts an idle turn nothing has classified yet", () => {
    expect(isBlocked(session("idle"))).toBe(true);
  });
});

describe("what Explorations counts (AFK-685)", () => {
  const exploration = (over: Partial<LiveSessionSummary>) =>
    session("idle", {
      altitude: "product",
      href: "/explorations?session=s1",
      rest: rest("needs_you"),
      ...over,
    });

  it("counts an exploration waiting on a turn you started", () => {
    expect(explorationsWaiting([exploration({ userTurn: true })])).toBe(1);
  });

  it("leaves one the platform woke to the Inbox", () => {
    expect(explorationsWaiting([exploration({ userTurn: false })])).toBe(0);
  });

  it("leaves a stored card to the Inbox, whoever started the turn", () => {
    expect(explorationsWaiting([exploration({ userTurn: true, rest: rest("waiting"), asks: 1 })])).toBe(0);
  });

  it("counts no role session and no todo session", () => {
    expect(
      explorationsWaiting([
        exploration({ userTurn: true, href: "/products/p1?tab=ops-manager&session=s1" }),
        session("idle", { userTurn: true, rest: rest("needs_you") }),
      ]),
    ).toBe(0);
  });
});

// AFK-2804: the notifications switch the user menu draws, held to axe at
// landing (Q8), where it can take a push and where it can't.
describe("the notifications switch", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("reads as accessible to axe with its switch (Q8)", async () => {
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("PushManager", function PushManager() {});
    vi.stubGlobal("Notification", { permission: "default" });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ publicKey: "AAAA" })));
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { register: async () => ({ pushManager: { getSubscription: async () => null } }) },
    });
    render(<PushToggle label="Notifications on this device" caption="A push to this browser when something needs you." />);
    expect(await screen.findByRole("switch")).toBeTruthy();
    await expectAccessible(document.body, "SessionsList");
    Reflect.deleteProperty(navigator, "serviceWorker");
  });

  // AFK-4706: its failures read in failureLine's words, never the browser's parser's.
  const BROWSER_WORDS = /did not match the expected pattern|Unexpected token|Load failed|upstream request timeout$/;
  const door504 = () => new Response("upstream request timeout", { status: 504, headers: { "content-type": "text/plain" } });
  function pushable(fetch: (url: string, init?: RequestInit) => Promise<Response>) {
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("PushManager", function PushManager() {});
    vi.stubGlobal("Notification", { permission: "default", requestPermission: async () => "granted" });
    vi.stubGlobal("fetch", vi.fn(fetch));
    const subscription = { endpoint: "https://push.example/1", toJSON: () => ({ endpoint: "https://push.example/1" }), unsubscribe: async () => true };
    const pushManager = { getSubscription: async () => null, subscribe: async () => subscription };
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { register: async () => ({ pushManager }), ready: Promise.resolve({ pushManager }) },
    });
  }

  /** The switch once it has read this browser: disabled while it checks, it takes no press until then. */
  async function pressable() {
    const toggle = await screen.findByRole("switch");
    await vi.waitFor(() => expect(toggle.getAttribute("aria-disabled")).not.toBe("true"));
    return toggle;
  }

  it("says a door's 504 on afk's key in afk's words, and keeps the switch to press", async () => {
    pushable(async () => door504());
    render(<PushToggle label="Notifications on this device" caption="A push to this browser when something needs you." />);
    expect(await screen.findByText("afk answered 504: upstream request timeout. It may still go through.")).toBeTruthy();
    expect(screen.getByRole("switch")).toBeTruthy();
    expect(screen.queryByText(BROWSER_WORDS)).toBeNull();
    Reflect.deleteProperty(navigator, "serviceWorker");
  });

  it("says a door's 504 on enabling in afk's words, and stays off", async () => {
    pushable(async (_url, init) => (init?.method === "POST" ? door504() : Response.json({ publicKey: "AAAA" })));
    render(<PushToggle label="Notifications on this device" caption="A push to this browser when something needs you." />);
    fireEvent.click(await pressable());
    expect(await screen.findByText("afk answered 504: upstream request timeout. It may still go through.")).toBeTruthy();
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByText(BROWSER_WORDS)).toBeNull();
    Reflect.deleteProperty(navigator, "serviceWorker");
  });

  it("says afk couldn't be reached where enabling never reaches afk", async () => {
    pushable(async (_url, init) => (init?.method === "POST" ? Promise.reject(new TypeError("Load failed")) : Response.json({ publicKey: "AAAA" })));
    render(<PushToggle label="Notifications on this device" caption="A push to this browser when something needs you." />);
    fireEvent.click(await pressable());
    expect(await screen.findByText("afk couldn't be reached.")).toBeTruthy();
    expect(screen.queryByText(BROWSER_WORDS)).toBeNull();
    Reflect.deleteProperty(navigator, "serviceWorker");
  });

  // AFK-11246. A press's failure reads under the switch as role="alert",
  // never the browser's alert(); the first read's failure stays a status.
  it("reads an enable afk never got under the switch, as an alert (AFK-11246)", async () => {
    const alert = vi.fn();
    pushable(async (_url, init) => (init?.method === "POST" ? Promise.reject(new TypeError("Load failed")) : Response.json({ publicKey: "AAAA" })));
    vi.stubGlobal("alert", alert);
    render(<PushToggle label="Notifications on this device" caption="A push to this browser when something needs you." />);
    fireEvent.click(await pressable());
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("afk couldn't be reached.");
    expect(line.previousElementSibling?.contains(screen.getByRole("switch"))).toBe(true);
    expect(alert).not.toHaveBeenCalled();
    Reflect.deleteProperty(navigator, "serviceWorker");
  });

  it("reads a disable afk refused under the switch, as an alert, and stays on (AFK-11246)", async () => {
    const alert = vi.fn();
    pushable(async (_url, init) => (init?.method === "DELETE" ? door504() : Response.json({ publicKey: "AAAA" })));
    const subscription = { endpoint: "https://push.example/1", toJSON: () => ({}), unsubscribe: async () => true };
    const pushManager = { getSubscription: async () => subscription, subscribe: async () => subscription };
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { register: async () => ({ pushManager }), ready: Promise.resolve({ pushManager }) } });
    vi.stubGlobal("alert", alert);
    render(<PushToggle label="Notifications on this device" caption="A push to this browser when something needs you." />);
    const toggle = await screen.findByRole("switch");
    await vi.waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    fireEvent.click(toggle);
    expect((await screen.findByRole("alert")).textContent).toBe("afk answered 504: upstream request timeout. It may still go through.");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(alert).not.toHaveBeenCalled();
    Reflect.deleteProperty(navigator, "serviceWorker");
  });

  it("reads afk's key's failed first read as a status, not an alert (AFK-11246)", async () => {
    pushable(async () => door504());
    render(<PushToggle label="Notifications on this device" caption="A push to this browser when something needs you." />);
    expect((await screen.findByRole("status")).textContent).toBe("afk answered 504: upstream request timeout. It may still go through.");
    expect(screen.queryByRole("alert")).toBeNull();
    Reflect.deleteProperty(navigator, "serviceWorker");
  });

  it("reads as accessible to axe where this browser can't take a push (Q8)", async () => {
    vi.stubGlobal("isSecureContext", false);
    render(<PushToggle label="Notifications on this phone" caption="A push when something needs you." />);
    expect(await screen.findByText(/Notifications need an https origin/)).toBeTruthy();
    await expectAccessible(document.body, "SessionsList");
  });
});

// AFK-10591. While its write is out the switch locks read-only, keeping focus
// and the stored value, with Saving… beside it, outside its name, until afk answers.
describe("the notifications switch while its write is out (AFK-10591)", () => {
  // Named by its label, its caption run on after it; never by Saving….
  const NAME = /^Notifications on this device ?A push to this browser when something needs you\.$/;
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "serviceWorker");
  });
  /** A browser that takes a push, subscribed already where `on`, whose write to afk waits until answered. */
  function held(on: boolean) {
    let answer = () => {};
    const out = new Promise<void>((resolve) => (answer = resolve));
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("PushManager", function PushManager() {});
    vi.stubGlobal("Notification", { permission: "default", requestPermission: async () => "granted" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (!init?.method) return Response.json({ publicKey: "AAAA" });
        await out;
        return Response.json({});
      }),
    );
    const subscription = { endpoint: "https://push.example/1", toJSON: () => ({ endpoint: "https://push.example/1" }), unsubscribe: async () => true };
    const pushManager = { getSubscription: async () => (on ? subscription : null), subscribe: async () => subscription };
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { register: async () => ({ pushManager }), ready: Promise.resolve({ pushManager }) },
    });
    return () => answer();
  }
  async function press(on: boolean) {
    const answer = held(on);
    render(<PushToggle label="Notifications on this device" caption="A push to this browser when something needs you." />);
    const toggle = await screen.findByRole("switch", { name: NAME });
    await vi.waitFor(() => expect(toggle.getAttribute("aria-disabled")).not.toBe("true"));
    expect(toggle.getAttribute("aria-checked")).toBe(String(on));
    toggle.focus();
    await act(async () => {
      fireEvent.keyDown(toggle, { key: "Enter" });
      fireEvent.click(toggle);
      fireEvent.keyUp(toggle, { key: "Enter" });
    });
    expect((await screen.findByRole("status")).textContent).toBe("Saving…");
    expect(toggle.getAttribute("aria-readonly")).toBe("true");
    expect(toggle.getAttribute("aria-disabled")).not.toBe("true");
    expect(toggle.getAttribute("aria-checked")).toBe(String(on));
    expect(document.activeElement).toBe(toggle);
    expect(screen.getByRole("switch", { name: NAME })).toBe(toggle);
    await expectAccessible(document.body, "SessionsList Saving…");
    await act(async () => answer());
    await vi.waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(toggle.getAttribute("aria-checked")).toBe(String(!on));
  }

  it("reads Saving… beside the switch turning it on, still off until afk answers", async () => {
    await press(false);
  });

  it("reads Saving… beside the switch turning it off, still on until afk answers", async () => {
    await press(true);
  });
});
