import { describe, expect, it, vi } from "vitest";
import { getMacJob } from "./store/bound/macs";
import { hello, poll, reportJob, submit } from "./mac-service/coordinator";
import { join } from "./mac-service/joining";
import { reachFromLease } from "./mac-service/session-jobs";
import { mintJoinCode } from "./mac-service/tokens";
import { MAC_ROLES, type MacJob } from "./mac-service/types";
import { closeSimulator, endPageRelay, listenForLeases, openSimulator, simulatorScreens, stopSimulator } from "./simulators";
import { openPageRelay, type RelayReads } from "./sim-relay";
import "./runner-link";

/**
 * A Do's simulator onto its own pinned copy or stg-hub (AFK-11888), on the
 * Security standard's terms (*Mac hosts*, AFK-11854): the origin only from
 * afk's records, one lease alone reaching the relay, and the lease's device
 * erased on every end, while a lease that opened no relay is kept as before.
 */

// The Mac's answers this file plays: a reach's port, a discard; any other task fails, as a Mac that isn't there.
const mac = vi.hoisted(() => ({ asked: [] as { action: string; args: Record<string, unknown> }[] }));
vi.mock("./mac-service/coordinator", async (original) => {
  const real = await original<typeof import("./mac-service/coordinator")>();
  return {
    ...real,
    askMac: async (_macId: string, action: string, args: Record<string, unknown>) => {
      mac.asked.push({ action, args });
      if (action === "discard") return { discarded: true };
      if (action === "reach") return { localPort: 50_123 };
      throw new Error("no Mac answers in the suite");
    },
  };
});

const who = vi.hoisted(() => ({ job: "do" as string }));
vi.mock("./store/bound/sessions", async (original) => ({
  ...(await original<typeof import("./store/bound/sessions")>()),
  getSession: async (id: string) => ({ id, job: who.job, altitude: "todo", attachId: "todo-1" }),
}));
vi.mock("./store/bound/products", async (original) => ({
  ...(await original<typeof import("./store/bound/products")>()),
  getTodo: async (id: string) => ({ id, productId: "p-afk" }),
  getProduct: async (id: string) => (id === "p-afk" ? { id, clientId: "c-1", slug: "afk", name: "afk" } : null),
}));

const UDIDS = ["9A1F35C0-5D6B-4E1B-A0C1-0F6C2B9E7D21", "2C7E4F1A-8B3D-4C2E-9F10-6A5B4C3D2E22"];

async function aMac(): Promise<string> {
  listenForLeases();
  const { macId } = await join(mintJoinCode().code);
  const m = { name: "M4", model: null, memoryGb: 48, host: "127.0.0.1", local: true, agentVersion: "test", buildSlots: 1, simSlots: 3, roles: MAC_ROLES.slice(), leaseUsers: false, unready: null };
  await hello(macId, { ...m, xcodes: [], runtimes: [], deviceTypes: ["iPhone 17"], devices: [], network: [] }, []);
  return macId;
}

/** A lease of the session's, up on the Mac and taken as the session's. */
async function aLease(macId: string, sessionId: string, udid: string): Promise<MacJob> {
  const job = await submit({ kind: "simulator", sessionId, label: "Simulator · iPhone 17", needs: { mac: macId }, spec: { sessionId, deviceType: "iPhone 17" } });
  await poll(macId, 0);
  await reportJob(macId, { jobId: job.id, state: "leased", result: { udid, name: "iPhone 17", set: "/sims/set" } });
  await vi.waitFor(async () => expect((await simulatorScreens(sessionId)).map((s) => s.id)).toContain(`sim-${job.id}`));
  return (await getMacJob(job.id))!;
}

/** afk's records as a case sets them, and what the runner and the Mac were asked. */
function reads(over: Partial<RelayReads> = {}) {
  const asked = { runner: [] as unknown[], reach: [] as number[], opened: [] as string[] };
  const r: RelayReads = {
    copyHosts: async () => ["do-copy-abc1234-1f2e.cell.example"],
    stagingHost: async () => null,
    runner: async (_s, ask) => {
      asked.runner.push(ask);
      return ask.close ? {} : { port: 41_000 };
    },
    reach: async (_s, _l, port) => {
      asked.reach.push(port);
      return { url: "http://127.0.0.1:50123" };
    },
    openUrl: async (_s, _l, url) => {
      asked.opened.push(url);
      return {};
    },
    ...over,
  };
  return { r, asked };
}

describe("a Do's simulator opened onto its own copy or stg-hub (AFK-11888)", () => {
  it("opens the copy afk's records name for the session, through its runner's relay on the port the lease reaches", async () => {
    const macId = await aMac();
    const lease = await aLease(macId, "s-copy", UDIDS[0]);
    const { r, asked } = reads();
    const said = await openPageRelay("s-copy", "p-afk", { to: "copy", path: "/p/fixture/todos" }, r);
    expect(said).toMatchObject({ lease: lease.id, origin: "https://do-copy-abc1234-1f2e.cell.example", url: "http://127.0.0.1:50123/p/fixture/todos" });
    expect(asked.runner).toEqual([{ lease: lease.id, origin: "https://do-copy-abc1234-1f2e.cell.example" }]);
    expect(asked.reach).toEqual([41_000]);
    expect((await getMacJob(lease.id))!.result!.relay).toEqual({ to: "copy", origin: "https://do-copy-abc1234-1f2e.cell.example", port: 41_000 });
  });

  it("opens stg-hub only under a staging lease that stands, and a copy only where the session holds one", async () => {
    const macId = await aMac();
    await aLease(macId, "s-none", UDIDS[0]);
    const none = reads({ copyHosts: async () => [] });
    await expect(openPageRelay("s-none", "p-afk", { to: "stg-hub" }, none.r)).rejects.toThrow("no staging lease that stands");
    await expect(openPageRelay("s-none", "p-afk", { to: "copy" }, none.r)).rejects.toThrow("no pinned copy");
    expect(none.asked.runner).toEqual([]);
    const staged = reads({ stagingHost: async () => "stg.board.example" });
    expect((await openPageRelay("s-none", "p-afk", { to: "stg-hub" }, staged.r)).origin).toBe("https://stg.board.example");
  });

  it("refuses a session that isn't a Do, a path that names another host, and a lease not up", async () => {
    const macId = await aMac();
    await aLease(macId, "s-who", UDIDS[0]);
    const { r } = reads();
    await expect(openPageRelay("s-who", "p-afk", { to: "copy", path: "//other-board.example/" }, r)).rejects.toThrow("starting with /");
    await expect(openPageRelay("s-who", "p-afk", { to: "copy", lease: "nope" }, r)).rejects.toThrow("no simulator lease nope");
    who.job = "explore";
    try {
      await expect(openPageRelay("s-who", "p-afk", { to: "copy" }, r)).rejects.toThrow("only a Do");
    } finally {
      who.job = "do";
    }
  });
});

describe("only the lease a relay was opened for reaches it (AFK-11854's terms)", () => {
  it("opens on the session's one lease up, never beside another", async () => {
    const macId = await aMac();
    await aLease(macId, "s-two", UDIDS[0]);
    await aLease(macId, "s-two", UDIDS[1]);
    const { r, asked } = reads();
    await expect(openPageRelay("s-two", "p-afk", { to: "copy" }, r)).rejects.toThrow("your only simulator");
    expect(asked.runner).toEqual([]);
  });

  it("leases no other device beside a relayed one", async () => {
    const macId = await aMac();
    await aLease(macId, "s-beside", UDIDS[0]);
    await openPageRelay("s-beside", "p-afk", { to: "copy" }, reads().r);
    await expect(openSimulator("s-beside", { another: true, deviceType: "iPhone 17" })).rejects.toThrow("page relay open");
  });

  it("refuses its port to another lease's reach", async () => {
    const macId = await aMac();
    const relayed = await aLease(macId, "s-port", UDIDS[0]);
    await openPageRelay("s-port", "p-afk", { to: "copy" }, reads().r);
    // A second lease made past open_simulator, as a script's POST /api/macs/jobs could.
    const other = await aLease(macId, "s-port", UDIDS[1]);
    mac.asked.length = 0;
    await expect(reachFromLease("s-port", other.id, 41_000)).rejects.toThrow("another simulator's page relay");
    expect(mac.asked.filter((a) => a.action === "reach")).toEqual([]);
    await expect(reachFromLease("s-port", relayed.id, 41_000)).resolves.toMatchObject({ localPort: 50_123 });
  });
});

describe("a relayed lease is erased when it ends, and any other kept (AFK-11854's terms)", () => {
  it("at a rest: the relayed lease's device is deleted on its Mac, the other's kept for the revive", async () => {
    const macId = await aMac();
    const plain = await aLease(macId, "s-rest-plain", UDIDS[0]);
    const relayed = await aLease(macId, "s-rest-relay", UDIDS[1]);
    await openPageRelay("s-rest-relay", "p-afk", { to: "copy" }, reads().r);
    mac.asked.length = 0;
    await stopSimulator("s-rest-plain");
    await stopSimulator("s-rest-relay");
    expect(mac.asked.filter((a) => a.action === "discard").map((a) => a.args)).toEqual([{ jobId: relayed.id, udid: UDIDS[1], set: "/sims/set" }]);
    expect((await getMacJob(relayed.id))!.result).toMatchObject({ discarded: true });
    expect((await getMacJob(plain.id))!.result!.discarded).toBeUndefined();
    expect((await getMacJob(plain.id))!.result!.keptAt).toEqual(expect.any(String));
  });

  it("given back without discard, and its runner's relay ended with it", async () => {
    const macId = await aMac();
    const relayed = await aLease(macId, "s-close", UDIDS[0]);
    await openPageRelay("s-close", "p-afk", { to: "copy" }, reads().r);
    mac.asked.length = 0;
    await closeSimulator("s-close", relayed.id);
    expect(mac.asked.map((a) => a.action)).toContain("discard");
    expect((await getMacJob(relayed.id))!.result).toMatchObject({ discarded: true });
    const { r, asked } = reads();
    await endPageRelay("s-close", relayed.id, r.runner);
    expect(asked.runner).toEqual([{ lease: relayed.id, close: true }]);
  });

  it("ended by its Mac: still erased there", async () => {
    const macId = await aMac();
    const relayed = await aLease(macId, "s-lost", UDIDS[0]);
    await openPageRelay("s-lost", "p-afk", { to: "copy" }, reads().r);
    mac.asked.length = 0;
    await reportJob(macId, { jobId: relayed.id, state: "failed", error: "the agent restarted" });
    await vi.waitFor(() => expect(mac.asked.map((a) => a.action)).toContain("discard"));
  });
});
