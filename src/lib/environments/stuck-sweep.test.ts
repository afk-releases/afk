import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Product } from "../domain/products";
import type { ProductEnvironment } from "../domain/releases";
import type { EnvironmentTrouble } from "../cells/types";

/**
 * A Do's own environment or a pinned copy whose pods can never come up
 * (AFK-4808) gives its place in its cell back once they have sat stuck past
 * the bound, so another Do's copy is admitted, and its Do hears why.
 */
const world = vi.hoisted(() => ({
  products: [] as Product[],
  rows: new Map<string, ProductEnvironment[]>(),
  deployed: [] as string[],
  gitDir: "",
  budget: 1,
  /** What each environment's cell answers `env-status`, by name, for startCopy's own look (AFK-13556). */
  status: new Map<string, { troubles: EnvironmentTrouble[] | null; workloads: number | null } | Error>(),
  removed: [] as string[],
}));

vi.mock("../store/bound/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/environments")>()),
  listEnvironments: async (id: string) => world.rows.get(id) ?? [],
  getEnvironment: async (id: string, name: string) => (world.rows.get(id) ?? []).find((r) => r.name === name) ?? null,
  updateEnvironment: vi.fn(async (id: string, patch: Partial<ProductEnvironment>, opts: { onlyAt?: string } = {}) => {
    // Written only while the row still names `onlyAt`, as the store does (AFK-7942).
    const r = [...world.rows.values()].flat().find((x) => x.id === id && (opts.onlyAt ?? x.sha) === x.sha);
    if (r) Object.assign(r, patch);
    return !!r;
  }),
}));
vi.mock("../store/bound/products", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/products")>()),
  listProducts: async () => world.products,
  getTodo: vi.fn(),
}));
vi.mock("./place", () => ({ placeOfClientNow: async () => ({ kind: "cell", cellId: "cell-1" }) }));
vi.mock("../store/bound/cells", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/cells")>()),
  getCell: async () => ({ sessionBudget: world.budget }),
}));
vi.mock("../gateway/copy-driver", () => ({ driveCopy: async () => {} }));
vi.mock("../cells/sessions", () => ({ reportedHere: () => false }));
vi.mock("./declared", () => ({
  declaredEnvironment: async () => ({ spec: { kind: "cluster" }, repo: { name: "app" }, error: null }),
  environmentUrl: async () => "https://do.example.test/",
}));
vi.mock("./deploy", () => ({
  environmentsEnabled: () => true,
  gitDirOf: () => world.gitDir,
  resolveSha: async (_p: Product, _r: unknown, commit: string) => commit,
  removeEnvironmentNow: async (p: Product, env: string) => world.rows.set(p.id, (world.rows.get(p.id) ?? []).filter((r) => r.name !== env)),
  environmentStatus: async (_p: Product, env: string) => {
    const s = world.status.get(env);
    if (s instanceof Error) throw s;
    return s ?? null;
  },
  takeDownEnvironment: async (p: Product, env: string) => {
    world.removed.push(env);
    return null;
  },
  deployEnvironment: async (p: Product, env: string, o: { sha: string; holder?: string; follows?: string }) => {
    world.deployed.push(env);
    let row = (world.rows.get(p.id) ?? []).find((r) => r.name === env);
    if (!row) row = Object.assign(rowOf(p, env), { holder: o.holder ?? null, follows: o.follows ?? null });
    Object.assign(row, { state: "deployed", output: "rolled out", sha: o.sha });
    return { done: Promise.resolve(), queued: row };
  },
}));

const { EMPTIED_WORDS, STUCK_MS, TAKEN_DOWN, stuckPast, sweepStuckEnvironments, takenDown, takenDownWhy } = await import("./stuck-sweep");
const { readStatus, readTroubles } = await import("./troubles");
const { cellBudgetFull, liveInCell, ownEnvironment } = await import("./own");
const { judgeRoom } = await import("./pool-room");
const { startCopy } = await import("./copies");
const { clearLines } = await import("./room-line");
const { environmentTrouble } = await import("../../../cell-agent/templates.mts");

const T0 = Date.parse("2026-11-03T19:05:00Z");
const PULLING: EnvironmentTrouble = { pod: "afk-hub-7c9d-x2", container: "afk-hub", reason: "ImagePullBackOff", message: 'Back-off pulling image "zot.example.test/afk/hub@sha256:ab"', since: new Date(T0).toISOString() };

function product(id: string): Product {
  const p = { id, slug: id, name: id, clientId: "client-1", repos: [{ name: "app", cloned: true, localPath: "/x" }] } as unknown as Product;
  world.products.push(p);
  return p;
}

function rowOf(p: Product, name: string, state: ProductEnvironment["state"] = "deployed"): ProductEnvironment {
  const r = { id: `${p.id}/${name}`, productId: p.id, name, namespace: `devsquad-${p.slug}-${name}`, sha: "081d33c", state, step: null, images: {}, output: "rolled out", requestedBy: "do", startedAt: null, deployedAt: null, updatedAt: new Date(T0).toISOString(), holder: null, touchedAt: null, follows: null, createdAt: null } as ProductEnvironment;
  world.rows.set(p.id, [...(world.rows.get(p.id) ?? []), r]);
  return r;
}
const row = rowOf;

/** The cell as the clock reaches it: each environment's troubles and how many workloads it lists, and what it takes down. */
function cell(troubles: Map<string, EnvironmentTrouble[] | null>, workloads = new Map<string, number | null>()) {
  const takenDownNow: string[] = [];
  return {
    takenDownNow,
    reach: {
      products: async () => world.products,
      // Read as the store reads them, each a row of its own, so a write after the read shows only on the next.
      rows: async (id: string) => (world.rows.get(id) ?? []).map((r) => ({ ...r })),
      row: async (id: string, env: string) => (world.rows.get(id) ?? []).find((r) => r.name === env) ?? null,
      status: async (_p: Product, env: string) => ({ troubles: troubles.get(env) ?? [], workloads: workloads.get(env) ?? 1 }),
      takeDown: async (p: Product, env: string) => takenDownNow.push(`${p.slug}/${env}`),
      fail: async (id: string, output: string, sha: string | null) => {
        const r = [...world.rows.values()].flat().find((x) => x.id === id)!;
        if (r.sha === sha) Object.assign(r, { state: "failed", step: null, output });
      },
    },
  };
}

beforeEach(() => {
  clearLines();
  world.products.length = 0;
  world.rows.clear();
  world.deployed.length = 0;
  world.status.clear();
  world.removed.length = 0;
});

describe("a stuck copy gives its cell's place back (AFK-4808)", () => {
  it("holds the last place until the bound, then frees it and a second Do's copy is admitted", async () => {
    const p = product("afk");
    row(p, "do-copy-081d33c-3fa9");
    const { reach, takenDownNow } = cell(new Map([["do-copy-081d33c-3fa9", [PULLING]]]));

    expect(await cellBudgetFull("cell-1", 1)).toMatch(/already runs 1 Dos' environments and copies, its session budget of 1/);

    expect(await sweepStuckEnvironments(T0 + STUCK_MS - 1, reach)).toBe(0);
    expect(takenDownNow).toEqual([]);
    expect(await cellBudgetFull("cell-1", 1)).not.toBeNull();

    expect(await sweepStuckEnvironments(T0 + STUCK_MS, reach)).toBe(1);
    expect(takenDownNow).toEqual(["afk/do-copy-081d33c-3fa9"]);
    const r = world.rows.get(p.id)![0];
    expect(r.state).toBe("failed");
    expect(takenDownWhy(r)).toBe('pod afk-hub-7c9d-x2, container afk-hub, sat in ImagePullBackOff for 15 minutes: Back-off pulling image "zot.example.test/afk/hub@sha256:ab"');
    expect(await liveInCell("cell-1")).toBe(0);
    expect(await cellBudgetFull("cell-1", 1)).toBeNull();

    // Taken down once: the next tick leaves it be.
    expect(await sweepStuckEnvironments(T0 + STUCK_MS + 120_000, reach)).toBe(0);
  });

  it("frees its disks on the environments pool too, its namespace gone and its row failed", () => {
    const p = { slug: "afk", name: "afk" };
    const answer = { perNode: 2, most: 1, nodes: 1, foreign: 0, namespaces: [{ product: "afk", env: "integration", claims: 1 }] };
    const stuckRow = { product: p, row: { name: "do-copy-081d33c-3fa9" as const, state: "failed" as const, holder: "session:a" } };
    // Before: its namespace and claim still there, so one disk is left for a need of one... and none for a second copy of it.
    const before = judgeRoom({ ...answer, namespaces: [...answer.namespaces, { product: "afk", env: "do-copy-081d33c-3fa9", claims: 1 }] }, [stuckRow], 1, () => 1, () => 0);
    expect(before.free).toBe(0);
    const after = judgeRoom(answer, [stuckRow], 1, () => 1, () => 0);
    expect(after.free).toBe(1);
  });

  it("judges a Do's own environment and a copy, deployed or failed, but never one still deploying, integration or one an old agent can't say", async () => {
    const p = product("afk");
    row(p, "do-afk-4453");
    row(p, "do-afk-4569", "failed");
    row(p, "do-afk-1", "deploying");
    row(p, "integration");
    row(p, "do-afk-2");
    const stuckAll = new Map<string, EnvironmentTrouble[] | null>([
      ["do-afk-4453", [PULLING]],
      ["do-afk-4569", [{ ...PULLING, reason: "CrashLoopBackOff", message: "last exit 1 (Error)" }]],
      ["do-afk-1", [PULLING]],
      ["integration", [PULLING]],
      ["do-afk-2", null],
    ]);
    const { reach, takenDownNow } = cell(stuckAll);
    expect(await sweepStuckEnvironments(T0 + STUCK_MS, reach)).toBe(2);
    expect(takenDownNow).toEqual(["afk/do-afk-4453", "afk/do-afk-4569"]);
    expect(takenDownWhy(world.rows.get(p.id)![1])).toMatch(/CrashLoopBackOff for 15 minutes: last exit 1 \(Error\)$/);
  });

  it("keeps an environment its cell couldn't take down, and says so on the next tick", async () => {
    const p = product("afk");
    row(p, "do-afk-4453");
    const { reach } = cell(new Map([["do-afk-4453", [PULLING]]]));
    reach.takeDown = async () => {
      throw new Error("the cell said no");
    };
    expect(await sweepStuckEnvironments(T0 + STUCK_MS, reach)).toBe(0);
    expect(world.rows.get(p.id)![0].state).toBe("deployed");
  });
});

describe("a session's copy waits for a place in a cell admitted by its budget (AFK-5080)", () => {
  it("waits within its call, then names each holder and how long, and its place in line", async () => {
    world.budget = 1;
    const p = product("afk");
    Object.assign(row(p, "do-copy-081d33c-3fa9"), { holder: "session:z", createdAt: new Date(Date.now() - 42 * 60_000 - 5_000).toISOString() });
    const since = Date.now();
    await expect(startCopy(p, "67d8acb", "session:b", { waitMs: 300 })).rejects.toThrow(
      "its cell already runs 1 Dos' environments and copies, its session budget of 1: do-copy-081d33c-3fa9 of afk (held by session:z for 42 min). You are first in line for its room, and keep that place for 30 minutes: call again now to go on waiting from it, or park on wait_for({ room: true }) to be revived when your turn comes.",
    );
    expect(Date.now() - since).toBeGreaterThanOrEqual(290);
    expect(world.deployed).toEqual([]);
  });

  it("is let in once a place frees, ahead of a session that asked after it", async () => {
    world.budget = 1;
    const p = product("afk");
    row(p, "do-copy-081d33c-3fa9");
    const waiting = startCopy(p, "67d8acb", "session:b", { waitMs: 1500 });
    await new Promise((r) => setTimeout(r, 50));
    world.rows.set(p.id, []);
    await expect(startCopy(p, "1234567", "session:c", { waitMs: 0 })).rejects.toThrow(/1 ask waits ahead of this one\. You are second in line/);
    const copy = await waiting;
    expect(copy.state).toBe("deployed");
    expect(world.deployed).toEqual([copy.name]);
  });
});

describe("a failed copy gives its cell's place back (AFK-6295)", () => {
  it("its holder's retry at the same commit ends it, so a second Do is admitted beside the retry", async () => {
    world.budget = 2;
    const p = product("afk");
    const dead = row(p, "do-copy-104bca5-989c");
    Object.assign(dead, { holder: "session:a", sha: "104bca5", state: "failed", output: "buildkitd: connection reset" });

    const retry = await startCopy(p, "104bca5", "session:a", { waitMs: 1000 });
    expect(retry.state).toBe("deployed");
    expect(retry.name).not.toBe("do-copy-104bca5-989c");
    expect((world.rows.get(p.id) ?? []).map((r) => r.name)).toEqual([retry.name]);
    expect(await liveInCell("cell-1")).toBe(1);

    const second = await startCopy(p, "67d8acb", "session:b", { waitMs: 1000 });
    expect(second.state).toBe("deployed");
    expect(await liveInCell("cell-1")).toBe(2);
    expect(await cellBudgetFull("cell-1", 2)).toMatch(/already runs 2/);
  });

  it("a taken-down copy still tells its holder why on the retry, past the failed copy's end", async () => {
    world.budget = 2;
    const p = product("afk");
    const dead = row(p, "do-copy-104bca5-989c");
    Object.assign(dead, { holder: "session:a", sha: "104bca5", state: "failed", output: `rolled out\n${TAKEN_DOWN}pod afk-hub-1, container afk-hub, sat in ImagePullBackOff for 15 minutes` });
    const { copyEnds, COPY_FAILED_MS } = await import("./copies");
    expect(await copyEnds(dead, { now: new Date(T0 + COPY_FAILED_MS + 120_000), holderLive: async () => true })).toBeNull();

    const retry = await startCopy(p, "104bca5", "session:a", { waitMs: 1000 });
    expect(retry.earlier).toMatch(/afk took your last copy at 104bca5 \(do-copy-104bca5-989c\) down, since pod afk-hub-1/);
    expect((world.rows.get(p.id) ?? []).map((r) => r.name)).toEqual([retry.name]);
  });
});

describe("its Do hears why (AFK-4808)", () => {
  it("in its next own_environment reply, which deploys its copy afresh once the cell admits it", async () => {
    world.gitDir = mkdtempSync(path.join(tmpdir(), "afk-stuck-"));
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=s", ...a], { cwd: world.gitDir, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "init");
    git("branch", "s/AFK-4453/fix");
    const head = git("rev-parse", "s/AFK-4453/fix").trim();
    const p = product("afk");
    const r = row(p, "do-copy-0a1b2c3-0001");
    Object.assign(r, { holder: "session:s-4453", follows: "s/AFK-4453/fix", sha: head, state: "failed", output: `rolled out\n${TAKEN_DOWN}pod afk-hub-1, container afk-hub, sat in ImagePullBackOff for 15 minutes` });
    const other = product("other");
    row(other, "do-copy-081d33c-3fa9");

    // The cell is full with another Do's copy: refused, but told why the last one went.
    world.budget = 1;
    await expect(ownEnvironment(p, "AFK-4453", "fix", "s-4453", 1000)).rejects.toThrow(/afk took your last copy \(do-copy-0a1b2c3-0001\) down, since pod afk-hub-1, container afk-hub, sat in ImagePullBackOff for 15 minutes\. its cell already runs 1/);
    expect(world.deployed).toEqual([]);

    // With room, a fresh copy deploys, following the branch; the stuck one is gone, so the reason was told once.
    world.budget = 2;
    const own = await ownEnvironment(p, "AFK-4453", "fix", "s-4453", 1000);
    expect(own.state).toBe("deployed");
    expect(own.follows).toBe("s/AFK-4453/fix");
    expect(own.earlier).toBeUndefined();
    expect(world.deployed).toEqual([own.name]);
    expect(own.name).toMatch(new RegExp(`^do-copy-${head.slice(0, 7)}-[0-9a-f]{4}$`));
  });
});

describe("a copy a node drain emptied (AFK-13556)", () => {
  /** A deploy's output as the cell agent's rollout writes it, then the hub's own last lines. */
  const ROLLED_OUT = '▶ rolling out\ndeployment "afk-hub" successfully rolled out\nstatefulset rolling update complete 1 pods at revision afk-integration-pg-6d5f\n✓ do-copy-fc15a35-1218 runs fc15a35';
  /** A deploy of bare Pods or a DaemonSet: its rollout waited on nothing. */
  const NOTHING_ROLLED = "▶ rolling out\n✓ do-copy-fc15a35-1218 runs fc15a35";

  function heldCopy(p: Product, output: string, state: ProductEnvironment["state"] = "deployed") {
    const r = row(p, "do-copy-fc15a35-1218", state);
    Object.assign(r, { holder: "session:a", sha: "fc15a35", output });
    return r;
  }

  it("takes a deployed copy that lists none of the workloads it rolled out down at once, its row failed with why", async () => {
    const p = product("afk");
    heldCopy(p, ROLLED_OUT);
    const { reach, takenDownNow } = cell(new Map(), new Map([["do-copy-fc15a35-1218", 0]]));
    expect(await sweepStuckEnvironments(T0, reach)).toBe(1);
    expect(takenDownNow).toEqual(["afk/do-copy-fc15a35-1218"]);
    const r = world.rows.get(p.id)![0];
    expect(r.state).toBe("failed");
    expect(takenDownWhy(r)).toBe(EMPTIED_WORDS);
    expect(r.output).toContain('deployment "afk-hub" successfully rolled out');
  });

  it("keeps one that still lists its workloads, a failed one, one still deploying, and one whose deploy rolled out none", async () => {
    const p = product("afk");
    row(p, "do-copy-aaaaaaa-0001").output = ROLLED_OUT;
    row(p, "do-copy-bbbbbbb-0002", "failed").output = ROLLED_OUT;
    row(p, "do-copy-ccccccc-0003", "deploying").output = ROLLED_OUT;
    row(p, "do-copy-ddddddd-0004").output = NOTHING_ROLLED;
    const { reach, takenDownNow } = cell(
      new Map(),
      new Map([
        ["do-copy-aaaaaaa-0001", 2],
        ["do-copy-bbbbbbb-0002", 0],
        ["do-copy-ccccccc-0003", 0],
        ["do-copy-ddddddd-0004", 0],
      ]),
    );
    expect(await sweepStuckEnvironments(T0, reach)).toBe(0);
    expect(takenDownNow).toEqual([]);
    expect(world.rows.get(p.id)!.map((r) => r.state)).toEqual(["deployed", "failed", "deploying", "deployed"]);
  });

  it("judges nothing where the cell can't be asked, or its answer lists no services at all", async () => {
    expect(readStatus({}).workloads).toBeNull();
    expect(readStatus({ services: "none" }).workloads).toBeNull();
    expect(readStatus({ services: [] }).workloads).toBe(0);
    expect(readStatus({ services: [{ name: "afk-hub", ready: 1, desired: 1 }] }).workloads).toBe(1);
    const p = product("afk");
    heldCopy(p, ROLLED_OUT);
    const { reach, takenDownNow } = cell(new Map(), new Map([["do-copy-fc15a35-1218", null]]));
    expect(await sweepStuckEnvironments(T0, reach)).toBe(0);
    reach.status = async () => {
      throw new Error("the cell's agent didn't answer");
    };
    expect(await sweepStuckEnvironments(T0, reach)).toBe(0);
    expect(takenDownNow).toEqual([]);
    expect(world.rows.get(p.id)![0].state).toBe("deployed");
  });

  it("keeps a row redeployed or re-aimed while the cell answered", async () => {
    const p = product("afk");
    const r = heldCopy(p, ROLLED_OUT);
    const { reach, takenDownNow } = cell(new Map(), new Map([["do-copy-fc15a35-1218", 0]]));
    const asked = reach.status;
    reach.status = async (prod: Product, env: string) => {
      Object.assign(r, { state: "deploying" });
      return asked(prod, env);
    };
    expect(await sweepStuckEnvironments(T0, reach)).toBe(0);
    Object.assign(r, { state: "deployed" });
    reach.status = async (prod: Product, env: string) => {
      Object.assign(r, { sha: "9e8d7c6" });
      return asked(prod, env);
    };
    expect(await sweepStuckEnvironments(T0, reach)).toBe(0);
    expect(takenDownNow).toEqual([]);
    expect(r.state).toBe("deployed");
  });

  it("pinned_copy's next call takes it down and makes the copy afresh at the same commit, saying why", async () => {
    world.budget = 2;
    const p = product("afk");
    heldCopy(p, ROLLED_OUT);
    world.status.set("do-copy-fc15a35-1218", { troubles: [], workloads: 0 });
    const again = await startCopy(p, "fc15a35", "session:a", { waitMs: 1000 });
    expect(world.removed).toEqual(["do-copy-fc15a35-1218"]);
    expect(again.state).toBe("deployed");
    expect(again.sha).toBe("fc15a35");
    expect(again.name).not.toBe("do-copy-fc15a35-1218");
    expect(again.earlier).toBe(`afk took your last copy at fc15a35 (do-copy-fc15a35-1218) down, since ${EMPTIED_WORDS}`);
    expect(world.deployed).toEqual([again.name]);
    expect((world.rows.get(p.id) ?? []).map((r) => r.name)).toEqual([again.name]);
  });

  it("pinned_copy hands back a copy that still runs its workloads, one whose deploy rolled out none, and one its cell can't be asked of", async () => {
    world.budget = 2;
    const cases: [string, { troubles: EnvironmentTrouble[]; workloads: number } | Error][] = [
      [ROLLED_OUT, { troubles: [], workloads: 2 }],
      [NOTHING_ROLLED, { troubles: [], workloads: 0 }],
      [ROLLED_OUT, new Error("the cell's agent didn't answer")],
    ];
    for (const [output, status] of cases) {
      world.rows.clear();
      const p = product("afk");
      heldCopy(p, output);
      world.status.set("do-copy-fc15a35-1218", status);
      const same = await startCopy(p, "fc15a35", "session:a", { waitMs: 1000 });
      expect(same).toMatchObject({ name: "do-copy-fc15a35-1218", state: "deployed" });
      expect(same.earlier).toBeUndefined();
    }
    expect(world.removed).toEqual([]);
    expect(world.deployed).toEqual([]);
  });
});

describe("what the cell's agent reports (AFK-4808)", () => {
  const pod = (statuses: Record<string, unknown>, conditions: Record<string, unknown>[] = []) => ({
    metadata: { name: "afk-hub-7c9d-x2", creationTimestamp: "2026-11-03T19:00:00Z" },
    status: { conditions, ...statuses },
  });

  it("names an init container stuck pulling, since its pod stopped being ready", () => {
    const t = environmentTrouble(
      pod(
        { initContainerStatuses: [{ name: "migrate", state: { waiting: { reason: "ImagePullBackOff", message: "Back-off pulling image" } } }], containerStatuses: [{ name: "afk-hub", state: { waiting: { reason: "PodInitializing" } } }] },
        [{ type: "Ready", status: "False", lastTransitionTime: "2026-11-03T19:05:00Z" }],
      ),
    );
    expect(t).toEqual({ pod: "afk-hub-7c9d-x2", container: "migrate", reason: "ImagePullBackOff", message: "Back-off pulling image", since: "2026-11-03T19:05:00Z" });
  });

  it("gives a crash loop's last exit, and the pod's making where it says no Ready", () => {
    const t = environmentTrouble(pod({ containerStatuses: [{ name: "afk-hub", state: { waiting: { reason: "CrashLoopBackOff", message: "" } }, lastState: { terminated: { exitCode: 1, reason: "Error" } } }] }));
    expect(t).toMatchObject({ reason: "CrashLoopBackOff", message: "last exit 1 (Error)", since: "2026-11-03T19:00:00Z" });
  });

  it("names nothing for a pod starting, running or merely pending", () => {
    expect(environmentTrouble(pod({ containerStatuses: [{ name: "afk-hub", state: { waiting: { reason: "ContainerCreating" } } }] }))).toBeNull();
    expect(environmentTrouble(pod({ containerStatuses: [{ name: "afk-hub", state: { running: {} } }] }))).toBeNull();
    expect(environmentTrouble(pod({}))).toBeNull();
  });

  it("crosses to the hub whole: the agent's own value through JSON and the hub's reader keeps every field", () => {
    const sent = environmentTrouble(
      pod(
        { initContainerStatuses: [{ name: "migrate", state: { waiting: { reason: "ErrImagePull", message: 'pull "zot.example.test/afk/hub@sha256:ab": not found' } } }] },
        [{ type: "Ready", status: "False", lastTransitionTime: "2026-11-03T19:05:00Z" }],
      ),
    )!;
    const read = readTroubles(JSON.parse(JSON.stringify({ services: [], trouble: [sent] })).trouble);
    expect(read).toEqual([sent]);
    expect(Object.keys(read![0]).sort()).toEqual(["container", "message", "pod", "reason", "since"]);
    expect(stuckPast(read!, T0 + STUCK_MS)).toEqual(sent);
  });

  it("reads through its table, and an agent older than the field says nothing", () => {
    expect(readTroubles(undefined)).toBeNull();
    expect(readTroubles([{ pod: "a", container: "b", reason: "Image Pull", since: "x" }, PULLING])).toEqual([PULLING]);
    expect(readTroubles([{ ...PULLING, since: "not a time" }])).toEqual([{ ...PULLING, since: null }]);
    expect(stuckPast([{ ...PULLING, since: null }], T0 + 10 * STUCK_MS)).toBeNull();
    expect(takenDown({ state: "deployed", output: `${TAKEN_DOWN}x` })).toBe(false);
  });
});
