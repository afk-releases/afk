import { describe, expect, it } from "vitest";
import { createMacJob, getMac, getMacJob, setDeviceClient, updateMacJob } from "../store/bound/macs";
import { GET as tillScreen } from "@/app/api/sessions/[id]/screens/till/[lease]/route";
import { createProduct } from "../store/bound/products";
import { createSession } from "../store/bound/sessions";
import { createTodo, setTodoState } from "../store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { createClient } from "../store/bound/clients";
import { askMac, forget, hello, onEnded, poll, poolView, reportJob, reportTask, serveDevice, stopJob, submit, sweepMacService } from "./coordinator";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { join, joinCodeLive, macInPool, renew } from "./joining";
import { closePrinter, poolPrinters, printOn, requestPrinter, stopPrinters } from "./printers";
import { closeTill, onTill, poolTills, requestTill, tillScreenshot, tillStill } from "./tills";
import { installBuild } from "./session-jobs";
import { macOfToken, macToken, mintJoinCode, readJoinCode } from "./tokens";
import type { BuildSpec, MacReport } from "./types";

/** A build's spec, which the coordinator only stores and hands on. */
const BUILD: BuildSpec = { repo: { slug: "shop", name: "shop", remotePath: "/git/shop/shop.git" }, ref: "main" };

/**
 * The Mac service's coordinator (AFK-646), driven as an agent drives it: a
 * join code traded for a token, a hello, polls that hand over work, and
 * reports back. The done-when's queue is here: a second lease waits while
 * the slots are full, and takes the slot the first gives back.
 */

const report = (over: Partial<MacReport> = {}): MacReport => ({
  name: "MacBook Pro",
  model: "M5 Pro · 48 GB",
  memoryGb: 48,
  host: "127.0.0.1",
  local: true,
  agentVersion: "test",
  buildSlots: 1,
  simSlots: 1,
  xcodes: [{ version: "26.3" }],
  runtimes: [{ platform: "iOS", version: "26.2" }],
  deviceTypes: ["iPhone 17"],
  devices: [],
  network: [],
  roles: ["vm", "simulator", "device", "peripheral"],
  leaseUsers: false,
  unready: null,
  ...over,
});

/** A client of its own, and a session working for it on one of its products: whom a till or printer may serve (AFK-4143). */
async function clientWithSessions(name: string, sessions = 1): Promise<{ clientId: string; sessionIds: string[] }> {
  const tag = Math.random().toString(36).slice(2);
  const client = await createClient(`${name} ${tag}`);
  const product = await createProduct(`${name} product ${tag}`, { clientId: client.id });
  const made = await Promise.all(Array.from({ length: sessions }, () => createSession("product", product.id, "Explore")));
  return { clientId: client.id, sessionIds: made.map((x) => x.id) };
}

async function joined(): Promise<string> {
  const { macId, token } = await join(mintJoinCode().code);
  expect(macOfToken(token)).toBe(macId);
  await hello(macId, report(), []);
  return macId;
}

describe("joining a hub through its door (AFK-1931)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-mac-ca-test-"));
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "ca.key", "-subj", "/CN=machines", "-days", "30", "-out", "ca.crt");
  const csrFor = (cn: string) => {
    openssl("req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "mac.key", "-subj", `/CN=${cn}`, "-out", "req.csr");
    return readFileSync(path.join(dir, "req.csr"), "utf8");
  };
  const onHub = async (fn: () => Promise<void>) => {
    const was = { hub: process.env.AFK_HUB, ca: process.env.AFK_CELLS_CA_DIR };
    process.env.AFK_HUB = "1";
    process.env.AFK_CELLS_CA_DIR = dir;
    try {
      await fn();
    } finally {
      for (const [k, v] of [["AFK_HUB", was.hub], ["AFK_CELLS_CA_DIR", was.ca]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };

  it("trades a code and a request for the token and a 48 h certificate for the Mac's own name, once", () =>
    onHub(async () => {
      const { code, macId } = mintJoinCode();
      expect(await joinCodeLive(code)).toBe(true);
      const joined = await join(code, csrFor(`afk-mac:${macId}`));
      expect(await macInPool(joined.token)).toBe(macId);
      const cert = new X509Certificate(joined.certificate!);
      expect(cert.subject).toContain(`CN=afk-mac:${macId}`);
      expect(cert.verify(new X509Certificate(readFileSync(path.join(dir, "ca.crt"))).publicKey)).toBe(true);
      expect((Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / 3600_000).toBeCloseTo(48, 0);
      // Spent: neither the trade nor the setup's fetches take it again.
      expect(await joinCodeLive(code)).toBe(false);
      await expect(join(code, csrFor(`afk-mac:${macId}`))).rejects.toThrow(/has been used/);
      // Renewed with the one it holds, for its own name alone.
      expect(new X509Certificate((await renew(macId, csrFor(`afk-mac:${macId}`))).certificate).subject).toContain(`CN=afk-mac:${macId}`);
      await expect(renew(macId, csrFor("afk-mac:another"))).rejects.toThrow(/must be CN=afk-mac:/);
    }));

  it("refuses a request for another name, or none, and leaves the code unspent", () =>
    onHub(async () => {
      const { code, macId } = mintJoinCode();
      await expect(join(code, csrFor("afk-cell:someone"))).rejects.toThrow(`must be CN=afk-mac:${macId}`);
      await expect(join(code)).rejects.toThrow(/certificate request/);
      expect(await joinCodeLive(code)).toBe(true);
      expect((await join(code, csrFor(`afk-mac:${macId}`))).macId).toBe(macId);
    }));

  it("takes no live code that is expired or forged", async () => {
    expect(await joinCodeLive(mintJoinCode(0).code)).toBe(false);
    expect(await joinCodeLive("m.9999999999999.forged")).toBe(false);
  });

  it("joins a Mac board with the token alone, as it always did", async () => {
    const joined = await join(mintJoinCode().code);
    expect(joined.certificate).toBeUndefined();
  });

  it("removes its test CA", () => rmSync(dir, { recursive: true, force: true }));
});

describe("joining", () => {
  it("trades a join code for a token once, and an expired or foreign one never", async () => {
    const { code } = mintJoinCode();
    const { macId, token } = await join(code);
    expect(await macInPool(token)).toBe(macId);
    await expect(join(code)).rejects.toThrow(/has been used/);
    expect(readJoinCode(mintJoinCode(0).code)).toEqual({ refused: expect.stringMatching(/expired/) });
    expect(readJoinCode(`${macId}.9999999999999.forged`)).toEqual({ refused: expect.stringMatching(/not this afk's/) });
  });

  it("takes the code its hub minted for this environment, once, where the board takes that hub's driver, and nowhere else (AFK-1683)", async () => {
    const { environmentKey, mintEnvironmentJoinCode } = await import("../gateway/environment-token");
    const host = "do-afk-1683-afk.cell.example.org";
    const { code, macId } = mintEnvironmentJoinCode(host);
    expect(readJoinCode(code)).toEqual({ refused: "this board takes no join code from a hub" });
    process.env.AFK_ENVIRONMENT_DRIVER_KEY = environmentKey();
    process.env.AFK_ENVIRONMENT_HOST = host;
    try {
      const joinedMac = await join(code);
      expect(joinedMac.macId).toBe(macId);
      expect(await macInPool(joinedMac.token)).toBe(macId);
      // The agent the hub runs in a throwaway VM: a guest on this board's own record of the join (AFK-9550).
      expect((await getMac(macId))?.guest).toBe(true);
      await expect(join(code)).rejects.toThrow(/has been used/);
      process.env.AFK_ENVIRONMENT_HOST = "do-afk-9-afk.cell.example.org";
      await expect(join(mintEnvironmentJoinCode(host).code)).rejects.toThrow(/for do-afk-1683-afk\.cell\.example\.org, not this environment/);
    } finally {
      delete process.env.AFK_ENVIRONMENT_DRIVER_KEY;
      delete process.env.AFK_ENVIRONMENT_HOST;
    }
  });

  it("marks a Mac a guest only from its join, never from a hello that says so (AFK-9550)", async () => {
    const { macId } = await join(mintJoinCode().code);
    expect((await getMac(macId))?.guest).toBe(false);
    // A Mac with no helper that isn't this board's own, whose agent claims to be a guest.
    await hello(macId, { ...report({ local: false, host: "laptop.tailnet.example", leaseUsers: false }), guest: true } as MacReport, []);
    expect((await getMac(macId))?.guest).toBe(false);
    const lease = await submit({ kind: "simulator", sessionId: null, label: "Simulator · iPhone 17", needs: { mac: macId }, spec: {} });
    const build = await submit({ kind: "build", sessionId: null, label: "Build", needs: { mac: macId }, spec: BUILD });
    expect([lease.state, build.state]).toEqual(["queued", "queued"]);
    expect(await poll(macId, 0)).toEqual([]);
    for (const job of [lease, build]) await stopJob(job.id);
  });

  it("refuses a forgotten Mac's token, and its hello", async () => {
    const macId = await joined();
    expect(await forget(macId)).toBe(true);
    expect(await macInPool(macToken(macId))).toBeNull();
    await expect(hello(macId, report(), [])).rejects.toThrow(/forgotten/);
  });
});

describe("a lease's report (AFK-681)", () => {
  it("answers with the job's state, so a report sent again is a repeat and one afk already ended says so", async () => {
    const macId = await joined();
    const ended: string[] = [];
    onEnded("test", (job) => ended.push(`${job.id}:${job.state}`));
    const lease = await submit({ kind: "simulator", sessionId: null, label: "Simulator · iPhone 17", needs: { mac: macId }, spec: {} });
    await poll(macId, 0);
    expect(await reportJob(macId, { jobId: lease.id, state: "leased", result: { udid: "U1" } })).toBe("leased");
    // The first report landed but its answer never reached the agent: the same report again.
    expect(await reportJob(macId, { jobId: lease.id, state: "leased", result: { udid: "U1" } })).toBe("leased");
    expect((await getMacJob(lease.id))?.state).toBe("leased");

    // Its agent restarts without it: afk ends it, and says so to whoever listens.
    await hello(macId, report(), []);
    expect(ended).toContain(`${lease.id}:released`);
    expect(await reportJob(macId, { jobId: lease.id, state: "leased", result: { udid: "U1" } })).toBe("released");
  });
});

describe("a job's memory high-water (AFK-9846)", () => {
  it("is kept on its result as a number at or above 0, and anything else in its place is dropped", async () => {
    const macId = await joined();
    const lease = await submit({ kind: "simulator", sessionId: null, label: "Simulator · iPhone 17", needs: { mac: macId }, spec: {} });
    await poll(macId, 0);
    await reportJob(macId, { jobId: lease.id, state: "leased", result: { udid: "U1", memoryPeakMib: "lots", guestPeakMib: -1 } });
    expect((await getMacJob(lease.id))?.result).toEqual({ udid: "U1" });
    await reportJob(macId, { jobId: lease.id, state: "released", result: { memoryPeakMib: 2210, guestPeakMib: Number.NaN } });
    expect((await getMacJob(lease.id))?.result).toEqual({ udid: "U1", memoryPeakMib: 2210 });
  });
});

describe("the queue", () => {
  it("leases a simulator, queues a second while the slot is full, and gives it the slot the first gives back", async () => {
    const macId = await joined();
    const first = await submit({ kind: "simulator", sessionId: null, label: "Simulator · iPhone 17", needs: { deviceType: "iPhone 17", mac: macId }, spec: {} });
    expect(first.state).toBe("running");
    const handed = await poll(macId, 0);
    expect(handed).toEqual([{ type: "run", job: expect.objectContaining({ id: first.id }) }]);
    await reportJob(macId, { jobId: first.id, state: "leased", result: { udid: "U1", port: 10882 } });

    const second = await submit({ kind: "simulator", sessionId: null, label: "Simulator · iPhone 17", needs: { mac: macId }, spec: {} });
    expect(second.state).toBe("queued");
    const card = (await poolView()).macs.find((m) => m.id === macId)!;
    expect(card.slots.sims).toEqual({ taken: 1, total: 1 });
    expect(card.running.map((j) => j.id)).toEqual([first.id]);
    expect(card.waiting).toEqual([expect.objectContaining({ id: second.id, line: "next for a simulator" })]);

    await stopJob(first.id);
    expect(await poll(macId, 0)).toEqual([{ type: "stop", jobId: first.id }]);
    await reportJob(macId, { jobId: first.id, state: "released" });
    await new Promise((r) => setTimeout(r, 10));
    expect((await getMacJob(second.id))?.state).toBe("running");
    expect((await getMacJob(second.id))?.macId).toBe(macId);
    await stopJob(second.id);
  });

  it("refuses at once a job no Mac in the pool could take", async () => {
    await joined();
    await expect(submit({ kind: "build", sessionId: null, label: "Build", needs: { xcode: "13.2" }, spec: BUILD })).rejects.toThrow(
      /none has Xcode 13\.2; the pool has .*Xcode 26\.3, iOS 26\.2 on MacBook Pro/,
    );
  });

  it("hands a build over with what its VM may reach, read as it goes and never stored (AFK-2502)", async () => {
    const macId = await joined();
    const job = await submit({ kind: "build", sessionId: null, label: "Build", needs: { mac: macId }, spec: BUILD });
    const [run] = await poll(macId, 0);
    const spec = (run as { job: { spec: { egress?: { allow: string[]; refuse: string[] } } } }).job.spec;
    expect(spec.egress?.allow).toEqual(expect.arrayContaining(["*.apple.com", "registry.npmjs.org"]));
    expect((await getMacJob(job.id))?.spec).not.toHaveProperty("egress");
  });

  it("hands a journey's recording over with afk's kit and what composes it, read as it goes and never stored (AFK-1864, AFK-3651)", async () => {
    const macId = await joined();
    const job = await submit({ kind: "test", sessionId: null, label: "Journeys", needs: { mac: macId }, spec: { ...BUILD, journey: { run: "npx playwright test", device: "iPhone 17", appium: false, report: null, record: { test: { file: "e2e/a.spec.ts", name: "a" }, browser: null, simulator: "Till · iPhone 17" } } } });
    const [run] = await poll(macId, 0);
    const kit = (run as { job: { spec: { kit?: Record<string, string> } } }).job.spec.kit ?? {};
    expect(Object.keys(kit).sort()).toEqual([
      "aptap.mjs",
      "aptap.swift",
      "clip-core.ts",
      "clip-layout.ts",
      "cursor.js",
      "job-compose.ts",
      "journey-blob.ts",
      "journey-test.ts",
      "pace.cjs",
      "preload.cjs",
      "rec.cjs",
      "remove-tree.ts",
      "simtaps.mjs",
      "still-blob.ts",
      "work-class.ts",
    ]);
    expect(kit["simtaps.mjs"]).toContain("tapProxy");
    // What composes the clip in the job goes with it (AFK-3651).
    expect(kit["job-compose.ts"]).toContain("composeInJob");
    expect((await getMacJob(job.id))?.spec).not.toHaveProperty("kit");
    await stopJob(job.id);
  });

  it("places a Do's environment's agent only on a Mac with a VM image, and hands it the hub's join code for that environment alone, never stored (AFK-1683)", async () => {
    const spec = { environment: { product: "afk", name: "do-afk-1683", host: "do-afk-1683-afk.cell.example.org", door: "https://afk-machines.x.svc:8443", ca: "-" }, roles: ["vm", "simulator"], port: null };
    const host = await joined();
    await expect(submit({ kind: "agent", sessionId: null, label: "Mac agent", needs: { mac: host }, spec })).rejects.toThrow(/a VM image, since a branch's agent runs only in a VM/);
    await hello(host, report({ xcodes: [{ version: "26.3" }, { version: "26.5", path: "tart:afk-xcode-26.5", selected: false }] }), []);
    const job = await submit({ kind: "agent", sessionId: null, label: "Mac agent", needs: { mac: host }, spec });
    const [run] = await poll(host, 0);
    const handed = (run as { job: { spec: { code?: string; egress?: { allow: string[] } } } }).job.spec;
    const { environmentKey } = await import("../gateway/environment-token");
    const { environmentJoinOf } = await import("../gateway/environment-driver");
    const env = { AFK_ENVIRONMENT_DRIVER_KEY: environmentKey(), AFK_ENVIRONMENT_HOST: spec.environment.host };
    expect(environmentJoinOf(handed.code!, env)).toEqual({ macId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(environmentJoinOf(handed.code!, { ...env, AFK_ENVIRONMENT_HOST: "do-afk-9-afk.cell.example.org" })).toMatchObject({ refused: expect.any(String) });
    expect(handed.egress?.allow).toEqual(expect.arrayContaining(["*.apple.com"]));
    const stored = (await getMacJob(job.id))?.spec;
    expect(stored).not.toHaveProperty("code");
    expect(stored).not.toHaveProperty("egress");
  });

  it("places a Do's environment's agent on a VM host whose image carries the host's own Xcode, and names that Xcode once (AFK-5063)", async () => {
    const spec = { environment: { product: "afk", name: "do-afk-5063", host: "do-afk-5063-afk.cell.example.org", door: "https://afk-machines.x.svc:8443", ca: "-" }, roles: ["vm", "simulator"], port: null };
    const host = await joined();
    const xcodes = [
      { version: "26.5", path: "/Applications/Xcode.app", selected: true },
      { version: "26.5", path: "tart:afk-xcode-26.5", selected: false },
    ];
    await hello(host, report({ roles: ["vm", "simulator"], xcodes }), []);
    const job = await submit({ kind: "agent", sessionId: null, label: "Mac agent", needs: { mac: host }, spec });
    await poll(host, 0);
    expect((await getMacJob(job.id))?.macId).toBe(host);
    expect((await poolView()).macs.find((m) => m.id === host)?.xcodes).toEqual(["Xcode 26.5"]);
    await stopJob(job.id);
  });

  it("ends what a restarted agent no longer runs", async () => {
    const macId = await joined();
    const job = await submit({ kind: "build", sessionId: null, label: "Build", needs: { mac: macId }, spec: BUILD });
    await poll(macId, 0);
    await hello(macId, report(), []);
    expect(await getMacJob(job.id)).toMatchObject({ state: "failed", error: "the Mac's agent restarted" });
  });

  it("holds a job for a role its agent says can't run, shows why, and places it once the role can (AFK-2550)", async () => {
    const macId = await joined();
    await hello(macId, report({ buildSlots: 0, unready: { vm: "its VM runner does not answer" } }), []);
    const job = await submit({ kind: "build", sessionId: null, label: "Build", needs: { mac: macId }, spec: BUILD });
    await poll(macId, 0);
    expect((await getMacJob(job.id))?.state).toBe("queued");
    expect((await poolView()).macs.find((m) => m.id === macId)?.unready).toEqual(["VM host: its VM runner does not answer"]);
    await hello(macId, report({ unready: {} }), []);
    await poll(macId, 0);
    expect((await getMacJob(job.id))?.state).toBe("running");
    expect((await poolView()).macs.find((m) => m.id === macId)?.unready).toEqual([]);
  });

  it("shows a host's failed upkeep on its card, and holds no job back for it alone (AFK-2892)", async () => {
    const macId = await joined();
    const why = "moving the root parts to afk 0123456789ab failed at 2026-11-26 22:40 UTC, and is tried again only at a newer commit: the helper did not load";
    await hello(macId, report({ unready: { upkeep: why } }), []);
    const job = await submit({ kind: "build", sessionId: null, label: "Build", needs: { mac: macId }, spec: BUILD });
    await poll(macId, 0);
    expect((await getMacJob(job.id))?.state).toBe("running");
    expect((await poolView()).macs.find((m) => m.id === macId)?.unready).toEqual([`Host upkeep: ${why}`]);
    await stopJob(job.id);
  });

  it("holds an Appium lease off a Mac whose WebDriverAgent can't start, places its other leases, and says why (AFK-5012)", async () => {
    const macId = await joined();
    await hello(macId, report({ simSlots: 2, unready: { appium: "WebDriverAgent didn't start on this boot" } }), []);
    const appium = await submit({ kind: "simulator", sessionId: null, label: "Simulator · iPhone 17", needs: { mac: macId, deviceType: "iPhone 17" }, spec: { deviceType: "iPhone 17", appium: true } });
    const plain = await submit({ kind: "simulator", sessionId: null, label: "Simulator · iPhone 17", needs: { mac: macId, deviceType: "iPhone 17" }, spec: { deviceType: "iPhone 17" } });
    await poll(macId, 0);
    expect((await getMacJob(appium.id))?.state).toBe("queued");
    expect((await getMacJob(plain.id))?.state).toBe("running");
    expect((await poolView()).macs.find((m) => m.id === macId)?.unready).toEqual(["simulator host for Appium leases: WebDriverAgent didn't start on this boot"]);
    await hello(macId, report({ simSlots: 2, unready: {} }), [plain.id]);
    await poll(macId, 0);
    expect((await getMacJob(appium.id))?.state).toBe("running");
    expect((await poolView()).macs.find((m) => m.id === macId)?.unready).toEqual([]);
  });

  it("names and stops what an agent still runs that afk ended without telling it (AFK-798)", async () => {
    const macId = await joined();
    const swept = await submit({ kind: "simulator", sessionId: null, label: "Simulator · iPhone 16", needs: { mac: macId }, spec: {} });
    await poll(macId, 0);
    await reportJob(macId, { jobId: swept.id, state: "leased", result: { udid: "U1" } });
    // afk was down for an install: the sweep ends the lease, and no stop reaches the agent.
    await sweepMacService(Date.now() + 10 * 60_000);
    expect((await getMacJob(swept.id))?.state).toBe("released");

    const kept = await submit({ kind: "simulator", sessionId: null, label: "Simulator · iPhone 16", needs: { mac: macId }, spec: {} });
    await poll(macId, 0);
    await reportJob(macId, { jobId: kept.id, state: "leased", result: { udid: "U2" } });

    // Its agent says hello still holding the swept lease, and one afk has pruned.
    const said = await hello(macId, report(), [swept.id, "pruned-798", kept.id]);
    expect(said.ended).toEqual([swept.id, "pruned-798"]);
    expect(await poll(macId, 0)).toEqual([
      { type: "stop", jobId: swept.id },
      { type: "stop", jobId: "pruned-798" },
    ]);
    // The agent's release of a lease afk already ended changes nothing.
    expect(await reportJob(macId, { jobId: swept.id, state: "released" })).toBe("released");
    expect((await getMacJob(kept.id))?.state).toBe("leased");
    await stopJob(kept.id);
  });

  it("names the builds and tests no session can name any more, and only its own (AFK-872)", async () => {
    const macId = await joined();
    const product = await createProduct(`Kept ${Math.random().toString(36).slice(2)}`);
    const open = await createTodo(product.id, "Still building", BY_HUMAN);
    const closing = await createTodo(product.id, "Closed since", BY_HUMAN);
    const live = await createSession("todo", open.id, "Do");
    const gone = await createSession("todo", closing.id, "Do");
    const built = async (sessionId: string | null, kind: "build" | "test" = "build") => {
      const job = await submit({ kind, sessionId, label: "Build", needs: { mac: macId }, spec: BUILD });
      await poll(macId, 0);
      await reportJob(macId, { jobId: job.id, state: "done", result: { app: "/x/A.app" } });
      return job.id;
    };
    const mine = await built(live.id);
    const closed = await built(gone.id);
    const tested = await built(gone.id, "test");
    const delivery = await built(null);
    await setTodoState(BY_PLATFORM, closing.id, "closed");
    const running = await submit({ kind: "build", sessionId: gone.id, label: "Build", needs: { mac: macId }, spec: BUILD });
    await poll(macId, 0);

    // Another board's builds in the same folder have no row here, so none is named.
    const theirs = "5f0e2c1a-0000-4000-8000-000000000872";
    const said = await hello(macId, report(), [running.id], [mine, closed, tested, delivery, running.id, theirs]);
    expect(said.unnamed.sort()).toEqual([closed, tested, delivery].sort());

    // Another Mac is never told to remove this one's.
    const other = await joined();
    expect((await hello(other, report({ name: "Mac mini" }), [], [closed, tested])).unnamed).toEqual([]);
    await stopJob(running.id);
  });

  it("guards a job's moves on the state they assumed, so a cancelled or failed job stays ended (AFK-654)", async () => {
    const macId = await joined();
    const busy = await submit({ kind: "build", sessionId: null, label: "Build", needs: { mac: macId }, spec: BUILD });
    const queued = await submit({ kind: "build", sessionId: null, label: "Build", needs: { mac: macId }, spec: BUILD });
    expect(queued.state).toBe("queued");
    await stopJob(queued.id);
    expect((await getMacJob(queued.id))?.state).toBe("cancelled");
    // Placement from a snapshot taken before the stop: it does not land.
    expect(await updateMacJob(queued.id, { state: "running", macId }, "queued")).toBeNull();
    expect((await getMacJob(queued.id))?.state).toBe("cancelled");

    await poll(macId, 0);
    await hello(macId, report(), []);
    expect((await getMacJob(busy.id))?.state).toBe("failed");
    // A report decided before the hello ended it: it does not land either.
    expect(await updateMacJob(busy.id, { state: "running", log: "late" }, "live")).toBeNull();
    expect(await getMacJob(busy.id)).toMatchObject({ state: "failed", error: "the Mac's agent restarted" });
    await reportJob(macId, { jobId: busy.id, state: "leased" });
    expect((await getMacJob(busy.id))?.state).toBe("failed");
  });

  it("stops a job a poll handed over since the stop read it by asking its Mac, not ending it here (AFK-654)", async () => {
    const macId = await joined();
    const job = await submit({ kind: "build", sessionId: null, label: "Build", needs: { mac: macId }, spec: BUILD });
    expect(job.dispatchedAt).toBeNull();
    await poll(macId, 0);
    // An end guarded on "undispatched" no longer applies once handed over.
    expect(await updateMacJob(job.id, { state: "cancelled" }, "undispatched")).toBeNull();
    const stopped = await stopJob(job.id);
    expect(stopped?.state).toBe("running");
    expect(stopped?.stopRequestedAt).not.toBeNull();
    await reportJob(macId, { jobId: job.id, state: "failed" });
  });

  it("will not take a report from a Mac the job is not on", async () => {
    const macId = await joined();
    const other = await joined();
    const job = await submit({ kind: "build", sessionId: null, label: "Build", needs: { mac: macId }, spec: BUILD });
    await expect(reportJob(other, { jobId: job.id, state: "done" })).rejects.toThrow(/not this Mac's/);
    await stopJob(job.id);
  });
});

describe("printer leases (AFK-644)", () => {
  const printer = { kind: "printer" as const, name: "Receipt printer 644", host: "10.0.0.7", port: 9100, destination: "Receipt_printer_644" };

  it("lease at once with nothing sent to the agent, queue a second session for the same printer, and print through the Mac", async () => {
    const { macId } = await join(mintJoinCode().code);
    await hello(macId, report({ network: [printer, { kind: "till", name: "Test iPhone", model: "iPhone 15", id: "T1", state: "paired" }] }), []);
    const card = (await poolView()).macs.find((m) => m.id === macId)!;
    expect(card.network).toEqual([
      { kind: "printer", name: "Receipt printer 644", model: null, clientId: null },
      { kind: "till", name: "Test iPhone", model: "iPhone 15", clientId: null },
    ]);
    const { clientId, sessionIds: [sessionA, sessionB] } = await clientWithSessions("Printer fixture client 644", 2);
    await serveDevice(macId, printer, clientId);

    const first = await requestPrinter(sessionA, "receipt printer 644");
    expect(first).toMatchObject({ kind: "printer", state: "leased", macId, result: { printer: "Receipt printer 644", ways: ["lp", "raw"] } });
    expect(await requestPrinter(sessionA, "Receipt printer 644")).toMatchObject({ id: first.id });
    expect(await poll(macId, 0)).toEqual([]);

    const second = await requestPrinter(sessionB, "Receipt printer 644");
    expect(second.state).toBe("queued");
    const waiting = (await poolView()).macs.find((m) => m.id === macId)!.waiting;
    expect(waiting).toEqual([expect.objectContaining({ id: second.id, line: "next for Receipt printer 644" })]);
    await expect(printOn(sessionB, { text: "x" })).rejects.toThrow(/no printer leased/);

    const printing = printOn(sessionA, { text: "TEST RECEIPT", title: "AFK-644" });
    let task: { type: string; taskId?: string; action?: string; args?: Record<string, unknown> } | undefined;
    for (let i = 0; i < 20 && !task; i++) {
      task = (await poll(macId, 0)).find((c) => c.type === "task") as typeof task;
      if (!task) await new Promise((r) => setTimeout(r, 5));
    }
    expect(task).toMatchObject({ action: "print", args: { way: "lp", destination: "Receipt_printer_644", title: "AFK-644", copies: 1 } });
    expect(Buffer.from(String(task!.args!.data), "base64").toString()).toBe("TEST RECEIPT\n");
    // Only the Mac it was asked of answers it (AFK-1095): another joined Mac's answer is refused, and the print still waits.
    expect(reportTask("another-mac", task!.taskId!, { ok: false, error: "not mine" })).toBe("not-yours");
    expect(reportTask(macId, task!.taskId!, { ok: true, result: { request: "Receipt_printer_644-1" } })).toBe("taken");
    expect(reportTask(macId, task!.taskId!, { ok: true })).toBe("unknown");
    expect(await printing).toMatchObject({ lease: first.id, way: "lp", bytes: 13, request: "Receipt_printer_644-1" });

    expect(await closePrinter(sessionA)).toEqual(["Receipt printer 644"]);
    expect(await getMacJob(first.id)).toMatchObject({ state: "released" });
    await new Promise((r) => setTimeout(r, 10));
    expect(await getMacJob(second.id)).toMatchObject({ state: "leased", macId });
    await stopPrinters(sessionB);
    expect(await getMacJob(second.id)).toMatchObject({ state: "released" });
  });

  it("refuses more copies than a print takes in words, never printing fewer unsaid (AFK-8995)", async () => {
    const { macId } = await join(mintJoinCode().code);
    await hello(macId, report({ network: [{ kind: "printer", name: "Copies 8995", destination: "Copies_8995" }] }), []);
    const { clientId, sessionIds: [session] } = await clientWithSessions("Printer fixture client 8995");
    await serveDevice(macId, { kind: "printer", name: "Copies 8995" }, clientId);
    await requestPrinter(session, "Copies 8995");
    await expect(printOn(session, { text: "x", copies: 11 })).rejects.toThrow("copies is a whole number from 1 to 10");
    await expect(printOn(session, { text: "x", copies: 0 })).rejects.toThrow("copies is a whole number from 1 to 10");
    await stopPrinters(session);
  });

  it("says on each printer lease, and in what a print answers, where a Mac refused to fence the session's simulators to its printers (AFK-8995)", async () => {
    const { macId } = await join(mintJoinCode().code);
    const fenced = { kind: "printer" as const, name: "Fenced 8995", host: "10.0.0.9", port: 9100, destination: "Fenced_8995" };
    await hello(macId, report({ network: [fenced], leaseUsers: true }), []);
    const { clientId, sessionIds: [session] } = await clientWithSessions("Printer fixture client 8995");
    await serveDevice(macId, fenced, clientId);
    const lease = await requestPrinter(session, "Fenced 8995");
    const sim = await submit({ kind: "simulator", sessionId: session, label: "Simulator · iPhone 17", needs: { deviceType: "iPhone 17", mac: macId }, spec: {} });
    expect(await poll(macId, 0)).toEqual([{ type: "run", job: expect.objectContaining({ id: sim.id }) }]);
    await reportJob(macId, { jobId: sim.id, state: "leased", result: { udid: "U8995", port: 10882 } });
    const fenceTask = async () => {
      for (let i = 0; i < 50; i++) {
        const t = (await poll(macId, 0)).find((c) => c.type === "task" && c.action === "fence") as { taskId: string; args: Record<string, unknown> } | undefined;
        if (t) return t;
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error("no fence task");
    };
    const t = await fenceTask();
    expect(t.args).toEqual({ sessionId: session, printers: [{ host: "10.0.0.9", port: 9100 }] });
    expect(reportTask(macId, t.taskId, { ok: false, error: "allow takes at most 64 hosts" })).toBe("taken");
    const told = async () => {
      for (let i = 0; i < 50; i++) {
        const fence = (await getMacJob(lease.id))?.result?.fence;
        if (fence) return fence;
        await new Promise((r) => setTimeout(r, 5));
      }
      return undefined;
    };
    const words = "the session's simulators can't reach its printers, so an app on one can't print: MacBook Pro: allow takes at most 64 hosts";
    expect(await told()).toBe(words);
    expect((await getMacJob(lease.id))?.result).toMatchObject({ printer: "Fenced 8995" });

    // What a print answers carries it, so the session is told where it prints.
    const printed = async () => {
      const printing = printOn(session, { text: "x" });
      for (let i = 0; i < 50; i++) {
        const p = (await poll(macId, 0)).find((c) => c.type === "task" && c.action === "print") as { taskId: string } | undefined;
        if (p) {
          expect(reportTask(macId, p.taskId, { ok: true, result: { request: "Fenced_8995-1" } })).toBe("taken");
          return printing;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error("no print task");
    };
    expect(await printed()).toMatchObject({ lease: lease.id, request: "Fenced_8995-1", fence: words });

    // A later fence the Mac takes clears it, on the lease and in what a print answers.
    const again = await submit({ kind: "simulator", sessionId: session, label: "Simulator · iPhone 17", needs: { deviceType: "iPhone 17", mac: macId }, spec: {} });
    await stopJob(sim.id);
    await reportJob(macId, { jobId: sim.id, state: "released" });
    for (let i = 0; i < 50 && (await getMacJob(again.id))?.state !== "running"; i++) await new Promise((r) => setTimeout(r, 5));
    await reportJob(macId, { jobId: again.id, state: "leased", result: { udid: "U8995", port: 10882 } });
    const t2 = await fenceTask();
    expect(reportTask(macId, t2.taskId, { ok: true, result: { fenced: 1 } })).toBe("taken");
    const cleared = async () => {
      for (let i = 0; i < 50; i++) {
        if ((await getMacJob(lease.id))?.result?.fence === undefined) return true;
        await new Promise((r) => setTimeout(r, 5));
      }
      return false;
    };
    expect(await cleared()).toBe(true);
    expect(await printed()).not.toHaveProperty("fence");
    await stopPrinters(session);
    await stopJob(again.id);
  });

  it("refuses a raw print on a printer with no socket, and a printer no Mac reaches", async () => {
    const { macId } = await join(mintJoinCode().code);
    await hello(macId, report({ network: [{ kind: "printer", name: "AirPrint only 644", destination: "AirPrint_only_644" }] }), []);
    const { clientId, sessionIds: [sessionC] } = await clientWithSessions("Printer fixture client 644");
    await serveDevice(macId, { kind: "printer", name: "AirPrint only 644" }, clientId);
    await requestPrinter(sessionC, "AirPrint only 644");
    await expect(printOn(sessionC, { text: "x", raw: true })).rejects.toThrow(/takes no raw prints/);
    await expect(requestPrinter(sessionC, "Kitchen 644")).rejects.toThrow(/none has a printer named Kitchen 644/);
    await stopPrinters(sessionC);
  });
});

describe("the client a till or printer serves (AFK-4143)", () => {
  const till = { kind: "till" as const, name: "Front till 4143", model: "iPhone 15", id: "T4143", state: "paired" };
  const printer = { kind: "printer" as const, name: "Kitchen printer 4143", host: "10.0.0.9", port: 9100 };
  const served = async (macId: string) => (await poolView()).macs.find((m) => m.id === macId)!.network.map((d) => [d.name, d.clientId]);

  it("is set and cleared on one Mac by the device's kind and name, and the same name on another Mac stays unassigned", async () => {
    const one = (await join(mintJoinCode().code)).macId;
    const two = (await join(mintJoinCode().code)).macId;
    await hello(one, report({ network: [till, printer] }), []);
    await hello(two, report({ name: "Second Mac", network: [till] }), []);
    const client = await createClient("Fixture client 4143");
    expect(await served(one)).toEqual([["Front till 4143", null], ["Kitchen printer 4143", null]]);

    expect(await serveDevice(one, { kind: "till", name: "front TILL 4143" }, client.id)).toMatchObject({ device: { name: "Front till 4143" }, before: null });
    expect(await serveDevice(one, { kind: "printer", name: "Kitchen printer 4143" }, client.id)).toMatchObject({ before: null });
    expect(await served(one)).toEqual([["Front till 4143", client.id], ["Kitchen printer 4143", client.id]]);
    expect(await served(two)).toEqual([["Front till 4143", null]]);
    expect((await poolView()).clients).toContainEqual({ id: client.id, name: "Fixture client 4143" });

    // A hello that reports the device again keeps whose it is.
    await hello(one, report({ network: [till, printer] }), []);
    expect(await served(one)).toEqual([["Front till 4143", client.id], ["Kitchen printer 4143", client.id]]);

    expect(await serveDevice(one, { kind: "till", name: "Front till 4143" }, null)).toMatchObject({ before: client.id });
    expect(await served(one)).toEqual([["Front till 4143", null], ["Kitchen printer 4143", client.id]]);
  });

  it("is refused for a device the Mac doesn't have, a kind it isn't, a client there is none of, and a Mac not in the pool", async () => {
    const macId = (await join(mintJoinCode().code)).macId;
    await hello(macId, report({ network: [till] }), []);
    const client = await createClient("Second fixture client 4143");
    expect(await serveDevice(macId, { kind: "printer", name: "Front till 4143" }, client.id)).toEqual({ refused: "MacBook Pro has no printer named Front till 4143" });
    expect(await serveDevice(macId, { kind: "till", name: "Back till" }, client.id)).toEqual({ refused: "MacBook Pro has no till named Back till" });
    expect(await serveDevice(macId, { kind: "till", name: "Front till 4143" }, "no-such-client")).toEqual({ refused: "no such client" });
    expect(await serveDevice("no-such-mac", { kind: "till", name: "Front till 4143" }, client.id)).toEqual({ refused: "no such Mac in the pool" });
    expect(await served(macId)).toEqual([["Front till 4143", null]]);
  });

  it("reads each of several settings made at once as before the next, never the same before twice", async () => {
    const macId = (await join(mintJoinCode().code)).macId;
    await hello(macId, report({ network: [till] }), []);
    const clients = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => createClient(`Concurrent fixture client 4143 ${i}`)));
    const befores = await Promise.all(clients.map((c) => setDeviceClient(macId, "till", "Front till 4143", c.id)));
    const [now] = (await served(macId)).map(([, clientId]) => clientId);
    // The settings took turns: one read none, each other read a different one's write, and the last write stands.
    expect(befores.filter((b) => b === null)).toHaveLength(1);
    expect(new Set(befores).size).toBe(clients.length);
    expect(befores).not.toContain(now);
  });
});

describe("a till or printer serves its client's sessions alone (AFK-4143)", () => {
  const tag = () => Math.random().toString(36).slice(2, 8);
  const tillNamed = (name: string) => ({ kind: "till" as const, name, model: "iPhone 11", id: `ID-${name}`, state: "paired" });
  const printerNamed = (name: string) => ({ kind: "printer" as const, name, host: "10.0.0.11", port: 9100 });
  const refusal = /serves no client this session works for: which client each (till|printer) serves is a person's setting on Settings › Macs/;

  /** One Mac with a till and a printer serving each of two clients, and a till nobody has set. */
  async function shop() {
    const t = tag();
    const names = { ourTill: `Our till ${t}`, theirTill: `Their till ${t}`, nobodysTill: `Nobody's till ${t}`, ourPrinter: `Our printer ${t}`, theirPrinter: `Their printer ${t}` };
    const macId = (await join(mintJoinCode().code)).macId;
    await hello(macId, report({ network: [tillNamed(names.ourTill), tillNamed(names.theirTill), tillNamed(names.nobodysTill), printerNamed(names.ourPrinter), printerNamed(names.theirPrinter)] }), []);
    const ours = await clientWithSessions("Our fixture client 4143", 2);
    const theirs = await clientWithSessions("Their fixture client 4143");
    await serveDevice(macId, { kind: "till", name: names.ourTill }, ours.clientId);
    await serveDevice(macId, { kind: "printer", name: names.ourPrinter }, ours.clientId);
    await serveDevice(macId, { kind: "till", name: names.theirTill }, theirs.clientId);
    await serveDevice(macId, { kind: "printer", name: names.theirPrinter }, theirs.clientId);
    return { macId, names, ours, theirs, us: ours.sessionIds[0], them: theirs.sessionIds[0] };
  }

  it("refuses a session a till and a printer that serve another client, as it refuses one that isn't there, and leases it those that serve its own", async () => {
    const { names, us, them } = await shop();
    const theirTill = await requestTill(us, names.theirTill).then(() => "", (e: Error) => e.message);
    const noTill = await requestTill(us, `No till ${tag()}`).then(() => "", (e: Error) => e.message);
    const theirPrinter = await requestPrinter(us, names.theirPrinter).then(() => "", (e: Error) => e.message);
    for (const [why, kind] of [[theirTill, "till"], [noTill, "till"], [theirPrinter, "printer"]] as const) {
      expect(why).toMatch(new RegExp(`^no Mac can take this: none has a ${kind} named .*; the pool has .*; which client each ${kind} serves is a person's setting on Settings › Macs$`));
      // What the pool is said to have is the asker's alone.
      const has = why.slice(why.indexOf("; the pool has "));
      expect(has).toContain(`the till ${names.ourTill}`);
      expect(has).toContain(`the printer ${names.ourPrinter}`);
      for (const other of [names.theirTill, names.nobodysTill, names.theirPrinter]) expect(has).not.toContain(other);
    }
    expect(theirTill.replace(names.theirTill, "X")).toBe(noTill.replace(/No till \w+/, "X"));

    expect(await requestTill(us, names.ourTill)).toMatchObject({ kind: "till", state: "leased", result: { till: names.ourTill } });
    expect(await requestPrinter(us, names.ourPrinter)).toMatchObject({ kind: "printer", state: "leased", result: { printer: names.ourPrinter } });
    expect(await requestTill(them, names.theirTill)).toMatchObject({ state: "leased" });
    expect(await requestPrinter(them, names.theirPrinter)).toMatchObject({ state: "leased" });

    // The pick lists and what close_till and close_printer list beside "you hold no till" are the asker's alone.
    const mine = (xs: { name: string }[]) => xs.map((x) => x.name).filter((n) => n.endsWith(names.ourTill.slice(-6)));
    expect(mine(await poolTills(us))).toEqual([names.ourTill]);
    expect(mine(await poolPrinters(us))).toEqual([names.ourPrinter]);
    expect(mine(await poolTills(them))).toEqual([names.theirTill]);
    expect(await closeTill(us)).toEqual([names.ourTill]);
    expect(await closePrinter(us)).toEqual([names.ourPrinter]);
    await stopPrinters(them);
  });

  it("serves nobody a till nobody has set, and nothing to a session whose client can't be read", async () => {
    const { names, us, them } = await shop();
    for (const session of [us, them]) await expect(requestTill(session, names.nobodysTill)).rejects.toThrow(/none has a till named/);
    await expect(requestTill("no-such-session", names.ourTill)).rejects.toThrow(/none has a till named/);
    await expect(requestPrinter("no-such-session", names.ourPrinter)).rejects.toThrow(/none has a printer named/);
    expect(await poolTills("no-such-session")).toEqual([]);
  });

  it("refuses every act on a leased till or printer once it serves another client, and the sweep then ends the lease", async () => {
    const { macId, names, us, theirs } = await shop();
    const till = await requestTill(us, names.ourTill);
    const printer = await requestPrinter(us, names.ourPrinter);
    const build = await createMacJob({ kind: "build", sessionId: us, todoRef: null, label: "Build · Shop", needs: {}, spec: { ...BUILD } });
    await updateMacJob(build.id, { state: "done", result: { app: "/tmp/Shop.app", signedAs: "Apple Development" } });
    // Set in the store alone, as a change of owner landing between a lease and its next act would read.
    await setDeviceClient(macId, "till", names.ourTill, theirs.clientId);
    await setDeviceClient(macId, "printer", names.ourPrinter, theirs.clientId);

    await expect(onTill(us, { op: "apps" })).rejects.toThrow(refusal);
    await expect(onTill(us, { op: "launch", bundleId: "com.example.shop" })).rejects.toThrow(refusal);
    await expect(tillScreenshot(us)).rejects.toThrow(refusal);
    await expect(tillStill((await getMacJob(till.id))!)).rejects.toThrow(refusal);
    await expect(installBuild(us, build.id, till.id)).rejects.toThrow(refusal);
    const screen = await tillScreen(new Request("http://hub/x"), { params: Promise.resolve({ id: us, lease: till.id }) });
    expect(screen.status).toBe(502);
    expect((await screen.json()).error).toMatch(refusal);
    await expect(printOn(us, { text: "x" })).rejects.toThrow(refusal);

    await sweepMacService();
    expect(await getMacJob(till.id)).toMatchObject({ state: "released", error: expect.stringMatching(refusal) });
    expect(await getMacJob(printer.id)).toMatchObject({ state: "released", error: expect.stringMatching(refusal) });
  });

  it("ends, at a change of owner, the leases and the places in line it refuses, and leases the new owner's session", async () => {
    const { macId, names, ours: { sessionIds: [first, second] }, them, theirs } = await shop();
    const held = await requestTill(first, names.ourTill);
    const waiting = await requestTill(second, names.ourTill);
    expect(waiting.state).toBe("queued");
    await serveDevice(macId, { kind: "till", name: names.ourTill }, theirs.clientId);
    expect(await getMacJob(held.id)).toMatchObject({ state: "released", error: expect.stringMatching(refusal) });
    expect(await getMacJob(waiting.id)).toMatchObject({ state: "cancelled", error: expect.stringMatching(refusal) });
    expect(await requestTill(them, names.ourTill)).toMatchObject({ state: "leased", macId });
    await stopPrinters(them);
  });

  it("ends, at the first sweep, a lease an older afk made of a device nobody set, and leaves one for a device no Mac lists waiting", async () => {
    const { macId, names, us } = await shop();
    const old = await createMacJob({ kind: "till", sessionId: us, todoRef: null, label: "Till", needs: { till: names.nobodysTill }, spec: { sessionId: us } });
    await updateMacJob(old.id, { state: "leased", macId, startedAt: new Date().toISOString() });
    const queued = await createMacJob({ kind: "printer", sessionId: us, todoRef: null, label: "Printer", needs: { printer: names.theirPrinter }, spec: { sessionId: us } });
    const gone = await createMacJob({ kind: "till", sessionId: us, todoRef: null, label: "Till", needs: { till: `Unpaired till ${tag()}` }, spec: { sessionId: us } });
    await sweepMacService();
    expect(await getMacJob(old.id)).toMatchObject({ state: "released", error: expect.stringMatching(refusal) });
    expect(await getMacJob(queued.id)).toMatchObject({ state: "cancelled", error: expect.stringMatching(refusal) });
    expect(await getMacJob(gone.id)).toMatchObject({ state: "queued" });
    await stopJob(gone.id);
  });

  it("places a lease on the Mac whose device of that name serves the session, not on one where it is unassigned", async () => {
    const name = `Shared till ${tag()}`;
    const unset = (await join(mintJoinCode().code)).macId;
    const set = (await join(mintJoinCode().code)).macId;
    await hello(unset, report({ network: [tillNamed(name)] }), []);
    await hello(set, report({ name: "Second Mac", network: [tillNamed(name)] }), []);
    const { clientId, sessionIds: [session] } = await clientWithSessions("Placed fixture client 4143");
    await serveDevice(set, { kind: "till", name }, clientId);
    expect(await requestTill(session, name)).toMatchObject({ state: "leased", macId: set });
    await closeTill(session);
  });
});

describe("a task handed as its agent restarts (AFK-1794)", () => {
  const discard = (macId: string) => askMac(macId, "discard", { jobId: "j-1794", udid: "U-1794", set: null }, 5_000);

  it("hands nothing to a dead agent's held poll once the new agent says hello, and the task to the new one", async () => {
    const macId = await joined();
    const dead = poll(macId, 20_000);
    await new Promise((r) => setTimeout(r, 20));
    await hello(macId, report(), []);
    expect(await dead).toEqual([]);
    const asked = discard(macId);
    const [task] = await poll(macId, 0, []);
    expect(task).toMatchObject({ type: "task", action: "discard" });
    reportTask(macId, (task as { taskId: string }).taskId, { ok: true, result: { discarded: true } });
    expect(await asked).toEqual({ discarded: true });
  });

  it("hands the new agent a task a dead poll took, and fails it only once the agent held it and no longer does (AFK-4589)", async () => {
    const macId = await joined();
    const dead = poll(macId, 20_000);
    await new Promise((r) => setTimeout(r, 20));
    const asked = discard(macId);
    const [took] = await dead;
    await hello(macId, report(), []);
    const [again] = await poll(macId, 0, []);
    expect(again).toEqual(took);
    const taskId = (again as { taskId: string }).taskId;
    expect(await poll(macId, 0, [taskId])).toEqual([]);
    expect(await poll(macId, 0, [])).toEqual([]);
    await expect(asked).rejects.toThrow(/the Mac's agent restarted before it ran this discard, and lost it/);
  });

  it("waits as before for an agent whose poll lists no tasks", async () => {
    const macId = await joined();
    const asked = discard(macId);
    const [task] = await poll(macId, 0);
    expect(await poll(macId, 0)).toEqual([]);
    reportTask(macId, (task as { taskId: string }).taskId, { ok: true, result: { discarded: false } });
    expect(await asked).toEqual({ discarded: false });
  });
});
