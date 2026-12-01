import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Agent, BUILDKIT_ROOM, buildkitDiskLine, dayKeptOf, parseBuildkitDu, pruneArgsOf, readConfig, type Kube } from "./agent.mts";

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
  agent.buildkitDayKept = async () => [];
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
    await cell.agent.inBuildKit(fenced, FENCED, async () => void built++, (l) => told.push(l));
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
    await cell.agent.inBuildKit(fenced, FENCED, async () => void built++, (l) => told.push(l));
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
    open.agent.buildkitDayKept = async () => ["a1", "b2"];
    const told: string[] = [];
    await open.agent.makeRoom(opened, OPEN, (l) => told.push(l));
    expect(open.kept).toEqual([["a1", "b2"]]);
    expect(told).toContain("the cell's BuildKit's prune leaves today's 2 apt-get upgrade records");

    const fence = cellWith([disk(28), disk(10)]);
    let read = 0;
    fence.agent.buildkitDayKept = async () => (read++, ["a1"]);
    await fence.agent.makeRoom(fenced, FENCED, () => {});
    expect(read).toBe(0);
    expect(fence.kept).toEqual([[]]);
  });

  it("prunes as before where `buildctl du` can't be read", async () => {
    const cell = cellWith([disk(28), disk(10)]);
    cell.agent.buildkitDayKept = async () => Promise.reject(new Error("connection refused"));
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
