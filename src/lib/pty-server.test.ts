import { describe, expect, it, vi } from "vitest";
import { channelAllowed, channelFromPath, spendTicket } from "./pty-server";

vi.mock("./scope-of", () => ({
  scopeOfSession: async (id: string) => ({ kind: "product", id: id === "s-globex" ? "p-globex" : "p-till" }),
}));

// A click op driver's run, its approver Jo (AFK-10221): only its approver watches its screen.
vi.mock("./click-op-screen", () => ({
  screenRefusal: async (sessionId: string, personId: string | null) => (sessionId === "s-driver" && personId !== "p-jo" ? "Only Jo Park, who approved this run, may watch its screen while it runs" : null),
}));

/**
 * The door, tested without opening it: which paths are ours, and which
 * tickets are spendable. Binding a listener is `instrumentation.ts`'s job and
 * is exercised by running the thing.
 */

function server(tickets: Record<string, { origin: string; expires: number }>) {
  return {
    http: null as never,
    port: 2352,
    tickets: new Map(Object.entries(tickets)),
  };
}

const ORIGIN = "https://mac.tailnet.ts.net";
const soon = () => Date.now() + 30_000;

describe("which upgrades are ours", () => {
  it("takes /pty/<id>, the path a browser on this Mac asks for", () => {
    expect(channelFromPath("/pty/abc-123")).toEqual({ kind: "pty", shellId: "abc-123" });
  });

  it("takes it with a query, which is where the ticket rides", () => {
    expect(channelFromPath("/pty/abc-123?t=xyz")).toEqual({ kind: "pty", shellId: "abc-123" });
  });

  it("takes /live, the nudge channel, with its ticket in the same place", () => {
    expect(channelFromPath("/live")).toEqual({ kind: "live" });
    expect(channelFromPath("/live?t=xyz")).toEqual({ kind: "live" });
  });

  it("takes a pod's simulator pipe, /runner/<session>/sim/<socket>, the door's /ws stripped (AFK-965)", () => {
    expect(channelFromPath("/runner/s1/sim/afkl-0123abcd.sock")).toEqual({ kind: "runner-sim", sessionId: "s1", socket: "afkl-0123abcd.sock" });
    expect(channelFromPath("/runner/s1/sim/afkl-0123abcd")).toBeNull();
    expect(channelFromPath("/runner/s1/sim/..%2Fpty.sock")).toBeNull();
    expect(channelFromPath("/runner/s1/pty/x")).toBeNull();
  });

  it("takes a pod's screen pipe, /runner/<session>/cdp/<stream> (AFK-963)", () => {
    expect(channelFromPath("/runner/s1/cdp/AbCd_-0123456789")).toEqual({ kind: "runner-cdp", sessionId: "s1", stream: "AbCd_-0123456789" });
    expect(channelFromPath("/runner/s1/cdp/short")).toBeNull();
    expect(channelFromPath("/runner/s1/cdp/a.b.c.d.e.f.g.h")).toBeNull();
  });

  it("takes a pod's port pipe, /runner/<session>/fwd/<stream> (AFK-1157)", () => {
    expect(channelFromPath("/runner/s1/fwd/AbCd_-0123456789")).toEqual({ kind: "runner-fwd", sessionId: "s1", stream: "AbCd_-0123456789" });
    expect(channelFromPath("/runner/s1/fwd/short")).toBeNull();
    expect(channelFromPath("/runner/s1/fwd/127.0.0.1:5432")).toBeNull();
  });

  it("takes a pod's shell pipe, /runner/<session>/pty/<stream> (AFK-964)", () => {
    expect(channelFromPath("/runner/s1/pty/AbCd_-0123456789")).toEqual({ kind: "runner-pty", sessionId: "s1", stream: "AbCd_-0123456789" });
    expect(channelFromPath("/runner/s1/pty/short")).toBeNull();
    // A person's shell by id stays a person's, never a pod's pipe.
    expect(channelFromPath("/pty/AbCd_-0123456789")).toEqual({ kind: "pty", shellId: "AbCd_-0123456789" });
  });

  it("refuses anything else", () => {
    expect(channelFromPath("/")).toBeNull();
    expect(channelFromPath("/pty")).toBeNull();
    expect(channelFromPath("/pty/a/b")).toBeNull();
    expect(channelFromPath("/live/extra")).toBeNull();
    expect(channelFromPath(undefined)).toBeNull();
  });

  it("refuses a bare id — the shape Serve would leave if it were mounted at /pty", () => {
    // It is mounted at /ws instead, precisely so this case never arises: the
    // strip leaves /pty/<id> rather than /<id>, and there is one rule.
    expect(channelFromPath("/abc-123")).toBeNull();
  });
});

describe("a ticket", () => {
  it("is spent by the origin it was minted for", () => {
    const s = server({ good: { origin: ORIGIN, expires: soon() } });
    expect(spendTicket(s, "good", ORIGIN)).toBe(true);
  });

  it("is refused for any other origin — a page on this Mac is still a page", () => {
    const s = server({ good: { origin: ORIGIN, expires: soon() } });
    expect(spendTicket(s, "good", "https://evil.example")).toBe(false);
  });

  it("is refused with no origin at all, rather than guessed at", () => {
    const s = server({ good: { origin: ORIGIN, expires: soon() } });
    expect(spendTicket(s, "good", null)).toBe(false);
  });

  it("is single use, so a second connection has to ask for a second one", () => {
    const s = server({ good: { origin: ORIGIN, expires: soon() } });
    expect(spendTicket(s, "good", ORIGIN)).toBe(true);
    expect(spendTicket(s, "good", ORIGIN)).toBe(false);
  });

  it("is spent even when the origin is wrong, so a guess cannot be retried", () => {
    const s = server({ good: { origin: ORIGIN, expires: soon() } });
    expect(spendTicket(s, "good", "https://evil.example")).toBe(false);
    expect(spendTicket(s, "good", ORIGIN)).toBe(false);
  });

  it("expires", () => {
    const s = server({ stale: { origin: ORIGIN, expires: Date.now() - 1 } });
    expect(spendTicket(s, "stale", ORIGIN)).toBe(false);
  });

  it("that was never minted is refused", () => {
    expect(spendTicket(server({}), "invented", ORIGIN)).toBe(false);
    expect(spendTicket(server({}), null, ORIGIN)).toBe(false);
  });
});

describe("a ticket's person (AFK-1039)", () => {
  const viewer = { all: null, clients: {}, products: { "p-globex": "viewer" as const } };
  const adminAll = { all: "admin" as const, clients: {}, products: {} };

  it("opens a shell only for an Admin at All clients", async () => {
    expect(await channelAllowed({ kind: "pty", shellId: "x" }, viewer)).toBe(false);
    expect(await channelAllowed({ kind: "pty", shellId: "x" }, adminAll)).toBe(true);
  });

  it("opens a session's screen only for a reader of its scope, and the live channel for anyone", async () => {
    expect(await channelAllowed({ kind: "screen", sessionId: "s-globex", targetId: "t" }, viewer)).toBe(true);
    expect(await channelAllowed({ kind: "screen", sessionId: "s-till", targetId: "t" }, viewer)).toBe(false);
    expect(await channelAllowed({ kind: "live" }, viewer)).toBe(true);
  });

  it("opens a click op driver's screen to its run's approver alone, whatever the sight (AFK-10221)", async () => {
    const driver = { kind: "screen" as const, sessionId: "s-driver", targetId: "t" };
    expect(await channelAllowed(driver, adminAll, "person:p-jo")).toBe(true);
    expect(await channelAllowed(driver, adminAll, "person:p-sam")).toBe(false);
    expect(await channelAllowed(driver, adminAll, null)).toBe(false);
    expect(await channelAllowed(driver, undefined, "person:p-sam")).toBe(false);
    expect(await channelAllowed(driver, undefined, "person:p-jo")).toBe(true);
    expect(await channelAllowed({ kind: "screen", sessionId: "s-globex", targetId: "t" }, viewer, "person:p-sam")).toBe(true);
  });

  it("leaves a ticket minted with no person's sight (a Mac's) as it was", async () => {
    expect(await channelAllowed({ kind: "pty", shellId: "x" }, undefined)).toBe(true);
  });
});
