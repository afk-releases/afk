// @vitest-environment jsdom
//
// AFK-1710. A cell whose gateway hasn't applied what its hub sent it for a
// few minutes says so on the Cells card, with the agent's last error, so a
// frozen gateway is seen without a proof tripping on it.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CellCard } from "@/lib/cells/types";
import type { Sight } from "@/lib/sight";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";

const view: { cells: CellCard[]; chart: null; hub: boolean } = { cells: [], chart: null, hub: true };
// `/api/cells` held unanswered (AFK-4708), for the test that says so.
let held = false;
// A read a test sets failed, in afk's words, and a route's own answer where it isn't the cells' view (AFK-9161).
const failures: Record<string, string> = {};
const answers: Record<string, unknown> = {};
const mutated: [string, any][] = [];
const answer: { next: "ok" | "refused" | "unreached"; data?: unknown; hold?: Promise<void> } = { next: "ok" };
// The card's read back after a press, which a test may hold (AFK-11246).
const read: { back: () => unknown } = { back: () => {} };
vi.mock("@/lib/client-data", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/client-data")>();
  return {
    ...real,
    useDelayed: () => true,
    // As the hook answers: no data before the first answer or once a read fails, then afk's words for why.
    useDetail: (url: string) => {
      const failure = failures[url] ?? null;
      const data = failure !== null || (held && url === "/api/cells") ? null : url in answers ? answers[url] : view;
      return { data, failure, missing: false, setData: () => {}, refresh: () => read.back() };
    },
    mutate: async (url: string, opts: any) => {
      mutated.push([url, opts]);
      await answer.hold;
      // A request that never reaches afk goes through the real sender, to a fetch that rejects (AFK-4706).
      if (answer.next === "unreached") {
        vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Load failed"))));
        return real.mutate(url, opts);
      }
      return answer.next === "ok"
        ? { ok: true, status: 200, data: answer.data ?? {} }
        : { ok: false, status: 500, data: {}, line: "afk answered 500 with nothing more." };
    },
  };
});
// The chrome's status poll, whose local ceiling the cap stepper draws (AFK-11746).
const poll = { ceiling: 2 };
vi.mock("./StatusProvider", () => ({
  useAppStatus: () => ({ queue: { cells: [{ kind: "local", ceiling: poll.ceiling }] } }),
  useStatusRefresh: () => () => {},
}));

const { default: CellsCard, SharesCard } = await import("./CellsCard");

afterEach(() => {
  cleanup();
  answer.next = "ok";
  answer.hold = undefined;
  read.back = () => {};
  poll.ceiling = 2;
  vi.unstubAllGlobals();
  held = false;
  for (const key of Object.keys(failures)) delete failures[key];
  for (const key of Object.keys(answers)) delete answers[key];
});

const cell = (over: Partial<CellCard>): CellCard => ({
  id: "cell-1",
  kind: "hosted",
  name: "Fixture cell",
  provider: "Azure AKS",
  cluster: "fixture · UK South",
  poolType: null,
  sessionBudget: 2,
  chartVersion: "0.1.67",
  agentVersion: "test",
  architectures: [],
  environments: null,
  pause: null,
  joinedAt: new Date(2026, 9, 20, 8).toISOString(),
  lastSeenAt: new Date().toISOString(),
  forgottenAt: null,
  state: "connected",
  shares: [],
  running: [],
  waiting: [],
  rested: [],
  clients: [],
  sessionsRunning: 0,
  current: true,
  refused: null,
  fenceShort: [],
  gatewayBehind: null,
  gatewayUnsynced: null,
  gatewayTrades: [],
  clusterLine: null,
  ...over,
});

// The card dates a moment from another day by the year it reads now, so a
// test of those words runs at noon on 17 Nov 2026, after every fixture here.
async function on17Nov(fn: () => unknown) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 17, 12, 0));
  try {
    await fn();
  } finally {
    vi.useRealTimers();
  }
}

describe("the Cells card", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    view.cells = [cell({})];
    render(<CellsCard />);
    await expectAccessible(document.body, "CellsCard");
  });

  it("shows what its cluster can do as its This cluster row, and no row before its agent has said (AFK-2628)", () => {
    view.cells = [cell({ clusterLine: "Kubernetes 1.36 · resize in place · no swap · no throttling · nodes of 12 GiB, 2 of up to 4" })];
    render(<CellsCard />);
    expect(screen.getByText("This cluster:").parentElement?.textContent).toBe("This cluster: Kubernetes 1.36 · resize in place · no swap · no throttling · nodes of 12 GiB, 2 of up to 4");
    cleanup();
    view.cells = [cell({})];
    render(<CellsCard />);
    expect(screen.queryByText("This cluster:")).toBeNull();
  });

  it("says a cell's sessions as running and waiting under its Kubernetes placement, and of its budget otherwise (AFK-2627)", () => {
    view.cells = [cell({ queue: { running: 3, waiting: 2 } })];
    expect(render(<CellsCard />).container.textContent).toContain("Sessions: 3 running · 2 waiting");
    cleanup();
    view.cells = [cell({ sessionsRunning: 1 })];
    const { container } = render(<CellsCard />);
    expect(container.textContent).toContain("Sessions 1/2");
    expect(container.textContent).not.toContain("waiting");
  });

  it("names a Kubernetes-placed cell's Dos running and waiting for room apart, as its pods have them (AFK-6586)", () => {
    view.cells = [cell({ queue: { running: 6, waiting: 2 }, running: ["AFK-1", "AFK-2", "AFK-3", "AFK-4"], waiting: ["FXC-20", "FXC-21"] })];
    expect(render(<CellsCard />).container.textContent).toContain(
      "4 running: AFK-1, AFK-2 and 2 more · 2 waiting for room: FXC-20 and FXC-21. Explorations",
    );
    cleanup();
    view.cells = [cell({ sessionsRunning: 1, running: ["AFK-1"] })];
    expect(render(<CellsCard />).container.textContent).toContain("1 running: AFK-1. Explorations");
  });

  it("says nothing of a gateway that applies what it is sent", () => {
    view.cells = [cell({})];
    const { container } = render(<CellsCard />);
    expect(container.textContent).not.toMatch(/Gateway behind|last apply failed/);
  });

  it("shows a gateway behind since the orders it hasn't applied, with its agent's error", () =>
    on17Nov(() => {
      view.cells = [cell({ gatewayBehind: { since: new Date(2026, 9, 20, 8, 19).toISOString(), error: "config not written: 1203012 bytes", rejected: [] } })];
      const { container } = render(<CellsCard />);
      expect(container.textContent).toMatch(/Gateway behind since 20 Oct, 08:19/);
      expect(container.textContent).toContain("The gateway's last apply failed: config not written: 1203012 bytes");
      expect(container.textContent).not.toContain("Envoy rejected");
    }));

  it("shows a gateway behind where Envoy rejected a listener, naming the replica, the listener and Envoy's reason (AFK-10349)", () =>
    on17Nov(async () => {
      const reason = "a regex's RE2 program size of 611 > max program size of 100 set for the error level threshold.";
      view.cells = [cell({ gatewayBehind: { since: new Date(2026, 10, 25, 18, 2).toISOString(), error: null, rejected: [{ replica: "afk-gateway-7d9-x2", listener: "read-api.github.com", reason }] } })];
      const { container } = render(<CellsCard />);
      expect(container.textContent).toMatch(/Gateway behind since 25 Nov, 18:02/);
      expect(container.textContent).toContain(`Envoy rejected listener read-api.github.com on afk-gateway-7d9-x2: ${reason}`);
      expect(container.textContent).not.toContain("last apply failed");
      const pill = [...container.querySelectorAll("span")].find((x) => x.textContent?.startsWith("Gateway behind"));
      expect(pill?.getAttribute("title")).toMatch(/^Envoy rejected a listener/);
      await expectAccessible(document.body, "CellsCard");
    }));

  it("shows a current gateway whose credentials aren't syncing, with its agent's error, and nothing once they are (AFK-5918)", () =>
    on17Nov(async () => {
      view.cells = [cell({ gatewayUnsynced: { since: new Date(2026, 10, 8, 14, 53).toISOString(), error: "credentials not synced: webhook unavailable" } })];
      const { container } = render(<CellsCard />);
      // The day is the reader's zone's, so the instant is built from that zone's fields (AFK-8880).
      expect(container.textContent).toMatch(/Credentials not syncing since 8 Nov, 14:53/);
      expect(container.textContent).toContain("The gateway's credentials aren't syncing: credentials not synced: webhook unavailable");
      expect(container.textContent).not.toMatch(/Gateway behind|last apply failed/);
      await expectAccessible(document.body, "CellsCard");
      cleanup();
      view.cells = [cell({})];
      expect(render(<CellsCard />).container.textContent).not.toMatch(/Credentials not syncing|aren't syncing/);
    }));

  it("shows each account its gateway can't get AWS credentials for, since when and the agent's words (AFK-15210)", () =>
    on17Nov(async () => {
      view.cells = [cell({ gatewayTrades: [{ account: "Bedrock EU", since: new Date(2026, 10, 8, 14, 53).toISOString(), why: "getaddrinfo EAI_AGAIN rolesanywhere.eu-west-2.amazonaws.com" }] })];
      const { container } = render(<CellsCard />);
      expect(container.textContent).toMatch(/The gateway can’t get AWS credentials for Bedrock EU since 8 Nov, 14:53: getaddrinfo EAI_AGAIN rolesanywhere\.eu-west-2\.amazonaws\.com/);
      await expectAccessible(document.body, "CellsCard");
      cleanup();
      // A hub from before it sends none.
      view.cells = [cell({ gatewayTrades: undefined })];
      expect(render(<CellsCard />).container.textContent).not.toMatch(/AWS credentials/);
    }));

  it("shows a cell its hub refuses as refused until it upgrades, saying why (AFK-3358)", () => {
    view.cells = [cell({ refused: "this hub serves afk-cell 0.2.147 or later, and this cell runs 0.2.146" })];
    const pill = [...render(<CellsCard />).container.querySelectorAll("span")].find((s) => s.textContent === "Refused until it upgrades");
    expect(pill?.getAttribute("title")).toBe("The hub refuses this cell: this hub serves afk-cell 0.2.147 or later, and this cell runs 0.2.146.");
    cleanup();
    view.cells = [cell({})];
    expect(render(<CellsCard />).container.textContent).not.toContain("Refused");
  });

  it("says a cell paused since it joined waits for its fence probe, and names the probe (AFK-3927)", () =>
    on17Nov(async () => {
      const joined = new Date(2026, 9, 20, 8).toISOString();
      view.cells = [cell({ pause: { strength: "turn", at: joined, by: null, sinceJoin: true } })];
      const { container } = render(<CellsCard />);
      expect(container.textContent).toMatch(/Paused since it joined at 20 Oct, 08:00, until the fence is probed\. Assign the cell’s clients first, then run afk\/deploy\/cell\/check\.sh <cell dir> routes from the installation repo, and press Resume once it ends in ✓\./);
      await expectAccessible(document.body, "CellsCard");
      cleanup();
      view.cells = [cell({ pause: { strength: "turn", at: joined, by: "Laurence Hartgill", sinceJoin: false } })];
      const person = render(<CellsCard />).container.textContent;
      expect(person).toMatch(/Laurence Hartgill paused it at 20 Oct, \d\d:\d\d\./);
      expect(person).not.toContain("check.sh");
    }));

  it("dates a pause and a rest more than a day old, and keeps today's a bare time (AFK-5156)", () =>
    on17Nov(() => {
      const joined = new Date(2026, 10, 15, 8, 0).toISOString();
      view.cells = [cell({ pause: { strength: "turn", at: joined, by: null, sinceJoin: true }, running: ["AFK-1"], rested: [{ ref: "AFK-1", at: new Date(2026, 10, 15, 9, 0).toISOString() }] })];
      const text = render(<CellsCard />).container.textContent;
      expect(text).toContain("Paused since it joined at 15 Nov, 08:00, until the fence is probed.");
      expect(text).toContain("AFK-1 rested at 15 Nov, 09:00");
      cleanup();
      view.cells = [cell({ pause: { strength: "turn", at: joined, by: "Laurence Hartgill", sinceJoin: false } })];
      expect(render(<CellsCard />).container.textContent).toContain("Laurence Hartgill paused it at 15 Nov, 08:00.");
      cleanup();
      view.cells = [cell({ pause: { strength: "turn", at: new Date(2026, 10, 17, 9, 30).toISOString(), by: "Laurence Hartgill", sinceJoin: false } })];
      expect(render(<CellsCard />).container.textContent).toContain("Laurence Hartgill paused it at 09:30.");
    }));

  // AFK-1815: the size of its one ConfigMap, flagged from where the agent warns.
  const config = (bytes: number) => ({ bytes, largest: "listener.yaml", largestBytes: Math.round(bytes * 0.8), at: "2026-10-26T07:00:00.000Z" });
  const chip = (container: HTMLElement) => [...container.querySelectorAll("span")].find((s) => s.textContent?.startsWith("Gateway config"));

  it("shows its gateway config's size, muted under 768 KB, with the largest file in its title", () => {
    view.cells = [cell({ gatewayConfig: config(517 * 1024) })];
    const { container } = render(<CellsCard />);
    const c = chip(container)!;
    expect(c.textContent).toBe("Gateway config 517 KB");
    expect(c.className).toContain("text-muted-foreground");
    expect(c.title).toContain("listener.yaml is the largest file, at 414 KB");
  });

  it("flags it from 768 KB, and says over 1 MiB that it is too large to apply", () => {
    view.cells = [cell({ gatewayConfig: config(768 * 1024) })];
    let c = chip(render(<CellsCard />).container)!;
    expect(c.textContent).toBe("Gateway config 768 KB");
    expect(c.className).toContain("text-warning");
    expect(c.title).toMatch(/^Near the 1024 KB/);
    cleanup();
    view.cells = [cell({ gatewayConfig: config(1100 * 1024) })];
    c = chip(render(<CellsCard />).container)!;
    expect(c.textContent).toBe("Gateway config 1100 KB · too large");
    expect(c.className).toContain("text-warning");
    expect(c.title).toMatch(/^Too large to apply/);
  });

  // AFK-2899: the three hosted cells' sizes as the hub stored them on 10 Nov 2026.
  it.each([
    [985_246, 891_284, "Gateway config 962 KB", "text-warning", /^Near the 1024 KB/],
    [771_553, 739_738, "Gateway config 753 KB", "text-muted-foreground", /^Of the 1024 KB/],
    [747_147, 721_950, "Gateway config 730 KB", "text-muted-foreground", /^Of the 1024 KB/],
  ])("draws a stored %i bytes as the hub's card shows it", (bytes, largestBytes, words, colour, title) => {
    view.cells = [cell({ gatewayConfig: { bytes, largest: "lds.yaml", largestBytes, at: "2026-11-10T11:15:00.000Z" } })];
    const c = chip(render(<CellsCard />).container)!;
    expect(c.textContent).toBe(words);
    expect(c.className).toContain(colour);
    expect(c.title).toMatch(title);
    expect(c.title).toContain("lds.yaml is the largest file");
  });

  it("shows nothing for a cell whose agent hasn't said, or that runs no gateway", () => {
    view.cells = [cell({}), cell({ id: "cell-2", gatewayConfig: null })];
    expect(chip(render(<CellsCard />).container)).toBeUndefined();
  });

  it("shows what a cell holds unclaimed, and drains it only once Remove is confirmed (AFK-3154)", async () => {
    view.cells = [cell({ unclaimed: [{ clientId: "c2", name: "Globex", namespaces: ["fixture-globex", "fixture-globex-delivery"] }] })];
    mutated.length = 0;
    const { container } = render(<CellsCard />);
    expect(container.textContent).toMatch(/Unclaimed: Globex.s 2 namespaces are in this cell/);
    await expectAccessible(document.body, "CellsCard unclaimed");
    fireEvent.click(screen.getByRole("button", { name: "Remove…" }));
    expect(screen.getByRole("dialog").textContent).toMatch(/deletes fixture-globex, fixture-globex-delivery at its next poll/);
    expect(mutated).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await vi.waitFor(() => expect(mutated).toHaveLength(1));
    expect(mutated[0][0]).toBe("/api/cells/cell-1/release");
    expect(mutated[0][1]).toMatchObject({ method: "POST", body: { clientId: "c2" } });
  });

  it("leaves Remove pressable after a failed release, refused or never answered, so it can be retried (AFK-3226)", async () => {
    view.cells = [cell({ unclaimed: [{ clientId: "c2", name: "Globex", namespaces: ["fixture-globex"] }] })];
    mutated.length = 0;
    render(<CellsCard />);
    fireEvent.click(screen.getByRole("button", { name: "Remove…" }));
    const remove = () => screen.getByRole("button", { name: "Remove" });
    for (const [n, failure] of [[1, "refused"], [2, "unreached"]] as const) {
      answer.next = failure;
      fireEvent.click(remove());
      await vi.waitFor(() => expect(mutated).toHaveLength(n));
      await vi.waitFor(() => expect((remove() as HTMLButtonElement).disabled).toBe(false));
      expect(screen.getByRole("dialog")).toBeTruthy();
    }
    // The last failure reads inside the dialog, in afk's words (AFK-11246).
    expect(within(screen.getByRole("dialog")).getByRole("alert").textContent).toBe("Could not remove the namespaces: afk couldn't be reached.");
    answer.next = "ok";
    fireEvent.click(remove());
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mutated).toHaveLength(3);
  });

  it("unlocks Pause and says so in afk's words on the cell's row when the pause never reaches afk (AFK-4706, AFK-11246)", async () => {
    view.cells = [cell({})];
    mutated.length = 0;
    const said = vi.fn();
    answer.next = "unreached";
    render(<CellsCard />);
    vi.stubGlobal("alert", said);
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /After the current turn/ }));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not pause the cell: afk couldn't be reached.");
    expect(said).not.toHaveBeenCalled();
    expect(mutated[0][1]).toMatchObject({ method: "PATCH", body: { pause: "turn" } });
    await vi.waitFor(() => expect((screen.getByRole("button", { name: "Pause" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("keeps Pause locked until the card has read the cell back after a pause (AFK-11246)", async () => {
    view.cells = [cell({})];
    let landed: (() => void) | null = null;
    read.back = () => new Promise<void>((done) => (landed = done));
    render(<CellsCard />);
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /After the current turn/ }));
    await vi.waitFor(() => expect(landed).not.toBeNull());
    expect((screen.getByRole("button", { name: "Pause" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => landed!());
    await vi.waitFor(() => expect((screen.getByRole("button", { name: "Pause" }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says a refused Forget inside its dialog, and Forgetting… until the card has read the cells back (AFK-11246)", async () => {
    const said = vi.fn();
    vi.stubGlobal("alert", said);
    view.cells = [cell({})];
    answer.next = "unreached";
    render(<CellsCard />);
    fireEvent.click(screen.getByRole("button", { name: "More for Fixture cell" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Forget this cell" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Forget" }));
    const line = await within(screen.getByRole("dialog")).findByRole("alert");
    expect(line.textContent).toBe("Could not forget the cell: afk couldn't be reached.");
    answer.next = "ok";
    let landed: (() => void) | null = null;
    read.back = () => new Promise<void>((done) => (landed = done));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Forget" }));
    await vi.waitFor(() => expect(landed).not.toBeNull());
    expect(within(screen.getByRole("dialog")).queryByRole("alert")).toBeNull();
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: "Forgetting…" })).toBeTruthy();
    await act(async () => landed!());
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(said).not.toHaveBeenCalled();
  });

  it("says a join token afk refused inside the Add a cell dialog, never in alert() (AFK-11246)", async () => {
    const said = vi.fn();
    vi.stubGlobal("alert", said);
    view.cells = [];
    answer.next = "unreached";
    render(<CellsCard />);
    fireEvent.click(screen.getByRole("button", { name: "Add a cell…" }));
    fireEvent.click(screen.getByRole("button", { name: "Make join token" }));
    const line = await within(screen.getByRole("dialog")).findByRole("alert");
    expect(line.textContent).toBe("Could not make a join token: afk couldn't be reached.");
    expect(screen.getByRole("button", { name: "Make join token" })).toBeTruthy();
    expect(said).not.toHaveBeenCalled();
  });

  it("names a client this board doesn't know by its id", () => {
    view.cells = [cell({ unclaimed: [{ clientId: "c9", name: null, namespaces: ["fixture-other"] }] })];
    const { container } = render(<CellsCard />);
    expect(container.textContent).toMatch(/Unclaimed: client c9.s 1 namespace is in this cell/);
  });

  it("names a wildcard domain before it makes the join token, and makes one with none left empty (AFK-7716)", async () => {
    view.cells = [];
    answer.next = "ok";
    answer.data = { token: "afkjoin.x", command: "deploy/cell/install.sh <cell directory> afkjoin.x", expiresAt: "2026-11-19T10:00:00.000Z" };
    mutated.length = 0;
    render(<CellsCard />);
    fireEvent.click(screen.getByRole("button", { name: "Add a cell…" }));
    expect(mutated).toEqual([]);
    await expectAccessible(document.body, "CellsCard add a cell");
    fireEvent.change(screen.getByLabelText("Wildcard domain"), { target: { value: " rehearsal.aws.example.com " } });
    let release = () => {};
    answer.hold = new Promise((r) => (release = r));
    fireEvent.click(screen.getByRole("button", { name: "Make join token" }));
    // Until afk answers, the press says what it is doing, locked and still focusable.
    const locked = screen.getByRole("button", { name: "Making join token…" });
    expect(locked.getAttribute("aria-disabled")).toBe("true");
    release();
    answer.hold = undefined;
    await vi.waitFor(() => expect(screen.getByRole("dialog").textContent).toMatch(/install\.sh <cell directory> afkjoin\.x/));
    expect(mutated).toEqual([["/api/cells/join-tokens", expect.objectContaining({ method: "POST", body: { wildcardDomain: "rehearsal.aws.example.com" } })]]);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    cleanup();

    mutated.length = 0;
    render(<CellsCard />);
    fireEvent.click(screen.getByRole("button", { name: "Add a cell…" }));
    fireEvent.click(screen.getByRole("button", { name: "Make join token" }));
    await vi.waitFor(() => expect(mutated).toHaveLength(1));
    expect(mutated[0][1]).toMatchObject({ method: "POST", body: {} });
    answer.data = undefined;
  });

  // AFK-4708: until /api/cells answers, the lead names no kind of install, a Mac's least of all.
  it("leads with no kind of install, and Loading…, until the cells answer", () => {
    held = true;
    render(<CellsCard />);
    const card = document.getElementById("cells")!;
    expect(card.textContent).toContain("Loading…");
    expect(card.textContent).not.toMatch(/On this Mac|This hub|No cells yet/);
  });
});

// AFK-9161. The Shares card is drawn only where a half has rows; a half
// whose first read failed says so in the shared line, in either variant.
describe("the Shares card when a read fails (AFK-9161)", () => {
  const failure = "afk didn't answer in time (HTTP 504).";
  const MEMBER_ALL: Sight = { all: "member", clients: {}, products: {} };
  const ADMIN_ALL: Sight = { all: "admin", clients: {}, products: {} };
  const shares = (sight: Sight) =>
    render(
      <SightProvider sight={sight}>
        <SharesCard />
      </SightProvider>,
    );
  const line = (name: string) => {
    const status = screen.getByRole("status");
    expect(status.classList).toContain("text-muted-foreground");
    expect(status.textContent).toBe(`${name} couldn't be read. ${failure}`);
  };

  it("heads the card Shares and says each cell's shares couldn't be read where /api/cells failed, for an Admin", async () => {
    failures["/api/cells"] = failure;
    answers["/api/accounts/shares"] = { clients: [], accounts: [] };
    shares(ADMIN_ALL);
    expect(screen.getByRole("heading", { name: "Shares" })).toBeTruthy();
    line("Each cell's shares");
    expect(screen.queryByText("Loading…")).toBeNull();
    await expectAccessible(document.body, "SharesCard failed");
  });

  it.each([
    ["an Admin", ADMIN_ALL],
    ["anyone else", MEMBER_ALL],
  ])("says each account's shares couldn't be read where /api/accounts/shares failed, for %s", async (_who, sight) => {
    failures["/api/accounts/shares"] = failure;
    answers["/api/cells"] = { cells: [], chart: null, hub: true };
    shares(sight);
    expect(screen.getByRole("heading", { name: "Shares" })).toBeTruthy();
    line("Each account's shares");
    await expectAccessible(document.body, "SharesCard failed");
  });

  it("says no read failed while the reads are held", () => {
    held = true;
    answers["/api/accounts/shares"] = null;
    shares(ADMIN_ALL);
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    cleanup();
    shares(MEMBER_ALL);
    expect(screen.getByText("Only an Admin at All clients sees each cell’s shares.")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });
});

// AFK-10591. Each press of the cells' own card that sends turns to the act's
// own word while its write is out, locked but keeping focus, as the UX
// standard's *A press says what it is doing until afk answers* has it.
describe("a cell's press while its write is out (AFK-10591)", () => {
  let release = () => {};
  const hold = () => {
    answer.hold = new Promise((r) => (release = r));
  };
  async function press(name: string, word: string) {
    const button = screen.getByRole("button", { name });
    // The dialog puts focus in itself as it opens; the press takes it from there.
    await vi.waitFor(() => expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true));
    // Pressed by keyboard: Enter on the focused button, then the click a browser fires for it, which jsdom doesn't.
    button.focus();
    await act(async () => {
      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.click(button);
      fireEvent.keyUp(button, { key: "Enter" });
    });
    expect(button.textContent).toBe(word);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    await expectAccessible(document.body, `CellsCard ${word}`);
    await act(async () => release());
  }

  it("reads Forgetting… on Forget", async () => {
    hold();
    view.cells = [cell({})];
    render(<CellsCard />);
    fireEvent.click(screen.getByRole("button", { name: "More for Fixture cell" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Forget this cell" }));
    await screen.findByRole("dialog");
    await press("Forget", "Forgetting…");
  });

  it("reads Removing… on Remove", async () => {
    hold();
    view.cells = [cell({ unclaimed: [{ clientId: "c2", name: "Globex", namespaces: ["fixture-globex"] }] })];
    render(<CellsCard />);
    fireEvent.click(screen.getByRole("button", { name: "Remove…" }));
    await screen.findByRole("dialog");
    await press("Remove", "Removing…");
  });
});

// AFK-11245. A client's weight in a cell, and in an account, is a press afk
// only records: drawn at once, sent after the press before it, and back to
// what afk holds on a refusal, which reads under its row.
describe("a share's weight stepper (AFK-11245)", () => {
  const ADMIN_ALL: Sight = { all: "admin", clients: {}, products: {} };
  const share = { clientId: "c2", name: "Globex", slug: "globex", weight: 2, live: 0, queued: 0 };
  function shares() {
    view.cells = [cell({ shares: [share, { ...share, clientId: "c3", name: "Acme", slug: "acme", weight: 1 }] })];
    answers["/api/accounts/shares"] = {
      clients: [{ id: "c4", name: "Initech", slug: "initech" }],
      accounts: [{ id: "a1", name: "Fixture seat", provider: "anthropic", clients: [{ id: "c2", name: "Globex", slug: "globex", weight: 1, pool: true }], products: [] }],
    };
    mutated.length = 0;
    return render(
      <SightProvider sight={ADMIN_ALL}>
        <SharesCard />
      </SightProvider>,
    );
  }
  const groups = () => screen.getAllByRole("group", { name: "Weight for Globex" });
  const raise = () => within(groups()[0]).getByRole("button", { name: "Raise Globex's weight" }) as HTMLButtonElement;

  it("draws the new weight at once, greys nothing and sends a second press after the first", async () => {
    let release = () => {};
    answer.hold = new Promise((r) => (release = r));
    shares();
    raise().focus();
    fireEvent.click(raise());
    fireEvent.click(raise());
    // Drawn, pressable and focused while the first write is out.
    expect({ shown: groups()[0].textContent, disabled: raise().disabled, focused: document.activeElement === raise() }).toEqual({ shown: "4", disabled: false, focused: true });
    expect(mutated.map(([, o]) => o.body)).toEqual([{ clientId: "c2", weight: 3 }]);
    await act(async () => release());
    await vi.waitFor(() => expect(mutated).toHaveLength(2));
    expect(mutated[1][1].body).toEqual({ clientId: "c2", weight: 4 });
    expect(groups()[0].textContent).toBe("4");
  });

  it("keeps the drawn weight over a read that lands with the old one", async () => {
    let release = () => {};
    answer.hold = new Promise((r) => (release = r));
    const { rerender } = shares();
    fireEvent.click(raise());
    rerender(
      <SightProvider sight={ADMIN_ALL}>
        <SharesCard />
      </SightProvider>,
    );
    expect(groups()[0].textContent).toBe("3");
    await act(async () => release());
    expect(groups()[0].textContent).toBe("3");
  });

  it("goes back to the stored weight on a refusal, and says why under its row, with no alert()", async () => {
    const said = vi.fn();
    vi.stubGlobal("alert", said);
    answer.next = "refused";
    shares();
    fireEvent.click(raise());
    await vi.waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Couldn't change the weight: afk answered 500 with nothing more."));
    expect(groups()[0].textContent).toBe("2");
    // The account's own row steps through the same stepper, in its own words.
    fireEvent.click(within(groups()[1]).getByRole("button", { name: "Raise Globex's weight" }));
    await vi.waitFor(() => expect(screen.getAllByRole("alert").map((a) => a.textContent)).toContain("Couldn't change the share: afk answered 500 with nothing more."));
    expect(said).not.toHaveBeenCalled();
    await expectAccessible(document.body, "SharesCard refused");
  });

  it("says a refused share under its account's Share with a client, with no alert()", async () => {
    const said = vi.fn();
    vi.stubGlobal("alert", said);
    answer.next = "refused";
    shares();
    fireEvent.click(screen.getByRole("button", { name: "Share with a client" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Initech" }));
    await vi.waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Couldn't share the account: afk answered 500 with nothing more."));
    expect(said).not.toHaveBeenCalled();
  });
});

// AFK-11746. The figures beside a pressed stepper follow what it draws: each
// share's percentage from the weights as drawn, and the local cell's running
// line from the ceiling as drawn, until afk's answer or a refusal.
describe("the figures beside a pressed stepper (AFK-11746)", () => {
  const ADMIN_ALL: Sight = { all: "admin", clients: {}, products: {} };
  const share = { clientId: "c2", name: "Globex", slug: "globex", weight: 2, live: 0, queued: 0 };
  // A row's Share column, beside its weight's stepper.
  const pct = (name: string) => screen.getAllByRole("group", { name: `Weight for ${name}` })[0].parentElement!.previousElementSibling!.textContent;
  const raise = (name: string) => within(screen.getAllByRole("group", { name: `Weight for ${name}` })[0]).getByRole("button", { name: `Raise ${name}'s weight` });

  it("works each share out from the weights as drawn, the pressed one included, and back on a refusal", async () => {
    let release = () => {};
    answer.hold = new Promise((r) => (release = r));
    answer.next = "refused";
    view.cells = [cell({ shares: [share, { ...share, clientId: "c3", name: "Acme", slug: "acme", weight: 1 }] })];
    answers["/api/accounts/shares"] = { clients: [], accounts: [] };
    render(
      <SightProvider sight={ADMIN_ALL}>
        <SharesCard />
      </SightProvider>,
    );
    expect([pct("Globex"), pct("Acme")]).toEqual(["67%", "33%"]);
    fireEvent.click(raise("Globex"));
    expect([pct("Globex"), pct("Acme")]).toEqual(["75%", "25%"]);
    fireEvent.click(raise("Globex"));
    expect([pct("Globex"), pct("Acme")]).toEqual(["80%", "20%"]);
    await act(async () => release());
    await vi.waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect([pct("Globex"), pct("Acme")]).toEqual(["67%", "33%"]);
  });

  it("reads the local cell's ceiling as its stepper draws it, and back on a refusal", async () => {
    let release = () => {};
    answer.hold = new Promise((r) => (release = r));
    answer.next = "refused";
    view.cells = [cell({ id: "local", kind: "local", name: "This machine", sessionBudget: 2 })];
    render(
      <SightProvider sight={ADMIN_ALL}>
        <CellsCard />
      </SightProvider>,
    );
    expect(screen.getByText(/ running/).textContent).toContain("0 of 2 running");
    fireEvent.click(screen.getByRole("button", { name: "One more Do session at once" }));
    expect(screen.getByText(/ running/).textContent).toContain("0 of 3 running");
    await act(async () => release());
    await vi.waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Couldn't change the ceiling"));
    expect(screen.getByText(/ running/).textContent).toContain("0 of 2 running");
  });
});
