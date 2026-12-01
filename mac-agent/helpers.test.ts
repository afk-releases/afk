import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { MacRunJob } from "../src/lib/mac-service/types.ts";

/**
 * What a Mac's helpers can do (AFK-2550), and a Mac that declares the root
 * helper never building or leasing as its agent (AFK-2568). The suite has no
 * helper, lease-run or VM runner to restart, so the agent's asks of them are
 * stand-ins that answer as each would: a helper that started again, one from
 * before `hello`, one that isn't there. The first helper host proves them
 * live (AFK-1681, AFK-2390, AFK-2445).
 */

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "afk-helpers-")));
process.env.AFK_HOME = path.join(root, "agent-home");
// No fresh users made ahead: each test's helper holds only the users it names.
process.env.AFK_MAC_LEASE_POOL = "0";
// Where the agent looks for lease-run: empty until a test puts one there.
const leaseTools = path.join(root, "lease-tools");
process.env.AFK_MAC_LEASE_TOOLS = leaseTools;

const agent = await import("./agent.mts");
const helper = await import("./helper.mts");
const leaseRun = await import("./lease-run.mts");
const { Agent, UserPlace, roleProblems, offered } = agent;

afterAll(() => rmSync(root, { recursive: true, force: true }));

const HELPER_HELLO = (startedAt: string) => ({ version: helper.HELPER_VERSION, verbs: [...helper.HELPER_VERBS], startedAt });
const LEASE_RUN_HELLO = { version: leaseRun.LEASE_RUN_VERSION, verbs: [...leaseRun.LEASE_RUN_VERBS] };
const NOT_THERE = Object.assign(new Error("connect ENOENT /var/run/afk-mac-helper.sock"), { code: "ENOENT" });

/**
 * A helper as the agent reaches it: its users in a ledger, and what it was
 * sent. `say` is what it answers `hello` with, or the error asking it gets.
 */
function standInHelper(users: { name: string; uid: number }[] = []) {
  const calls: Record<string, unknown>[] = [];
  const state: { say: unknown } = { say: HELPER_HELLO("2026-10-25T10:00:00.000Z") };
  const fn = async (req: Record<string, unknown>): Promise<unknown> => {
    if (req.verb === "hello") {
      if (state.say instanceof Error) throw state.say;
      return state.say;
    }
    if (state.say instanceof Error) throw state.say;
    calls.push(req);
    if (req.verb === "list") return users.map((u) => ({ ...u, home: path.join(root, "users", u.name), staging: path.join(root, "staging", u.name) }));
    return { ok: true };
  };
  return { fn, calls, state };
}

/** An agent on a Mac whose setup declares the helper: its plist is there, and its socket isn't, as at a boot that beat it. */
function declaredAgent(h: ReturnType<typeof standInHelper>, held: unknown[] = []) {
  const dir = mkdtempSync(path.join(root, "mac-"));
  const a = new Agent({ coordinator: "http://hub.example:1", token: "afkmac.test" }, path.join(__dirname, "agent.mts"));
  a.work = path.join(dir, "mac");
  mkdirSync(a.work, { recursive: true });
  writeFileSync(path.join(a.work, "lease-users.json"), JSON.stringify(held));
  a.helperPlist = path.join(dir, "com.laurence79.afk.mac-helper.plist");
  writeFileSync(a.helperPlist, "<plist/>");
  a.helperSocket = path.join(dir, "none.sock");
  a.askHelper = h.fn as never;
  a.askLeaseRun = async () => LEASE_RUN_HELLO;
  const reports: Record<string, unknown>[] = [];
  a.api = async (route: string, body: unknown) => {
    if (route === "/api/macs/agent/report") reports.push(body as Record<string, unknown>);
    return {};
  };
  return { a, reports };
}

const build = (id: string, spec: Record<string, unknown> = {}): MacRunJob =>
  ({ id, kind: "build", spec: { repo: { slug: "acme", name: "app", remotePath: "/git/acme/app.git" }, ref: "main", ...spec } }) as unknown as MacRunJob;
const lease = (id: string): MacRunJob => ({ id, kind: "simulator", spec: { sessionId: "s-1", deviceType: "iPhone 17" } }) as unknown as MacRunJob;

/** A build user held across a restart, with the ports a job that crashed saved and never closed. */
const BUILD_USER = { name: "afk-lease-600", uid: 600, home: path.join(root, "users", "afk-lease-600"), staging: path.join(root, "staging", "afk-lease-600"), sessionId: null, usedAt: 1, printers: [], ports: [50123], repo: "acme/app" };

describe("a Mac's helpers say what they can do (AFK-2550)", () => {
  it("answer hello with their version, their verbs and, for a daemon, when it started", async () => {
    const said = (await helper.answer({ verb: "hello" })) as { version: number; verbs: string[]; startedAt: string };
    expect(said).toEqual({ version: helper.HELPER_VERSION, verbs: [...helper.HELPER_VERBS], startedAt: expect.any(String) });
    expect(Date.parse(said.startedAt)).toBeGreaterThan(0);
    const printed = execFileSync(process.execPath, [path.join(__dirname, "lease-run.mts"), "hello"], { encoding: "utf8" });
    expect(JSON.parse(printed)).toEqual(LEASE_RUN_HELLO);
  });

  it("need what one table says of each role: nothing of a device or peripheral role, and on a Mac with no helper the rest fail closed (AFK-9550)", () => {
    const ok = { helper: { hello: HELPER_HELLO("t") }, leaseRun: { hello: LEASE_RUN_HELLO } };
    expect(roleProblems(["vm", "simulator", "device", "peripheral"], {}, false, "its VM runner is down")).toEqual({ vm: agent.NO_HELPER, simulator: agent.NO_HELPER });
    expect(roleProblems(["device", "peripheral"], {}, false)).toEqual({});
    expect(roleProblems(["vm", "simulator", "device", "peripheral"], ok, true, null)).toEqual({});
    const noExec = { ...ok, leaseRun: { hello: { version: 1, verbs: ["hello", "appium", "inspector", "simctl"] } } };
    expect(roleProblems(["vm", "simulator", "device"], noExec, true)).toEqual({ vm: "its lease-run lacks exec: run scripts/setup-mac-host.sh again" });
    // One from before AFK-2687 can't stop a lease user's recording, so leases wait for the setup to run again.
    const noSimctl = { ...ok, leaseRun: { hello: { version: 1, verbs: ["hello", "appium", "inspector", "exec"] } } };
    expect(roleProblems(["vm", "simulator", "device"], noSimctl, true)).toEqual({ simulator: "its lease-run lacks simctl: run scripts/setup-mac-host.sh again" });
    // Nor a helper from before AFK-2688 reach a lease user's clipboard.
    const noPasteboard = { ...ok, helper: { hello: { ...HELPER_HELLO("t"), verbs: HELPER_HELLO("t").verbs.filter((v: string) => v !== "pasteboard") } } };
    expect(roleProblems(["vm", "simulator"], noPasteboard, true)).toEqual({ simulator: "its root helper lacks pasteboard: run scripts/setup-mac-host.sh again" });
    const silent = { helper: { problem: "its root helper does not answer" }, leaseRun: ok.leaseRun };
    expect(roleProblems(["vm", "simulator", "device", "peripheral"], silent, true)).toEqual({ vm: "its root helper does not answer", simulator: "its root helper does not answer" });
  });

  it("2. a VM host whose runner is down offers no build slots", async () => {
    const h = standInHelper();
    const { a } = declaredAgent(h);
    await a.refreshHelpers(true);
    a.vm = { images: [{ name: "afk-xcode-26.5", xcode: "26.5" }], problem: "its VM runner (/Users/Shared/afk-vm/runner.sock) does not answer" };
    const host = [{ version: "26.3", path: "/Applications/Xcode.app", selected: true }];
    const down = a.unready();
    expect(down).toEqual({ vm: "its VM runner (/Users/Shared/afk-vm/runner.sock) does not answer" });
    // Its images' Xcodes are still what it has, so a build needing one waits for it rather than being refused.
    expect(offered({ builds: 2, sims: 2 }, host, a.vm.images, down)).toMatchObject({ buildSlots: 0, simSlots: 2, xcodes: [{ version: "26.3" }, { version: "26.5", path: "tart:afk-xcode-26.5" }] });
    // Up again, it offers both slots.
    a.vm.problem = null;
    expect(offered({ builds: 2, sims: 2 }, host, a.vm.images, a.unready())).toMatchObject({ buildSlots: 2, simSlots: 2 });
  });

  it("3. a helper older than the agent fails the VM role closed, saying why, and its builds are refused", async () => {
    // A helper from before hello refuses it as a verb it doesn't know.
    const h = standInHelper();
    h.state.say = new Error("the helper: the helper takes create, allow, size, reset, delete, list or vmfence");
    const { a, reports } = declaredAgent(h);
    a.vm = { images: [{ name: "afk-xcode-26.5", xcode: "26.5" }], problem: null };
    await a.refreshHelpers(true);
    expect(a.leaseUsers).toBeNull();
    expect(a.unready().vm).toBe("its root helper answers no hello, so it is older than this agent: run scripts/setup-mac-host.sh again");
    let ran = 0;
    a.runBuild = async () => {
      ran++;
    };
    await a.handle({ type: "run", job: build("job-old-0001") as never });
    expect(ran).toBe(0);
    expect(reports.at(-1)).toMatchObject({ jobId: "job-old-0001", state: "failed", error: expect.stringMatching(/^this Mac can't run it now: its root helper answers no hello/) });

    // One of this version that fences no VMs fails a VM host's VM role, and leaves its simulators be.
    h.state.say = { ...HELPER_HELLO("t"), verbs: helper.HELPER_VERBS.filter((v) => v !== "vmfence") };
    await a.refreshHelpers(true);
    expect(a.unready()).toEqual({ vm: "its root helper lacks vmfence: run scripts/setup-mac-host.sh again" });
    // And one older by version than this agent fails every role that needs it.
    h.state.say = { ...HELPER_HELLO("t"), version: 0 };
    await a.refreshHelpers(true);
    expect(a.unready().simulator).toMatch(/^its root helper speaks version 0, older than this agent's 1/);
  });

  it("a lease-run that can't be asked says why: older only where it refused hello (AFK-2671)", async () => {
    const h = standInHelper();
    const { a } = declaredAgent(h);
    a.vm = { images: [{ name: "afk-xcode-26.5", xcode: "26.5" }], problem: null };
    // The agent's own ask, of a lease-run that isn't there: the reason names the missing file.
    a.askLeaseRun = Agent.prototype.askLeaseRun;
    const file = path.join(leaseTools, "lease-run");
    await a.refreshHelpers(true);
    expect(a.unready().vm).toBe(`its lease-run can't be asked: ${file} is missing: run scripts/setup-mac-host.sh`);
    // One from before hello runs and refuses it as a verb it doesn't know.
    mkdirSync(leaseTools, { recursive: true });
    writeFileSync(file, "#!/bin/sh\necho 'lease-run takes appium, inspector or exec' >&2\nexit 2\n");
    chmodSync(file, 0o755);
    await a.refreshHelpers(true);
    expect(a.unready().vm).toBe("its lease-run answers no hello, so it is older than this agent: run scripts/setup-mac-host.sh again");
    // One that fails some other way says how, rather than that it is older.
    writeFileSync(file, "#!/bin/sh\necho 'sudo: a password is required' >&2\nexit 1\n");
    await a.refreshHelpers(true);
    expect(a.unready().vm).toBe("its lease-run can't be asked: sudo: a password is required");
    rmSync(leaseTools, { recursive: true, force: true });
  });

  it("1. a helper restart re-fences build users and running VMs", async () => {
    const h = standInHelper([{ name: BUILD_USER.name, uid: BUILD_USER.uid }]);
    const { a } = declaredAgent(h, [BUILD_USER]);
    a.vm = { images: [{ name: "afk-xcode-26.5", xcode: "26.5" }], problem: null };
    await a.refreshHelpers(true);
    // A job runs: its forwards open in the build user's anchor, and its VM's in the VM anchor.
    await a.leaseUsers!.buildPorts("acme/app", [50777], true);
    a.vmFences.set("job-vm-0001", { ip: "192.168.64.7", ports: [50778] });
    h.calls.length = 0;
    // Asked again with the same start, nothing is sent.
    await a.refreshHelpers();
    expect(h.calls).toEqual([]);
    // The helper starts again, with every anchor empty: the next ask sends each allow and the VM fence again.
    h.state.say = HELPER_HELLO("2026-10-25T10:05:00.000Z");
    await a.refreshHelpers();
    expect(h.calls).toEqual([
      { verb: "allow", name: "afk-lease-600", hosts: [], loopbackPorts: [50777], listenPorts: [], open: true },
      { verb: "vmfence", jobs: [{ ip: "192.168.64.7", ports: [50778] }] },
    ]);
  });

  it("4. a crashed job's ports aren't passed again", async () => {
    const h = standInHelper([{ name: BUILD_USER.name, uid: BUILD_USER.uid }]);
    const { a } = declaredAgent(h, [BUILD_USER]);
    await a.refreshHelpers(true);
    expect(h.calls.filter((c) => c.verb === "allow")).toEqual([{ verb: "allow", name: "afk-lease-600", hosts: [], loopbackPorts: [], listenPorts: [], open: true }]);
    expect(a.leaseUsers!.ofRepo("acme/app")!.ports).toEqual([]);
  });
});

describe("a Mac agent that starts before its helper (AFK-2568)", () => {
  it("1. refuses a build rather than run it as the agent, and builds as the build user once the helper answers", async () => {
    const h = standInHelper();
    h.state.say = NOT_THERE;
    const { a, reports } = declaredAgent(h);
    await a.refreshHelpers(true);
    expect(a.leaseUsers).toBeNull();
    expect(a.unready()).toEqual({
      vm: `its root helper (${a.helperSocket}) does not answer: is com.laurence79.afk.mac-helper loaded?`,
      simulator: `its root helper (${a.helperSocket}) does not answer: is com.laurence79.afk.mac-helper loaded?`,
    });
    const places: unknown[] = [];
    a.runBuild = async (_job, place) => {
      places.push(place);
    };
    await a.handle({ type: "run", job: build("job-cold-0001") as never });
    expect(places).toEqual([]);
    expect(reports.at(-1)).toMatchObject({ jobId: "job-cold-0001", state: "failed", error: expect.stringMatching(/^this Mac can't run it now: its root helper .* does not answer/) });
    // Never as the agent, whatever asks where it builds.
    expect(() => a.placeFor(build("job-cold-0002"))).toThrow(/never run as this agent/);

    // The helper comes up: the next build asks it again, takes up the lease users and builds as the repo's build user.
    h.state.say = HELPER_HELLO("2026-10-25T10:00:00.000Z");
    await a.handle({ type: "run", job: build("job-cold-0003") as never });
    expect(a.leaseUsers).not.toBeNull();
    expect(places).toHaveLength(1);
    expect(places[0]).toBeInstanceOf(UserPlace);
    expect(a.unready()).toEqual({});
  });

  it("2. refuses a lease the same way, and takes one once the helper answers", async () => {
    const h = standInHelper();
    h.state.say = NOT_THERE;
    const { a, reports } = declaredAgent(h);
    await a.refreshHelpers(true);
    await a.handle({ type: "run", job: lease("job-lease-0001") as never });
    expect(reports.at(-1)).toMatchObject({ jobId: "job-lease-0001", state: "failed", error: expect.stringMatching(/^this Mac can't run it now: its root helper .* does not answer/) });
    expect(a.jobs.size).toBe(0);
    expect(h.calls).toEqual([]);

    // Once it answers, the lease takes the session's lease user, never this agent's own set.
    h.state.say = HELPER_HELLO("2026-10-25T10:00:00.000Z");
    await a.ready("simulator");
    expect(a.leaseUsers).not.toBeNull();
    expect(a.unready().simulator).toBeUndefined();
  });

  it("tells the hub at the next poll once what can run has changed", async () => {
    const h = standInHelper();
    h.state.say = NOT_THERE;
    const { a } = declaredAgent(h);
    a.inventory = async () => {
      (a as unknown as { toldUnready: string }).toldUnready = JSON.stringify(a.unready());
      return {} as never;
    };
    await a.refreshHelpers(true);
    await a.inventory();
    const lastHello = () => (a as unknown as { lastHello: number }).lastHello;
    (a as unknown as { lastHello: number }).lastHello = Date.now();
    await a.recheck();
    expect(lastHello()).toBeGreaterThan(0);
    h.state.say = HELPER_HELLO("2026-10-25T10:00:00.000Z");
    await a.recheck();
    expect(lastHello()).toBe(0);
  });
});

describe("a Mac that isn't a board's own and runs no root helper (AFK-9550)", () => {
  /** Its setup declares no helper: neither its plist nor its socket is there, and AFK_MAC_ROLES named no roles, so it holds every one. */
  function bareAgent() {
    const dir = mkdtempSync(path.join(root, "bare-"));
    const a = new Agent({ coordinator: "http://hub.example:1", token: "afkmac.test" }, path.join(__dirname, "agent.mts"));
    a.work = path.join(dir, "mac");
    mkdirSync(a.work, { recursive: true });
    a.helperPlist = path.join(dir, "none.plist");
    a.helperSocket = path.join(dir, "none.sock");
    const reports: Record<string, unknown>[] = [];
    a.api = async (route: string, body: unknown) => {
      if (route === "/api/macs/agent/report") reports.push(body as Record<string, unknown>);
      return {};
    };
    return { a, reports };
  }

  it("1. offers no build or simulator slot, saying why in words its person can act on, and keeps its device and peripheral roles", () => {
    const { a } = bareAgent();
    expect(a.roles).toEqual(["vm", "simulator", "device", "peripheral"]);
    const unready = a.unready();
    expect(unready).toEqual({ vm: agent.NO_HELPER, simulator: agent.NO_HELPER });
    expect(agent.NO_HELPER).toMatch(/run scripts\/setup-mac-host\.sh, or join it again with --roles device,peripheral/);
    expect(offered({ builds: 2, sims: 2 }, [], null, unready)).toMatchObject({ buildSlots: 0, simSlots: 0 });
  });

  it("2. refuses a build, a test and a lease placed before the hub heard, and never runs them as itself", async () => {
    const { a, reports } = bareAgent();
    const places: unknown[] = [];
    a.runBuild = async (_job, place) => {
      places.push(place);
    };
    await a.handle({ type: "run", job: build("job-bare-0001") as never });
    await a.handle({ type: "run", job: { ...build("job-bare-0002"), kind: "test" } as never });
    await a.handle({ type: "run", job: lease("job-bare-0003") as never });
    expect(places).toEqual([]);
    expect(a.jobs.size).toBe(0);
    for (const id of ["job-bare-0001", "job-bare-0002", "job-bare-0003"]) {
      expect(reports.find((r) => r.jobId === id)).toMatchObject({ state: "failed", error: `this Mac can't run it now: ${agent.NO_HELPER}` });
    }
    expect(() => a.placeFor(build("job-bare-0004"))).toThrow(agent.NO_HELPER);
  });

  it("3. a board's own Mac keeps building and leasing as its agent", () => {
    const { a } = bareAgent();
    a.local = true;
    expect(a.unready()).toEqual({});
    expect(a.placeFor(build("job-local-0001"))).toBeInstanceOf(agent.AgentPlace);
  });

  it("4. a Do's environment's agent in its throwaway VM builds and leases as itself, but only where the VM and the environment both say so", async () => {
    const { a } = bareAgent();
    a.guest = true;
    expect(a.unready()).toEqual({});
    expect(a.placeFor(build("job-guest-0001"))).toBeInstanceOf(agent.AgentPlace);
    // Read at the first hello: off a VM, or without the environment's variable, it is no guest.
    expect(agent.vmGuest("mac-1", "1\n")).toBe(true);
    expect(agent.vmGuest("mac-1", "0\n")).toBe(false);
    expect(agent.vmGuest(undefined, "1\n")).toBe(false);
    expect(agent.vmGuest("", "1")).toBe(false);
    const was = process.env.AFK_ENV_MAC;
    process.env.AFK_ENV_MAC = "mac-1";
    try {
      for (const [vmm, guest] of [["1\n", true], ["0\n", false]] as const) {
        const { a: b } = bareAgent();
        b.holdDoor = async () => {};
        // What the hello tells the hub is read as its inventory is taken, so the guest is known by then.
        let told: string[] = [];
        b.inventory = async () => {
          told = Object.keys(b.unready());
          return {} as never;
        };
        b.api = async () => ({ macId: "m" });
        b.readVmm = async () => vmm;
        await b.hello();
        expect(b.guest).toBe(guest);
        expect(told).toEqual(guest ? [] : ["vm", "simulator"]);
      }
    } finally {
      if (was === undefined) delete process.env.AFK_ENV_MAC;
      else process.env.AFK_ENV_MAC = was;
    }
  });
});
