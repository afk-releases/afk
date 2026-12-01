// @vitest-environment jsdom
//
// AFK-2289: the session Activity's region shows beside a card, and its
// picker's Verify rounds; AFK-10697: every landing of the todo among them.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LandingOnCard } from "@/lib/domain/chrome-status";
import type { HarnessSession, JourneyVerifyRound, LandingPick } from "@/lib/domain/sessions";
import { expectAccessible } from "./test-a11y";
import { stubViewport } from "./test-viewport";

let sessions: HarnessSession[] = [];
let landings: LandingPick[] = [];
let param: string | null = null;
let loaded = true;
let lastHistory: string | null = null;

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/activity",
}));
vi.mock("@/lib/session-pages-client", () => ({
  usePagedSessions: () => ({ sessions, landings, loaded, refresh: vi.fn(), more: null }),
}));
vi.mock("./SessionPane", () => ({
  SESSION_PARAM: "session",
  useSessionUrlState: () => [param, (id: string | null, history?: string) => ((param = id), (lastHistory = history ?? "replace"))],
}));
// The landing's region has tests of its own (LandingRegion.test.tsx): here, whether it shows.
vi.mock("./LandingRegion", () => ({ default: ({ landingId }: { landingId: string }) => <p>landing {landingId}</p> }));
// The transcript is the session panel's, with tests of its own: here, which one.
vi.mock("./SessionPanel", () => ({ default: ({ sessionId }: { sessionId: string }) => <p>transcript of {sessionId}</p> }));

const { default: ActivitySession } = await import("./ActivitySession");

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
  stubViewport();
  param = null;
  landings = [];
  loaded = true;
  lastHistory = null;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function session(id: string, createdAt: string, verify?: JourneyVerifyRound): HarnessSession {
  return {
    id,
    altitude: verify ? "product" : "todo",
    attachId: verify ? "p1" : "id-AFK-1",
    ref: null,
    title: verify ? "Verify AFK-1 · round 1" : "Do AFK-1",
    status: "ended",
    cliSessionId: null,
    mode: verify ? null : "do",
    job: verify ? "verify" : "do",
    createdAt,
    owner: null,
    ...(verify ? { verify } : {}),
  } as HarnessSession;
}

const round = (n: number, over: Partial<JourneyVerifyRound> = {}): JourneyVerifyRound => ({
  round: n,
  state: "sent_back",
  sessionId: `v${n}`,
  findings: 2,
  at: "2026-10-22T12:20:00Z",
  ...over,
});

describe("Activity's region beside a card", () => {
  beforeEach(() => {
    sessions = [
      session("do1", "2026-10-22T12:00:00Z"),
      session("v1", "2026-10-22T12:10:00Z", round(1)),
      session("v2", "2026-10-22T12:30:00Z", round(2, { state: "running", findings: 0 })),
    ];
  });

  it("shows a Verifying card's live Verify in place of the parked Do", () => {
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" verifySessionId="v2" />);
    expect(screen.getByText("transcript of v2")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Verify · round 2/ })).toBeTruthy();
  });

  it("shows the parked Do while the round waits for a slot, never an older round", () => {
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" verifySessionId={null} />);
    expect(screen.getByText("transcript of do1")).toBeTruthy();
  });

  it("lets a picked session win over the live Verify", () => {
    param = "do1";
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" verifySessionId="v2" />);
    expect(screen.getByText("transcript of do1")).toBeTruthy();
  });

  it("lists the Verify rounds beside the Do, newest first, each with how it ended", async () => {
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" verifySessionId="v2" />);
    fireEvent.click(screen.getByTitle("Session history"));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    const rows = screen
      .getAllByRole("button")
      .filter((b) => b.closest(".overflow-y-auto"))
      .map((b) => b.textContent);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatch(/^Verify · round 2reading/);
    expect(rows[1]).toMatch(/^Verify · round 1sent back 2 findings/);
    expect(rows[2]).toMatch(/^Do AFK-1/);
  });

  it("reads as accessible to axe with its picker open (Q8)", async () => {
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" verifySessionId="v2" />);
    fireEvent.click(screen.getByTitle("Session history"));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(screen.getAllByRole("button", { name: /Verify · round/ }).length).toBeGreaterThan(1);
    await expectAccessible(document.body, "ActivitySession picker open");
  });

  it("reads as accessible to axe where nothing has run yet (Q8)", async () => {
    sessions = [];
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" />);
    expect(screen.getByText(/Nothing has run on/)).toBeTruthy();
    await expectAccessible(document.body, "ActivitySession empty");
  });
});

// AFK-2291: a card whose Do sleeps on its landing shows the landing, first in the picker.
describe("Activity's region beside a card in Landing", () => {
  const landing: LandingOnCard = {
    id: "l1",
    repo: "afk",
    state: "queued",
    ahead: 2,
    train: null,
    startsInMs: 14 * 60_000,
    doing: null,
    doingSince: null,
    landed: null,
    restart: null,
    pull: null,
  };
  beforeEach(() => {
    sessions = [session("do1", "2026-10-22T12:00:00Z"), session("v1", "2026-10-22T12:10:00Z", round(1, { state: "passed", findings: 0 }))];
  });

  it("shows the landing in place of the parked Do", () => {
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" landing={landing} />);
    expect(screen.getByText("landing l1")).toBeTruthy();
    expect(screen.getByTitle("Session history").textContent).toMatch(/Landing on afk· queued/);
  });

  it("lists the landing first, then the sessions newest first", async () => {
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" landing={landing} />);
    fireEvent.click(screen.getByTitle("Session history"));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    const rows = screen
      .getAllByRole("button")
      .filter((b) => b.closest(".overflow-y-auto"))
      .map((b) => b.textContent);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toBe("Landing on afk2 ahead");
    expect(rows[1]).toMatch(/^Verify · round 1passed/);
    expect(rows[2]).toMatch(/^Do AFK-1/);
  });

  it("reads as accessible to axe with the landing shown and its picker open (Q8)", async () => {
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" landing={landing} />);
    fireEvent.click(screen.getByTitle("Session history"));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(screen.getAllByRole("button", { name: /Landing on afk/ }).length).toBeGreaterThan(1);
    await expectAccessible(document.body, "ActivitySession landing");
  });

  it("shows a session picked from the picker, and the landing again once it is picked", () => {
    param = "do1";
    const { rerender } = render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" landing={landing} />);
    expect(screen.getByText("transcript of do1")).toBeTruthy();
    param = "landing";
    rerender(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" landing={{ ...landing }} />);
    expect(screen.getByText("landing l1")).toBeTruthy();
    // Opened by the phone's journey row, its back names the card's ref.
    expect(screen.getByText("AFK-1")).toBeTruthy();
  });

  it("goes back to the Do once it wakes and its landing goes", () => {
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" landing={null} />);
    expect(screen.getByText("transcript of do1")).toBeTruthy();
  });
});

/** The picker's rows, newest first, as their text reads. */
async function pickerRows(): Promise<HTMLButtonElement[]> {
  fireEvent.click(screen.getByTitle("Session history"));
  await act(() => new Promise((r) => setTimeout(r, 0)));
  return screen.getAllByRole("button").filter((b) => b.closest(".overflow-y-auto")) as HTMLButtonElement[];
}

const pick = (id: string, state: LandingPick["state"], createdAt: string, over: Partial<LandingPick> = {}): LandingPick => ({
  id,
  repoName: "afk",
  state,
  landedSha: null,
  createdAt,
  endedAt: state === "queued" || state === "running" ? null : createdAt.replace(/:\d\dZ$/, ":30Z"),
  ...over,
});

// AFK-10697: a todo that landed after a conflict and a failed check, its Do long woken.
describe("Activity's region beside a todo's landings", () => {
  beforeEach(() => {
    sessions = [
      session("do1", "2026-10-22T12:00:00Z"),
      session("v1", "2026-10-22T12:10:00Z", round(1)),
      session("v2", "2026-10-22T12:30:00Z", round(2, { state: "passed", findings: 0 })),
    ];
    landings = [
      pick("lok", "landed", "2026-10-22T12:40:00Z", { landedSha: "c87fb2d0".padEnd(40, "0") }),
      pick("lfail", "failed", "2026-10-22T12:20:00Z"),
      pick("lclash", "conflict", "2026-10-22T12:05:00Z"),
    ];
  });

  it("lists every landing among the Do and Verify rounds, newest first by when each began, under Work", async () => {
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" />);
    const rows = (await pickerRows()).map((b) => b.textContent);
    expect(rows).toHaveLength(6);
    expect(rows[0]).toMatch(/^Landing on afk as c87fb2dlanded \S/);
    expect(rows[1]).toMatch(/^Verify · round 2passed/);
    expect(rows[2]).toMatch(/^Landing on afkfailed \S/);
    expect(rows[3]).toMatch(/^Verify · round 1sent back 2 findings/);
    expect(rows[4]).toMatch(/^Landing on afkconflict \S/);
    expect(rows[5]).toMatch(/^Do AFK-1/);
    expect(screen.getByText("Work")).toBeTruthy();
    // The pane still opens on the Do.
    expect(screen.getByText("transcript of do1")).toBeTruthy();
  });

  it("keeps landings begun in one moment newest first, as the read sends them", async () => {
    landings = [pick("lsecond", "failed", "2026-10-22T12:40:00Z"), pick("lfirst", "conflict", "2026-10-22T12:40:00Z"), ...landings.slice(1)];
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" />);
    const rows = (await pickerRows()).map((b) => b.textContent);
    expect(rows[0]).toMatch(/^Landing on afkfailed /);
    expect(rows[1]).toMatch(/^Landing on afkconflict /);
  });

  it("words a landing that main already had, and dots each by how it ended", async () => {
    landings = [...landings, pick("lnone", "nothing", "2026-10-22T11:59:00Z")];
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" />);
    const rows = await pickerRows();
    expect(rows[6].textContent).toMatch(/^Main on afk already contained itlanded /);
    const dot = (b: HTMLButtonElement) => b.querySelector("span[aria-hidden]")!.className;
    expect(dot(rows[0])).toContain("bg-success");
    expect(dot(rows[2])).toContain("bg-destructive");
    expect(dot(rows[4])).toContain("bg-destructive");
    expect(dot(rows[6])).toContain("bg-success");
  });

  it("shows a picked landing in the pane at ?session=landing:<id>, and names it in the trigger with its state word", async () => {
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" />);
    fireEvent.click((await pickerRows())[4]);
    expect(param).toBe("landing:lclash");
    cleanup();
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" />);
    expect(screen.getByText("landing lclash")).toBeTruthy();
    expect(screen.getByTitle("Session history").textContent).toMatch(/^Landing on afk· conflict/);
  });

  it("falls back to the default, adding no history step, where the address names a landing the todo doesn't have", () => {
    param = "landing:elsewhere";
    loaded = false;
    const { rerender } = render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" />);
    // Until the list loads it can't say, so the address stands.
    expect(param).toBe("landing:elsewhere");
    loaded = true;
    rerender(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" />);
    expect(param).toBeNull();
    expect(lastHistory).toBe("replace");
    expect(screen.getByText("transcript of do1")).toBeTruthy();
  });

  it("lists the card's landing once, in flight, with its live words", async () => {
    landings = [pick("l1", "queued", "2026-10-22T12:50:00Z"), ...landings];
    const card: LandingOnCard = { id: "l1", repo: "afk", state: "queued", ahead: 2, train: null, startsInMs: null, doing: null, doingSince: null, landed: null, restart: null, pull: null };
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" landing={card} />);
    expect(screen.getByText("landing l1")).toBeTruthy();
    const rows = (await pickerRows()).map((b) => b.textContent);
    expect(rows).toHaveLength(7);
    expect(rows.filter((r) => r?.includes("2 ahead"))).toHaveLength(1);
    expect(rows[0]).toMatch(/^Landing on afk2 ahead/);
  });

  it("still shows the card's landing at ?session=landing", () => {
    param = "landing";
    const card: LandingOnCard = { id: "lfail", repo: "afk", state: "failed", ahead: 0, train: null, startsInMs: null, doing: null, doingSince: null, landed: null, restart: null, pull: null };
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" landing={card} />);
    expect(screen.getByText("landing lfail")).toBeTruthy();
  });

  it("reads as accessible to axe with a landing shown and its picker open (Q8)", async () => {
    param = "landing:lok";
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" />);
    await pickerRows();
    await expectAccessible(document.body, "ActivitySession landings");
  });
});

// AFK-11246: an End that never reached afk reads under the header, with no browser dialog.
describe("Activity's End that fails", () => {
  it("reads its failure under the header as an alert, never in the browser's alert()", async () => {
    sessions = [{ ...session("do1", "2026-10-22T12:00:00Z"), status: "idle" } as HarnessSession];
    const alerted = vi.spyOn(window, "alert").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "POST" ? Promise.reject(new TypeError("Load failed")) : new Response("{}", { status: 404 }))));
    render(<ActivitySession todoId="id-AFK-1" productId="p1" todoRef="AFK-1" verifySessionId={null} />);
    fireEvent.click(screen.getByRole("button", { name: "End" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not end session: afk couldn't be reached.");
    expect(alerted).not.toHaveBeenCalled();
  });
});
