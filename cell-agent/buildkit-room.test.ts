import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent, BUILDKIT_ROOM, buildkitDiskLine, dayKeptOf, keptOf, NOTHING_KEPT, parseBuildkitDu, pruneArgsOf, readConfig, RELEASE_STAMP, releaseStampOf, remakesShort, SHARED_DISK_PAST, sharedClaimBytes, type Kube, type ReleaseStamp } from "./agent.mts";

// Room on a BuildKit's disk before each build (AFK-6222): on 9 Nov eight
// copies of afk filled Dev Squad's fenced BuildKit's 32Gi, its GC freed
// nothing between builds, and every build after them failed with `no space
// left on device` until a person deleted its disk.

const GiB = 2 ** 30;
const env = {
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_GATEWAY: "1",
  CELL_BUILDKIT_FENCED: "tcp://buildkit-fenced.afk-cell-fixture.svc:1234",
};
const cfg = readConfig(env);
const client = { id: "c1", slug: "c1", name: "C1" };
const fenced = { fenced: true, buildkit: { addr: "tcp://buildkit-fenced-c1.afk-cell-fixture.svc:1234", client }, gateway: null, proxy: {} } as never;
const opened = { fenced: false, buildkit: { addr: "tcp://buildkit.afk-cell-fixture.svc:1234", client: null }, gateway: null, proxy: {} } as never;
const FENCED = "/apis/apps/v1/namespaces/afk-cell-fixture/deployments/buildkit-fenced-c1";
const OPEN = "/apis/apps/v1/namespaces/afk-cell-fixture/deployments/buildkit";
const CLAIM = "/api/v1/namespaces/afk-cell-fixture/persistentvolumeclaims/buildkit-fenced-c1-state";
const disk = (usedGiB: number) => ({ usedBytes: usedGiB * GiB, sizeBytes: 32 * GiB, at: "2026-11-10T00:10:00.000Z", sharedBytes: 10 * GiB, privateBytes: 15 * GiB, ingestBytes: 3 * GiB });

// A cell whose BuildKit's disk reads as `reads` gives, one at a time, and whose old claim lingers for `claimGets` reads after its delete.
const cellWith = (reads: (ReturnType<typeof disk> | Error)[], claimGets = 0) => {
  const removed: string[] = [];
  const applied: string[] = [];
  let claimLeft = claimGets;
  const kube = {
    get: async (p: string) => {
      if (p === CLAIM) return removed.includes(CLAIM) && claimLeft-- > 0 ? { metadata: { name: "old" } } : null;
      if (p.includes("/podtemplates/")) return { metadata: { annotations: {} }, template: { spec: { containers: [{ name: "buildkitd" }], volumes: [] } } };
      return { status: { readyReplicas: 1 } };
    },
    apply: async (p: string) => void applied.push(p),
    patch: async () => ({}),
    remove: async (p: string) => void removed.push(p),
    list: async () => [],
  } as unknown as Kube;
  const agent = new Agent(cfg, kube);
  agent.fencedNet = async () => ({ resolver: "10.0.0.53", zot: "10.0.0.5" });
  const pruned: number[] = [];
  agent.readBuildkitDisk = async () => {
    const next = reads.shift();
    if (!next) throw new Error("no more readings");
    if (next instanceof Error) throw next;
    return next;
  };
  const kept: string[][] = [];
  agent.pruneBuildkit = async (_addr: string, mb: number, keep: string[] = []) => void (pruned.push(mb), kept.push(keep));
  agent.buildkitKept = async () => NOTHING_KEPT;
  return { agent, removed, applied, pruned, kept };
};

describe("a BuildKit's disk, read (AFK-6222)", () => {
  it("totals `buildctl du`'s records, Shared apart from the rest, and reads nothing from what doesn't parse", () => {
    const out = JSON.stringify([
      { ID: "a", Size: 4 * GiB, Shared: false, InUse: false },
      { ID: "b", Size: 2 * GiB, Shared: true },
      { ID: "c", Size: 1 * GiB, Shared: false, InUse: true },
      { ID: "d", Size: 0 },
    ]);
    expect(parseBuildkitDu(out)).toEqual({ sharedBytes: 2 * GiB, privateBytes: 5 * GiB });
    expect(parseBuildkitDu("[]")).toEqual({ sharedBytes: 0, privateBytes: 0 });
    expect(parseBuildkitDu("error: connection refused")).toBeNull();
    expect(parseBuildkitDu("")).toBeNull();
  });

  it("says df's figures, then the cache's records, what is outside them and the ingests", () => {
    expect(buildkitDiskLine(disk(31.5))).toBe("disk 98% full (31.5 GB of 32.0 GB, 0.5 GB free); cache 15.0 GB private and 10.0 GB shared; 6.5 GB outside the cache's records; ingests 3.0 GB");
    expect(buildkitDiskLine({ ...disk(8), sharedBytes: null, privateBytes: null, ingestBytes: null })).toBe("disk 25% full (8.0 GB of 32.0 GB, 24.0 GB free); cache unread");
  });
});

describe("room on a BuildKit's disk before a build (AFK-6222)", () => {
  it("builds at once where half the disk is free, saying the reading in the build's output and keeping it for the hello", async () => {
    const cell = cellWith([disk(12)]);
    const told: string[] = [];
    expect(BUILDKIT_ROOM).toBe(0.5);
    expect(await cell.agent.makeRoom(fenced, FENCED, (l) => told.push(l))).toBe(false);
    expect(told).toEqual(["the fenced BuildKit's disk 38% full (12.0 GB of 32.0 GB, 20.0 GB free); cache 15.0 GB private and 10.0 GB shared; 0.0 GB outside the cache's records; ingests 3.0 GB"]);
    expect(cell.pruned).toEqual([]);
    expect(cell.agent.buildkitDisks.get("c1")).toMatchObject({ kind: "fenced", clientId: "c1", usedBytes: 12 * GiB, made: null });
  });

  it("prunes until half the disk is free, and builds without remaking where the prune made the room", async () => {
    const cell = cellWith([disk(28), disk(10)]);
    const told: string[] = [];
    expect(await cell.agent.makeRoom(fenced, FENCED, (l) => told.push(l))).toBe(false);
    expect(cell.pruned).toEqual([Math.ceil((16 * GiB) / 1e6)]);
    expect(told.at(-1)).toBe("the fenced BuildKit's cache pruned to leave 22.0 GB free");
    expect(cell.removed).toEqual([]);
    expect(cell.agent.buildkitDisks.get("c1")!.made).toEqual({ by: "prune", usedBytes: 10 * GiB });
  });

  it("says what the prune took, record by record, from buildctl's --verbose listing (AFK-5146)", async () => {
    const cell = cellWith([disk(28), disk(10)]);
    cell.agent.pruneBuildkit = async () => "ID:\t\ta\nSize:\t\t2GB\nDescription:\t[linux/amd64 pty 2/5] RUN apt-get update\n\nTotal:\t2GB";
    const told: string[] = [];
    await cell.agent.makeRoom(opened, OPEN, (l) => told.push(l));
    expect(told.slice(1)).toEqual([
      "the cell's BuildKit's prune took 1 record, 1.9 GB; largest [linux/amd64 pty 2/5] RUN apt-get update (1.9 GB)",
      "the cell's BuildKit's cache pruned to leave 22.0 GB free",
    ]);
  });

  it("remakes a fenced BuildKit on an empty disk where the prune can't make the room, waiting for its old claim to be gone, then brings it up again", async () => {
    const cell = cellWith([disk(31.5), disk(30)], 2);
    const told: string[] = [];
    let built = 0;
    await cell.agent.inBuildKit(fenced, FENCED, async () => void built++, { told: (l) => told.push(l) });
    expect(built).toBe(1);
    expect(told.at(-1)).toBe("the fenced BuildKit's prune left 2.0 GB free, short of the 16.0 GB one build needs: remaking it on an empty disk");
    expect(cell.removed).toEqual([FENCED, CLAIM]);
    // Its claim and Deployment applied as it came up, and again once the old claim was gone.
    expect(cell.applied.filter((p) => p === CLAIM)).toHaveLength(2);
    expect(cell.applied.filter((p) => p === FENCED)).toHaveLength(2);
    expect(cell.agent.buildkitDisks.get("c1")).toMatchObject({ usedBytes: 31.5 * GiB, made: { by: "remake", usedBytes: 0 } });
  });

  it("fails the build, saying why, where the old claim is never gone", async () => {
    const cell = cellWith([disk(31.5), disk(30)], 1_000);
    cell.agent.remakeFencedBuildkit = ((r) => (name: string) => r.call(cell.agent, name, 10))(cell.agent.remakeFencedBuildkit);
    await expect(cell.agent.makeRoom(fenced, FENCED, () => {})).rejects.toThrow(/old disk buildkit-fenced-c1-state was not gone/);
  });

  it("never remakes the open BuildKit, whose disk is the chart's: it builds anyway, saying so", async () => {
    const cell = cellWith([disk(31.5), disk(30)]);
    const told: string[] = [];
    expect(await cell.agent.makeRoom(opened, OPEN, (l) => told.push(l))).toBe(false);
    expect(cell.pruned).toHaveLength(1);
    expect(cell.removed).toEqual([]);
    expect(told.at(-1)).toMatch(/^the cell's BuildKit's prune left 2\.0 GB free, short of the 16\.0 GB one build needs: building anyway$/);
    expect(cell.agent.buildkitDisks.get("open")).toMatchObject({ kind: "open", clientId: null });
  });

  it("holds no build back where the disk can't be read, and says so", async () => {
    const cell = cellWith([new Error("kubectl exec: container disk not found")]);
    const told: string[] = [];
    let built = 0;
    await cell.agent.inBuildKit(fenced, FENCED, async () => void built++, { told: (l) => told.push(l) });
    expect(built).toBe(1);
    expect(told).toEqual(["the fenced BuildKit's disk can't be read: kubectl exec: container disk not found"]);
    expect(cell.agent.buildkitDisks.size).toBe(0);
  });

  it("says the last readings at the hello without reading any, so a disk that can't be read, or reads slowly, never holds it back", async () => {
    const cell = cellWith([disk(12)]);
    const hellos: any[] = [];
    cell.agent.call = (async (_o: string, route: string, body: any) => {
      if (route === "/api/cells/agent/hello") hellos.push(body);
      return { clients: [], chart: null, commands: [] };
    }) as never;
    cell.agent.nodeArchitectures = async () => ["arm64"];
    cell.agent.registryDisk = async () => null;
    cell.agent.readCluster = (async () => null) as never;
    await cell.agent.hello();
    expect(hellos[0]).not.toHaveProperty("buildkitDisks");
    await cell.agent.makeRoom(fenced, FENCED, () => {});
    let reads = 0;
    cell.agent.readBuildkitDisk = async () => (reads++, new Promise(() => {}));
    await cell.agent.hello();
    expect(reads).toBe(0);
    expect(hellos[1].buildkitDisks).toEqual([expect.objectContaining({ kind: "fenced", clientId: "c1", usedBytes: 12 * GiB })]);
  });
});

// A day's later releases ran the default image's day-keyed upgrade again
// (AFK-9644): the prune before each build takes first what was used longest
// ago and least often, and a cached build never loads the upgrade's record.
describe("the open BuildKit's prune leaves today's apt upgrades (AFK-9644)", () => {
  const now = new Date("2026-11-23T14:00:00Z");
  const exec = (command: string) => `mount / from exec /bin/sh -c ${command}`;
  const record = (id: string, description: string, lastUsedAt: string | null, createdAt = "2026-11-23T00:30:00Z") => ({ id, description, lastUsedAt, createdAt, size: GiB });

  it("names each record of an `apt-get upgrade` step used since the UTC day began, and no other", () => {
    const du = JSON.stringify([
      record("today", exec("apt-get update   && apt-mark hold gh >/dev/null   && apt-get upgrade -y --no-install-recommends"), "2026-11-23T07:55:00Z"),
      record("optioned", exec("apt-get $fixes update   && apt-get $fixes upgrade -y --no-install-recommends"), "2026-11-23T00:00:00Z"),
      record("unused", exec("apt-get update && apt-get upgrade -y"), null, "2026-11-23T09:00:00Z"),
      record("yesterday", exec("apt-get update && apt-get upgrade -y"), "2026-11-22T23:59:59Z"),
      record("install", exec("apt-get update   && apt-get install -y --no-install-recommends python3 make g++"), "2026-11-23T13:00:00Z"),
      record("hub", "[hub  6/17] COPY --from=build --chown=node:node /src/.next/standalone ./", "2026-11-23T13:00:00Z"),
      record("not/an-id", exec("apt-get upgrade -y"), "2026-11-23T13:00:00Z"),
    ]);
    expect(dayKeptOf(du, now)).toEqual(["today", "optioned", "unused"]);
    expect(dayKeptOf("error: connection refused", now)).toEqual([]);
    expect(dayKeptOf("", now)).toEqual([]);
  });

  it("keeps the day-keyed step of every image the release train builds, as its Dockerfile on this tree writes it", () => {
    for (const image of ["default", "shell", "builder", "hub"]) {
      const lines = readFileSync(new URL(`../images/${image}/Dockerfile`, import.meta.url), "utf8").split("\n");
      const at = lines.findIndex((l) => l.startsWith("ARG AFK_APT_DAY"));
      expect(at, image).toBeGreaterThan(-1);
      const run: string[] = [];
      for (const l of lines.slice(at + 1)) {
        run.push(l.replace(/\\$/, ""));
        if (!l.endsWith("\\")) break;
      }
      expect(run[0], image).toMatch(/^RUN /);
      const command = run.join("").replace(/^RUN /, "");
      expect(dayKeptOf(JSON.stringify([record(image, exec(command), "2026-11-23T08:00:00Z")]), now), image).toEqual([image]);
    }
  });

  it("keeps them out of the open BuildKit's prune, saying how many, and leaves a fenced BuildKit's prune as it was", async () => {
    const open = cellWith([disk(28), disk(10)]);
    open.agent.buildkitKept = async () => ({ ...NOTHING_KEPT, day: ["a1", "b2"] });
    const told: string[] = [];
    await open.agent.makeRoom(opened, OPEN, (l) => told.push(l));
    expect(open.kept).toEqual([["a1", "b2"]]);
    expect(told).toContain("the cell's BuildKit's prune leaves today's 2 apt-get upgrade records");

    const fence = cellWith([disk(28), disk(10)]);
    let read = 0;
    fence.agent.buildkitKept = async () => (read++, { ...NOTHING_KEPT, day: ["a1"] });
    await fence.agent.makeRoom(fenced, FENCED, () => {});
    expect(read).toBe(0);
    expect(fence.kept).toEqual([[]]);
  });

  it("prunes as before where `buildctl du` can't be read", async () => {
    const cell = cellWith([disk(28), disk(10)]);
    cell.agent.buildkitKept = async () => Promise.reject(new Error("connection refused"));
    const told: string[] = [];
    expect(await cell.agent.makeRoom(opened, OPEN, (l) => told.push(l))).toBe(false);
    expect(cell.kept).toEqual([[]]);
    expect(told.at(-1)).toBe("the cell's BuildKit's cache pruned to leave 22.0 GB free");
  });

  it("hands buildctl one filter that leaves each record it keeps, and none where it keeps nothing", () => {
    const base = ["--addr", "tcp://b:1234", "prune", "--all", "--verbose", "--keep-storage", "16000", "--free-storage", "16000"];
    expect(pruneArgsOf("tcp://b:1234", 16000, ["a1", "b2"])).toEqual([...base, "--filter", "id!=a1,id!=b2"]);
    expect(pruneArgsOf("tcp://b:1234", 16000, [])).toEqual(base);
  });
});

// Every release rebuilt the runner's build stage (AFK-12695): the prune
// before each build took the records the release before had just made, as
// used once, and a cached build never loads a record again, so its time
// stays the build's that made it.
describe("the open BuildKit's prune leaves what releases left (AFK-12695)", () => {
  type Rec = { id: string; description: string; createdAt: string; lastUsedAt: string };
  const at = (ms: number) => new Date(ms).toISOString();
  // A cell whose open BuildKit lists `records`, and whose Deployment holds what each release's turn stamps.
  const releasing = (reads: ReturnType<typeof disk>[]) => {
    const cell = cellWith(reads);
    const records: Rec[] = [];
    const stamps: string[] = [];
    cell.agent.buildkitKept = async (_addr: string, stamp: ReleaseStamp | null, now: Date) => keptOf(JSON.stringify(records), now, stamp);
    cell.agent.kube.patch = (async (p: string, body: any) => {
      const stamp = body?.metadata?.annotations?.[RELEASE_STAMP];
      if (p === OPEN && stamp !== undefined) stamps.push(stamp);
      return {};
    }) as never;
    const stamp = () => releaseStampOf(stamps.at(-1));
    const make = (id: string, description: string) => {
      const t = at(Date.parse(stamp()!.at) + 60_000);
      records.push({ id, description, createdAt: t, lastUsedAt: t });
    };
    return { ...cell, records, stamps, stamp, make };
  };
  const release = (stamp: ReleaseStamp | null) => ({ release: true, stamp, at: new Date().toISOString() });
  afterEach(() => void vi.useRealTimers());

  it("keeps what the newest release made, and what each release left, through the releases that take it from the cache", async () => {
    const T = Date.parse("2026-12-01T09:00:00Z");
    vi.useFakeTimers({ now: T, toFake: ["Date"] });
    const cell = releasing([disk(12), disk(28), disk(10), disk(28), disk(10)]);
    cell.records.push({ id: "old", description: "[linux/amd64 hub 3/17] RUN npm ci", createdAt: "2026-11-20T00:00:00Z", lastUsedAt: "2026-11-20T00:00:00Z" });
    // Release A has room, builds the runner's build stage whole, and stamps.
    await cell.agent.makeRoom(opened, OPEN, () => {}, release(null));
    expect(cell.stamp()).toMatchObject({ kept: [] });
    cell.make("x", "[linux/amd64 build 19/19] RUN sh /tmp/relocate.sh /opt/afk");
    vi.setSystemTime(T + 20 * 60_000);
    // Release B prunes, leaving x, and takes it from the cache without loading it.
    const toldB: string[] = [];
    await cell.agent.makeRoom(opened, OPEN, (l) => toldB.push(l), release(cell.stamp()));
    expect(cell.kept).toEqual([["x"]]);
    expect(toldB).toContain("the cell's BuildKit's prune leaves 1 record the newest release used");
    expect(cell.stamp()).toMatchObject({ kept: ["x"] });
    vi.setSystemTime(T + 40 * 60_000);
    // Release C's prune still leaves x, as B's carried on.
    const toldC: string[] = [];
    await cell.agent.makeRoom(opened, OPEN, (l) => toldC.push(l), release(cell.stamp()));
    expect(cell.kept).toEqual([["x"], ["x"]]);
    expect(toldC).toContain("the cell's BuildKit's prune leaves 1 record earlier releases left");
    expect(cell.stamp()).toMatchObject({ kept: ["x"] });
  });

  it("gives up earlier releases' records, then the newest release's, a prune at a time, where room still falls short", async () => {
    const cell = releasing([disk(28), disk(26), disk(24), disk(20)]);
    const t = at(Date.now() - 60 * 60_000);
    cell.records.push({ id: "older", description: "[linux/arm64 stage-7 2/4] COPY --from=build /opt/afk /opt/afk", createdAt: t, lastUsedAt: t });
    cell.records.push({ id: "newer", description: "[linux/amd64 own 3/9] RUN node build.mjs", createdAt: at(Date.now() - 10 * 60_000), lastUsedAt: at(Date.now() - 10 * 60_000) });
    cell.agent.buildkitKept = async (_a, stamp, now) => ({ ...keptOf(JSON.stringify(cell.records), now, stamp), day: ["apt"] });
    const told: string[] = [];
    await cell.agent.makeRoom(opened, OPEN, (l) => told.push(l), release({ at: at(Date.now() - 30 * 60_000), kept: ["older", "gone"] }));
    expect(cell.kept).toEqual([["apt", "newer", "older"], ["apt", "newer"], ["apt"]]);
    expect(told.filter((l) => l.includes("prune"))).toEqual([
      "the cell's BuildKit's prune leaves today's 1 apt-get upgrade record, 1 record the newest release used and 1 record earlier releases left",
      "the cell's BuildKit's prune left 6.0 GB free, short of the 16.0 GB one build needs: pruning again, leaving today's 1 apt-get upgrade record and 1 record the newest release used",
      "the cell's BuildKit's prune left 8.0 GB free, short of the 16.0 GB one build needs: pruning again, leaving today's 1 apt-get upgrade record",
      "the cell's BuildKit's prune left 12.0 GB free, short of the 16.0 GB one build needs: building anyway",
    ]);
    // What the last prune left is what the next release carries.
    expect(cell.stamp()).toMatchObject({ kept: ["apt"] });
  });

  it("prunes once where the keep leaves room", async () => {
    const cell = releasing([disk(28), disk(10)]);
    const t = at(Date.now() - 60 * 60_000);
    cell.records.push({ id: "older", description: "COPY", createdAt: t, lastUsedAt: t });
    await cell.agent.makeRoom(opened, OPEN, () => {}, release({ at: at(Date.now() - 30 * 60_000), kept: ["older"] }));
    expect(cell.kept).toEqual([["older"]]);
  });

  it("keeps only today's upgrades where no release has stamped, and stamps the first", async () => {
    const cell = releasing([disk(28), disk(10)]);
    cell.records.push({ id: "fresh", description: "COPY", createdAt: at(Date.now() - 60_000), lastUsedAt: at(Date.now() - 60_000) });
    await cell.agent.makeRoom(opened, OPEN, () => {}, release(null));
    expect(cell.kept).toEqual([[]]);
    expect(cell.stamps).toHaveLength(1);
  });

  it("reads no stamp from an annotation that isn't one, and no id that isn't BuildKit's", () => {
    expect(releaseStampOf("not json")).toBeNull();
    expect(releaseStampOf(JSON.stringify({ at: "never", kept: [] }))).toBeNull();
    expect(releaseStampOf(JSON.stringify({ at: "2026-12-01T11:00:00Z", kept: ["a1", "not/an-id", 3] }))).toEqual({ at: "2026-12-01T11:00:00Z", kept: ["a1"] });
  });

  it("leaves what releases left from a build that is no release, and never moves the stamp", async () => {
    const cell = releasing([disk(28), disk(10)]);
    const t = at(Date.now() - 60 * 60_000);
    cell.records.push({ id: "older", description: "COPY", createdAt: t, lastUsedAt: t });
    await cell.agent.makeRoom(opened, OPEN, () => {}, { release: false, stamp: { at: at(Date.now() - 30 * 60_000), kept: ["older"] }, at: at(Date.now()) });
    expect(cell.kept).toEqual([["older"]]);
    expect(cell.stamps).toEqual([]);
  });

  it("keeps nothing on a fenced BuildKit and never stamps it", async () => {
    const cell = releasing([disk(28), disk(10)]);
    let read = 0;
    cell.agent.buildkitKept = async () => (read++, { ...NOTHING_KEPT, recent: ["x"] });
    await cell.agent.makeRoom(fenced, FENCED, () => {}, release({ at: at(Date.now()), kept: ["x"] }));
    expect(read).toBe(0);
    expect(cell.kept).toEqual([[]]);
    expect(cell.stamps).toEqual([]);
  });

  it("reads the release before once a turn, before the turn stamps its own, so a build run again reads the same", async () => {
    const before = JSON.stringify({ at: "2026-12-01T11:00:00Z", kept: ["x"] });
    let annotation = before;
    const cell = cellWith([]);
    cell.agent.kube.get = (async (p: string) => (p === OPEN ? { metadata: { annotations: { [RELEASE_STAMP]: annotation } } } : null)) as never;
    const turns: unknown[] = [];
    cell.agent.inBuildKit = (async (_w: unknown, _p: string, fn: () => Promise<unknown>, { turn }: { turn?: unknown }) => {
      turns.push(turn);
      annotation = JSON.stringify({ at: "2026-12-01T12:00:00Z", kept: [] });
      if (turns.length === 1) throw new Error("EOF");
      return fn();
    }) as never;
    cell.agent.buildkitEnds = async () => ["buildkit-0 is gone"];
    await cell.agent.withBuildKit(opened, async () => "built", { turn: { clientId: "c1", product: "afk", sha: "0".repeat(40), kind: "a release's images" }, again: true });
    expect(turns).toEqual([expect.objectContaining({ release: true, stamp: releaseStampOf(before) }), turns[0]]);
  });
  it("carries the stamp before on where `buildctl du` can't be read, so one failed read loses nothing", async () => {
    const before = { at: at(Date.now() - 30 * 60_000), kept: ["x", "y"] };
    const roomy = releasing([disk(12)]);
    roomy.agent.buildkitKept = async () => Promise.reject(new Error("du: deadline exceeded"));
    await roomy.agent.makeRoom(opened, OPEN, () => {}, release(before));
    expect(roomy.stamp()).toMatchObject({ kept: ["x", "y"] });

    const pruning = releasing([disk(28), disk(10)]);
    pruning.agent.buildkitKept = async () => Promise.reject(new Error("du: deadline exceeded"));
    await pruning.agent.makeRoom(opened, OPEN, () => {}, release(before));
    expect(pruning.kept).toEqual([[]]);
    expect(pruning.stamp()).toMatchObject({ kept: ["x", "y"] });
  });

  it("keeps only the newest release's own records, not the builds' between, and drops a carried record the release rebuilt", () => {
    const stamp = { at: "2026-12-01T10:00:00Z", until: "2026-12-01T10:10:00Z", kept: ["stage", "ownold", "gone"] };
    const du = JSON.stringify([
      { id: "stage", description: "[linux/amd64 build 19/19] RUN sh /tmp/relocate.sh /opt/afk", lastUsedAt: "2026-12-01T09:00:00Z" },
      { id: "ownold", description: "[linux/amd64 own 3/9] RUN node build.mjs", lastUsedAt: "2026-12-01T09:40:00Z" },
      { id: "ownnew", description: "[linux/amd64 own 3/9] RUN node build.mjs", lastUsedAt: "2026-12-01T10:05:00Z" },
      { id: "env", description: "[env 2/5] RUN npm ci", lastUsedAt: "2026-12-01T10:20:00Z" },
    ]);
    expect(keptOf(du, new Date("2026-12-01T10:30:00Z"), stamp)).toEqual({ day: [], recent: ["ownnew"], carried: ["stage"] });
  });

  // An exec's record is described `mount / from exec <its command>` alone, so
  // the amd64 and arm64 records of one step share a description, and only
  // their parents name the platform (AFK-13933).
  describe("a carried record goes only for a rebuild of its step on its own platform (AFK-13933)", () => {
    const stamp = { at: "2026-12-01T10:00:00Z", until: "2026-12-01T10:10:00Z", kept: ["amdrel"] };
    const relocate = "mount / from exec /bin/bash -eo pipefail -c sh /tmp/relocate.sh /opt/afk";
    const rec = (id: string, description: string, lastUsedAt: string, parents: string[]) => ({ id, description, lastUsedAt, parents });
    const before = "2026-12-01T09:00:00Z";
    const inside = "2026-12-01T10:05:00Z";
    const now = new Date("2026-12-01T10:30:00Z");
    // amd64's relocate record, carried, under an exec of its own and the step that labels its platform.
    const amd64 = [
      rec("amdcopy", "[linux/amd64 build 17/19] COPY images/runner/ /src/", before, ["base"]),
      rec("amdchmod", "mount / from exec /bin/sh -c chmod -R a+rX /src", before, ["amdcopy"]),
      rec("amdrel", relocate, before, ["amdchmod"]),
    ];

    it("keeps amd64's relocate record where arm64's, described the same, is the one the newest release used", () => {
      const du = JSON.stringify([
        ...amd64,
        rec("armcopy", "[linux/arm64 build 17/19] COPY images/runner/ /src/", inside, ["base"]),
        rec("armchmod", "mount / from exec /bin/sh -c chmod -R a+rX /src", inside, ["armcopy"]),
        rec("armrel", relocate, inside, ["armchmod"]),
      ]);
      expect(keptOf(du, now, stamp)).toEqual({ day: [], recent: ["armcopy", "armchmod", "armrel"], carried: ["amdrel"] });
    });

    it("drops amd64's carried relocate record where the newest release rebuilt it on amd64", () => {
      const du = JSON.stringify([
        ...amd64,
        rec("amdcopy2", "[linux/amd64 build 17/19] COPY images/runner/ /src/", inside, ["base"]),
        rec("amdchmod2", "mount / from exec /bin/sh -c chmod -R a+rX /src", inside, ["amdcopy2"]),
        rec("amdrel2", relocate, inside, ["amdchmod2"]),
      ]);
      expect(keptOf(du, now, stamp).carried).toEqual([]);
    });

    it("reads the stage up the parents through today's apt-get upgrade records", () => {
      const upgrade = "mount / from exec /bin/sh -c apt-get update && apt-get upgrade -y";
      const du = JSON.stringify([
        rec("amdcopy", "[linux/amd64 build 17/19] COPY images/runner/ /src/", before, ["base"]),
        rec("amdapt", upgrade, before, ["amdcopy"]),
        rec("amdrel", relocate, before, ["amdapt"]),
        rec("armcopy", "[linux/arm64 build 17/19] COPY images/runner/ /src/", inside, ["base"]),
        rec("armapt", upgrade, inside, ["armcopy"]),
        rec("armrel", relocate, inside, ["armapt"]),
      ]);
      expect(keptOf(du, now, stamp)).toEqual({ day: ["amdapt", "armapt"], recent: ["armcopy", "armrel"], carried: ["amdrel"] });
    });

    it("ends a walk up parents that loop, and keeps a carried record with no description", () => {
      const looped = JSON.stringify([rec("amdrel", relocate, before, ["loop"]), rec("loop", "mount / from exec true", before, ["amdrel"]), rec("armrel", relocate, inside, ["armchmod"])]);
      expect(keptOf(looped, now, stamp).carried).toEqual([]);
      const blank = JSON.stringify([rec("amdrel", "", before, []), rec("armrel", "", inside, [])]);
      expect(keptOf(blank, now, stamp).carried).toEqual(["amdrel"]);
    });

    it("supersedes by description alone where a parent is missing, or no step up the parents names its stage", () => {
      const arm = rec("armrel", relocate, inside, ["armchmod"]);
      const missing = JSON.stringify([...amd64, arm]);
      expect(keptOf(missing, now, stamp).carried).toEqual([]);
      const unlabelled = JSON.stringify([rec("pulled", "pulled from docker.io/library/node:24", before, []), rec("amdrel", relocate, before, ["pulled"]), rec("armrel", relocate, inside, ["pulled"])]);
      expect(keptOf(unlabelled, now, stamp).carried).toEqual([]);
    });
  });

  // The steady state (round 1's F1): many releases, other builds adding
  // records between them, and BuildKit's prune taking the oldest first.
  it("keeps the runner's build stage through releases with other builds between them, the disk under 70% before each", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-01T09:00:00Z"), toFake: ["Date"] });
    const size = 64 * GiB;
    type Rec = { id: string; description: string; createdAt: string; lastUsedAt: string; size: number };
    const records: Rec[] = [];
    const stamps: string[] = [];
    const pruned: string[] = [];
    const usedBytes = () => records.reduce((a, r) => a + r.size, 0);
    const cell = cellWith([]);
    cell.agent.readBuildkitDisk = async () => ({ usedBytes: usedBytes(), sizeBytes: size, at: new Date().toISOString(), sharedBytes: 0, privateBytes: usedBytes(), ingestBytes: 0 });
    cell.agent.buildkitKept = async (_a: string, stamp: ReleaseStamp | null, now: Date) => keptOf(JSON.stringify(records), now, stamp);
    // BuildKit's prune: the least recently used first, until `mb` is free, sparing what the filter names.
    cell.agent.pruneBuildkit = async (_a: string, mb: number, keep: string[] = []) => {
      for (const r of [...records].filter((x) => !keep.includes(x.id)).sort((a, b) => Date.parse(a.lastUsedAt) - Date.parse(b.lastUsedAt))) {
        if (size - usedBytes() >= mb * 1e6) break;
        records.splice(records.indexOf(r), 1);
        pruned.push(r.description);
      }
    };
    cell.agent.kube.patch = (async (_p: string, body: any) => void stamps.push(body?.metadata?.annotations?.[RELEASE_STAMP])) as never;
    let n = 0;
    const tick = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);
    const make = (description: string, gb: number) => {
      const t = new Date().toISOString();
      records.push({ id: `r${n++}`, description, createdAt: t, lastUsedAt: t, size: gb * GiB });
    };
    const use = (description: string) => records.filter((r) => r.description === description).forEach((r) => (r.lastUsedAt = new Date().toISOString()));
    const stage = ["[linux/amd64 build 19/19] RUN sh /tmp/relocate.sh /opt/afk", "[linux/arm64 build 19/19] RUN sh /tmp/relocate.sh /opt/afk", "mount /opt/afk from exec /bin/sh -c sh /tmp/relocate.sh /opt/afk"];
    const copies = ["[linux/amd64 stage-7 2/4] COPY --from=build /opt/afk /opt/afk", "[linux/arm64 stage-7 2/4] COPY --from=build /opt/afk /opt/afk"];
    for (let i = 0; i < 20; i++) (make(`[old ${i}] RUN apt-get install`, 1), tick(1));
    const turnOn = async (release: boolean, build: () => void) => {
      const turn = { release, stamp: releaseStampOf(stamps.at(-1)), at: new Date().toISOString() };
      const before = usedBytes() / size;
      await cell.agent.makeRoom(opened, OPEN, () => {}, turn);
      tick(1);
      build();
      tick(5);
      cell.agent.endRelease(OPEN, turn);
      return before;
    };
    // The first release builds the runner's stage whole; the mounts of both architectures share a description.
    await turnOn(true, () => {
      for (const d of [...stage, stage[2]]) make(d, d.startsWith("mount") ? 2 : 3);
      for (const d of copies) make(d, 2.9);
      make("[linux/amd64 own 3/9] RUN node build.mjs", 0.3);
    });
    const readings: number[] = [];
    for (let i = 0; i < 40; i++) {
      // Between releases, other builds: 4 GB of records no release uses.
      for (let e = 0; e < 4; e++) (await turnOn(false, () => make(`[env ${i}.${e}] RUN npm ci`, 1)), tick(2));
      // A cached release: the copies loaded under the own stage, which it builds again.
      readings.push(await turnOn(true, () => (copies.forEach(use), make("[linux/amd64 own 3/9] RUN node build.mjs", 0.3))));
    }
    expect(pruned.filter((d) => stage.includes(d) || copies.includes(d))).toEqual([]);
    expect(pruned.length).toBeGreaterThan(100);
    expect(Math.max(...readings)).toBeLessThan(0.7);
  });
});

// On the client's local sample its claims are local-path (AFK-14836): a
// directory on the kind node, with no size of its own, so df under a
// BuildKit's state read the node's whole disk, which session disks, images
// and the Zot share, and every build remade the fenced BuildKit.
describe("a BuildKit's disk on a filesystem its claim shares (AFK-14836)", () => {
  const KiB = 1024;
  const dfOut = (sizeGiB: number, usedGiB: number) => `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/root ${sizeGiB * GiB / KiB} ${usedGiB * GiB / KiB} ${(sizeGiB - usedGiB) * GiB / KiB} 90% /state\n`;
  const claimOf = (request: string, capacity?: string) => ({ spec: { resources: { requests: { storage: request } } }, ...(capacity ? { status: { capacity: { storage: capacity } } } : {}) });
  const OPEN_CLAIM = "/api/v1/namespaces/afk-cell-fixture/persistentvolumeclaims/buildkit-state";

  // A cell whose BuildKit's `disk` sidecar answers df with `df`, and du of its state with each of `own` in turn (an Error fails it), its claims reading as `claim`.
  const cellOn = (df: string | string[], own: (number | string | Error)[], claim: Record<string, unknown> | null) => {
    const removed: string[] = [];
    const ran: string[][] = [];
    const kube = {
      get: async (p: string) => (p === CLAIM || p === OPEN_CLAIM ? (removed.includes(p) ? null : claim) : p.includes("/podtemplates/") ? { metadata: { annotations: {} }, template: { spec: { containers: [{ name: "buildkitd" }], volumes: [] } } } : { status: { readyReplicas: 1 } }),
      apply: async () => {},
      patch: async () => ({}),
      remove: async (p: string) => void removed.push(p),
      list: async () => [],
    } as unknown as Kube;
    const agent = new Agent(cfg, kube);
    agent.fencedNet = async () => ({ resolver: "10.0.0.53", zot: "10.0.0.5" });
    const dfs = Array.isArray(df) ? [...df] : null;
    agent.buildkitDiskExec = async (_name: string, args: string[]) => {
      ran.push(args);
      if (args[0] === "df") return dfs ? dfs.shift()! : (df as string);
      if (args.at(-1) === "/state") {
        const next = own.shift();
        if (next === undefined || next instanceof Error) throw next ?? new Error("no more readings");
        if (typeof next === "string") return next;
        return `${Math.round(next * GiB / KiB)}\t/state\n`;
      }
      return `${3 * GiB / KiB}\t/state/runc-overlayfs/content/ingest\n`;
    };
    agent.buildkitDu = async () => null;
    const pruned: number[] = [];
    agent.pruneBuildkit = async (_addr: string, mb: number) => void pruned.push(mb);
    agent.buildkitKept = async () => NOTHING_KEPT;
    const warned: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => (warned.push(String(chunk)), true));
    return { agent, removed, ran, pruned, warned };
  };
  afterEach(() => vi.restoreAllMocks());

  // What one makeRoom did: whether it remade, what it told, pruned and removed, whether the remake warning was logged, and what it kept for the hello.
  const roomOn = async (cell: ReturnType<typeof cellOn>, way: never, p: string) => {
    const told: string[] = [];
    const remade = await cell.agent.makeRoom(way, p, (l) => told.push(l));
    const kept = cell.agent.buildkitDisks.get(p === OPEN ? "open" : "c1");
    return { remade, told, pruned: cell.pruned.length, removed: cell.removed, warned: cell.warned.some((l) => l.includes("is remade on an empty one")), kept: kept ?? null, keptShared: kept ? "sharedFreeBytes" in kept : null, duOfState: cell.ran.some((a) => a[0] === "du" && a.at(-1) === "/state") };
  };

  it("builds on the sample's reading without a prune or a remake: a 32Gi claim on a 500 GB node disk 90% full, its state 1.2 GB", async () => {
    // What the hub keeps is the claim's figures, and nothing of the node's.
    expect(await roomOn(cellOn(dfOut(500, 450), [1.2], claimOf("32Gi", "32Gi")), fenced, FENCED)).toMatchObject({
      remade: false,
      told: ["the fenced BuildKit's disk 4% full (1.2 GB of 32.0 GB, 30.8 GB free) as its claim reads it, on a filesystem it shares with 50.0 GB free; cache unread; ingests 3.0 GB"],
      pruned: 0,
      removed: [],
      warned: false,
      kept: { usedBytes: Math.round((1.2 * GiB) / KiB) * KiB, sizeBytes: 32 * GiB, made: null },
      keptShared: false,
    });
  });

  it("still prunes, and remakes, a fenced BuildKit whose own state fills its claim on a shared filesystem", async () => {
    expect(await roomOn(cellOn(dfOut(500, 450), [30, 29], claimOf("32Gi", "32Gi")), fenced, FENCED)).toMatchObject({
      remade: true,
      told: expect.arrayContaining(["the fenced BuildKit's prune left 3.0 GB free, short of the 16.0 GB one build needs: remaking it on an empty disk"]),
      pruned: 1,
      removed: [FENCED, CLAIM],
    });
  });

  it("reads the open BuildKit's claim the same way, and builds without pruning", async () => {
    expect(await roomOn(cellOn(dfOut(500, 450), [2], claimOf("64Gi", "64Gi")), opened, OPEN)).toMatchObject({
      remade: false,
      told: [expect.stringMatching(/^the cell's BuildKit's disk 3% full \(2\.0 GB of 64\.0 GB, 62\.0 GB free\) as its claim reads it/)],
      pruned: 0,
    });
  });

  it("reads a disk of its own by df as before, and du of its state never runs", async () => {
    expect(await roomOn(cellOn([dfOut(31, 30), dfOut(31, 29)], [], claimOf("32Gi", "32Gi")), fenced, FENCED)).toMatchObject({
      remade: true,
      told: expect.arrayContaining(["the fenced BuildKit's disk 97% full (30.0 GB of 31.0 GB, 1.0 GB free); cache unread; ingests 3.0 GB"]),
      removed: [FENCED, CLAIM],
      duOfState: false,
    });
  });

  it("never falls back to df's figures where du of the state fails on a shared filesystem: before the build it holds nothing back, and after a prune it builds without a remake", async () => {
    const before = await roomOn(cellOn(dfOut(500, 450), [new Error("du: timed out")], claimOf("32Gi", "32Gi")), fenced, FENCED);
    const after = await roomOn(cellOn(dfOut(500, 450), [20, new Error("du: timed out")], claimOf("32Gi", "32Gi")), fenced, FENCED);
    expect({ before, after }).toMatchObject({
      before: { remade: false, told: ["the fenced BuildKit's disk can't be read: du: timed out"], pruned: 0 },
      after: { remade: false, told: expect.arrayContaining(["the fenced BuildKit's prune left a disk that can't be read, short of the 16.0 GB one build needs: building anyway"]), pruned: 1, removed: [], warned: false },
    });
  });

  it("reads a du on a shared filesystem that answers nothing, or no size, as a disk that can't be read, never as empty", async () => {
    const read = async (said: string) => await roomOn(cellOn(dfOut(500, 450), [said], claimOf("32Gi", "32Gi")), fenced, FENCED);
    const unread = { remade: false, told: ["the fenced BuildKit's disk can't be read: du said nothing that reads as /state's size"], kept: null };
    expect([await read(""), await read("du: cannot access '/state'\n")]).toMatchObject([unread, unread]);
  });

  it("remakes only a fenced BuildKit outside a sandbox, and on a shared filesystem only where the prune's reading came back", () => {
    const at = (fenced: boolean, sandbox: boolean, readAfter: boolean, shared: boolean) => remakesShort({ fenced, sandbox, readAfter, shared });
    expect([at(true, false, true, false), at(true, false, false, false), at(true, false, true, true), at(true, false, false, true), at(false, false, true, false), at(true, true, true, false)]).toEqual([true, true, true, false, false, false]);
  });

  it("takes a filesystem as shared only past half as large again as the larger of the claim's request and capacity, and keeps df's figures where the claim can't be read", () => {
    const df = (sizeGiB: number) => ({ sizeBytes: sizeGiB * GiB });
    // The last but four is a claim growing from 32Gi to 64Gi whose filesystem has grown before its capacity says so.
    const cases: [number, Record<string, unknown> | null][] = [[500, claimOf("32Gi", "32Gi")], [31.4, claimOf("32Gi", "32Gi")], [48, claimOf("32Gi", "32Gi")], [49, claimOf("32Gi", "32Gi")], [63, claimOf("64Gi", "32Gi")], [500, claimOf("32Gi")], [500, null], [500, claimOf("lots")], [500, {}]];
    expect({ past: SHARED_DISK_PAST, read: cases.map(([size, claim]) => sharedClaimBytes(df(size), claim)) }).toEqual({ past: 1.5, read: [32 * GiB, null, null, 32 * GiB, null, 32 * GiB, null, null, null] });
  });
});
