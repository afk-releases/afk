// @vitest-environment jsdom
//
// AFK-638. On a hub, the release panel is the release train's: the ops
// manager prepares a release built in the cell, and Install now confirms
// exactly the change set that showed. No person prepares (AFK-5520).

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StatusFailureContext } from "./useStatusFailure";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ReactNode } from "react";
import type { HubReleaseView, ReleaseSummary } from "@/lib/domain/chrome-status";
import type { GateState } from "@/lib/domain/delivery-chains";
import type { InstallWaits, ReleaseEvidence } from "@/lib/domain/releases";
import { aheadWords, sinceWords } from "@/lib/moment-words";
import { gateMoments, inReaderZone } from "./test-zone";

type Detail = { release?: ReleaseSummary | null; evidence: ReleaseEvidence | null; gate: GateState | null; waits: string[] | null } & Partial<InstallWaits>;
// One object per look, as useDetail keeps its snapshot: a new look is a new object.
let detail: Detail = { evidence: null, gate: null, waits: null };
// `/api/release` held unanswered (AFK-4708).
let unanswered = false;
// The chrome's status: none unless a test gives one (AFK-4708).
let status: unknown = null;
// Why the held /api/release read failed, where a test says it did.
let failed: string | null = null;
// `/api/release` read again after a press, held where a test holds it (AFK-11246).
let reread: () => Promise<void> = () => Promise.resolve();
const mutate = vi.fn(async (..._a: unknown[]): Promise<{ ok: boolean; status: number; data: Record<string, unknown>; line?: string }> => ({ ok: true, status: 202, data: {} }));
// The real sender stays reachable, for a press whose `fetch` is stubbed rather than its answer (AFK-4706).
vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  mutate: (...args: unknown[]) => mutate(...args),
  useDelayed: () => true,
  useDetail: () => ({ data: unanswered ? null : detail, failure: unanswered ? failed : null, refresh: () => reread() }),
}));
vi.mock("./StatusProvider", () => ({ useAppStatus: () => status, useStatusRefresh: () => () => {} }));
// A page's path, which a version popup is opened on.
vi.mock("next/navigation", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/navigation")>()), usePathname: () => "/releases" }));
vi.mock("./you-context", () => ({ useYou: () => ({ id: "p1", name: "Laurence" }) }));
// Override is shown to whoever steers the product; the route records only a Production approver's.
vi.mock("./SightProvider", async (importOriginal) => ({ ...(await importOriginal<typeof import("./SightProvider")>()), useSteers: () => true }));

const { ReleaseInstallButton, ReleasePanel, SidebarVersion, StatusBarVersion, Subject, releaseDotName } = await import("./ReleaseControl");
const { SidebarProvider } = await import("@/components/ui/sidebar");
const real = await vi.importActual<typeof import("@/lib/client-data")>("@/lib/client-data");
const { RefPrefixProvider } = await import("./RefPrefixProvider");
const { SightProvider } = await import("./SightProvider");
const { expectAccessible } = await import("./test-a11y");

/** The panel, with `/api/release` answering `release` (AFK-3924). */
function panel(release: ReleaseSummary) {
  detail = { ...detail, release };
  return <ReleasePanel framing="card" />;
}

afterEach(() => {
  cleanup();
  mutate.mockClear();
  detail = { evidence: null, gate: null, waits: null };
  unanswered = false;
  status = null;
  reread = () => Promise.resolve();
});

// AFK-4708: Install now's place reads Loading… until the status, and then /api/release, answer: never as nothing to install.
describe("Install now before its reads answer", () => {
  it("reads Loading… until the status answers, then until /api/release does", () => {
    unanswered = true;
    const before = render(<ReleaseInstallButton />);
    expect(before.container.textContent).toBe("Loading…");
    before.unmount();
    status = { release: { phase: "available" } };
    const between = render(<ReleaseInstallButton />);
    expect(between.container.textContent).toBe("Loading…");
    expect(screen.queryByRole("button", { name: /Install now|Prepare/ })).toBeNull();
    between.unmount();
    status = { release: { phase: "current" } };
    expect(render(<ReleaseInstallButton />).container.textContent).toBe("");
  });

  it("says the status couldn't be read in Install now's place where its first read failed (AFK-8508)", () => {
    const r = render(
      <StatusFailureContext.Provider value="afk answered 504: upstream request timeout. It may still go through.">
        <ReleaseInstallButton />
      </StatusFailureContext.Provider>,
    );
    expect(r.container.textContent).toBe("afk's status couldn't be read. afk answered 504: upstream request timeout. It may still go through.");
    expect(screen.getByRole("status").className).toContain("text-muted-foreground");
  });

  it("says Install now's gate couldn't be read where /api/release failed", () => {
    unanswered = true;
    failed = "afk answered 504: upstream request timeout. It may still go through.";
    status = { release: { phase: "available" } };
    expect(render(<ReleaseInstallButton />).container.textContent).toBe("Install now's gate couldn't be read. afk answered 504: upstream request timeout. It may still go through.");
    expect(screen.queryByRole("button", { name: /Install now|Prepare/ })).toBeNull();
    failed = null;
  });
});

const SHA = "0123456789abcdef0123456789abcdef01234567";
const hub = (over: Partial<HubReleaseView> = {}): HubReleaseView => ({
  target: "afk/hub",
  latest: { id: "b1", sha: SHA, state: "built", createdAt: "2026-10-17T18:00:00.000Z", endedAt: "2026-10-17T18:40:00.000Z", output: null },
  built: { id: "b1", sha: SHA, createdAt: "2026-10-17T18:00:00.000Z", chart: "0.1.26" },
  building: null,
  prepared: null,
  step: null,
  error: null,
  ...over,
});
const summary = (h: HubReleaseView, over: Partial<ReleaseSummary> = {}): ReleaseSummary => ({
  running: "7a1c367b5a1f",
  main: SHA.slice(0, 12),
  checkedAt: null,
  checkError: null,
  phase: "available",
  commits: [{ sha: "0123456", subject: "AFK-638 a release train" }],
  install: null,
  failure: null,
  backOff: null,
  hub: h,
  ...over,
});

// AFK-9905: the sidebar shuts inert, so the version popup it opened shuts
// with it; the status bar's, outside the sidebar, stays open.
describe("the version as the sidebar shuts", () => {
  const draw = () => {
      vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });
    detail = { ...detail, release: summary(hub()) };
    status = { release: summary(hub()) };
    render(
      <SidebarProvider>
        <div data-testid="sidebar"><SidebarVersion /></div>
        <div data-testid="bar"><StatusBarVersion /></div>
      </SidebarProvider>,
    );
  };
  const shut = () => fireEvent.keyDown(window, { key: "b", ctrlKey: true });

  it("closes the sidebar's version popup", async () => {
    draw();
    fireEvent.click(within(screen.getByTestId("sidebar")).getByRole("button"));
    expect((await screen.findAllByRole("dialog")).length).toBeGreaterThan(0);
    shut();
    await waitFor(() => expect(screen.queryAllByRole("dialog")).toEqual([]));
  });

  it("leaves the status bar's version popup open", async () => {
    draw();
    fireEvent.click(within(screen.getByTestId("bar")).getByRole("button"));
    const open = (await screen.findAllByRole("dialog")).length;
    expect(open).toBeGreaterThan(0);
    shut();
    await act(async () => {});
    expect(screen.queryAllByRole("dialog")).toHaveLength(open);
  });
});

describe("the release panel on a hub", () => {
  // AFK-5520: preparing is the ops manager's alone, so a built release nothing has prepared offers no press.
  it("offers no Prepare for the newest release built in the cell, and says the ops manager prepares it", () => {
    render(panel(summary(hub())));
    expect(screen.getByText("The ops manager prepares this release and puts it on staging; Install now appears once it is prepared.")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says afk delivers the release once the gates are met where the hub's line names afk, and Install now only goes sooner (AFK-9440, W4)", () => {
    const W4 = "afk delivers it to the hub once the gates are met; Install now delivers it sooner, once stg-hub has run it.";
    // Nothing prepared, the ops manager prepares it, whoever delivers it (AFK-5520).
    const before = render(panel(summary(hub({ byAfk: true }))));
    expect(screen.getByText(/The ops manager prepares this release and puts it on staging/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    before.unmount();
    const prepared = { buildId: "b1", sha: SHA, deployCommit: "d".repeat(40), deliveryId: "dl1", state: "evaluated" as const, changeText: "~ hub", judgement: null, output: null, stale: false };
    render(panel(summary(hub({ byAfk: true, prepared }))));
    expect(screen.getByText(new RegExp(W4.replace(/[.;]/g, "\\$&")))).toBeTruthy();
    expect(screen.getByRole("button", { name: "Install now" })).toBeTruthy();
  });

  it("unlocks Install now and says so in afk's words when its press never reaches afk (AFK-4706)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Load failed"))));
    onTestFinished(() => void vi.unstubAllGlobals());
    mutate.mockImplementationOnce((url, opts) => real.mutate(url as string, opts as never));
    const prepared = { buildId: "b1", sha: SHA, deployCommit: "d".repeat(40), deliveryId: "dl1", state: "evaluated" as const, changeText: "~ hub", judgement: null, output: null, stale: false };
    render(panel(summary(hub({ prepared }))));
    fireEvent.click(screen.getByRole("button", { name: "Install now" }));
    expect(await screen.findByText(/^afk couldn't be reached\./)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Install now" }).hasAttribute("disabled")).toBe(false);
  });

  it("shows the prepared change set and confirms exactly that delivery with Install now", () => {
    const prepared = { buildId: "b1", sha: SHA, deployCommit: "d".repeat(40), deliveryId: "dl1", state: "evaluated" as const, changeText: "[image] afk/hub:0123456789ab in the hub's Zot: (none) → sha256:aa", judgement: null, output: null, stale: false };
    render(panel(summary(hub({ prepared }))));
    expect(screen.getByText(/afk\/hub:0123456789ab in the hub's Zot/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Install now" }));
    expect(mutate).toHaveBeenCalledWith("/api/release", expect.objectContaining({ body: { install: "dl1" } }));
  });

  it("lists who waits on the release, and says the ops manager prepared it where it did (AFK-1925, AFK-7378)", () => {
    const prepared = { buildId: "b1", sha: SHA, deployCommit: "d".repeat(40), deliveryId: "dl1", state: "evaluated" as const, changeText: "~ hub", judgement: null, output: null, stale: false, by: "ops_manager" as const };
    render(panel(summary(hub({ prepared, waiting: [{ todoId: "t1", ref: "AFK-7", title: "Check the fix on the hub" }] }))));
    expect(screen.getByText(/Unblocks · 1/)).toBeTruthy();
    expect(screen.getByText("Check the fix on the hub")).toBeTruthy();
    expect(screen.getByText(/The ops manager prepared this release\./)).toBeTruthy();
  });

  it("says afk prepared the release where afk did (AFK-9441, row W4)", () => {
    const prepared = { buildId: "b1", sha: SHA, deployCommit: "d".repeat(40), deliveryId: "dl1", state: "evaluated" as const, changeText: "~ hub", judgement: null, output: null, stale: false, by: "afk" as const };
    render(panel(summary(hub({ prepared }))));
    expect(screen.getByText(/^afk prepared this release\./)).toBeTruthy();
    expect(screen.queryByText(/The ops manager prepared this release/)).toBeNull();
  });

  // AFK-5884: the ops manager's hold is said under a built release nothing has prepared, and never under Install now (AFK-5520).
  it("says the ops manager's hold under a release nothing has prepared, whole with its ref, and nowhere once none stands", () => {
    // The line says its day in the reader's zone: London's, so the 7-day bound reads one day wherever the suite runs.
    const zone = process.env.TZ;
    process.env.TZ = "Europe/London";
    onTestFinished(() => {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    });
    const hold = { until: { kind: "lands" as const, ref: "AFK-1234" }, why: "Every recording fails in its cell until AFK-1234 lands.", setAt: "2026-11-15T18:00:00.000Z", setBy: "s-ops" };
    const prepared = { buildId: "b0", sha: "f".repeat(40), deployCommit: null, deliveryId: "dl0", state: "failed" as const, changeText: "~ hub", judgement: null, output: null, stale: true };
    const { container } = render(<RefPrefixProvider seed={["AFK"]}>{panel(summary(hub({ prepared, hold })))}</RefPrefixProvider>);
    const lines = screen.getAllByText((_, el) => el?.tagName === "P" && /^The ops manager is holding new releases back until AFK-1234 lands, Sun 22 Nov at the latest\. Every recording fails in its cell until AFK-1234 lands\.$/.test(el.textContent ?? ""));
    expect(lines).toHaveLength(1);
    const why = screen.getByText(/The ops manager prepares this release/);
    expect(why.compareDocumentPosition(lines[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.querySelectorAll("a[href*='AFK-1234']").length).toBeGreaterThan(0);
    cleanup();
    // Beside a prepared release, under the newer build the ops manager hasn't prepared, after Install now and never in its foot.
    const ready = { ...prepared, deployCommit: "d".repeat(40), state: "evaluated" as const };
    render(panel(summary(hub({ prepared: ready, hold }))));
    const install = screen.getByRole("button", { name: "Install now" });
    const under = screen.getAllByText(/holding new releases back/);
    expect(under).toHaveLength(1);
    expect(install.compareDocumentPosition(screen.getByText(/has built since/)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText(/has built since/).compareDocumentPosition(under[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    cleanup();
    render(panel(summary(hub({ hold: null }))));
    expect(screen.queryByText(/holding new releases back/)).toBeNull();
  });

  // AFK-4278: a release prepared while afk lands stays installable; the newest build is the ops manager's to prepare (AFK-5520).
  it("offers Install now for a prepared release after two newer builds, and no Prepare for the newest", () => {
    const OLD = "f".repeat(40);
    const prepared = { buildId: "b0", sha: OLD, deployCommit: "d".repeat(40), deliveryId: "dl0", state: "evaluated" as const, changeText: "~ hub", judgement: null, output: null, stale: true };
    const h = hub({
      prepared,
      latest: { id: "b2", sha: SHA, state: "built", createdAt: "2026-10-17T19:00:00.000Z", endedAt: "2026-10-17T19:40:00.000Z", output: null },
      built: { id: "b2", sha: SHA, createdAt: "2026-10-17T19:00:00.000Z", chart: "0.1.26" },
    });
    render(panel(summary(h)));
    expect(screen.getByText(/has built since/).textContent).toBe(`Install now installs ${OLD.slice(0, 7)}, as prepared. ${SHA.slice(0, 7)} has built since: the ops manager prepares it and puts it on staging.`);
    fireEvent.click(screen.getByRole("button", { name: "Install now" }));
    expect(mutate).toHaveBeenLastCalledWith("/api/release", expect.objectContaining({ body: { install: "dl0" } }));
    expect(screen.queryByRole("button", { name: /Prepare/ })).toBeNull();
  });

  it("reads Installing… while Install now is out, and unlocks once afk answers (AFK-4707)", async () => {
    const prepared = { buildId: "b1", sha: SHA, deployCommit: "d".repeat(40), deliveryId: "dl1", state: "evaluated" as const, changeText: "the change", judgement: null, output: null, stale: false };
    let answer: () => void = () => {};
    mutate.mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve({ ok: true, status: 202, data: {} }))));
    render(panel(summary(hub({ prepared }))));
    fireEvent.click(screen.getByRole("button", { name: "Install now" }));
    const working = screen.getByRole("button", { name: "Installing…" }) as HTMLButtonElement;
    expect(working.disabled).toBe(true);
    await act(async () => answer());
    expect(screen.getByRole("button", { name: "Install now" })).toBeTruthy();
  });

  it("keeps Installing… until the gate's read after the press lands (AFK-11246)", async () => {
    const prepared = { buildId: "b1", sha: SHA, deployCommit: "d".repeat(40), deliveryId: "dl1", state: "evaluated" as const, changeText: "the change", judgement: null, output: null, stale: false };
    let land: () => void = () => {};
    const read = vi.fn(() => new Promise<void>((r) => (land = r)));
    reread = read;
    render(panel(summary(hub({ prepared }))));
    fireEvent.click(screen.getByRole("button", { name: "Install now" }));
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Installing…" })).toHaveProperty("disabled", true);
    await act(async () => land());
    expect(screen.getByRole("button", { name: "Install now" })).toHaveProperty("disabled", false);
  });

  it("offers no Prepare where a release prepared before newer builds can't be installed (AFK-5520)", () => {
    const prepared = { buildId: "b0", sha: "f".repeat(40), deployCommit: null, deliveryId: "dl0", state: "failed" as const, changeText: "old", judgement: null, output: null, stale: true };
    render(panel(summary(hub({ prepared }))));
    expect(screen.getByText(/A newer release has built since the last was prepared/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Install now" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Prepare/ })).toBeNull();
    expect(screen.getByText(/The ops manager prepares this release and puts it on staging/)).toBeTruthy();
  });

  // AFK-5520 on AFK-9441: where the hub's and staging's lines name afk, afk prepares, and the panel says afk wherever it would say the ops manager.
  it("says afk prepares where afk does: the newer build and a release nothing has prepared", () => {
    const OLD = "f".repeat(40);
    const prepared = { buildId: "b0", sha: OLD, deployCommit: "d".repeat(40), deliveryId: "dl0", state: "evaluated" as const, changeText: "~ hub", judgement: null, output: null, stale: true, by: "afk" as const };
    const built = { id: "b2", sha: SHA, createdAt: "2026-10-17T19:00:00.000Z", chart: "0.1.26" };
    const { unmount } = render(panel(summary(hub({ prepared, built, byAfk: true, afkPrepares: true }))));
    expect(screen.getByText(/has built since/).textContent).toBe(`Install now installs ${OLD.slice(0, 7)}, as prepared. ${SHA.slice(0, 7)} has built since: afk prepares it and puts it on staging.`);
    unmount();
    render(panel(summary(hub({ prepared: null, built, byAfk: true, afkPrepares: true }))));
    expect(screen.getByText(/^afk prepares this release and puts it on staging; Install now appears once it is prepared\./)).toBeTruthy();
    expect(screen.queryByText(/The ops manager prepares/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Prepare|Install now/ })).toBeNull();
  });

  it("says a build under way, and a build that failed in the cell", () => {
    render(
      panel(
        summary(hub({ building: { sha: "c".repeat(40), createdAt: "2026-10-17T19:00:00.000Z" }, latest: { id: "b2", sha: "e".repeat(40), state: "failed", createdAt: "2026-10-17T18:50:00.000Z", endedAt: null, output: "step 3\nbuildctl: exit 1" } }), { phase: "current", main: "7a1c367b5a1f" }),
      ),
    );
    expect(screen.getByText(/^Building/).textContent).toMatch(/Building ccccccc in the cell/);
    expect(screen.getByText(/didn.t build in the cell/).textContent).toMatch(/buildctl: exit 1/);
  });

  // AFK-4353: an approval whose install never ran doesn't strand the release, and what Install now waits on shows under it.
  describe("Install now's approval and gates (AFK-4353)", () => {
    const prepared = { buildId: "b1", sha: SHA, deployCommit: "d".repeat(40), deliveryId: "dl1", state: "evaluated" as const, changeText: "~ hub", judgement: null, output: null, stale: false };
    const approval = { person: { id: "p1", name: "Laurence" }, name: "Laurence", at: "2026-11-02T07:19:45.000Z", asRole: "production", asSource: "group" };

    it("stays pressable where your approval is on and the gate needs no other, and confirms the delivery", () => {
      detail.gate = { group: "production", needed: 1, approvals: [approval], approvers: [{ id: "p1", name: "Laurence" }] };
      render(panel(summary(hub({ prepared }))));
      const button = screen.getByRole("button", { name: "Install now" }) as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      fireEvent.click(button);
      expect(mutate).toHaveBeenCalledWith("/api/release", expect.objectContaining({ body: { install: "dl1" } }));
    });

    it("holds the button on your approval while another approver is still owed", () => {
      detail.gate = { group: "production", needed: 2, approvals: [approval], approvers: [{ id: "p1", name: "Laurence" }, { id: "p2", name: "Sam" }] };
      render(panel(summary(hub({ prepared }))));
      expect((screen.getByRole("button", { name: "You approved it" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("lists the gates it waits on under the button", () => {
      detail.waits = ["range review: a release Verify is reading 6 commits since 531569f, since 07:16 UTC"];
      render(panel(summary(hub({ prepared }))));
      expect(screen.getByText(/Install now waits on these gates/)).toBeTruthy();
      expect(screen.getByText(/a release Verify is reading 6 commits/)).toBeTruthy();
    });

    it("says the hub's gates couldn't be read and when afk reads them again, where its gates' list goes (AFK-9207)", () => {
      const retryAt = new Date(Date.now() + 60_000).toISOString();
      detail.gatesUnread = { retryAt };
      render(panel(summary(hub({ prepared }))));
      expect(screen.getByRole("status").textContent).toBe(`The hub's gates couldn't be read. afk reads them again at ${aheadWords(retryAt)}, and judges them afresh if you press Install now.`);
      expect(screen.queryByText(/Install now waits on these gates/)).toBeNull();
      expect(screen.getByRole("button", { name: "Install now" })).toBeTruthy();
    });

    // AFK-6183: each line carries Override on the prepared delivery, so Settings › All installs with no visit to Releases.
    it("puts Override on each overridable line, on the prepared delivery", async () => {
      detail.waits = ["journeys replayed: 1 of 1 failed", "range review: a release Verify is reading 6 commits since 531569f, since 07:16 UTC"];
      detail.waitGates = [
        { key: "journeys-replayed", label: "journeys replayed: 1 of 1 failed", mark: "not-yet", overridable: true },
        { key: "range", label: "range review: reading", detail: "range review: a release Verify is reading 6 commits since 531569f, since 07:16 UTC", mark: "under-way" },
      ];
      detail.overrideOn = { productId: "afk-id", deliveryId: "dl1" };
      render(panel(summary(hub({ prepared }))));
      expect(screen.getByText(/a release Verify is reading 6 commits/)).toBeTruthy();
      expect(screen.getAllByRole("button", { name: "Override" })).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "Override" }));
      fireEvent.change(screen.getByPlaceholderText("Why this version may go past it"), { target: { value: "the slow first step" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Override" }));
      });
      expect(mutate).toHaveBeenCalledWith("/api/products/afk-id/deliveries/dl1/override", expect.objectContaining({ body: { gate: "journeys-replayed", reason: "the slow first step" } }));
    });

    it("puts Override on the lines a press was refused on", async () => {
      mutate.mockResolvedValueOnce({
        ok: false,
        status: 409,
        data: {
          error: "Install now waits on the hub's gates",
          unmet: ["journeys replayed: 1 of 1 failed"],
          waitGates: [{ key: "journeys-replayed", label: "journeys replayed: 1 of 1 failed", mark: "not-yet", overridable: true }],
          overrideOn: { productId: "afk-id", deliveryId: "dl1" },
        },
      });
      render(panel(summary(hub({ prepared }))));
      fireEvent.click(screen.getByRole("button", { name: "Install now" }));
      expect(await screen.findByText("journeys replayed: 1 of 1 failed")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Override" })).toBeTruthy();
    });

    it("shows the gates a press was refused on, and no error beside them", async () => {
      mutate.mockResolvedValueOnce({ ok: false, status: 409, data: { error: "Install now waits on the hub's gates", unmet: ["journeys replayed: 1 journey replaying against 0123456"] } });
      render(panel(summary(hub({ prepared }))));
      fireEvent.click(screen.getByRole("button", { name: "Install now" }));
      expect(await screen.findByText("journeys replayed: 1 journey replaying against 0123456")).toBeTruthy();
      expect(screen.queryByText("Install now waits on the hub's gates")).toBeNull();
    });

    it("draws the moments its waits, their gates and a refused press name in afk's forms in the reader's zone, never as UTC (AFK-12231)", async () => {
      inReaderZone();
      const { past, ahead, pastUtc, aheadUtc } = gateMoments();
      const reading = `range review: a release Verify is reading 6 commits since 531569f, since ${pastUtc}`;
      detail.waits = [reading];
      const { container, rerender } = render(panel(summary(hub({ prepared }))));
      expect(screen.getByText(`range review: a release Verify is reading 6 commits since 531569f, since ${sinceWords(past)}`)).toBeTruthy();
      detail.waitGates = [{ key: "range", label: "range review: reading", detail: reading, mark: "under-way" }];
      detail.overrideOn = { productId: "afk-id", deliveryId: "dl1" };
      rerender(panel(summary(hub({ prepared }))));
      expect(screen.getByText(`range review: a release Verify is reading 6 commits since 531569f, since ${sinceWords(past)}`)).toBeTruthy();
      const lost = `journeys replayed: AFK-1's replay on stg-hub was lost, and runs again at ${aheadUtc}: it couldn't reach stg`;
      mutate.mockResolvedValueOnce({ ok: false, status: 409, data: { error: "Install now waits on the hub's gates", unmet: [lost] } });
      fireEvent.click(screen.getByRole("button", { name: "Install now" }));
      expect(await screen.findByText(`journeys replayed: AFK-1's replay on stg-hub was lost, and runs again at ${aheadWords(ahead)}: it couldn't reach stg`)).toBeTruthy();
      expect(container.textContent).not.toMatch(/UTC/);
    });

    it("draws the moment a refusal's own line names in the reader's zone (AFK-12231)", async () => {
      inReaderZone();
      const { past, pastUtc } = gateMoments();
      const line = `hub is destructive, and no backup has passed since ${pastUtc}: call the backup tool first, then deliver again`;
      mutate.mockResolvedValueOnce({ ok: false, status: 409, data: { error: line }, line });
      const { container } = render(panel(summary(hub({ prepared }))));
      fireEvent.click(screen.getByRole("button", { name: "Install now" }));
      await waitFor(() => expect(container.textContent).toContain(`no backup has passed since ${sinceWords(past)}`));
      expect(container.textContent).not.toMatch(/UTC/);
    });

    it("drops a refused press's gates once a later look reads them passed", async () => {
      mutate.mockResolvedValueOnce({ ok: false, status: 409, data: { error: "Install now waits on the hub's gates", unmet: ["journeys replayed: 1 journey replaying against 0123456"] } });
      const { rerender } = render(panel(summary(hub({ prepared }))));
      fireEvent.click(screen.getByRole("button", { name: "Install now" }));
      expect(await screen.findByText("journeys replayed: 1 journey replaying against 0123456")).toBeTruthy();
      detail = { ...detail, waits: [] };
      rerender(panel(summary(hub({ prepared }))));
      expect(screen.queryByText(/Install now waits on these gates/)).toBeNull();
    });

    // AFK-6850: the chain step's line, which no Override lifts, takes Install now's place and says where staging has got to.
    const step = { key: "step", label: "hasn't passed stg-hub", detail: "hasn't passed stg-hub: hub delivers hub only what reached stg-hub first", mark: "not-yet" as const };
    const stepWords = "Staging takes this release first: the ops manager delivers stg-hub at d24c01f, and Install now comes back once stg-hub has it. The ops manager has been woken to deliver it.";

    it("draws no Install now while only the step is unmet, and says what moves it, with no override sentence", () => {
      detail.waits = [step.detail];
      detail.waitGates = [step];
      detail.overrideOn = { productId: "afk-id", deliveryId: "dl1" };
      detail.staging = { target: "stg-hub", commit: "d24c01f".padEnd(40, "0"), at: "woken" };
      render(panel(summary(hub({ prepared }))));
      expect(screen.queryByRole("button", { name: "Install now" })).toBeNull();
      expect(screen.getByText(stepWords)).toBeTruthy();
      expect(screen.queryByText(/may override/)).toBeNull();
      expect(screen.queryByRole("button", { name: "Override" })).toBeNull();
    });

    it("keeps the override sentence and Override on an overridable line beside the step, and still draws no Install now", () => {
      const replay = { key: "journeys-replayed", label: "journeys replayed: 1 of 1 failed", mark: "not-yet" as const, overridable: true };
      detail.waits = [step.detail, replay.label];
      detail.waitGates = [step, replay];
      detail.overrideOn = { productId: "afk-id", deliveryId: "dl1" };
      detail.staging = { target: "stg-hub", commit: "d24c01f".padEnd(40, "0"), at: "evaluating" };
      render(panel(summary(hub({ prepared }))));
      expect(screen.queryByRole("button", { name: "Install now" })).toBeNull();
      expect(screen.getByText(/The ops manager is evaluating that delivery\./)).toBeTruthy();
      expect(screen.getByText("Install now waits on these gates. A Production approver may override one on its line.")).toBeTruthy();
      expect(screen.getByText("journeys replayed: 1 of 1 failed")).toBeTruthy();
      expect(screen.queryByText(step.detail)).toBeNull();
      expect(screen.getAllByRole("button", { name: "Override" })).toHaveLength(1);
    });

    it.each([
      ["waiting", "afk wakes the ops manager for it once nothing else holds stg-hub."],
      ["woken", "The ops manager has been woken to deliver it."],
      ["evaluating", "The ops manager is evaluating that delivery."],
      ["delivering", "stg-hub is installing it now."],
      ["delivered", "stg-hub has it, so this line clears once the hub's gates are read again."],
      ["failed", "That delivery to stg-hub failed: Deployments shows why, and the ops manager's next prepare wakes it again."],
      ["refused", "The gate refused that delivery to stg-hub: Deployments shows why, and the ops manager's next prepare wakes it again."],
      ["declined", "A person declined that delivery to stg-hub in the Inbox: the ops manager's next prepare wakes it again."],
      ["interrupted", "afk restarted while stg-hub was installing it: the ops manager's next prepare wakes it again."],
    ] as const)("says where staging has got to when its delivery is %s", (at, words) => {
      detail.waits = [step.detail];
      detail.waitGates = [step];
      detail.staging = { target: "stg-hub", commit: "d24c01f".padEnd(40, "0"), at };
      render(panel(summary(hub({ prepared }))));
      expect(screen.getByText(new RegExp(`Install now comes back once stg-hub has it\\. ${words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`))).toBeTruthy();
    });

    it("draws Install now again once the step is met", () => {
      detail.waits = [];
      detail.waitGates = [];
      render(panel(summary(hub({ prepared }))));
      expect(screen.getByRole("button", { name: "Install now" })).toBeTruthy();
      expect(screen.queryByText(/Staging takes this release first/)).toBeNull();
    });

    it("offers no Prepare beside a prepared release held on the step (AFK-5520)", () => {
      const OLD = "f".repeat(40);
      detail.waits = [step.detail];
      detail.waitGates = [step];
      detail.staging = { target: "stg-hub", commit: "d24c01f".padEnd(40, "0"), at: "waiting" };
      const h = hub({
        prepared: { ...prepared, sha: OLD, stale: true },
        latest: { id: "b2", sha: SHA, state: "built", createdAt: "2026-10-17T19:00:00.000Z", endedAt: "2026-10-17T19:40:00.000Z", output: null },
        built: { id: "b2", sha: SHA, createdAt: "2026-10-17T19:00:00.000Z", chart: "0.1.26" },
      });
      render(panel(summary(h)));
      expect(screen.queryByRole("button", { name: "Install now" })).toBeNull();
      expect(screen.queryByRole("button", { name: /Prepare/ })).toBeNull();
      expect(screen.getByText(/has built since: the ops manager prepares it and puts it on staging\./)).toBeTruthy();
    });

    it("says a build under way beside a prepared release is of a newer commit", () => {
      const OLD = "f".repeat(40);
      render(panel(summary(hub({ prepared: { ...prepared, sha: OLD }, building: { sha: "c".repeat(40), createdAt: "2026-10-17T19:00:00.000Z" } }))));
      expect(screen.getByText(/^Building/).textContent).toBe("Building ccccccc in the cell, newer than the prepared release");
    });
  });

  describe("Install now's press, from the answer to the end (AFK-4610)", () => {
    const prepared = { buildId: "b1", sha: SHA, deployCommit: "d".repeat(40), deliveryId: "dl1", state: "evaluated" as const, changeText: "~ hub", judgement: null, output: null, stale: false };
    const pressed = { deliveryId: "dl1", sha: SHA, by: "Laurence", startedAt: "2026-11-04T08:52:20.000Z", step: "judging the hub's gates", error: null };
    const installing = (line: string, p = prepared) =>
      summary(hub({ prepared: p, pressed: { ...pressed, step: line } }), { phase: "installing", install: { target: SHA.slice(0, 12), by: "you", startedAt: pressed.startedAt, step: null, line } });

    it("shows Installing with each judging step before the delivery runs, then the delivery's own, with no button to press again", () => {
      for (const line of ["judging the hub's gates", "judging the confirming call", "reading hub as it stands", "judging the chain step", "checking hub hasn't moved since it was judged"]) {
        cleanup();
        render(panel(installing(line)));
        expect(screen.getByText(/^Installing/).textContent).toBe(`Installing ${SHA.slice(0, 12)}`);
        expect(screen.getByText(line)).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Install now" })).toBeNull();
      }
      cleanup();
      render(panel(installing("publishing images into the hub's Zot", { ...prepared, state: "running" as never })));
      expect(screen.getByText(/^Installing/)).toBeTruthy();
      expect(screen.getByText("publishing images into the hub's Zot")).toBeTruthy();
    });

    it("says Preparing only while the ops manager's prepare runs", () => {
      render(panel(summary(hub({ step: "landing afk-deploy" }), { phase: "installing", install: { target: SHA.slice(0, 12), by: "you", startedAt: null, step: null, line: "landing afk-deploy" } })));
      expect(screen.getByText(/^Preparing/)).toBeTruthy();
    });

    it("says in words why a press that was accepted didn't start the delivery, above the button", () => {
      const error = "Install now didn't start: afk 0123456 waits on the hub's gates: journeys replayed: 1 journey replaying against 0123456. Your approval stands, so pressing again once they pass installs it.";
      render(panel(summary(hub({ prepared, pressed: { ...pressed, error } }))));
      expect(screen.getByText(error)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Install now" })).toBeTruthy();
    });

    it("shows the failed line and the script's last lines from the row where a press failed before anything ran, with Install now beneath (AFK-5422)", () => {
      const pressFailure = { why: "deploy/hub/install.sh hub (diff) exited 1", tail: ["Error: looks like the chart repository is not valid (token [redacted: GitHub token …QQQQ])", "✗ deploy/hub/install.sh hub (diff) exited 1"] };
      render(panel(summary(hub({ prepared: { ...prepared, pressFailure } }))));
      expect(screen.getByText("Install now didn’t start: deploy/hub/install.sh hub (diff) exited 1.")).toBeTruthy();
      expect(screen.getByText(/chart repository is not valid/).textContent).toBe(pressFailure.tail.join("\n"));
      expect(screen.getByText("delivery dl1")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Install now" })).toBeTruthy();
      // A press held in memory says its own words in its place.
      cleanup();
      const error = "Install now didn't start: afk 0123456 waits on the hub's gates: journeys replayed: 1 journey replaying against 0123456. Your approval stands, so pressing again once they pass installs it.";
      render(panel(summary(hub({ prepared: { ...prepared, pressFailure }, pressed: { ...pressed, error } }))));
      expect(screen.getByText(error)).toBeTruthy();
      expect(screen.queryByText(/chart repository is not valid/)).toBeNull();
    });

    it("says what failed where the delivery was refused or failed", () => {
      const failure = (reason: string, tail: string[]) => summary(hub({ prepared: { ...prepared, state: "failed" as never } }), { phase: "failed", failure: { target: SHA.slice(0, 12), reason, tail, logPath: "delivery dl1" } });
      render(panel(failure("The hub delivery failed: the install pack is 2,261 KiB, more than its 900 KiB limit", ["✗ the install pack is 2,261 KiB, more than its 900 KiB limit"])));
      expect(screen.getByText(/The hub delivery failed: the install pack is 2,261 KiB, more than its 900 KiB limit, so afk is still on/)).toBeTruthy();
      cleanup();
      render(panel(failure("The hub delivery was refused: hub's chain step isn't met: range review: reading", [])));
      expect(screen.getByText(/The hub delivery was refused: hub's chain step isn't met: range review: reading, so afk is still on/)).toBeTruthy();
    });

    it("shows a refusal's own words, never a bare status", async () => {
      mutate.mockResolvedValueOnce({ ok: false, status: 409, data: { error: "Install now is already installing afk 0123456: the step shows on the panel" }, line: "Install now is already installing afk 0123456: the step shows on the panel" });
      render(panel(summary(hub({ prepared }))));
      fireEvent.click(screen.getByRole("button", { name: "Install now" }));
      expect(await screen.findByText("Install now is already installing afk 0123456: the step shows on the panel")).toBeTruthy();
    });

    it("reads a front-door timeout in afk's words, with what to do next, never as could not install (504)", async () => {
      const door = vi.fn(async () => new Response("upstream request timeout", { status: 504, headers: { "content-type": "text/plain" } }));
      vi.stubGlobal("fetch", door);
      mutate.mockImplementationOnce((url, opts) => real.mutate(url as string, opts as never));
      render(panel(summary(hub({ prepared }))));
      fireEvent.click(screen.getByRole("button", { name: "Install now" }));
      expect(await screen.findByText("afk answered 504: upstream request timeout. It may still go through. Watch this panel for a minute before pressing again.")).toBeTruthy();
      expect(screen.queryByText(/could not install/i)).toBeNull();
      vi.unstubAllGlobals();
    });

    it("says afk couldn't be reached where no answer came, unlocks, and names the status where afk gave no reason", async () => {
      const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
      onTestFinished(() => alert.mockRestore());
      vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Load failed"))));
      mutate.mockImplementationOnce((url, opts) => real.mutate(url as string, opts as never));
      render(panel(summary(hub({ prepared }))));
      fireEvent.click(screen.getByRole("button", { name: "Install now" }));
      // Under the button, as role="alert" (AFK-11246), never the browser's alert().
      const line = await screen.findByRole("alert");
      const install = screen.getByRole("button", { name: "Install now" });
      expect({ line: line.textContent, beside: line.parentElement!.contains(install), alerted: alert.mock.calls.length }).toEqual({
        line: "afk couldn't be reached. Check your connection; this panel shows the install if the press went through.",
        beside: true,
        alerted: 0,
      });
      expect(screen.queryByText(/Load failed/)).toBeNull();
      expect(screen.getByRole("button", { name: "Install now" }).hasAttribute("disabled")).toBe(false);
      vi.unstubAllGlobals();
      cleanup();
      mutate.mockResolvedValueOnce({ ok: false, status: 500, data: {}, line: "afk answered 500 with nothing more." });
      render(panel(summary(hub({ prepared }))));
      fireEvent.click(screen.getByRole("button", { name: "Install now" }));
      expect(await screen.findByText(/afk answered 500 with nothing more\. Press again/)).toBeTruthy();
    });
  });

  it("promotes nothing where the hub names no release target", () => {
    render(panel(summary(hub({ target: null }))));
    expect(screen.getByText(/lists no target to promote them through/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

// AFK-1751: Install now's evidence as a chain step's verified and range lines.
describe("Install now's evidence", () => {
  const evidence = (over: Partial<ReleaseEvidence> = {}): ReleaseEvidence => ({
    line: "2 commits since 7a1c367: 1 verified at its Do and 1 read by the range review",
    range: { label: "range review: no release Verify has read these 2 commits yet; one is asked each day, and Review now asks one at once", met: false },
    ok: false,
    commits: [
      { sha: SHA, how: "range", note: "failed by Security lead: opens the door to anyone" },
      { sha: "fedcba9876543210fedcba9876543210fedcba98", how: "do" },
    ],
    reviewing: false,
    askable: true,
    ...over,
  });

  it("says how each commit is verified, shows both lines, and offers Review now only where it would ask", () => {
    detail.evidence = evidence();
    render(panel(summary(hub())));
    expect(screen.getByText("Not yet read by the range review")).toBeTruthy();
    expect(screen.getByText("failed by Security lead: opens the door to anyone").className).toContain("text-warning");
    expect(screen.getByText(/^range review: no release Verify has read these 2 commits yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Review now" }));
    expect(mutate).toHaveBeenCalledWith("/api/release/review", expect.objectContaining({ body: {} }));
    cleanup();
    detail.evidence = evidence({ range: { label: "range review: a release Verify passed 2 commits since 7a1c367", met: true }, ok: true, askable: false });
    render(panel(summary(hub())));
    expect(screen.getByText("Read by the range review")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Review now" })).toBeNull();
  });

  // AFK-2564: the lander's commit of what a landing's checks handed back waits for the range review as `range` does.
  it("says the lander's regeneration waits for the range review, and is read once its line is met", () => {
    const commits: ReleaseEvidence["commits"] = [{ sha: SHA, how: "regenerated" }];
    detail.evidence = evidence({ commits });
    render(panel(summary(hub())));
    expect(screen.getByText("The lander’s regeneration, not yet read by the range review")).toBeTruthy();
    cleanup();
    detail.evidence = evidence({ commits, range: { label: "range review: a release Verify passed 1 commit since 7a1c367", met: true }, ok: true, askable: false });
    render(panel(summary(hub())));
    expect(screen.getByText("The lander’s regeneration, read by the range review")).toBeTruthy();
  });
});

// AFK-2771: Install now and Review now are an Admin's at All clients, as /api/release and /api/release/review say.
describe("the release panel's presses by role", () => {
  const evidence: ReleaseEvidence = {
    line: "1 commit since 7a1c367",
    range: { label: "range review: no release Verify has read it yet", met: false },
    ok: false,
    commits: [{ sha: SHA, how: "range" }],
    reviewing: false,
    askable: true,
  };
  function drawn(sight: import("@/lib/sight").Sight) {
    detail.evidence = evidence;
    const prepared = { buildId: "b1", sha: SHA, deployCommit: "d".repeat(40), deliveryId: "dl1", state: "evaluated" as const, changeText: "~ hub", judgement: null, output: null, stale: false };
    render(<SightProvider sight={sight}>{panel(summary(hub({ prepared })))}</SightProvider>);
  }

  it("draws an Admin at All clients Install now and Review now", () => {
    drawn({ all: "admin", clients: {}, products: {} });
    expect(screen.getByRole("button", { name: "Install now" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Review now" })).toBeTruthy();
  });

  it.each([
    ["a Member at All clients", { all: "member" as const, clients: {}, products: {} }],
    ["a product's Admin", { all: null, clients: {}, products: { p1: "admin" as const } }],
  ])("draws %s neither", (_who, sight) => {
    drawn(sight);
    expect(screen.queryByRole("button", { name: "Install now" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Review now" })).toBeNull();
  });
});

describe("the release panel off a hub (AFK-2282)", () => {
  it("says only a hub installs afk, and offers nothing to press", () => {
    render(panel(summary(hub(), { hub: null })));
    expect(screen.getByText("Only a hub installs afk")).toBeTruthy();
    expect(screen.queryAllByRole("button")).toEqual([]);
  });
});

describe("a commit's subject (AFK-2220)", () => {
  const links = () => screen.queryAllByRole("link").map((a) => [a.textContent, a.getAttribute("href")]);
  const text = (c: HTMLElement) => c.textContent;
  const draw = (node: ReactNode) => render(<RefPrefixProvider seed={["AFK"]}><p>{node}</p></RefPrefixProvider>);
  const pill = (c: HTMLElement) => c.querySelector("a.ref-pill");

  it("links the trailer's ref where it ends the subject, and shows the subject as written", () => {
    const { container } = draw(<Subject subject="The hub answers GET /api/version (AFK-2141)" todo="AFK-2141" />);
    expect(links()).toEqual([["AFK-2141", "/todos/AFK-2141"]]);
    expect(text(container)).toBe("The hub answers GET /api/version (AFK-2141)");
  });

  it("draws the linked ref as the pill prose wears, so more than its colour marks it (AFK-2751)", async () => {
    const { container } = draw(<Subject subject="The hub answers GET /api/version (AFK-2141)" todo="AFK-2141" />);
    expect(pill(container)?.getAttribute("href")).toBe("/todos/AFK-2141");
    // The brackets ride with it, so a narrow line never leaves one alone.
    const glued = pill(container)?.parentElement;
    expect(glued?.className).toBe("whitespace-nowrap");
    expect(glued?.textContent).toBe("(AFK-2141)");
    expect(glued?.previousSibling?.textContent).toBe("The hub answers GET /api/version ");
    await expectAccessible(container, "ReleaseControl");
    cleanup();
    const leading = draw(<Subject subject="AFK-157: a release train" todo="AFK-157" />).container;
    expect(pill(leading)?.getAttribute("href")).toBe("/todos/AFK-157");
    expect(pill(leading)?.parentElement?.textContent).toBe("AFK-157:");
    expect(pill(leading)?.parentElement?.nextSibling?.textContent).toBe(" a release train");
    await expectAccessible(leading, "ReleaseControl");
  });

  it("links the trailer's ref where it leads the subject", () => {
    const { container } = draw(<Subject subject="AFK-157: a release train" todo="AFK-157" />);
    expect(links()).toEqual([["AFK-157", "/todos/AFK-157"]]);
    expect(text(container)).toBe("AFK-157: a release train");
  });

  it("puts the trailer's ref after a subject that doesn't name it, and links no other ref", () => {
    const { container } = draw(<Subject subject="Revert AFK-12's change" todo="AFK-40" />);
    expect(links()).toEqual([["AFK-40", "/todos/AFK-40"]]);
    expect(text(container)).toBe("Revert AFK-12's change AFK-40");
  });

  it("matches the trailer's ref as a whole ref, never inside a longer one", () => {
    const { container } = draw(<Subject subject="Follow AFK-123 (AFK-12)" todo="AFK-12" />);
    expect(links()).toEqual([["AFK-12", "/todos/AFK-12"]]);
    expect(text(container)).toBe("Follow AFK-123 (AFK-12)");
    expect(container.querySelector("a")?.parentElement?.previousSibling?.textContent).toBe("Follow AFK-123 ");
  });

  it("with no trailer, links the ref the subject names wherever it is", () => {
    draw(<Subject subject="Pin the job image by digest (AFK-1898)" todo={null} />);
    expect(links()).toEqual([["AFK-1898", "/todos/AFK-1898"]]);
    cleanup();
    draw(<Subject subject="AFK-156: c" />);
    expect(links()).toEqual([["AFK-156", "/todos/AFK-156"]]);
  });

  it("with no trailer and no ref, links nothing; a trailer that isn't a ref counts as none", () => {
    const { container } = draw(<Subject subject="Fix a typo" />);
    expect(links()).toEqual([]);
    expect(text(container)).toBe("Fix a typo");
    cleanup();
    draw(<Subject subject="Fix a typo (AFK-9)" todo="not a ref" />);
    expect(links()).toEqual([["AFK-9", "/todos/AFK-9"]]);
  });
});

describe("the version dot's name (AFK-2074)", () => {
  const summary = (phase: ReleaseSummary["phase"]): ReleaseSummary =>
    ({ running: "abc1234", main: "def5678", checkedAt: null, checkError: null, phase, commits: [], install: null, failure: null, backOff: null }) as ReleaseSummary;

  it("names each phase that wears a dot in afk's words for it, and none up to date", () => {
    expect(releaseDotName(summary("available"))).toBe("Newer build");
    expect(releaseDotName(summary("installing"))).toBe("Installing");
    expect(releaseDotName(summary("failed"))).toBe("Didn’t install");
    expect(releaseDotName(summary("current"))).toBeNull();
    expect(releaseDotName(null)).toBeNull();
  });
});

describe("a commit on the Version card (AFK-1991)", () => {
  it("reads as git's seven characters, whatever length the build wrote", () => {
    const release = summary(hub(), { running: "5753ac14", main: "5f534af0e1", commits: [{ sha: "5f534af0e1", subject: "Fix a typo" }] });
    render(panel(release));
    expect(screen.getAllByText("5753ac1").length).toBeGreaterThan(0);
    expect(screen.getAllByText("5f534af").length).toBeGreaterThan(0);
    expect(screen.queryByText(/5753ac14|5f534af0/)).toBeNull();
  });
});

describe("main far ahead of what the hub runs (AFK-8984)", () => {
  it("counts every commit main is ahead, and says the older ones aren't listed", async () => {
    const commits = Array.from({ length: 50 }, (_, i) => ({ sha: `aaaa${String(i).padStart(3, "0")}`, subject: `Commit ${i}` }));
    const release = summary(hub(), { running: "5753ac14", main: "5f534af0e1", commits, commitsAhead: 180 });
    const { container } = render(panel(release));
    expect(screen.getByText(/main is 180 commits ahead\./)).toBeTruthy();
    expect(screen.getByText("The newest 50 are listed, and 130 older commits aren’t.")).toBeTruthy();
    await expectAccessible(container, "ReleaseControl unlisted");
  });

  it("says nothing of a cut where every commit is listed", () => {
    const release = summary(hub(), { running: "5753ac14", main: "5f534af0e1", commits: [{ sha: "5f534af0e1", subject: "Fix a typo" }], commitsAhead: 1 });
    render(panel(release));
    expect(screen.getByText(/main is 1 commit ahead\./)).toBeTruthy();
    expect(screen.queryByText(/are listed/)).toBeNull();
  });
});
