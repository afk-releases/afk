import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { MacRunJob } from "../src/lib/mac-service/types.ts";

/**
 * Whether WebDriverAgent can start on this boot (AFK-5012). On a824f20d it
 * didn't for a whole boot, while the hub went on placing Appium leases there.
 * The suite has no simulator or Appium, so the probe is a stand-in that
 * answers as one would; what it decides, and what the hello then says, is
 * the agent's own.
 */

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "afk-wda-")));
process.env.AFK_HOME = path.join(root, "agent-home");
process.env.AFK_MAC_LEASE_POOL = "0";

const agent = await import("./agent.mts");
const { Agent, WdaWatch, bootOf, wdaProblem, wdaProbeDevice, offered, WDA_FAILED, WDA_REPROBE_MS, WDA_RETRY_MS, WDA_PROBE_SESSION } = agent;

/** A Mac whose setup declares the root helper, and whose helper and lease-run answered: one with none takes no build or lease (AFK-9550). */
function asHelperMac(a: InstanceType<typeof agent.Agent>): void {
  a.helperDeclared = () => true;
  a.refreshHelpers = async () => {};
  a.siblings = {
    helper: { hello: { version: agent.HELPER_VERSION, verbs: ["hello", "create", "allow", "size", "reset", "delete", "list", "vmfence", "pasteboard"] } },
    leaseRun: { hello: { version: agent.LEASE_RUN_VERSION, verbs: ["hello", "appium", "inspector", "exec", "simctl"] } },
  };
}

afterAll(() => rmSync(root, { recursive: true, force: true }));

const NOW = Date.parse("2026-11-07T20:00:00Z");
const BOOT = "1730237520";

/** An agent on a host whose leases run as lease users, on `boot`, with a probe that answers `say` in turn. */
function probing(work: string, boot: string | null = BOOT, say: (string | null | Error)[] = []) {
  const a = new Agent({ coordinator: "http://hub.example:1", token: "afkmac.test" }, path.join(__dirname, "agent.mts"));
  asHelperMac(a);
  a.work = work;
  mkdirSync(work, { recursive: true });
  a.helperPlist = path.join(work, "none.plist");
  a.helperSocket = path.join(work, "none.sock");
  a.leaseUsers = {} as never;
  a.boot = boot;
  a.slots = { builds: 1, sims: 2 };
  let probes = 0;
  a.probeWda = async () => {
    const next = say[probes++];
    if (next instanceof Error) throw next;
    return next ?? null;
  };
  return { a, probes: () => probes };
}

const freshWork = () => mkdtempSync(path.join(root, "mac-"));

describe("what the agent learns of WebDriverAgent", () => {
  it("probes on an iPhone the iOS a lease gets by default runs, never simctl's last-listed type", () => {
    // a824f20d's hello on 17 Nov 2026: Xcode 26.5 lists device types newest first, and iOS 26.5 can't run an iPhone 6s Plus.
    const listed = ["iPad Pro 13-inch (M5)", "iPhone 17 Pro", "iPhone 17 Pro Max", "iPhone 16e", "iPhone 11", "iPhone Xs", "iPhone 6s Plus"];
    const supports = (...names: string[]) => names.map((name) => ({ name }));
    const ios26 = { platform: "iOS", version: "26.5", identifier: "iOS-26-5", isAvailable: true, supportedDeviceTypes: supports("iPhone 11", "iPhone 16e", "iPhone 17 Pro Max", "iPhone 17 Pro", "iPad Pro 13-inch (M5)") };
    const ios18 = { platform: "iOS", version: "18.6", identifier: "iOS-18-6", isAvailable: true, supportedDeviceTypes: supports("iPhone Xs", "iPhone 11") };
    const on26 = { type: "iPhone 17 Pro", runtime: "iOS-26-5" };
    expect(wdaProbeDevice([ios26], listed, null)).toEqual(on26);
    expect(wdaProbeDevice([ios18, ios26], listed, null)).toEqual(on26);
    expect(wdaProbeDevice([{ ...ios26, version: "26.10" }, { ...ios18, version: "26.9" }], listed, null)).toEqual(on26);
    expect(wdaProbeDevice([{ ...ios26, isAvailable: false }, ios18], listed, null)).toEqual({ type: "iPhone 11", runtime: "iOS-18-6" });
    expect(wdaProbeDevice([{ ...ios26, platform: "watchOS" }], listed, null)).toBeNull();
    expect(wdaProbeDevice([], listed, null)).toBeNull();
    // iOS 27 beside it (AFK-15312): the probe stays on the default Xcode's iOS, as leases do.
    const ios27 = { ...ios26, version: "27.2", identifier: "iOS-27-2" };
    expect(wdaProbeDevice([ios26, ios27], listed, "26.5")).toEqual(on26);
  });

  it("reads this boot from kern.boottime, as macOS prints it", () => {
    expect(bootOf("kern.boottime: { sec = 1730237520, usec = 412345 } Tue Oct 29 21:32:00 2024")).toBe(BOOT);
    expect(bootOf("{ sec = 1730237520, usec = 0 }")).toBe(BOOT);
    expect(bootOf("")).toBeNull();
  });

  it("knows Appium's two failures to launch WebDriverAgent, and nothing else of its log", () => {
    expect(WDA_FAILED.test("Unable to launch WebDriverAgent. Original error: …")).toBe(true);
    expect(WDA_FAILED.test("Failed to start the preinstalled WebDriverAgent in 25000 ms. The WebDriverAgent might not be properly built")).toBe(true);
    expect(WDA_FAILED.test("[XCUITestDriver] WebDriverAgent successfully started")).toBe(false);
  });

  it("keeps what it learnt for this boot alone, across the agent's own restarts", () => {
    const file = path.join(freshWork(), "wda.json");
    new WdaWatch(file).record(BOOT, "WebDriverAgent didn't start", NOW);
    const again = new WdaWatch(file);
    expect(again.problem(BOOT)).toBe("WebDriverAgent didn't start");
    expect(again.problem("1730999999")).toBeNull();
    expect(again.problem(null)).toBeNull();
  });

  it("says why in Appium's own words, cut, with when it probed", () => {
    expect(wdaProblem("Unable to launch WebDriverAgent.\n  Original error: x", new Date(NOW))).toBe(
      "WebDriverAgent didn't start on a probe at 20:00 UTC (Unable to launch WebDriverAgent. Original error: x); probed again every 30 minutes",
    );
    // Under the 300 characters the hub keeps of a reason.
    expect(wdaProblem("x".repeat(400), new Date(NOW)).length).toBeLessThan(300);
  });
});

describe("the probe and the hello's unready.appium (AFK-5012)", () => {
  it("probes once on a new boot; where WebDriverAgent can't start, says so, and probes again every half hour until it can", async () => {
    const { a, probes } = probing(freshWork(), BOOT, ["WebDriverAgent didn't start on a probe", null]);
    await a.checkWda(NOW);
    expect(probes()).toBe(1);
    expect(a.unready()).toEqual({ appium: "WebDriverAgent didn't start on a probe" });
    // Its other leases are still offered: only Appium waits.
    expect(offered({ builds: 1, sims: 2 }, [], null, a.unready())).toMatchObject({ simSlots: 2, buildSlots: 1 });
    expect(a.checkWda(NOW + 60_000)).toBeNull();
    await a.checkWda(NOW + WDA_REPROBE_MS);
    expect(probes()).toBe(2);
    expect(a.unready()).toEqual({});
    // Healthy now: nothing probes again until a lease fails or the Mac boots again.
    expect(a.checkWda(NOW + 3 * WDA_REPROBE_MS)).toBeNull();
  });

  it("doesn't probe again when the agent restarts on the same boot, and does on the next boot", async () => {
    const work = freshWork();
    await probing(work, BOOT, [null]).a.checkWda(NOW);
    const restarted = probing(work, BOOT);
    expect(restarted.a.checkWda(NOW)).toBeNull();
    expect(restarted.probes()).toBe(0);
    const rebooted = probing(work, "1731000000");
    await rebooted.a.checkWda(NOW);
    expect(rebooted.probes()).toBe(1);
  });

  it("an agent restarted while WebDriverAgent can't start still says so, and probes at once", async () => {
    const work = freshWork();
    await probing(work, BOOT, ["no WDA"]).a.checkWda(NOW);
    const restarted = probing(work, BOOT, ["no WDA still"]);
    expect(restarted.a.unready()).toEqual({ appium: "no WDA" });
    await restarted.a.checkWda(NOW + 1_000);
    expect(restarted.a.unready()).toEqual({ appium: "no WDA still" });
  });

  it("probes after a lease's Appium said WebDriverAgent failed to launch, though not twice in five minutes", async () => {
    const { a, probes } = probing(freshWork(), BOOT, [null, "no WDA"]);
    await a.checkWda(NOW);
    a.wdaFailedAt = NOW + 60_000;
    expect(a.checkWda(NOW + 60_000)).toBeNull();
    await a.checkWda(NOW + WDA_RETRY_MS);
    expect(probes()).toBe(2);
    expect(a.unready().appium).toBe("no WDA");
  });

  it("learns nothing from a probe that failed before Appium's session, such as a device that couldn't be made", async () => {
    const { a, probes } = probing(freshWork(), BOOT, [new Error("simctl create: Invalid device type")]);
    await a.checkWda(NOW);
    expect(probes()).toBe(1);
    expect(a.unready()).toEqual({});
    expect(a.wdaWatch().seen).toBeNull();
  });

  it("probes only with a simulator slot free, only where leases run as lease users, and never on afk's own Mac", async () => {
    const full = probing(freshWork());
    full.a.jobs.set("l1", { kind: "simulator", slot: 0, stop: async () => {} });
    full.a.jobs.set("l2", { kind: "simulator", slot: 1, stop: async () => {} });
    expect(full.a.checkWda(NOW)).toBeNull();
    const noUsers = probing(freshWork());
    noUsers.a.leaseUsers = null;
    expect(noUsers.a.checkWda(NOW)).toBeNull();
    const local = probing(freshWork());
    local.a.local = true;
    expect(local.a.checkWda(NOW)).toBeNull();
    expect(full.probes() + noUsers.probes() + local.probes()).toBe(0);
  });

  it("holds the probe's session as running while it probes, so no hello's `gone` drops its user", async () => {
    let release = () => {};
    const { a } = probing(freshWork());
    a.probeWda = () => new Promise((r) => (release = () => r(null)));
    const p = a.checkWda(NOW);
    expect(a.runs(WDA_PROBE_SESSION)).toBe(true);
    release();
    await p;
    expect(a.runs(WDA_PROBE_SESSION)).toBe(false);
  });

  it("refuses an Appium lease placed before the hub heard, saying why", async () => {
    const { a } = probing(freshWork(), BOOT, ["no WDA"]);
    await a.checkWda(NOW);
    const job = { id: "j1", kind: "simulator", spec: { sessionId: "s-1", deviceType: "iPhone 17", appium: true } } as unknown as MacRunJob;
    await expect(a.lease(job)).rejects.toThrow("this Mac can't run it now: no WDA");
    expect(a.jobs.size).toBe(0);
  });
});
