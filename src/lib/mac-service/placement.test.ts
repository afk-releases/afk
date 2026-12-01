import { describe, expect, it } from "vitest";
import { lacks, macState, ordinal, place, placeInLine, waitingFor, whyNoMacCanTake } from "./placement";
import type { Mac, MacJob } from "./types";

/** Where each job runs (AFK-646). */

const NOW = Date.parse("2026-10-09T12:00:00Z");

function mac(over: Partial<Mac>): Mac {
  return {
    id: "m5",
    name: "MacBook Pro",
    model: null,
    memoryGb: 48,
    host: "127.0.0.1",
    local: true,
    agentVersion: null,
    buildSlots: 2,
    simSlots: 2,
    xcodes: [{ version: "26.3" }],
    runtimes: [{ platform: "iOS", version: "26.2" }],
    deviceTypes: ["iPhone 17", "iPad Pro 13-inch (M5)"],
    devices: [{ udid: "AAAA", name: "Till", state: "Shutdown" }],
    network: [],
    roles: ["vm", "simulator", "device", "peripheral"],
    leaseUsers: false,
    guest: false,
    unready: null,
    draining: false,
    joinedAt: "2026-10-09T00:00:00Z",
    lastSeenAt: new Date(NOW - 5_000).toISOString(),
    forgottenAt: null,
    ...over,
  };
}

let n = 0;
function job(over: Partial<MacJob>): MacJob {
  n++;
  return {
    id: `j${n}`,
    kind: "simulator",
    sessionId: "s",
    todoRef: "SHOP-1",
    label: "Simulator · iPhone 17",
    needs: {},
    spec: {},
    state: "queued",
    macId: null,
    createdAt: new Date(NOW + n).toISOString(),
    startedAt: null,
    endedAt: null,
    dispatchedAt: null,
    stopRequestedAt: null,
    result: null,
    log: null,
    error: null,
    ...over,
  };
}

describe("a Mac's state", () => {
  it("is connected while it polls, draining when told, offline a minute after its last poll", () => {
    expect(macState(mac({}), NOW)).toBe("connected");
    expect(macState(mac({ draining: true }), NOW)).toBe("draining");
    expect(macState(mac({ lastSeenAt: new Date(NOW - 61_000).toISOString() }), NOW)).toBe("offline");
  });
});

describe("what a Mac can take", () => {
  it("is matched on Xcode by prefix, runtime, device type and device", () => {
    expect(lacks(mac({}), "build", { xcode: "26" })).toEqual([]);
    expect(lacks(mac({}), "build", { xcode: "16.4" })).toEqual(["Xcode 16.4"]);
    expect(lacks(mac({}), "simulator", { runtime: "iOS 26.2", deviceType: "iphone 17" })).toEqual([]);
    expect(lacks(mac({}), "simulator", { device: "Till" })).toEqual([]);
    expect(lacks(mac({}), "simulator", { device: "Bar till 2" })).toEqual(["a device named Bar till 2"]);
  });

  it("is refused at once where no Mac in the pool could ever take it, saying what the pool has", () => {
    expect(whyNoMacCanTake([mac({})], "build", { xcode: "16.4" })).toBe(
      "no Mac can take this: none has Xcode 16.4; the pool has Xcode 26.3, iOS 26.2 on MacBook Pro",
    );
    expect(whyNoMacCanTake([], "build", {})).toMatch(/no Mac is in afk's pool/);
    // A branch's agent runs only in a VM (AFK-1683): a VM host whose image carries the host's own Xcode lists both
    // (AFK-5063), and one with the VM role whose builds run on the host lists no image.
    const host = { version: "26.5", path: "/Applications/Xcode.app", selected: true };
    const vmHost = mac({ roles: ["vm", "simulator"], xcodes: [host, { version: "26.5", path: "tart:afk-xcode-26.5", selected: false }] });
    expect(lacks(vmHost, "agent", {})).toEqual([]);
    expect(whyNoMacCanTake([vmHost], "agent", {})).toBeNull();
    expect(whyNoMacCanTake([mac({ roles: ["vm", "simulator"], xcodes: [host] })], "agent", {})).toBe(
      "no Mac can take this: none has a VM image, since a branch's agent runs only in a VM; the pool has Xcode 26.5, iOS 26.2 on MacBook Pro",
    );
    expect(whyNoMacCanTake([mac({ name: "M4", xcodes: [host, { version: "26.5", path: "tart:afk-xcode-26.5" }] })], "build", { xcode: "27" })).toMatch(
      /the pool has Xcode 26\.5, iOS 26\.2 on M4$/,
    );
    // Offline or busy does not count: it waits.
    expect(whyNoMacCanTake([mac({ lastSeenAt: null })], "build", { xcode: "26.3" })).toBeNull();
  });
});

/** Every till and printer serves the lease's session, as the coordinator's reading says (AFK-4143). */
const SERVED = () => true;

describe("placing the queue", () => {
  it("fills free slots in order, and a second lease past them waits", () => {
    const jobs = [job({}), job({}), job({})];
    expect(place([mac({})], jobs, NOW)).toEqual([
      { jobId: jobs[0].id, macId: "m5" },
      { jobId: jobs[1].id, macId: "m5" },
    ]);
    expect(placeInLine(jobs[2], jobs)).toBe(3);
  });

  it("counts what is already running or leased, kind by kind", () => {
    const running = [job({ state: "leased", macId: "m5" }), job({ state: "leased", macId: "m5" })];
    const build = job({ kind: "build" });
    const lease = job({});
    expect(place([mac({})], [...running, lease, build], NOW)).toEqual([{ jobId: build.id, macId: "m5" }]);
    expect(placeInLine(lease, [...running, lease, build])).toBe(1);
  });

  it("places nothing on a Mac draining or offline", () => {
    expect(place([mac({ draining: true })], [job({})], NOW)).toEqual([]);
    expect(place([mac({ lastSeenAt: null })], [job({})], NOW)).toEqual([]);
  });

  it("prefers the warm Mac, then the one with most free", () => {
    const mini = mac({ id: "mini", name: "Mac mini", simSlots: 4 });
    expect(place([mac({}), mini], [job({})], NOW)).toEqual([expect.objectContaining({ macId: "mini" })]);
    expect(place([mac({}), mini], [job({ needs: { preferMac: "m5" } })], NOW)).toEqual([expect.objectContaining({ macId: "m5" })]);
  });

  it("lets a job another Mac can take pass one waiting for a busy Mac", () => {
    const old = mac({ id: "old", name: "Old", xcodes: [{ version: "16.4" }], simSlots: 1 });
    const waiting = job({ needs: { xcode: "16.4" } });
    const busy = job({ state: "leased", macId: "old" });
    const next = job({});
    expect(place([old, mac({})], [busy, waiting, next], NOW)).toEqual([{ jobId: next.id, macId: "m5" }]);
  });
});

describe("a role its Mac can't run now (AFK-2550)", () => {
  it("takes none of its jobs, which wait for it as for a Mac offline, while its other roles still do; an agent that never said is placed as before", () => {
    const vmDown = mac({ id: "vm", name: "VM host", buildSlots: 0, unready: { vm: "its VM runner (/Users/Shared/afk-vm/runner.sock) does not answer" } });
    const build = job({ kind: "build" });
    const lease = job({});
    expect(place([vmDown], [build, lease], NOW)).toEqual([{ jobId: lease.id, macId: "vm" }]);
    // Its zero build slots are the role's, so the build waits rather than being refused.
    expect(whyNoMacCanTake([vmDown], "build", {})).toBeNull();
    expect(whyNoMacCanTake([mac({ buildSlots: 0 })], "build", {})).toMatch(/none has a build slot/);
    // Another Mac that can run it takes the build.
    expect(place([vmDown, mac({ id: "other", name: "Other" })], [build], NOW)).toEqual([{ jobId: build.id, macId: "other" }]);
    expect(place([mac({ unready: null })], [build], NOW)).toEqual([{ jobId: build.id, macId: "m5" }]);
  });
});

describe("a Mac that isn't a board's own and runs no root helper (AFK-9550)", () => {
  it("takes no build, test, agent or simulator job, whatever its roles and slots say, and they wait for another Mac; its tills and printers are placed as before", () => {
    const network = [
      { kind: "printer" as const, name: "Receipt printer", host: "10.0.0.7", port: 9100 },
      { kind: "till" as const, name: "Shop spare", model: "iPhone 11", id: "E145B21B-ECED-564E-8707-0DA09DC5FC8A", state: "paired" },
    ];
    const bare = mac({ id: "bare", name: "Laptop", local: false, leaseUsers: false, unready: {}, network });
    const build = job({ kind: "build" });
    const test = job({ kind: "test" });
    const agent = job({ kind: "agent" });
    const lease = job({});
    expect(place([bare], [build, test, agent, lease], NOW)).toEqual([]);
    // They wait rather than being refused, as for a role that can't run now.
    expect(whyNoMacCanTake([bare], "build", {})).toBeNull();
    expect(whyNoMacCanTake([bare], "simulator", {})).toBeNull();
    // A helper Mac and a board's own Mac take them as before.
    const helper = mac({ id: "helper", name: "Rented", local: false, leaseUsers: true });
    expect(place([bare, helper], [build, lease], NOW)).toEqual([
      { jobId: build.id, macId: "helper" },
      { jobId: lease.id, macId: "helper" },
    ]);
    // So does a Do's environment's agent in its throwaway VM, a guest by this board's record of its join.
    expect(place([mac({ id: "vm-guest", local: false, leaseUsers: false, guest: true })], [build, lease], NOW)).toEqual([
      { jobId: build.id, macId: "vm-guest" },
      { jobId: lease.id, macId: "vm-guest" },
    ]);
    expect(place([mac({ local: true, leaseUsers: false })], [build, lease], NOW)).toEqual([
      { jobId: build.id, macId: "m5" },
      { jobId: lease.id, macId: "m5" },
    ]);
    const till = job({ kind: "till", needs: { till: "Shop spare" } });
    const printer = job({ kind: "printer", needs: { printer: "Receipt printer" } });
    expect(place([bare], [till, printer], NOW, SERVED)).toEqual([
      { jobId: till.id, macId: "bare" },
      { jobId: printer.id, macId: "bare" },
    ]);
  });
});

describe("a Mac whose WebDriverAgent can't start (AFK-5012)", () => {
  it("takes no lease asking for Appium, which waits for it or goes to another Mac, while its other leases and builds are placed as before", () => {
    const noWda = mac({ id: "wda", name: "Rented", unready: { appium: "WebDriverAgent didn't start on this boot" } });
    const appium = job({ spec: { appium: true } });
    const plain = job({});
    const build = job({ kind: "build" });
    expect(place([noWda], [appium, plain, build], NOW)).toEqual([
      { jobId: plain.id, macId: "wda" },
      { jobId: build.id, macId: "wda" },
    ]);
    // It waits rather than being refused: the Mac can take it once its Appium can run.
    expect(whyNoMacCanTake([noWda], "simulator", {})).toBeNull();
    expect(place([noWda, mac({ id: "ok", name: "Healthy" })], [appium], NOW)).toEqual([{ jobId: appium.id, macId: "ok" }]);
    // A healthy Mac, and one whose agent never said, take Appium leases as before.
    expect(place([mac({ unready: {} })], [appium], NOW)).toEqual([{ jobId: appium.id, macId: "m5" }]);
    expect(place([mac({ unready: null })], [appium], NOW)).toEqual([{ jobId: appium.id, macId: "m5" }]);
  });
});

describe("printer leases (AFK-644)", () => {
  const hp = { kind: "printer" as const, name: "HP ENVY 4520 series [134B7B]", destination: "HP_ENVY_4520_series_134B7B_" };
  const tm = { kind: "printer" as const, name: "Receipt printer", host: "10.0.0.7", port: 9100 };
  const lease = (printer: string, over: Partial<MacJob> = {}) => job({ kind: "printer", label: `Printer · ${printer}`, needs: { printer }, ...over });

  it("go to a Mac that reaches the printer, by its name in any case, and take none of its slots", () => {
    const far = mac({ id: "mini", name: "Mac mini" });
    const near = mac({ network: [hp], buildSlots: 0, simSlots: 0 });
    const j = lease("hp envy 4520 series [134B7B]");
    expect(lacks(near, "printer", j.needs)).toEqual([]);
    expect(lacks(far, "printer", j.needs)).toEqual(["a printer named hp envy 4520 series [134B7B] on its network"]);
    expect(place([far, near], [j], NOW, SERVED)).toEqual([{ jobId: j.id, macId: "m5" }]);
  });

  it("hold the printer for one session at a time across the pool, while another printer is free", () => {
    const m5 = mac({ network: [hp, tm] });
    const mini = mac({ id: "mini", name: "Mac mini", network: [hp] });
    const held = lease(hp.name, { state: "leased", macId: "m5" });
    const waiting = lease(hp.name);
    const other = lease(tm.name);
    expect(place([m5, mini], [held, waiting, other], NOW, SERVED)).toEqual([{ jobId: other.id, macId: "m5" }]);
    const second = lease(hp.name);
    const queue = [held, waiting, other, second];
    expect(placeInLine(second, queue)).toBe(2);
    expect(placeInLine(other, queue)).toBe(1);
    expect(waitingFor(second)).toBe(hp.name);
    // Two asking at once: the first takes it, the second waits.
    const a = lease(tm.name);
    const b = lease(tm.name);
    expect(place([m5], [a, b], NOW, SERVED)).toEqual([{ jobId: a.id, macId: "m5" }]);
  });

  it("are refused at once for a printer no Mac reaches, naming the ones they do", () => {
    expect(whyNoMacCanTake([mac({ network: [hp] })], "printer", { printer: "Kitchen" })).toBe(
      "no Mac can take this: none has a printer named Kitchen on its network; the pool has Xcode 26.3, iOS 26.2, the printer HP ENVY 4520 series [134B7B] on MacBook Pro",
    );
  });
});

describe("a place in line", () => {
  it("reads as next, 2nd, 3rd, 11th", () => {
    expect([1, 2, 3, 4, 11, 22].map(ordinal)).toEqual(["next", "2nd", "3rd", "4th", "11th", "22nd"]);
  });
});

describe("till leases (AFK-645)", () => {
  const till = { kind: "till" as const, name: "Shop spare", model: "iPhone 11", id: "E145B21B-ECED-564E-8707-0DA09DC5FC8A", state: "paired" };

  it("go to the Mac the till is paired with, by its name or its identifier, and take none of its slots", () => {
    const m5 = mac({ network: [till], simSlots: 1 });
    const other = mac({ id: "m2", name: "Mac mini", network: [] });
    expect(lacks(other, "till", { till: "Shop spare" })).toEqual(["a till named Shop spare paired with it"]);
    expect(lacks(m5, "till", { till: "shop SPARE" })).toEqual([]);
    expect(lacks(m5, "till", { till: till.id })).toEqual([]);
    const sim = job({ kind: "simulator", state: "leased", macId: "m5" });
    const lease = job({ kind: "till", needs: { till: "Shop spare" } });
    expect(place([other, m5], [sim, lease], NOW, SERVED)).toEqual([{ jobId: lease.id, macId: "m5" }]);
  });

  it("are one session's at a time, and a second waits in a line of its own for that till", () => {
    const m5 = mac({ network: [till] });
    const held = job({ kind: "till", needs: { till: "Shop spare" }, state: "leased", macId: "m5" });
    const next = job({ kind: "till", needs: { till: "Shop spare" } });
    const printer = job({ kind: "printer", needs: { printer: "Shop spare" } });
    expect(place([mac({ network: [till, { kind: "printer", name: "Shop spare" }] })], [held, next, printer], NOW, SERVED)).toEqual([{ jobId: printer.id, macId: "m5" }]);
    expect(placeInLine(next, [held, next, printer])).toBe(1);
    expect(waitingFor(next)).toBe("Shop spare");
    expect(whyNoMacCanTake([m5], "till", { till: "Test iPad" })).toMatch(/a till named Test iPad paired with it; the pool has .*the till Shop spare/);
  });
});

describe("whose a till or printer is (AFK-4143)", () => {
  const till = { kind: "till" as const, name: "Shop spare", id: "T1", state: "paired" };

  it("places a device lease nowhere unless the caller says a Mac's device serves it, and only there", () => {
    const m5 = mac({ network: [till] });
    const m2 = mac({ id: "m2", name: "Mac mini", network: [till] });
    const lease = job({ kind: "till", needs: { till: "Shop spare" } });
    const build = job({ kind: "build" });
    expect(place([m5, m2], [lease, build], NOW)).toEqual([{ jobId: build.id, macId: "m5" }]);
    expect(place([m5, m2], [lease], NOW, (_j, m) => m.id === "m2")).toEqual([{ jobId: lease.id, macId: "m2" }]);
  });
});

describe("roles (AFK-1005)", () => {
  it("places each kind of job only on a Mac holding the role it needs", () => {
    const peripheral = mac({ id: "pi", name: "Printer host", roles: ["peripheral"], network: [{ kind: "printer", name: "Receipt", host: "10.0.0.5", port: 9100 }] });
    const sims = mac({ id: "m2", name: "Simulator host", roles: ["simulator"] });
    expect(lacks(peripheral, "simulator", {})).toEqual(["the simulator host role"]);
    expect(lacks(sims, "build", {})).toEqual(["the VM host role"]);
    expect(lacks(sims, "printer", { printer: "Receipt" })).toContain("the peripheral host role");
    expect(lacks(peripheral, "printer", { printer: "Receipt" })).toEqual([]);
    const lease = job({ kind: "simulator" });
    const print = job({ kind: "printer", needs: { printer: "Receipt" } });
    expect(place([peripheral, sims], [lease, print], NOW, SERVED)).toEqual([
      { jobId: lease.id, macId: "m2" },
      { jobId: print.id, macId: "pi" },
    ]);
  });

  it("refuses at once a job no Mac in the pool holds the role for, saying so", () => {
    expect(whyNoMacCanTake([mac({ roles: ["simulator", "peripheral"] })], "build", {})).toBe(
      "no Mac can take this: none has the VM host role; the pool has no VM host",
    );
  });

  it("names in a refusal's pool only the Macs holding the job's role, a VM host's images' Xcodes among them (AFK-11455)", () => {
    const vmHost = mac({
      id: "a8",
      name: "Studio",
      roles: ["vm", "simulator"],
      xcodes: [{ version: "26.5", path: "/Applications/Xcode.app", selected: true }, { version: "26.4.1", path: "tart:afk-xcode-26.4.1", selected: false }],
      runtimes: [],
    });
    const tills = mac({ id: "80", name: "Laptop", roles: ["device", "peripheral"], xcodes: [{ version: "26.6" }], runtimes: [] });
    expect(whyNoMacCanTake([vmHost, tills], "build", { xcode: "26.6" })).toBe(
      "no Mac can take this: none has Xcode 26.6; the pool has Xcode 26.5, Xcode 26.4.1 on Studio",
    );
    expect(whyNoMacCanTake([vmHost, tills], "test", { xcode: "27" })).not.toMatch(/Laptop/);
    expect(whyNoMacCanTake([vmHost, tills], "till", { till: "Shop spare" })).toMatch(/the pool has Xcode 26\.6 on Laptop$/);
  });
});
