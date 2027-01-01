import { once } from "node:events";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { getMacJob, macJobsOfSession } from "./store/bound/macs";
import { hello, poll, reportJob, stopJob, submit } from "./mac-service/coordinator";
import { join } from "./mac-service/joining";
import { simLeaseOf } from "./mac-service/sim-ops";
import { jobReport } from "./mac-service/session-jobs";
import { acceptMacStream } from "./mac-service/streams";
import { mintJoinCode } from "./mac-service/tokens";
import { MAC_ROLES, type MacJob } from "./mac-service/types";
import "./runner-link";
import { acceptSimPipe, closeSimulator, keptDevices, leaseSocketPath, listenForLeases, openSimulator, pipeTarget, registerSimulator, resumeSimulator, simSocketPath, simulatorScreens, stopSimulator, takeLostLeases } from "./simulators";

/**
 * A lease given back while its Mac has yet to end it, and a pod's pipe that
 * opens while afk reads its session's leases (AFK-5199): nothing reaches a
 * lease given back, and nothing the pod sends is lost.
 */

// No Mac answers in the suite but the one a case plays: a tunnel asked of
// any other fails at once, as an agent that no longer holds the lease does.
const agent = vi.hoisted(() => ({ tunnel: null as null | ((args: { jobId: string; path: string }, macId: string) => Promise<unknown>) }));
vi.mock("./mac-service/coordinator", async (original) => {
  const real = await original<typeof import("./mac-service/coordinator")>();
  return {
    ...real,
    askMac: async (macId: string, action: string, args: { jobId: string; path: string }) => {
      if (action === "tunnel" && agent.tunnel) return agent.tunnel(args, macId);
      throw new Error("no Mac answers in the suite");
    },
  };
});

// A read of a session's jobs held until the case lets it go: a busy store.
const store = vi.hoisted(() => ({ held: null as Promise<void> | null }));
vi.mock("./store/bound/macs", async (original) => {
  const real = await original<typeof import("./store/bound/macs")>();
  return {
    ...real,
    macJobsOfSession: async (sessionId: string) => {
      if (store.held) await store.held;
      return real.macJobsOfSession(sessionId);
    },
  };
});

const UDIDS = ["9A1F35C0-5D6B-4E1B-A0C1-0F6C2B9E7D11", "2C7E4F1A-8B3D-4C2E-9F10-6A5B4C3D2E12", "5E8D2B6C-1A4F-4D3E-8C21-7B6A5D4C3B13"];

async function aMac(runtimes: { platform: string; version: string }[] = []): Promise<string> {
  listenForLeases();
  const { macId } = await join(mintJoinCode().code);
  const mac = { name: "M5", model: null, memoryGb: 48, host: "127.0.0.1", local: true, agentVersion: "test", buildSlots: 1, simSlots: 3, roles: MAC_ROLES.slice(), leaseUsers: false, unready: null };
  await hello(macId, { ...mac, xcodes: [], runtimes, deviceTypes: ["iPhone 16"], devices: [], network: [] }, []);
  return macId;
}

/** A lease asked for and handed to its Mac, not yet up. */
async function asked(macId: string, sessionId: string, spec: Record<string, unknown> = {}): Promise<MacJob> {
  const job = await submit({ kind: "simulator", sessionId, label: "Simulator · iPhone 16", needs: { mac: macId }, spec: { sessionId, deviceType: "iPhone 16", ...spec } });
  await poll(macId, 0);
  return (await getMacJob(job.id))!;
}

/** The Mac says the lease is up, and afk takes it as the session's. */
async function up(macId: string, job: MacJob, udid: string): Promise<void> {
  await reportJob(macId, { jobId: job.id, state: "leased", result: { udid, name: "iPhone 16" } });
  await vi.waitFor(async () => expect((await simulatorScreens(job.sessionId!)).map((s) => s.id)).toContain(`sim-${job.id}`));
}

const relayName = (sessionId: string) => path.basename(simSocketPath(sessionId));

describe("a lease given back while its Mac has yet to end it (AFK-5199)", () => {
  it("is never reached again: plain idb, a pod's pipe and open_simulator reach the newest lease that is up", async () => {
    const macId = await aMac();
    const older = await asked(macId, "s-back");
    await up(macId, older, UDIDS[0]);
    const newer = await asked(macId, "s-back");
    await up(macId, newer, UDIDS[1]);

    // What DELETE /api/macs/jobs/<lease> does; the Mac's end is held back.
    expect(await closeSimulator("s-back", newer.id)).toBe(true);
    expect((await getMacJob(newer.id))?.stopRequestedAt).toBeTruthy();
    expect((await getMacJob(newer.id))?.state).toBe("leased");

    // A pod's pipe reads the session's leases as it opens, as the relay does.
    expect((await simulatorScreens("s-back")).map((s) => s.id)).toEqual([`sim-${older.id}`]);
    expect(pipeTarget("s-back", relayName("s-back"))?.lease.leaseId).toBe(older.id);
    const opened = await openSimulator("s-back", {});
    expect("lease" in opened && opened.lease).toBe(older.id);
    // Nor does a script's simulator call, or the lease's own report, name it as up.
    expect((await simLeaseOf("s-back")).id).toBe(older.id);
    expect(await jobReport((await getMacJob(newer.id))!)).not.toHaveProperty("companion");
    await stopSimulator("s-back");
  });

  it("holds its device: open_simulator waits for the Mac to end it, then leases that device again", async () => {
    const macId = await aMac();
    const only = await asked(macId, "s-wait");
    await up(macId, only, UDIDS[2]);
    await closeSimulator("s-wait", only.id);

    const opening = openSimulator("s-wait", {});
    let settled = false;
    void opening.then(() => (settled = true), () => (settled = true));
    await new Promise((r) => setTimeout(r, 200));
    // Nothing is handed back, and nothing new is asked, while the stop is pending.
    expect(settled).toBe(false);
    expect((await macJobsOfSession("s-wait")).filter((j) => j.kind === "simulator")).toHaveLength(1);

    await reportJob(macId, { jobId: only.id, state: "released" });
    let again: MacJob | undefined;
    await vi.waitFor(async () => {
      again = (await macJobsOfSession("s-wait")).find((j) => j.kind === "simulator" && j.id !== only.id);
      expect(again).toBeDefined();
    });
    expect(again!.spec.resume).toBe(UDIDS[2]);
    await poll(macId, 0);
    await reportJob(macId, { jobId: again!.id, state: "leased", result: { udid: UDIDS[2], name: "iPhone 16" } });
    const opened = await opening;
    expect(opened).toMatchObject({ lease: again!.id, udid: UDIDS[2], kept: true });
    await stopSimulator("s-wait");
  });

  it("holds its device from a revive's first idb call too, until the Mac ends it", async () => {
    const macId = await aMac();
    const only = await asked(macId, "s-revive");
    await up(macId, only, UDIDS[0]);
    await closeSimulator("s-revive", only.id);

    const resuming = resumeSimulator("s-revive");
    await new Promise((r) => setTimeout(r, 200));
    expect(await simulatorScreens("s-revive")).toEqual([]);
    await reportJob(macId, { jobId: only.id, state: "released" });
    let again: MacJob | undefined;
    await vi.waitFor(async () => {
      again = (await macJobsOfSession("s-revive")).find((j) => j.kind === "simulator" && j.id !== only.id);
      expect(again).toBeDefined();
    });
    expect(again!.spec.resume).toBe(UDIDS[0]);
    await poll(macId, 0);
    await reportJob(macId, { jobId: again!.id, state: "leased", result: { udid: UDIDS[0], name: "iPhone 16" } });
    await resuming;
    expect(pipeTarget("s-revive", relayName("s-revive"))?.lease.leaseId).toBe(again!.id);
    await stopSimulator("s-revive");
  });

  it("is not kept for a revive by the give-back of a rest", async () => {
    const macId = await aMac();
    const kept = await asked(macId, "s-rest");
    await up(macId, kept, UDIDS[0]);
    const given = await asked(macId, "s-rest");
    await up(macId, given, UDIDS[1]);
    await closeSimulator("s-rest", given.id);

    await stopSimulator("s-rest");
    expect((await getMacJob(given.id))?.result?.keptAt).toBeUndefined();
    await reportJob(macId, { jobId: kept.id, state: "released" });
    await reportJob(macId, { jobId: given.id, state: "released" });
    expect(keptDevices(await macJobsOfSession("s-rest")).map((j) => j.id)).toEqual([kept.id]);
  });

  it("given back through its job alone leaves the session's screens, said as given back", async () => {
    const macId = await aMac();
    const job = await asked(macId, "s-job");
    await up(macId, job, UDIDS[1]);
    await stopJob(job.id);
    expect(await simulatorScreens("s-job")).toEqual([]);
    expect(takeLostLeases("s-job")).toMatch(/^Your simulator lease iPhone 16 \(2C7E4F1A-8B3D-4C2E-9F10-6A5B4C3D2E12\) was given back\. It is no longer yours/);
    await stopSimulator("s-job");
  });
});

describe("the newest lease (AFK-5199)", () => {
  it("is the one asked for last, whichever of two came up first", async () => {
    const macId = await aMac();
    const first = await asked(macId, "s-order");
    const second = await asked(macId, "s-order");
    await up(macId, second, UDIDS[1]);
    await up(macId, first, UDIDS[0]);
    expect(pipeTarget("s-order", relayName("s-order"))?.lease.leaseId).toBe(second.id);
    await stopSimulator("s-order");
  });
});

describe("a pod's pipe (AFK-5199)", () => {
  it("passes on what the pod sends while afk reads the session's leases", async () => {
    const macId = await aMac();
    const job = await asked(macId, "s-pipe");
    await reportJob(macId, { jobId: job.id, state: "leased", result: { udid: UDIDS[0], name: "iPhone 16" } });
    registerSimulator("s-pipe", { leaseId: job.id, macId, udid: UDIDS[0], name: "iPhone 16", size: { w: 393, h: 852 }, companion: leaseSocketPath(job.id) });

    // The lease's Mac: dials afk back for the tunnel, and keeps what reaches its companion.
    const reached: Buffer[] = [];
    const macSide = new WebSocketServer({ port: 0 });
    await once(macSide, "listening");
    agent.tunnel = async (args, mac) => {
      // Only this lease's: another case's lease may still be asking its size.
      if (args.jobId !== job.id) throw new Error("not this case's lease");
      const id = args.path.split("/").pop()!;
      macSide.once("connection", (ws) => acceptMacStream(id, mac, ws as never));
      const far = new WebSocket(`ws://127.0.0.1:${(macSide.address() as AddressInfo).port}`);
      far.on("message", (d: Buffer) => reached.push(Buffer.from(d)));
      await once(far, "open");
      return { tunnel: true };
    };
    // The hub's side port, where the pod's runner pipes the socket.
    const sidePort = new WebSocketServer({ port: 0 });
    await once(sidePort, "listening");
    sidePort.on("connection", (ws) => void acceptSimPipe("s-pipe", relayName("s-pipe"), ws as never));

    let release!: () => void;
    store.held = new Promise<void>((r) => (release = r));
    try {
      const pod = new WebSocket(`ws://127.0.0.1:${(sidePort.address() as AddressInfo).port}`);
      await once(pod, "open");
      // As pod-sockets.ts does: what idb said before the socket opened goes the moment it does.
      const preface = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n");
      pod.send(preface);
      await new Promise((r) => setTimeout(r, 200));
      release();
      store.held = null;
      await vi.waitFor(() => expect(Buffer.concat(reached).toString()).toBe(preface.toString()), { timeout: 3000 });
      pod.close();
    } finally {
      release();
      store.held = null;
      agent.tunnel = null;
      macSide.close();
      sidePort.close();
      await stopSimulator("s-pipe");
    }
  });
});

describe("the iOS a session names for its simulator (AFK-15312)", () => {
  it("goes with a new lease, which says the iOS it got, and one up or kept on another is refused in words", async () => {
    const macId = await aMac([{ platform: "iOS", version: "26.5" }, { platform: "iOS", version: "27.2" }]);
    const opening = openSimulator("s-ios", { deviceType: "iPhone 16", runtime: "iOS 27" });
    const job = await vi.waitFor(async () => (await macJobsOfSession("s-ios")).find((j) => j.kind === "simulator") ?? Promise.reject(new Error("not asked yet")));
    expect(job.spec.runtime).toBe("iOS 27");
    expect(job.needs.runtime).toBe("iOS 27");
    await poll(macId, 0);
    await reportJob(macId, { jobId: job.id, state: "leased", result: { udid: UDIDS[0], name: "iPhone 16", runtime: "iOS 27.2" } });
    expect(await opening).toMatchObject({ lease: job.id, runtime: "iOS 27.2" });

    expect(await openSimulator("s-ios", { runtime: "27" })).toMatchObject({ lease: job.id });
    await expect(openSimulator("s-ios", { runtime: "iOS 26" })).rejects.toThrow("your simulator iPhone 16 is on iOS 27.2, not iOS 26. Pass another: true");
    await closeSimulator("s-ios", job.id);
    await reportJob(macId, { jobId: job.id, state: "released" });
    await expect(openSimulator("s-ios", { runtime: "iOS 26" })).rejects.toThrow("is on iOS 27.2, not iOS 26");
    expect((await macJobsOfSession("s-ios")).filter((j) => j.kind === "simulator")).toHaveLength(1);
  });

  it("is never taken as met where the Mac's agent didn't say which it gave", async () => {
    const macId = await aMac();
    const old = await asked(macId, "s-old");
    await up(macId, old, UDIDS[1]);
    await expect(openSimulator("s-old", { runtime: "iOS 27" })).rejects.toThrow("may not be on iOS 27: its Mac didn't say");
    await stopSimulator("s-old");

    // Nor on a lease it asked for itself, which an agent from before `runtime` made on its own default.
    const on31 = await aMac([{ platform: "iOS", version: "31.1" }]);
    const opening = openSimulator("s-older", { deviceType: "iPhone 16", runtime: "iOS 31" });
    void opening.catch(() => {});
    const job = await vi.waitFor(async () => (await macJobsOfSession("s-older")).find((j) => j.kind === "simulator") ?? Promise.reject(new Error("not asked yet")));
    await poll(on31, 0);
    await reportJob(on31, { jobId: job.id, state: "leased", result: { udid: UDIDS[2], name: "iPhone 16" } });
    await expect(opening).rejects.toThrow("may not be on iOS 31: its Mac didn't say");
    await stopSimulator("s-older");
  });
});
