import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { MacRunJob } from "../src/lib/mac-service/types.ts";

/**
 * One pipeline for every build and test, wherever it runs (AFK-2551): the
 * agent's `runBuild` over a place. Here the place is a fake that records
 * what the pipeline asks of it, so what the pipeline owns (the order, the
 * report, signing in the place or after it, the slot held before it is
 * freed) is held without a Mac, a build user or a VM. build-users.test.ts
 * and vm.test.ts drive the real places.
 */

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "afk-pipeline-")));
process.env.AFK_HOME = path.join(root, "agent-home");
// Quick gaps for a report sent again (AFK-6104).
process.env.AFK_MAC_REPORT_BACKOFF_MS = "10";
const agent = await import("./agent.mts");
const { Agent, AgentPlace, keptOnly, buildShell } = agent;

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

type BuildPlace = import("./agent.mts").BuildPlace;
type JobLine = import("./agent.mts").JobLine;

/** A place that runs nothing: each command is recorded, and a build's settings name an app it "made". */
class FakePlace implements BuildPlace {
  readonly src = "/fake/src";
  readonly derived = "/fake/DerivedData";
  readonly home = "/fake";
  readonly xcode = "26.5";
  readonly env: Record<string, string | undefined> = { CI: "1" };
  readonly said = { fake: true };
  readonly doneWhere = ", in a fake";
  seen: string[] = [];
  argvs: string[][] = [];
  fail: RegExp | null = null;
  noReport = false;
  a: InstanceType<typeof Agent>;
  job: MacRunJob | null = null;
  line: JobLine | null = null;
  readonly signsAfter: boolean;
  /** What its job holds of memory, in KiB, as each reading finds it (AFK-9846), and a VM's size in MiB. */
  memory: number | null = null;
  sizeMib: number | null = null;
  async memoryNow() {
    return this.memory;
  }

  constructor(a: InstanceType<typeof Agent>, signsAfter = false) {
    this.a = a;
    this.signsAfter = signsAfter;
  }
  async open(job: MacRunJob, _held: unknown, line: JobLine) {
    this.job = job;
    this.line = line;
    this.seen.push("open");
  }
  async checkOut(c: { sha: string }) {
    this.seen.push(`checkout ${c.sha}`);
  }
  mores: Record<string, string>[] = [];
  async run(argv: string[], o: { label?: string; more?: Record<string, string> } = {}) {
    this.argvs.push(argv);
    this.mores.push(o.more ?? {});
    const what = o.label ?? argv.slice(0, 3).join(" ");
    this.seen.push(`run ${what}`);
    if (this.fail?.test(what)) throw new Error(`${what} exited 65`);
    if (argv.includes("-showBuildSettings")) {
      return JSON.stringify([{ target: "App", buildSettings: { TARGET_NAME: "App", TARGET_BUILD_DIR: "/fake/Build", BUILT_PRODUCTS_DIR: "/fake/Build", FULL_PRODUCT_NAME: "App.app", WRAPPER_EXTENSION: "app" } }]);
    }
    if (argv[0] === "/usr/bin/plutil") return "com.acme.app\n";
    if (argv[0] === "/bin/test" && this.noReport) throw new Error("test exited 1");
    if (argv.includes("xcresulttool")) return JSON.stringify({ result: "Failed", totalTestCount: 2, passedTests: 1, failedTests: 1 });
    return "";
  }
  async isDir(at: string) {
    this.seen.push(`isDir ${path.basename(at)}`);
    return true;
  }
  async remove(at: string) {
    this.seen.push(`remove ${path.basename(at)}`);
  }
  scratch(kind: "results" | "archive" | "sims") {
    return `/fake/${kind}`;
  }
  appium = { node: "/fake/node", script: "/fake/appium/index.js", home: "/fake/appium", wda: "/fake/WDA.app" };
  async journeyTools(appium: boolean, record = false) {
    this.seen.push(`journeyTools ${appium}`);
    return { companion: "/fake/idb_companion", node: "/fake/node", appium: appium ? this.appium : null, compose: record ? { ffmpeg: "/fake/ffmpeg", sharp: "/fake/sharp" } : null };
  }
  kits: [string, string][][] = [];
  async putKit(_jobId: string, files: [string, string][]) {
    this.seen.push(`putKit ${files.map(([n]) => n).join(",")}`);
    this.kits.push(files);
    return "/fake/kit";
  }
  changed: string[] = [];
  async putChangedPaths(_jobId: string, text: string) {
    this.seen.push("putChangedPaths");
    this.changed.push(text);
    return "/fake/changed-paths";
  }
  async bringOut(_dir: string, name: string, into: string, kind: "dir" | "file" = "dir") {
    this.seen.push(`bringOut ${name}`);
    if (kind === "file") writeFileSync(path.join(into, name), '{"suites":[]}');
    else {
      mkdirSync(path.join(into, name), { recursive: true });
      writeFileSync(path.join(into, name, "Info.plist"), "<plist/>");
    }
    return keptOnly(path.join(into, name), kind, "the fake");
  }
  forwardHost() {
    return "127.0.0.1";
  }
  async fence(ports: number[], open: boolean) {
    this.seen.push(`fence ${open}`);
  }
  async openSigning(): Promise<never> {
    this.seen.push("openSigning");
    throw new Error("no signing in the fake");
  }
  stop() {
    this.seen.push("stop");
  }
  async end() {
    this.seen.push("end");
  }
  release() {
    // The slot is still held when the place is released: the next build in it waits for what this starts.
    this.seen.push(`release while held ${this.job !== null && this.a.jobs.has(this.job.id)}`);
  }
}

function newAgent() {
  const a = new Agent({ coordinator: "http://127.0.0.1:1", token: "afkmac.test" }, path.join(__dirname, "agent.mts"));
  asHelperMac(a);
  a.fetchCommit = async () => ({ bare: "/fake/cache.git", sha: "c0ffee" });
  const reports: Record<string, unknown>[] = [];
  const routes: string[] = [];
  a.api = async (route: string, body: unknown) => {
    routes.push(route);
    if (route === "/api/macs/agent/report") reports.push(body as Record<string, unknown>);
    if (route === "/api/macs/agent/signing") throw new Error("no material in the suite");
    return {};
  };
  return { a, reports, routes };
}

const job = (id: string, kind: "build" | "test", spec: Record<string, unknown> = {}): MacRunJob =>
  ({ id, kind, spec: { repo: { slug: "acme", name: "app", remotePath: "/git/acme/app.git" }, ref: "main", scheme: "App", steps: ["make"], ...spec } }) as unknown as MacRunJob;

describe("the build pipeline over a place (AFK-2551)", () => {
  it("builds in the place, brings its app out by the bring-out rule, and releases the place before the slot is freed", async () => {
    const { a, reports } = newAgent();
    const place = new FakePlace(a);
    await a.runBuild(job("job-pipe-0001", "build"), place);
    expect(place.seen).toEqual([
      "open",
      "checkout c0ffee",
      "run make",
      "run xcodebuild build",
      "run /usr/bin/xcrun xcodebuild -scheme",
      "isDir App.app",
      "bringOut App.app",
      "end",
      "stop",
      "end",
      "release while held true",
    ]);
    const last = reports.at(-1)!;
    expect(last).toMatchObject({ jobId: "job-pipe-0001", state: "done", result: { fake: true, commit: "c0ffee", xcode: "26.5", product: "App.app" } });
    expect(String((last.result as Record<string, unknown>).app)).toBe(path.join(process.env.AFK_HOME!, "mac", "builds", "job-pipe-0001", "App.app"));
    expect(String(last.log)).toMatch(/✓ build done in \d+s, in a fake/);
    expect(a.jobs.has("job-pipe-0001")).toBe(false);
    // xcodebuild's arguments are the pipeline's, with the place's DerivedData.
    expect(place.argvs.find((v) => v.at(-1) === "build")).toEqual(["/usr/bin/xcrun", "xcodebuild", "-scheme", "App", "-configuration", "Debug", "-derivedDataPath", "/fake/DerivedData", "-sdk", "iphonesimulator", "build"]);
  });

  it("opens signing in a place that signs in place, before its steps", async () => {
    const { a, reports, routes } = newAgent();
    a.api = async (route: string, body: unknown) => {
      routes.push(route);
      if (route === "/api/macs/agent/report") reports.push(body as Record<string, unknown>);
      return { identity: "x" };
    };
    const place = new FakePlace(a);
    await a.runBuild(job("job-pipe-0002", "build", { signing: { source: "working", envVar: "X" } }), place);
    expect(place.seen.slice(0, 2)).toEqual(["open", "checkout c0ffee"]);
    expect(routes).toContain("/api/macs/agent/signing");
    expect(reports.at(-1)).toMatchObject({ state: "failed" });
    expect(place.seen).not.toContain("run make");
  });

  it("builds unsigned in a place that signs after, and asks for the identity only once the place has gone", async () => {
    const { a, reports, routes } = newAgent();
    const place = new FakePlace(a, true);
    const ends: number[] = [];
    place.end = async () => {
      ends.push(routes.length);
      place.seen.push("end");
    };
    await a.runBuild(job("job-pipe-0003", "build", { signing: { source: "working", envVar: "X" } }), place);
    expect(place.seen).not.toContain("openSigning");
    expect(place.argvs.find((v) => v.at(-1) === "build")).toContain("CODE_SIGNING_ALLOWED=NO");
    // The first end comes before the signing route is ever asked.
    expect(routes.slice(0, ends[0])).not.toContain("/api/macs/agent/signing");
    expect(routes.indexOf("/api/macs/agent/signing")).toBeGreaterThanOrEqual(ends[0]);
    expect(reports.at(-1)).toMatchObject({ state: "failed", error: "no material in the suite" });
  });

  it("keeps a failed test's result bundle and its summary, read in the place and brought out", async () => {
    const { a, reports } = newAgent();
    const place = new FakePlace(a);
    place.fail = /test-without-building/;
    await a.runBuild(job("job-pipe-0004", "test"), place);
    expect(place.seen).toEqual(expect.arrayContaining(["run xcodebuild build-for-testing", "run xcodebuild test-without-building", "isDir job-pipe-0004.xcresult", "bringOut job-pipe-0004.xcresult"]));
    const t = place.argvs.find((v) => v.at(-1) === "test-without-building")!;
    expect(t[t.indexOf("-resultBundlePath") + 1]).toBe("/fake/results/job-pipe-0004.xcresult");
    expect(reports.at(-1)).toMatchObject({ state: "failed", error: "xcodebuild test-without-building exited 65", result: { xcresult: true, summary: { result: "Failed" } } });
  });

  it("archives unsigned in a place that signs after, and asks for the identity only once it has gone (AFK-2503)", async () => {
    const { a, reports, routes } = newAgent();
    const place = new FakePlace(a, true);
    await a.runBuild(job("job-pipe-0005", "build", { signing: { source: "delivery", envVar: "X" }, archive: { buildNumber: "7" } }), place);
    expect(place.seen).not.toContain("openSigning");
    expect(place.seen.slice(place.seen.indexOf("run xcodebuild archive (build 7)"))).toEqual(["run xcodebuild archive (build 7)", "isDir app.xcarchive", "bringOut app.xcarchive", "end", "stop", "end", "release while held true"]);
    const archive = place.argvs.find((v) => v.at(-1) === "archive")!;
    expect(archive).toContain("CODE_SIGNING_ALLOWED=NO");
    expect(archive.join(" ")).not.toMatch(/CODE_SIGN_IDENTITY|DEVELOPMENT_TEAM/);
    expect(routes.filter((r) => r === "/api/macs/agent/signing")).toHaveLength(1);
    expect(reports.at(-1)).toMatchObject({ state: "failed", error: "no material in the suite" });
  });

  it("refuses an archive with no signing material or a bad build number before the place opens", async () => {
    const { a, reports } = newAgent();
    const place = new FakePlace(a, true);
    await a.runBuild(job("job-pipe-0007", "build", { archive: { buildNumber: "7" } }), place);
    expect(reports.at(-1)).toMatchObject({ state: "failed", error: "an archive is signed: it needs signing material" });
    await a.runBuild(job("job-pipe-0008", "build", { signing: { source: "delivery", envVar: "X" }, archive: { buildNumber: "7;1" } }), place);
    expect(reports.at(-1)).toMatchObject({ state: "failed", error: "7;1 is not a build number" });
    expect(place.seen).not.toContain("open");
  });

  it("stops the command running in the place, and reports the job cancelled", async () => {
    const { a, reports } = newAgent();
    const place = new FakePlace(a);
    let release = () => {};
    place.run = async (argv: string[], o: { label?: string } = {}) => {
      place.seen.push(`run ${o.label ?? argv[0]}`);
      if (o.label === "make") {
        await a.jobs.get("job-pipe-0006")!.stop();
        await new Promise<void>((r) => (release = r));
        throw new Error("stopped");
      }
      return "";
    };
    const done = a.runBuild(job("job-pipe-0006", "build"), place);
    await new Promise((r) => setTimeout(r, 10));
    expect(place.seen).toContain("stop");
    release();
    await done;
    expect(reports.at(-1)).toMatchObject({ state: "cancelled" });
  });

  it("picks the place by the Mac: a VM on a VM host, a build user on a helper Mac, the agent on a board's own Mac, and an archive in a VM too (AFK-2503)", () => {
    const { a } = newAgent();
    // A helper Mac whose helper hasn't answered builds nowhere yet (AFK-2568).
    expect(() => a.placeFor(job("j", "build"))).toThrow(/never run as this agent/);
    a.leaseUsers = {} as never;
    expect(a.placeFor(job("j", "build"))).toBeInstanceOf(agent.UserPlace);
    a.vm = { images: [], problem: null };
    expect(a.placeFor(job("j", "build"))).toBeInstanceOf(agent.VmPlace);
    expect(a.placeFor(job("j", "build", { archive: { buildNumber: "1" } }))).toBeInstanceOf(agent.VmPlace);
    a.local = true;
    expect(a.placeFor(job("j", "build"))).toBeInstanceOf(agent.AgentPlace);
    // A Mac with no helper that isn't a board's own builds nowhere (AFK-9550), whatever else it has.
    a.local = false;
    a.helperDeclared = () => false;
    expect(() => a.placeFor(job("j", "build"))).toThrow(/runs no root helper/);
    a.vm = null;
    a.leaseUsers = null;
    expect(() => a.placeFor(job("j", "build"))).toThrow(/runs no root helper/);
  });
});

describe("a build's memory high-water (AFK-9846)", () => {
  it("goes on its last report, and a build that ran to its end is kept as one of the Mac's readings", async () => {
    const { a, reports } = newAgent();
    a.peaksFile = path.join(root, "peaks-host.json");
    const place = new FakePlace(a);
    let reads = 0;
    place.memoryNow = async () => [512 * 1024, 3 * 1024 * 1024, 1024 * 1024][Math.min(reads++, 2)];
    await a.runBuild(job("job-mem-0001", "build"), place);
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(reports.at(-1)).toMatchObject({ state: "done", result: { product: "App.app", memoryPeakMib: 3072 } });
    expect(reports.at(-1)!.result).not.toHaveProperty("guestPeakMib");
    expect(a.peaks().build).toEqual([3072]);
  });

  it("in a VM is the VM's size, with the guest's own use beside it", async () => {
    const { a, reports } = newAgent();
    a.peaksFile = path.join(root, "peaks-vm.json");
    const place = new FakePlace(a);
    place.sizeMib = 8192;
    place.memory = 2 * 1024 * 1024;
    await a.runBuild(job("job-mem-0002", "test", { journey: undefined }), place);
    expect(reports.at(-1)).toMatchObject({ result: { memoryPeakMib: 8192, guestPeakMib: 2048 } });
    expect(a.peaks().build).toEqual([8192]);
  });

  it("goes on a failed job's report too, but a job that failed counts as no reading of the Mac's", async () => {
    const { a, reports } = newAgent();
    a.peaksFile = path.join(root, "peaks-failed.json");
    const place = new FakePlace(a);
    place.memory = 40 * 1024;
    place.fail = /make/;
    await a.runBuild(job("job-mem-0003", "build"), place);
    expect(reports.at(-1)).toMatchObject({ state: "failed", result: { memoryPeakMib: 40 } });
    expect(a.peaks().build).toEqual([]);
  });

  it("is left out where nothing was read", async () => {
    const { a, reports } = newAgent();
    a.peaksFile = path.join(root, "peaks-none.json");
    await a.runBuild(job("job-mem-0004", "build"), new FakePlace(a));
    expect(reports.at(-1)!.result).not.toHaveProperty("memoryPeakMib");
    expect(existsSync(a.peaksFile)).toBe(false);
  });
});

describe("pruning a job's old files (AFK-9846)", () => {
  it("leaves what the job that just ended made, whatever its mtime says against the agent's clock", async () => {
    const dir = path.join(root, "prune");
    mkdirSync(dir, { recursive: true });
    const old = new Date(Date.now() - 3 * 24 * 3_600_000);
    for (const name of ["job-prune-0001", "job-prune-0001.report", "job-prune-00012", "job-prune-0002.report"]) {
      writeFileSync(path.join(dir, name), "x");
      utimesSync(path.join(dir, name), old, old);
    }
    await agent.pruneOld(dir, 2 * 24 * 3_600_000, "job-prune-0001");
    expect(readdirSync(dir).sort()).toEqual(["job-prune-0001", "job-prune-0001.report"]);
  });
});

describe("a lease's memory high-water (AFK-9846)", () => {
  const rows = [
    { pid: 50, ppid: 1, uid: 600, kib: 2048 * 1024 },
    { pid: 51, ppid: 50, uid: 600, kib: 1024 * 1024 },
    { pid: 60, ppid: 1, uid: 600, kib: 512 * 1024 },
    { pid: 70, ppid: 1, uid: 501, kib: 9999 * 1024 },
  ];

  it("sums a lease user's every process, and as the agent the device's tree and what it started", async () => {
    const { a } = newAgent();
    a.procs = async () => rows;
    expect(await a.leaseMemory({ uid: 600 }, () => []).start(60_000).finish()).toBe(3584);
    expect(await a.leaseMemory(null, () => [50, undefined, null]).start(60_000).finish()).toBe(3072);
    expect(await a.leaseMemory(null, () => [50, 60]).start(60_000).finish()).toBe(3584);
  });

  it("goes on the lease's released report, and is kept as one of the Mac's readings", async () => {
    const { a, reports } = newAgent();
    a.peaksFile = path.join(root, "peaks-lease.json");
    await a.released("job-lease-0001", 3584);
    expect(reports.at(-1)).toEqual({ jobId: "job-lease-0001", state: "released", result: { memoryPeakMib: 3584 } });
    expect(a.peaks().sim).toEqual([3584]);
    await a.released("job-lease-0002", null);
    expect(reports.at(-1)).toEqual({ jobId: "job-lease-0002", state: "released" });
    expect(a.peaks().sim).toEqual([3584]);
  });

  it("goes again where the release's first post fails on the way, until afk takes it", async () => {
    const { a } = newAgent();
    a.peaksFile = path.join(root, "peaks-lease-again.json");
    const posts: unknown[] = [];
    a.api = async (_route: string, body: unknown) => {
      posts.push(body);
      if (posts.length === 1) throw new Error("fetch failed");
      return { ok: true, state: "released" };
    };
    await a.released("job-lease-0003", 1200);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toEqual({ jobId: "job-lease-0003", state: "released", result: { memoryPeakMib: 1200 } });
  });

  it("is given up once the agent quits, so every other job still stops while afk can't be reached", async () => {
    const { a } = newAgent();
    a.peaksFile = path.join(root, "peaks-lease-quit.json");
    a.api = async () => {
      throw new Error("fetch failed");
    };
    const stopped: string[] = [];
    for (const id of ["job-lease-0004", "job-lease-0005"]) {
      a.jobs.set(id, {
        kind: "simulator",
        slot: 0,
        stop: async () => {
          a.jobs.delete(id);
          await a.released(id, 100);
          stopped.push(id);
        },
      });
    }
    const began = Date.now();
    await a.shutdown();
    expect(stopped).toEqual(["job-lease-0004", "job-lease-0005"]);
    expect(Date.now() - began).toBeLessThan(5_000);
  });
});

describe("the slots a hello offers (AFK-9846)", () => {
  const vmStat = ["Mach Virtual Memory Statistics: (page size of 16384 bytes)", "Pages wired down: 65536.", "Anonymous pages: 65536.", "Pages occupied by compressor: 0."].join("\n");

  it("keep an idle reading only where no job runs, and count from the Mac's readings", async () => {
    const { a } = newAgent();
    a.peaksFile = path.join(root, "peaks-hello.json");
    a.vmStat = async () => vmStat;
    a.jobs.set("job-held-0001", { kind: "build", slot: 0, stop: async () => {} });
    await a.offerSlots(48 * 1024);
    expect(a.peaks().idle).toEqual([]);
    a.jobs.clear();
    await a.offerSlots(48 * 1024);
    // 2 GiB in use idle: (49152 - 2048) / 2 over the stand-ins' 24576 and 12288.
    expect(a.peaks().idle).toEqual([2048]);
    expect(a.slots).toEqual({ builds: 1, sims: 1 });
  });

  it("take the Mac's setting over the derived count", async () => {
    const { a } = newAgent();
    a.peaksFile = path.join(root, "peaks-set.json");
    a.vmStat = async () => vmStat;
    process.env.AFK_MAC_BUILD_SLOTS = "3";
    process.env.AFK_MAC_SIM_SLOTS = "5";
    try {
      await a.offerSlots(48 * 1024);
      expect(a.slots).toEqual({ builds: 3, sims: 5 });
      delete process.env.AFK_MAC_SIM_SLOTS;
      await a.offerSlots(48 * 1024);
      expect(a.slots).toEqual({ builds: 3, sims: 1 });
    } finally {
      delete process.env.AFK_MAC_BUILD_SLOTS;
      delete process.env.AFK_MAC_SIM_SLOTS;
    }
  });
});

describe("a build's last report that fails on the way (AFK-6104)", () => {
  it("goes again after one 503, the job held meanwhile, and afk hears the build done", async () => {
    const { a, reports } = newAgent();
    const ends: { state: unknown; held: boolean }[] = [];
    let failed = false;
    a.api = async (route: string, body: unknown) => {
      const b = body as Record<string, unknown>;
      if (route !== "/api/macs/agent/report" || !b.state) return {};
      reports.push(b);
      ends.push({ state: b.state, held: a.jobs.has("job-pipe-0503") });
      if (!failed) {
        failed = true;
        throw new Error("/api/macs/agent/report: 503 upstream connect error or disconnect/reset before headers");
      }
      return { ok: true, state: b.state };
    };
    await a.runBuild(job("job-pipe-0503", "build"), new FakePlace(a));
    expect(ends).toEqual([
      { state: "done", held: true },
      { state: "done", held: true },
    ]);
    expect(reports.at(-1)).toMatchObject({ jobId: "job-pipe-0503", state: "done", result: { product: "App.app" } });
    expect(a.jobs.has("job-pipe-0503")).toBe(false);
  });
});

describe("a journey run over a place (AFK-1858)", () => {
  const journey = (extra: Record<string, unknown> = {}) => ({ journey: { run: "node e2e/journeys.mjs", device: "iPhone 17", appium: false, report: "e2e/report.json", ...extra }, env: { API: "http://${API_HOST}:${API_PORT}" } });

  it("builds the scheme for the simulator, runs the product's command through the journey script, and keeps its report", async () => {
    const { a, reports } = newAgent();
    const place = new FakePlace(a);
    await a.runBuild(job("job-jrny-0001", "test", journey()), place);
    expect(place.seen).toEqual([
      "open",
      "checkout c0ffee",
      "run make",
      "run xcodebuild build",
      "run /usr/bin/xcrun xcodebuild -scheme",
      "isDir App.app",
      "run /usr/bin/plutil -extract CFBundleIdentifier",
      "journeyTools false",
      "run journeys on iPhone 17",
      "run /bin/test -f /fake/src/e2e/report.json",
      "bringOut report.json",
      "end",
      "stop",
      "end",
      "release while held true",
    ]);
    const script = place.argvs.find((v) => v[2] === agent.JOURNEY_SCRIPT);
    expect(script).toEqual(["/bin/bash", "-c", agent.JOURNEY_SCRIPT]);
    const more = place.mores[place.argvs.indexOf(script!)];
    expect(more).toMatchObject({
      AFK_JOURNEY_RUN: "node e2e/journeys.mjs",
      AFK_SIM_DEVICE: "iPhone 17",
      AFK_SIM_SET: "/fake/sims",
      AFK_APP: "/fake/Build/App.app",
      AFK_APP_BUNDLE_ID: "com.acme.app",
      AFK_IDB_COMPANION_BIN: "/fake/idb_companion",
      AFK_JOURNEY_SOCKET: agent.journeySocket("job-jrny-0001"),
    });
    expect(more).not.toHaveProperty("AFK_APPIUM_SCRIPT");
    // No xcodebuild test runs: the command is the journey's test.
    expect(place.argvs.some((v) => v.includes("test-without-building"))).toBe(false);
    expect(place.argvs.find((v) => v.at(-1) === "build")).toContain("generic/platform=iOS Simulator");
    expect(reports.at(-1)).toMatchObject({ state: "done", result: { report: true, product: "App.app", bundleId: "com.acme.app" } });
    expect(readFileSync(agent.keptReport("job-jrny-0001"), "utf8")).toBe('{"suites":[]}');
  });

  it("keeps a failed run's report, since it names the journey that failed", async () => {
    const { a, reports } = newAgent();
    const place = new FakePlace(a);
    place.fail = /^journeys on/;
    await a.runBuild(job("job-jrny-0002", "test", journey()), place);
    expect(place.seen).toEqual(expect.arrayContaining(["run journeys on iPhone 17", "bringOut report.json"]));
    // The report goes with the failure, so the lander can read which journey failed.
    expect(reports.at(-1)).toMatchObject({ state: "failed", error: "journeys on iPhone 17 exited 65", result: { report: true } });
    expect(existsSync(agent.keptReport("job-jrny-0002"))).toBe(true);
  });

  it("keeps no report where the command wrote none", async () => {
    const { a, reports } = newAgent();
    const place = new FakePlace(a);
    place.noReport = true;
    await a.runBuild(job("job-jrny-0003", "test", journey()), place);
    expect(place.seen).not.toContain("bringOut report.json");
    expect((reports.at(-1)!.result as Record<string, unknown>).report).toBeUndefined();
  });

  it("starts Appium where asked, on ports the place's fence lets through, with the device's udid filled in by the script", async () => {
    const { a } = newAgent();
    const place = new FakePlace(a);
    const fenced: number[][] = [];
    place.fence = async (ports: number[], open: boolean) => {
      if (open) fenced.push(ports);
    };
    await a.runBuild(job("job-jrny-0004", "test", journey({ appium: true })), place);
    const more = place.mores[place.argvs.findIndex((v) => v[2] === agent.JOURNEY_SCRIPT)];
    expect(more).toMatchObject({ AFK_NODE: "/fake/node", AFK_APPIUM_SCRIPT: "/fake/appium/index.js", AFK_APPIUM_HOME: "/fake/appium" });
    const caps = JSON.parse(more.AFK_APPIUM_CAPS);
    expect(caps).toMatchObject({ "appium:udid": "__AFK_UDID__", "appium:simulatorDevicesSetPath": "/fake/sims", "appium:prebuiltWDAPath": "/fake/WDA.app" });
    expect(fenced.at(-1)).toEqual([Number(more.AFK_APPIUM_PORT), caps["appium:wdaLocalPort"], caps["appium:mjpegServerPort"]]);
  });

  const kit = {
    "preload.cjs": "// preload",
    "cursor.js": "//",
    "pace.cjs": "//",
    "rec.cjs": "//",
    "simtaps.mjs": "// simtaps",
    "aptap.mjs": "//",
    "aptap.swift": "//",
    "job-compose.ts": "//",
    "journey-blob.ts": "//",
    "still-blob.ts": "//",
    "clip-core.ts": "//",
    "clip-layout.ts": "//",
    "remove-tree.ts": "//",
    "work-class.ts": "//",
  };
  const record = { test: { file: "e2e/till.spec.ts", name: "a price reaches the till" }, browser: "Back office", simulator: "Till · iPhone 17" };

  it("records a journey (AFK-1864) and composes it in the place (AFK-3651): afk's kit put there, the recorder told where, and only what composing made kept for afk to fetch", async () => {
    const { a, reports } = newAgent();
    const place = new FakePlace(a);
    await a.runBuild(job("job-jrny-0005", "test", { ...journey({ report: null, record }), kit }), place);
    const names = Object.keys(kit).join(",");
    expect(place.seen).toEqual(expect.arrayContaining([`putKit ${names}`, "run journeys on iPhone 17", "isDir sims-record", "run composing the recording", "bringOut sims-record-composed", "remove sims-record", "remove sims-record-composed"]));
    expect(place.seen.indexOf(`putKit ${names}`)).toBeLessThan(place.seen.indexOf("run journeys on iPhone 17"));
    expect(place.seen.indexOf("run journeys on iPhone 17")).toBeLessThan(place.seen.indexOf("run composing the recording"));
    expect(place.seen).not.toContain("bringOut sims-record");
    const more = place.mores[place.argvs.findIndex((v) => v[2] === agent.JOURNEY_SCRIPT)];
    expect(more).toMatchObject({ AFK_RECORD_KIT: "/fake/kit", AFK_RECORD_NODE: "/fake/node", AFK_RECORD_OUT: "/fake/sims-record" });
    const composing = place.argvs.findIndex((v) => v[1] === "/fake/kit/job-compose.ts");
    expect(place.argvs[composing]).toEqual(["/fake/node", "/fake/kit/job-compose.ts"]);
    expect(place.mores[composing]).toEqual({
      AFK_COMPOSE_RECORD: "/fake/sims-record",
      AFK_COMPOSE_OUT: "/fake/sims-record-composed",
      AFK_COMPOSE_TEST: JSON.stringify(record.test),
      AFK_COMPOSE_LABELS: JSON.stringify({ browser: "Back office", simulator: "Till · iPhone 17" }),
      AFK_COMPOSE_PASSED: "1",
      AFK_COMPOSE_FFMPEG: "/fake/ffmpeg",
      AFK_COMPOSE_SHARP: "/fake/sharp",
    });
    expect(reports.at(-1)).toMatchObject({ state: "done", result: { composed: true } });
    expect(existsSync(path.join(agent.keptComposed("job-jrny-0005"), "Info.plist"))).toBe(true);
  });

  it("composes a failed recording too, since it names the step that failed, and says the run failed", async () => {
    const { a, reports } = newAgent();
    const place = new FakePlace(a);
    place.fail = /^journeys on/;
    await a.runBuild(job("job-jrny-0006", "test", { ...journey({ report: null, record }), kit }), place);
    expect(place.mores[place.argvs.findIndex((v) => v[1] === "/fake/kit/job-compose.ts")]).toMatchObject({ AFK_COMPOSE_PASSED: "0" });
    expect(reports.at(-1)).toMatchObject({ state: "failed", result: { composed: true } });
  });

  it("keeps nothing where composing failed, and the job still ends as its run did", async () => {
    const { a, reports } = newAgent();
    const place = new FakePlace(a);
    place.fail = /^composing the recording/;
    await a.runBuild(job("job-jrny-0009", "test", { ...journey({ report: null, record }), kit }), place);
    expect(place.seen).not.toContain("bringOut sims-record-composed");
    expect(place.seen).toEqual(expect.arrayContaining(["remove sims-record", "remove sims-record-composed"]));
    expect(reports.at(-1)).toMatchObject({ state: "done" });
    expect((reports.at(-1)!.result as Record<string, unknown>).composed).toBeUndefined();
  });

  it("runs no recording without afk's kit, nor with a file that isn't the kit's", async () => {
    const { a, reports } = newAgent();
    await a.runBuild(job("job-jrny-0007", "test", journey({ record })), new FakePlace(a));
    expect(reports.at(-1)).toMatchObject({ state: "failed", error: "afk sent no kit for this recording" });
    await a.runBuild(job("job-jrny-0008", "test", { ...journey({ record }), kit: { ...kit, "../evil.sh": "x" } }), new FakePlace(a));
    expect(reports.at(-1)).toMatchObject({ state: "failed", error: "../evil.sh is not a file of afk's kit" });
    expect(agent.kitFiles(kit).map(([n]) => n)).toContain("simtaps.mjs");
    const { "job-compose.ts": _, ...noCompose } = kit;
    expect(() => agent.kitFiles(noCompose)).toThrow("afk's kit came without job-compose.ts");
  });

  it("refuses Appium in a VM, saying how to drive the simulator instead", async () => {
    const { a } = newAgent();
    await expect(new agent.VmPlace(a).journeyTools(true)).rejects.toThrow(/carry no Appium: install it in the check's own steps, or drive the simulator with idb/);
    expect((await new agent.VmPlace(a).journeyTools(false)).companion).toMatch(/^\/Volumes\/My Shared Files\/in\/idb-companion-[\d.]+\/idb_companion$/);
  });

  it("refuses to compose a VM's recording whose ffmpeg and sharp checkout didn't put on its mount (AFK-3651)", async () => {
    const { a } = newAgent();
    await expect(new agent.VmPlace(a).journeyTools(false, true)).rejects.toThrow(/ffmpeg and sharp weren't put on its VM's mount/);
  });

  it("finds a VM's kit on its read-only mount, and refuses one that checkout didn't put there", async () => {
    const { a } = newAgent();
    await expect(new agent.VmPlace(a).putKit()).rejects.toThrow(/kit wasn't put on its VM's mount/);
  });
});

describe("a slot held to its size (AFK-2551)", () => {
  it("is taken by the next build only once its last hold has settled", async () => {
    const { a } = newAgent();
    const repo = { slug: "acme", name: "app" };
    const slotDir = buildShell(null, 0, repo, a.work).slotDir;
    let settle = () => {};
    a.slotHolds.set(slotDir, new Promise<void>((r) => (settle = r)));
    const place = new AgentPlace(a);
    let opened = false;
    const open = place.open(job("job-hold-0001", "build"), { kind: "build", slot: 0, stop: async () => {} } as never, { say: () => {}, stopped: () => false }).then(() => {
      opened = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(opened).toBe(false);
    settle();
    await open;
    expect(opened).toBe(true);
    expect(place.src).toBe(path.join(slotDir, "src", "acme", "app"));
  });

  it("is registered before the slot is freed, and forgotten once it settles", async () => {
    const { a } = newAgent();
    const place = new AgentPlace(a);
    a.jobs.set("job-hold-0002", { kind: "build", slot: 0, stop: async () => {} } as never);
    await place.open(job("job-hold-0002", "build"), { kind: "build", slot: 0, stop: async () => {} } as never, { say: () => {}, stopped: () => false });
    const slotDir = buildShell(null, 0, { slug: "acme", name: "app" }, a.work).slotDir;
    place.release();
    const hold = a.slotHolds.get(slotDir);
    expect(hold).toBeInstanceOf(Promise);
    await hold;
    expect(a.slotHolds.has(slotDir)).toBe(false);
  });
});

describe("a lander check's changed paths in its job (AFK-3257)", () => {
  /** What the place's command holding `label` was told. */
  const named = (place: FakePlace, label: string) => place.mores[place.argvs.findIndex((v) => v.join(" ").includes(label))] ?? {};

  it("writes the landing's paths outside the checkout, a line each, and names the file to the steps, the test runner and a journey's command", async () => {
    for (const spec of [{}, { journey: { run: "node e2e/journeys.mjs", device: "iPhone 17", appium: false, report: null } }]) {
      const { a } = newAgent();
      const place = new FakePlace(a);
      await a.runBuild(job(`job-chg-${Object.keys(spec).length}`, "test", { ...spec, changedPaths: ["old.txt", "new.txt"] }), place);
      expect(place.changed).toEqual(["old.txt\nnew.txt\n"]);
      // After the checkout, so the file is never in it, and removed as the job ends.
      expect(place.seen.indexOf("putChangedPaths")).toBeGreaterThan(place.seen.indexOf("checkout c0ffee"));
      expect(place.seen).toContain("remove changed-paths");
      expect(named(place, "make")).toMatchObject({ AFK_CHANGED_PATHS: "/fake/changed-paths" });
      if ("journey" in spec) expect(named(place, agent.JOURNEY_SCRIPT)).toMatchObject({ AFK_CHANGED_PATHS: "/fake/changed-paths" });
      else expect(named(place, "test-without-building")).toMatchObject({ TEST_RUNNER_AFK_CHANGED_PATHS: "/fake/changed-paths" });
    }
  });

  it("writes an empty file where no landing is behind the run, and none where the hub sent no list or one no line can hold", async () => {
    const { a } = newAgent();
    const empty = new FakePlace(a);
    await a.runBuild(job("job-chg-empty", "test", { changedPaths: [] }), empty);
    expect(empty.changed).toEqual([""]);
    expect(named(empty, "make")).toMatchObject({ AFK_CHANGED_PATHS: "/fake/changed-paths" });
    for (const changedPaths of [undefined, ["two\nlines.txt"], ["two\rlines.txt"], "a.txt"]) {
      const place = new FakePlace(newAgent().a);
      await place.a.runBuild(job("job-chg-none", "test", changedPaths === undefined ? {} : { changedPaths }), place);
      expect(place.seen).not.toContain("putChangedPaths");
      expect(place.mores.every((m) => !("AFK_CHANGED_PATHS" in m) && !("TEST_RUNNER_AFK_CHANGED_PATHS" in m))).toBe(true);
    }
  });

  it("is written by the agent's own place under its work directory, outside the checkout, as the job's alone", async () => {
    const place = new AgentPlace(newAgent().a);
    const file = await place.putChangedPaths("job-chg-host", "old.txt\nnew.txt\n");
    expect(file).toBe(path.join(process.env.AFK_HOME!, "mac", "journeys", "job-chg-host-changed-paths"));
    expect(readFileSync(file, "utf8")).toBe("old.txt\nnew.txt\n");
    expect(statSync(file).mode & 0o777).toBe(0o644);
    await place.remove(file);
    expect(existsSync(file)).toBe(false);
  });

  it("says in the job's log why it wrote no list where the hub sent one no line can hold", async () => {
    const { a, reports } = newAgent();
    await a.runBuild(job("job-chg-odd", "test", { changedPaths: ["two\nlines.txt"] }), new FakePlace(a));
    expect(String(reports.at(-1)!.log)).toContain("▸ no list of the landing's changed paths: the hub sent one no file of a path a line can hold");
    const { a: b, reports: none } = newAgent();
    await b.runBuild(job("job-chg-absent", "test"), new FakePlace(b));
    expect(String(none.at(-1)!.log)).not.toContain("changed paths");
  });

  it("finds a VM's list on its read-only mount, and refuses one that checkout didn't put there", async () => {
    await expect(new agent.VmPlace(newAgent().a).putChangedPaths()).rejects.toThrow(/changed paths weren't put on its VM's mount/);
  });
});
