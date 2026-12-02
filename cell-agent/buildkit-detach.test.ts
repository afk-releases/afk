import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent, attachmentsOf, BUILDKIT_DETACH_SKIP_MS, BUILDKIT_GROW_ATTACHED_MS, claimWaitsDetach, diskGrown, readConfig, type Kube } from "./agent.mts";

// A BuildKit whose disk grows only detached (AFK-10765): a fence delivery
// raises `buildkit.storage`, the claim reads short for as long as a pod holds
// the disk, and the open BuildKit never idles to zero on a busy cell. The
// build that holds the turn takes it to zero until no VolumeAttachment holds
// the disk and its PersistentVolume reads the size, then brings it up, so its
// mount grows the filesystem. A stand-in API plays each state the claim
// passes through, as hub-zot-grow.test.ts does for the hub's Zot.

const cfg = readConfig({
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
});
const NS = "/apis/apps/v1/namespaces/afk-cell-fixture/deployments";
const OPEN = `${NS}/buildkit`;
const CLAIM = "/api/v1/namespaces/afk-cell-fixture/persistentvolumeclaims/buildkit-state";
const PV = "/api/v1/persistentvolumes/pvc-0b7c";
const VAS = "/apis/storage.k8s.io/v1/volumeattachments";
const opened = { fenced: false, buildkit: { addr: "tcp://buildkit.afk-cell-fixture.svc:1234", client: null }, gateway: null, proxy: {} } as never;
const NOW = Date.parse("2026-11-26T12:00:00Z");
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
/** The turns' words for a disk that didn't grow, left attached until `hhmm` UTC (AFK-11051). */
const leaves = (hhmm: string) => `builds leave it attached until ${hhmm} UTC, when the next build's turn tries again; a new request or an agent restart tries at once`;

/** A claim grown from 64Gi to 128Gi, its resize under way since `since` minutes ago, as AKS 1.36.5 shows one grown while attached. */
const grown = (since: number | null, capacity = "64Gi", allocated?: string) => ({
  metadata: { name: "buildkit-state" },
  spec: { resources: { requests: { storage: "128Gi" } }, volumeName: "pvc-0b7c" },
  status: {
    capacity: { storage: capacity },
    ...(allocated ? { allocatedResourceStatuses: { storage: allocated } } : {}),
    conditions:
      since === null
        ? []
        : [
            { type: "Resizing", status: "True", lastTransitionTime: ago(since) },
            { type: "FileSystemResizePending", status: "True", lastTransitionTime: ago(since), message: "Waiting for user to (re-)start a pod to finish file system resize of volume on node." },
          ],
  },
});
const attachment = (pv: string, node?: string) => ({ spec: { source: { persistentVolumeName: pv }, ...(node ? { nodeName: node } : {}) } });

interface Cell {
  /** Reads of the attachments, once the pod is gone, before the disk is let go; null for never. */
  detachAfter?: number | null;
  /** Reads of the PersistentVolume, once the disk is let go, before it reads 128Gi; null for never. */
  pvAfter?: number | null;
  /** allocatedResourceStatuses the claim reads, in turn, while the BuildKit is at zero; the last stays. */
  allocated?: string[];
  /** Whether the mount grows the filesystem once it comes up on a grown disk. */
  mountGrows?: boolean;
  vas?: "forbidden";
}

/**
 * The stand-in API: one BuildKit Deployment whose pod goes once it is scaled
 * to zero, its claim, its PersistentVolume, and the VolumeAttachments.
 */
function cell(start: Record<string, any> | null, o: Cell = {}) {
  const calls: string[] = [];
  let claim = start ? structuredClone(start) : null;
  let replicas = 1;
  let gone = 0;
  let pvReads = 0;
  let allocatedReads = 0;
  let pvSize = "64Gi";
  const detached = () => {
    const after = o.detachAfter === undefined ? 1 : o.detachAfter;
    return replicas === 0 && after !== null && gone > after;
  };
  const kube = {
    get: async (p: string) => {
      if (p === CLAIM) {
        if (claim && replicas === 0 && o.allocated) {
          const s = o.allocated[Math.min(allocatedReads++, o.allocated.length - 1)];
          claim.status.allocatedResourceStatuses = { storage: s };
        }
        return claim && structuredClone(claim);
      }
      if (p === PV) {
        const after = o.pvAfter === undefined ? 0 : o.pvAfter;
        if (detached() && after !== null && pvReads++ >= after && !o.allocated?.at(-1)?.startsWith("ControllerResize")) pvSize = "128Gi";
        calls.push(`read volume ${pvSize}`);
        return { spec: { capacity: { storage: pvSize } } };
      }
      if (p === OPEN) return { spec: { replicas, selector: { matchLabels: { app: "buildkit" } } }, status: { readyReplicas: replicas } };
      return null;
    },
    patch: async (p: string, body: any) => {
      if (p.endsWith("/scale")) {
        replicas = body.spec.replicas;
        calls.push(`scale ${replicas}`);
        // Its mount grows the filesystem, where the disk under it grew.
        if (replicas === 1 && claim && pvSize === "128Gi" && o.mountGrows !== false) claim = { ...claim, status: { capacity: { storage: "128Gi" }, conditions: [] } };
      }
      return {};
    },
    apply: async () => ({}),
    list: async (p: string) => {
      if (p === VAS) {
        if (o.vas === "forbidden") throw new Error(`GET ${p}: 403 volumeattachments.storage.k8s.io is forbidden`);
        calls.push("read attachments");
        if (replicas === 0) gone++;
        return [attachment("pvc-other", "aks-other-1"), ...(detached() ? [] : [attachment("pvc-0b7c", "aks-bkdevsquad-0")])];
      }
      if (p.includes("/pods?")) return replicas > 0 ? [{ metadata: { name: "buildkit-6bdc7dd878-77jg2" }, status: { phase: "Running" } }] : [];
      return [];
    },
  } as unknown as Kube;
  const agent = new Agent(cfg, kube);
  agent.standBuildkit = async () => {};
  agent.makeRoom = async () => false;
  const told: string[] = [];
  const logged: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation((line) => (logged.push(String(line)), true));
  const build = async () => {
    let built = false;
    const done = agent.inBuildKit(opened, OPEN, async () => void (built = true, calls.push("build")), { told: (l) => told.push(l) });
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    await done;
    return built;
  };
  /** A fence delivery's new request on the claim. */
  const ask = (storage: string) => void (claim = { ...claim!, spec: { ...claim!.spec, resources: { requests: { storage } } } });
  return { agent, calls, told, logged, build, ask };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("whether a BuildKit's claim waits for a detach", () => {
  it("waits only once a resize has stood five minutes with the claim short", () => {
    expect(claimWaitsDetach(grown(10), NOW)).toBe("buildkit-state reads 64Gi of 128Gi (Resizing, FileSystemResizePending since 11:50 UTC)");
    expect(claimWaitsDetach(grown(BUILDKIT_GROW_ATTACHED_MS / 60_000), NOW)).not.toBeNull();
    expect(claimWaitsDetach(grown(1), NOW)).toBeNull();
  });

  it("doesn't wait where the claim reads its size, has no condition yet, or can't be read", () => {
    expect(claimWaitsDetach(grown(10, "128Gi"), NOW)).toBeNull();
    expect(claimWaitsDetach(grown(null), NOW)).toBeNull();
    expect(claimWaitsDetach(null, NOW)).toBeNull();
    expect(claimWaitsDetach({ spec: {}, status: {} }, NOW)).toBeNull();
  });
});

// deploy/hub/volume_detach.py's attachments(), ported with its cases.
describe("the VolumeAttachments that hold a volume", () => {
  it("names those that hold it alone, by node", () => {
    expect(attachmentsOf([attachment("pvc-0b7c", "aks-bkdevsquad-0"), attachment("pvc-other", "aks-other-1")], "pvc-0b7c")).toEqual(["pvc-0b7c on aks-bkdevsquad-0"]);
  });

  it("names one with no node yet, and none where nothing holds it", () => {
    expect(attachmentsOf([attachment("pvc-0b7c")], "pvc-0b7c")).toEqual(["pvc-0b7c on no node"]);
    expect(attachmentsOf([attachment("pvc-other", "aks-other-1"), { spec: {} }, {}], "pvc-0b7c")).toEqual([]);
    expect(attachmentsOf([], "pvc-0b7c")).toEqual([]);
  });
});

// deploy/hub/volume_detach.py's disk_grown(), ported with its cases.
describe("whether the disk under a claim has grown", () => {
  const pv = (size: string) => ({ spec: { capacity: { storage: size } } });

  it("reads the PersistentVolume, whatever the claim's filesystem reads", () => {
    expect(diskGrown(grown(10), pv("128Gi"))).toBe(true);
    expect(diskGrown(grown(10, "64Gi", "NodeResizePending"), pv("128Gi"))).toBe(true);
    expect(diskGrown(grown(10), pv("64Gi"))).toBe(false);
  });

  it("waits while the controller is still at it, and stops where it can't", () => {
    expect(diskGrown(grown(10, "64Gi", "ControllerResizeInProgress"), pv("128Gi"))).toBe(false);
    expect(diskGrown(grown(10, "64Gi", "ControllerResizeInfeasible"), pv("64Gi"))).toBe("the controller can't grow its volume (ControllerResizeInfeasible)");
  });

  it("isn't grown where the claim or the volume can't be read", () => {
    expect(diskGrown(null, pv("128Gi"))).toBe(false);
    expect(diskGrown(grown(10), null)).toBe(false);
    expect(diskGrown(grown(10), { spec: {} })).toBe(false);
  });
});

describe("a build on a BuildKit whose disk was grown", () => {
  it("brings it up as it runs where the disk grew attached", async () => {
    vi.useFakeTimers({ now: NOW });
    const c = cell(grown(10, "128Gi"));
    expect(await c.build()).toBe(true);
    expect(c.calls).toEqual(["scale 1", "build"]);
    expect(c.told).toEqual([]);
  });

  it("leaves a resize younger than five minutes to grow attached", async () => {
    vi.useFakeTimers({ now: NOW });
    const c = cell(grown(2));
    expect(await c.build()).toBe(true);
    expect(c.calls).toEqual(["scale 1", "build"]);
  });

  it("takes it to zero until no VolumeAttachment holds its disk and the disk reads its size, then builds on it", async () => {
    vi.useFakeTimers({ now: NOW });
    const c = cell(grown(10), { detachAfter: 2, pvAfter: 1 });
    expect(await c.build()).toBe(true);
    // Read first, to zero, read until the disk is let go and reads its size, then up for the build.
    expect(c.calls).toEqual([
      "read attachments", "scale 0",
      "read attachments", "read volume 64Gi",
      "read attachments", "read volume 64Gi",
      "read attachments", "read volume 64Gi",
      "read attachments", "read volume 128Gi",
      "scale 1", "build",
    ]);
    expect(c.told).toEqual([
      "buildkit-state reads 64Gi of 128Gi (Resizing, FileSystemResizePending since 11:50 UTC): its disk grows only detached, so buildkit goes to zero until no VolumeAttachment holds it and the disk reads its size, and its mount then grows the filesystem",
      "✓ buildkit-state's disk reads 128Gi and is detached: buildkit comes up on it",
      "✓ buildkit-state reads 128Gi",
    ]);
    expect(c.logged).toEqual([]);
  });

  it("waits while the controller is still growing the volume, as the claim's allocatedResourceStatuses says", async () => {
    vi.useFakeTimers({ now: NOW });
    const c = cell(grown(10, "64Gi", "ControllerResizeInProgress"), { detachAfter: 0, allocated: ["ControllerResizeInProgress", "ControllerResizeInProgress", "NodeResizePending"] });
    expect(await c.build()).toBe(true);
    // The volume reads its size at once, but the agent waits until the controller says it is done.
    expect(c.calls.filter((x) => x.startsWith("read volume"))).toEqual(["read volume 128Gi", "read volume 128Gi", "read volume 128Gi"]);
    expect(c.calls.slice(-2)).toEqual(["scale 1", "build"]);
    expect(c.told.at(-1)).toBe("✓ buildkit-state reads 128Gi");
  });

  it("stops early where the controller can't grow the volume, in the build's output and the agent's log", async () => {
    vi.useFakeTimers({ now: NOW });
    const c = cell(grown(10), { detachAfter: 0, allocated: ["ControllerResizeInfeasible"] });
    expect(await c.build()).toBe(true);
    expect(c.calls.filter((x) => x.startsWith("scale"))).toEqual(["scale 0", "scale 1"]);
    const outcome = `the controller can't grow its volume (ControllerResizeInfeasible), so it comes up as it is, and ${leaves("18:00")}`;
    expect(c.told).toContain(`buildkit-state's disk didn't grow: ${outcome}`);
    expect(c.logged.join("")).toContain(`buildkit-state: request 128Gi, capacity 64Gi: ${outcome}`);
  });

  it("brings it up as it is where the disk is still held after fifteen minutes, saying what held it", async () => {
    vi.useFakeTimers({ now: NOW });
    const c = cell(grown(10), { detachAfter: null });
    expect(await c.build()).toBe(true);
    expect(c.calls.filter((x) => x.startsWith("scale"))).toEqual(["scale 0", "scale 1"]);
    const outcome = `after 15 minutes VolumeAttachment pvc-0b7c on aks-bkdevsquad-0 still held it and its PersistentVolume didn't read 128Gi, so it comes up as it is, and ${leaves("18:15")}`;
    expect(c.told).toContain(`buildkit-state's disk didn't grow: ${outcome}`);
    expect(c.logged.join("")).toContain(`buildkit-state: request 128Gi, capacity 64Gi: ${outcome}`);
  });

  it("brings it up as it is where the disk detached but never read its size", async () => {
    vi.useFakeTimers({ now: NOW });
    const c = cell(grown(10), { detachAfter: 0, pvAfter: null });
    expect(await c.build()).toBe(true);
    expect(c.told).toContain(`buildkit-state's disk didn't grow: after 15 minutes its PersistentVolume didn't read 128Gi, so it comes up as it is, and ${leaves("18:15")}`);
  });

  it("says in the agent's log where the claim still reads short after the mount", async () => {
    vi.useFakeTimers({ now: NOW });
    const c = cell(grown(10), { detachAfter: 0, mountGrows: false });
    expect(await c.build()).toBe(true);
    expect(c.calls.slice(-2)).toEqual(["scale 1", "build"]);
    const outcome = `still short a minute after buildkit came up on the detached disk: ${leaves("18:01")}`;
    expect(c.told.at(-1)).toBe(`buildkit-state ${outcome}`);
    expect(c.logged.join("")).toContain(`buildkit-state: request 128Gi, capacity 64Gi: ${outcome}`);
  });

  // A build queued behind the turn fails once it has waited 30 minutes, and the BuildKit's rise may take 15 after the detach.
  const queued = (c: ReturnType<typeof cell>, minutesAgo: number) => {
    const waiter = { turn: { clientId: "acme", product: "fixture", sha: "0".repeat(40), kind: "a check's images" }, since: NOW - minutesAgo * 60_000, go: () => {}, told: () => {}, shown: "the cell's BuildKit", keeps: false };
    c.agent.turns.lines.set(OPEN, [{ ...waiter, since: NOW }, waiter]);
  };

  it("stops nothing where a build queued behind the turn would run out of its wait during the BuildKit's rise", async () => {
    vi.useFakeTimers({ now: NOW });
    const c = cell(grown(10), { detachAfter: 0 });
    queued(c, 20);
    expect(await c.build()).toBe(true);
    expect(c.calls).toEqual(["read attachments", "scale 1", "build"]);
    const outcome = "a build queued behind this one would run out of its 30-minute wait for its turn, so it comes up as it is, and a later turn detaches it";
    expect(c.told.at(-1)).toBe(`buildkit-state's disk didn't grow: ${outcome}`);
    expect(c.logged.join("")).toContain(`buildkit-state: request 128Gi, capacity 64Gi: ${outcome}`);
  });

  it("ends the detach early enough for a build queued behind the turn to get it after the rise", async () => {
    vi.useFakeTimers({ now: NOW });
    const c = cell(grown(10), { detachAfter: null });
    queued(c, 8);
    expect(await c.build()).toBe(true);
    expect(c.calls.filter((x) => x.startsWith("scale"))).toEqual(["scale 0", "scale 1"]);
    // 30 minutes' wait, less 8 already waited and 15 for the rise: 7 minutes of detach.
    expect(c.told).toContain(
      `buildkit-state's disk didn't grow: after 7 minutes VolumeAttachment pvc-0b7c on aks-bkdevsquad-0 still held it and its PersistentVolume didn't read 128Gi, before a build queued behind it ran out of its wait for its turn, so it comes up as it is, and ${leaves("18:07")}`,
    );
  });

  it("stops nothing where the fence doesn't let it read VolumeAttachments, and says so in the agent's log", async () => {
    vi.useFakeTimers({ now: NOW });
    const c = cell(grown(10), { vas: "forbidden" });
    expect(await c.build()).toBe(true);
    expect(c.calls).toEqual(["scale 1", "build"]);
    const outcome = "the installed fence doesn't let the agent read VolumeAttachments, so it comes up as it is: a delivery of the cell's fence target brings that read";
    expect(c.told).toEqual(["buildkit-state reads 64Gi of 128Gi (Resizing, FileSystemResizePending since 11:50 UTC)", `buildkit-state's disk didn't grow: ${outcome}`]);
    expect(c.logged.join("")).toContain(`buildkit-state: request 128Gi, capacity 64Gi: ${outcome}`);
  });
});

// A grow that can't happen stops a BuildKit at most once in each
// BUILDKIT_DETACH_SKIP_MS (AFK-11051): its turns remember the stop that
// didn't grow the disk, by the claim's request, and leave it attached.
describe("a BuildKit whose disk can't grow", () => {
  const scales = (c: ReturnType<typeof cell>) => c.calls.filter((x) => x.startsWith("scale"));
  const warnings = (c: ReturnType<typeof cell>) => c.logged.join("").split("\n").filter((l) => l.includes("buildkit-state: request"));

  it("isn't stopped where the claim says the controller can't grow it, and the log warns once in the bound", async () => {
    vi.useFakeTimers({ now: NOW });
    const c = cell(grown(10, "64Gi", "ControllerResizeInfeasible"), { detachAfter: 0 });
    expect(await c.build()).toBe(true);
    expect(c.calls).toEqual(["scale 1", "build"]);
    const outcome = `the controller can't grow its volume (ControllerResizeInfeasible), so it stays up as it is, and ${leaves("18:00")}`;
    expect(c.told).toEqual(["buildkit-state reads 64Gi of 128Gi (Resizing, FileSystemResizePending since 11:50 UTC)", `buildkit-state's disk didn't grow: ${outcome}`]);
    expect(warnings(c)).toHaveLength(1);
    expect(warnings(c)[0]).toContain(`buildkit-state: request 128Gi, capacity 64Gi: ${outcome}`);
    // The next turn, within the bound, says it in the build's output alone.
    c.told.length = 0;
    expect(await c.build()).toBe(true);
    expect(c.told).toEqual([
      "buildkit-state reads 64Gi of 128Gi (Resizing, FileSystemResizePending since 11:50 UTC): the controller can't grow its volume (ControllerResizeInfeasible), so it stays up as it is until 18:00 UTC",
    ]);
    expect(warnings(c)).toHaveLength(1);
    // Past the bound it reads the claim again, and warns again, still stopping nothing.
    vi.setSystemTime(NOW + BUILDKIT_DETACH_SKIP_MS + 60_000);
    expect(await c.build()).toBe(true);
    expect(scales(c)).toEqual(["scale 1", "scale 1", "scale 1"]);
    expect(warnings(c)).toHaveLength(2);
  });

  it("leaves a disk a detach timed out on attached for the bound, then detaches it again", async () => {
    vi.useFakeTimers({ now: NOW });
    const c = cell(grown(10), { detachAfter: null });
    expect(await c.build()).toBe(true);
    expect(scales(c)).toEqual(["scale 0", "scale 1"]);
    expect(warnings(c)).toHaveLength(1);
    c.told.length = 0;
    expect(await c.build()).toBe(true);
    // Within the bound: no stop, and no second warning.
    expect(scales(c)).toEqual(["scale 0", "scale 1", "scale 1"]);
    expect(c.told).toEqual([
      "buildkit-state reads 64Gi of 128Gi (Resizing, FileSystemResizePending since 11:50 UTC): after 15 minutes VolumeAttachment pvc-0b7c on aks-bkdevsquad-0 still held it and its PersistentVolume didn't read 128Gi, so it stays up as it is until 18:15 UTC",
    ]);
    expect(warnings(c)).toHaveLength(1);
    // Past the bound, the next turn detaches again.
    vi.setSystemTime(NOW + 15 * 60_000 + BUILDKIT_DETACH_SKIP_MS + 60_000);
    expect(await c.build()).toBe(true);
    expect(scales(c)).toEqual(["scale 0", "scale 1", "scale 1", "scale 0", "scale 1"]);
    expect(warnings(c)).toHaveLength(2);
  });

  it("detaches at once where a new request follows a detach that timed out", async () => {
    vi.useFakeTimers({ now: NOW });
    const c = cell(grown(10), { detachAfter: null });
    expect(await c.build()).toBe(true);
    c.ask("256Gi");
    expect(await c.build()).toBe(true);
    expect(scales(c)).toEqual(["scale 0", "scale 1", "scale 0", "scale 1"]);
  });

  it("detaches each grow that can happen, as before", async () => {
    vi.useFakeTimers({ now: NOW });
    const c = cell(grown(10), { detachAfter: 0 });
    expect(await c.build()).toBe(true);
    expect(c.told.at(-1)).toBe("✓ buildkit-state reads 128Gi");
    expect(scales(c)).toEqual(["scale 0", "scale 1"]);
    expect(c.agent.detachSkips.size).toBe(0);
  });
});

// A scale to zero kills any solve on the BuildKit, so the detach is safe only
// because every client of it holds the turn: each waits until the build that
// detaches has brought it up and built.
describe("every client of a BuildKit waits for a detach", () => {
  const KINDS = ["an environment's images", "a delivery's images", "a toolchain", "a check's images", "a release's images"];

  for (const kind of KINDS) {
    it(`${kind} waits for the turn that detaches`, async () => {
      vi.useFakeTimers({ now: NOW });
      const c = cell(grown(10), { detachAfter: 3, pvAfter: 1 });
      const order: string[] = [];
      const turn = (k: string) => ({ clientId: "acme", product: "fixture", sha: "0".repeat(40), kind: k });
      const first = c.agent.withBuildKit(opened, async () => void order.push(`built ${c.calls.includes("scale 0") ? "after the detach" : "attached"}`), { turn: turn("a build") });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(c.calls).toContain("scale 0");
      const second = c.agent.withBuildKit(opened, async () => void order.push(`${kind} built, ${c.calls.filter((x) => x.startsWith("scale")).at(-1)}`), { turn: turn(kind) });
      await vi.advanceTimersByTimeAsync(40 * 60_000);
      await Promise.all([first, second]);
      expect(order).toEqual(["built after the detach", `${kind} built, scale 1`]);
      expect(c.calls.filter((x) => x === "scale 0")).toHaveLength(1);
    });
  }

  // Each of the agent's ways to a BuildKit, by the method that takes it: a
  // build of its own (`this.buildctl`), a build pod that runs buildctl, and
  // its reads of the cache, all inside the turn {@link Agent.withBuildKit}
  // takes, or in makeRoom, which runs inside it.
  it("runs only inside withBuildKit's turn, in the agent's source", () => {
    const src = readFileSync(new URL("./agent.mts", import.meta.url), "utf8");
    const methods = src.split(/\n  (?=async [A-Za-z]+[<(])/);
    const uses = /this\.buildctl\(|this\.buildkitCacheBytes\(|this\.readBuildkitDisk\(|this\.pruneBuildkit\(|this\.buildkitKept\(|= (?:delivery)?[bB]uildPod\(/;
    const users = methods.filter((m) => uses.test(m)).map((m) => m.match(/^async ([A-Za-z]+)/)?.[1] ?? "?");
    expect(users.sort()).toEqual(["buildImages", "buildToolchain", "deliveryBuild", "envBuild", "keptOn", "makeRoom", "pruneInPasses"]);
    for (const m of methods.filter((x) => uses.test(x))) {
      const name = m.match(/^async ([A-Za-z]+)/)![1];
      if (["makeRoom", "keptOn", "pruneInPasses"].includes(name)) continue;
      const taken = m.indexOf("this.withBuildKit(");
      expect(taken, name).toBeGreaterThan(-1);
      // A build pod is made only inside the turn; buildctl and the cache reads run only inside it.
      const after = m.slice(taken);
      expect(/this\.buildctl\(|this\.buildkitCacheBytes\(|kube\.create\(`\/api\/v1\/namespaces\/\$\{ns\}\/pods`, pod\)/.test(after) || name === "makeRoom", name).toBe(true);
      expect(/this\.buildctl\(|this\.buildkitCacheBytes\(|kube\.create\(`\/api\/v1\/namespaces\/\$\{ns\}\/pods`, pod\)/.test(m.slice(0, taken)), name).toBe(false);
    }
    // makeRoom runs only from inBuildKit, which only withBuildKit calls, and its prune's two parts only from makeRoom (AFK-12695).
    expect(src.match(/this\.makeRoom\(/g)).toHaveLength(1);
    for (const [part, from] of Object.entries({ pruneInPasses: ["makeRoom"], stampKept: ["makeRoom"], keptOn: ["makeRoom", "stampKept"] })) {
      const callers = methods.filter((m) => m.includes(`this.${part}(`)).map((m) => m.match(/^async ([A-Za-z]+)/)?.[1]);
      expect(callers, part).toEqual(from);
    }
    expect(src.match(/this\.inBuildKit\(/g)).toHaveLength(1);
  });
});
