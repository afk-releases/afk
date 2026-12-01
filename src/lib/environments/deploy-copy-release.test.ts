import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Product } from "../domain/products";
import type { ProductEnvironment } from "../domain/releases";
import { runsItsImages, TAKEN_DOWN } from "./taken-down";
import { initRepo, writeCommit } from "../git-objects-testing";

/**
 * A pinned copy of afk on a hub running its commit's release (AFK-4392): the
 * release's hub, runner and default toolchain by digest under `release/`,
 * its slim cell's sessions as the default image's config says, building
 * nothing; and building as before, at once, wherever that release isn't
 * built in full or doesn't say a numeric, non-root user.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-copy-release-"));
  process.env.AFK_ENVIRONMENTS = "1";
  process.env.AFK_HUB = "1";
});

const cell = vi.hoisted(() => ({
  kind: "cell" as const,
  cellId: "cell-1",
  environments: { cell: "devsquad", domain: "cell.afk.example.com", ingress: "gateway", gateway: { name: "environments", namespace: "afk-cell-devsquad" } },
}));
vi.mock("./place", async (actual) => ({
  ...((await actual()) as Record<string, unknown>),
  placeOfClient: () => cell,
  placeOfClientNow: async () => cell,
}));
vi.mock("../store/bound/clients", async (actual) => {
  const a = (await actual()) as { getClient: (id: string) => Promise<Record<string, unknown> | null> };
  return { ...a, getClient: async (id: string) => ({ ...(await a.getClient(id)), cellId: "cell-1" }) };
});
type InCell = { prebuilt?: Record<string, { ref: string; digest: string }>; install?: Record<string, string>; log: string[]; step: (s: string) => Promise<void>; installing?: (images: Record<string, string>) => Promise<void> };
const cellDeploys = vi.hoisted(() => ({ asked: [] as { prebuilt?: Record<string, { ref: string; digest: string }>; install?: Record<string, string> }[], during: null as null | ((d: InCell) => Promise<void>) }));
vi.mock("../cells/environments", async (actual) => ({
  ...((await actual()) as Record<string, unknown>),
  deployInCell: async (d: InCell) => {
    cellDeploys.asked.push({ prebuilt: d.prebuilt, install: d.install });
    await cellDeploys.during?.(d);
    // As the cell does: it builds what wasn't taken, and names it all before it installs.
    const images = { hub: "z/products/afk/env-hub@built", runner: "z/products/afk/env-runner@built", ...Object.fromEntries(Object.entries(d.prebuilt ?? {}).map(([n, i]) => [n, i.ref])) };
    await d.installing?.(images);
    return images;
  },
}));
const asked = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock("../cells/ask", async (actual) => ({
  ...((await actual()) as Record<string, unknown>),
  askCell: async (cellId: string, task: unknown) => {
    asked.calls.push({ cellId, task });
    return { kept: 0 };
  },
}));

const db = { ...(await import("../store/bound/products")), ...(await import("../store/bound/release-builds")), ...(await import("../store/bound/environments")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { deployEnvironment } = await import("./deploy");
const { copyName } = await import("./copies");
const { heldInZot, releaseDropPlan, runsAsIds } = await import("../cells/release");
const { readTakenLine } = await import("./taken-images");

const ROOT = path.resolve(__dirname, "../../..");
const D = (c: string) => `sha256:${c.repeat(64)}`;
const DIGEST = { hub: D("a"), runner: D("b"), default: D("e") } as Record<string, string>;
const release = (n: string, config?: { user: string; path: string | null }, digest = DIGEST[n]) => ({ repository: `z/release/${n}`, digest, tag: "t", ...(config ? { config } : {}) });
const PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

let made: { product: Product; commit: () => string; branch: () => string } | null = null;
let branches = 0;

/**
 * afk, made once (its slug is unique), with a fresh commit on main in its
 * remote for each copy. The commits are written into the remote in process
 * (AFK-11633), where `git commit` in a checkout and a fetch into the remote
 * forked git four times a commit; nothing packs the remote's objects, since
 * nothing fetches into it, so the writer reads each parent loose.
 */
async function afk() {
  if (!made) {
    const p = await db.createProduct("afk");
    const repo = await db.createProductRepo(p.id, "afk");
    // The declaration is read from a cloned checkout's work tree, as on the hub; its main stays unborn.
    initRepo(repo.localPath);
    mkdirSync(path.join(repo.localPath, ".afk"), { recursive: true });
    copyFileSync(path.join(ROOT, ".afk/environment.yaml"), path.join(repo.localPath, ".afk/environment.yaml"));
    const fresh = (await db.getProduct(p.id))!;
    expect(fresh.slug).toBe("afk");
    const bare = bareRepoPath(fresh.slug, "afk");
    initRepo(bare, { bare: true });
    // The checkout's main is unborn, so the remote takes nothing from it.
    await prepareBare(bare, repo.localPath);
    let main = writeCommit(bare, { files: { ".afk/environment.yaml": readFileSync(path.join(ROOT, ".afk/environment.yaml"), "utf8") }, message: "first\n", parent: null, branch: "main" });
    made = {
      product: fresh,
      commit: () => (main = writeCommit(bare, { files: {}, message: "next\n", parent: main, branch: "main" })),
      // A branch's commit off main's head, under s/ in the remote, as a Do's is.
      branch: () => writeCommit(bare, { files: {}, message: "branch\n", parent: main, branch: `s/afk-1/b${++branches}` }),
    };
  }
  return { product: made.product, main: made.commit() };
}

async function releaseOf(productId: string, sha: string, state: "built" | "failed" | "building", config?: { user: string; path: string | null }) {
  const row = await db.startReleaseBuild({ productId, sha, cellId: "cell-1" });
  if (state === "building") return;
  await db.finishReleaseBuild(row.id, { state, images: state === "built" ? { hub: release("hub"), runner: release("runner"), default: release("default", config) } : {}, chart: null, output: state });
}

/** A release built with digests of its own, its default runnable as 1000:1000 (AFK-11168). */
async function builtWith(productId: string, sha: string, digests: Record<string, string>) {
  const row = await db.startReleaseBuild({ productId, sha, cellId: "cell-1" });
  const images = { hub: release("hub", undefined, digests.hub), runner: release("runner", undefined, digests.runner), default: release("default", { user: "1000:1000", path: PATH }, digests.default) };
  await db.finishReleaseBuild(row.id, { state: "built", images, chart: null, output: "built" });
}

async function copyAt(product: Product, sha: string) {
  const before = cellDeploys.asked.length;
  const { done } = await deployEnvironment(product, copyName(sha), { sha, requestedBy: "session:s1", holder: "session:s1" });
  const ended = await done;
  expect(ended.state).toBe("deployed");
  expect(cellDeploys.asked).toHaveLength(before + 1);
  return { ended, asked: cellDeploys.asked[before] };
}

describe("a pinned copy of afk running its commit's release (AFK-4392)", () => {
  it("runs a built release's hub, runner and default toolchain by digest, as the default image's config says, and builds nothing", async () => {
    const { product, main } = await afk();
    await releaseOf(product.id, main, "built", { user: "1000:1000", path: PATH });
    const { ended, asked: a } = await copyAt(product, main);
    expect(Object.fromEntries(Object.entries(a.prebuilt!).map(([n, i]) => [n, i.ref]))).toEqual({
      hub: `z/release/hub@${D("a")}`,
      runner: `z/release/runner@${D("b")}`,
      default: `z/release/default@${D("e")}`,
    });
    expect(a.install).toEqual({ "cells-toolchain-image": `z/release/default@${D("e")}`, "cells-toolchain-uid": "1000", "cells-toolchain-gid": "1000", "cells-toolchain-path": PATH });
    expect(ended.images).toEqual({ hub: `z/release/hub@${D("a")}`, runner: `z/release/runner@${D("b")}`, default: `z/release/default@${D("e")}` });
    expect(ended.output).toContain(`runs afk ${main.slice(0, 7)}'s release, building nothing`);
    // The release it took is kept by a tag of its own in its cell's Zot while it is held (AFK-10747).
    const tag = `_held-${main.slice(0, 12)}`;
    expect(asked.calls).toEqual([
      { cellId: "cell-1", task: { action: "release-keep", args: { tag, artefacts: ["hub", "runner", "default"].map((n) => ({ repository: `z/release/${n}`, digest: DIGEST[n], signature: null })) } } },
    ]);
    expect(ended.output).toContain(`afk ${main.slice(0, 7)} ✓ kept as ${tag} in its cell's Zot: 0 manifests`);
  });

  it("takes the runner and default an earlier built release main carries leaves the same, at once, where its own release is building, failed or never built (AFK-4395)", async () => {
    const { product, main } = await afk();
    const cases: [string, () => Promise<void>][] = [
      ["no row", async () => {}],
      ["building", () => releaseOf(product.id, main, "building")],
    ];
    for (const [name, make] of cases) {
      await make();
      const { ended, asked: a } = await copyAt(product, main);
      expect(Object.keys(a.prebuilt ?? {}), name).toEqual(["runner"]);
      expect(a.prebuilt!.runner.ref).toBe(`z/release/runner@${D("b")}`);
      expect(a.install?.["cells-toolchain-image"]).toBe(`z/release/default@${D("e")}`);
      expect(ended.output).toMatch(/takes runner and default from afk [0-9a-f]{7}'s release, which main carries/);
      const answer = readTakenLine(ended.output)!;
      expect(answer.built).toEqual({ hub: "z/products/afk/env-hub@built" });
      expect(answer.taken).toEqual({ runner: `z/release/runner@${D("b")}`, default: `z/release/default@${D("e")}` });
      expect(answer.release?.chosen).toBe("main");
    }
    const failed = (await afk()).main;
    await releaseOf(product.id, failed, "failed");
    expect(Object.keys((await copyAt(product, failed)).asked.prebuilt ?? {})).toEqual(["runner"]);
  });

  it("takes its own release's hub and runner but not a default whose config is missing or names a user a pod can't run as, which the installation's toolchain stands in for", async () => {
    for (const config of [undefined, { user: "root", path: PATH }, { user: "", path: PATH }, { user: "vscode", path: PATH }, { user: "1000", path: PATH }, { user: "0:0", path: PATH }, { user: "1000:1000", path: null }]) {
      const { product, main } = await afk();
      await releaseOf(product.id, main, "built", config);
      const { ended, asked: a } = await copyAt(product, main);
      expect(Object.keys(a.prebuilt ?? {}).sort(), JSON.stringify(config)).toEqual(["hub", "runner"]);
      expect(a.install).toBeUndefined();
      const answer = readTakenLine(ended.output)!;
      expect(answer.release).toEqual({ sha: main, chosen: "base" });
      expect(answer.neither?.default).toMatch(/installation's toolchain/);
    }
  });

  it("a copy of a pushed branch builds the hub and takes the runner and default from the release at its base, by the row's digests (AFK-4395)", async () => {
    const { product, main } = await afk();
    await releaseOf(product.id, main, "built", { user: "1000:1000", path: PATH });
    const head = made!.branch();
    const { ended, asked: a } = await copyAt(product, head);
    expect(Object.fromEntries(Object.entries(a.prebuilt!).map(([n, i]) => [n, i.ref]))).toEqual({ runner: `z/release/runner@${D("b")}` });
    expect(a.install?.["cells-toolchain-image"]).toBe(`z/release/default@${D("e")}`);
    expect(readTakenLine(ended.output)).toEqual({
      built: { hub: "z/products/afk/env-hub@built" },
      taken: { runner: `z/release/runner@${D("b")}`, default: `z/release/default@${D("e")}` },
      release: { sha: main, chosen: "base" },
    });
  });
});

describe("a pinned copy of a commit whose release is past the newest its cell keeps (AFK-4181, AFK-10549)", () => {
  it("runs none of that release, which the cell's Zot may have pruned", async () => {
    const { product, main: old } = await afk();
    await releaseOf(product.id, old, "built", { user: "1000:1000", path: PATH });
    for (let n = 0; n < 3; n++) {
      await new Promise((r) => setTimeout(r, 5));
      await releaseOf(product.id, (await afk()).main, "built", { user: "1000:1000", path: PATH });
    }
    const { ended } = await copyAt(product, old);
    expect(ended.output).not.toContain(`runs afk ${old.slice(0, 7)}'s release, building nothing`);
    expect(readTakenLine(ended.output)?.release?.chosen).not.toBe("commit");
  });
});

describe("runsAsIds", () => {
  it("takes a numeric, non-root uid:gid and nothing else", () => {
    expect(runsAsIds("1000:1000")).toEqual({ uid: 1000, gid: 1000 });
    expect(runsAsIds("1001:121")).toEqual({ uid: 1001, gid: 121 });
    for (const user of ["", "root", "vscode", "1000", "0:1000", "1000:0", "1000:vscode", "-1:1000", "99999999999:1"]) expect(runsAsIds(user), user).toBeNull();
  });
});

describe("a copy holds the release it takes from while it deploys (AFK-10721)", () => {
  type Take = { name: string; head: (product: Product, main: string) => string; chosen: string };
  const takes: Take[] = [
    { name: "its commit's own release", head: (_p, main) => main, chosen: "commit" },
    { name: "the release at its branch's base", head: () => made!.branch(), chosen: "base" },
    { name: "a release main carries", head: () => made!.commit(), chosen: "main" },
  ];

  /** A copy deploying while `during` runs, as the cell's deploy does: the build's output past the stored tail, then the install's step. */
  async function deploying(product: Product, sha: string, during: (rowOf: () => Promise<{ state: string; output: string | null }>) => Promise<void>) {
    const name = copyName(sha);
    cellDeploys.during = async (d) => {
      d.log.push("built\n".repeat(4000));
      await d.step("installing in its namespace");
      await during(async () => (await db.listEnvironments(product.id)).find((e) => e.name === name)!);
    };
    try {
      const { done } = await deployEnvironment(product, name, { sha, requestedBy: "session:s1", holder: "session:s1" });
      return await done;
    } finally {
      cellDeploys.during = null;
    }
  }

  for (const take of takes) {
    it(`keeps ${take.name} out of the train's drop for the whole deploy, though three newer have built since it ended`, async () => {
      const { product, main } = await afk();
      await releaseOf(product.id, main, "built", { user: "1000:1000", path: PATH });
      const head = take.head(product, main);
      const taken = (await db.releaseBuildOf(product.id, main))!;
      let read = false;
      const ended = await deploying(product, head, async (rowOf) => {
        const row = await rowOf();
        expect(row.state).toBe("deploying");
        expect(readTakenLine(row.output)?.release).toEqual({ sha: main, chosen: take.chosen });
        const inUse = await heldInZot(product, "z", async () => []);
        expect(inUse.shas.has(main)).toBe(true);
        expect(inUse.digests).toContainEqual({ repository: "z/release/default", digest: D("e") });
        const after = Date.parse(taken.endedAt!);
        const newer = [1, 2, 3].map((n) => ({ ...taken, id: `newer-${n}`, sha: String(n).repeat(40), endedAt: new Date(after + n * 60_000).toISOString() }));
        const { drop } = releaseDropPlan([taken, ...newer], "cell-1", inUse, after + 25 * 60_000);
        expect(drop.map((r) => r.sha)).not.toContain(main);
        read = true;
      });
      expect(read).toBe(true);
      expect(ended.state).toBe("deployed");
      // The deploy's own line, last, takes the hold's place.
      expect(readTakenLine(ended.output)?.taken.default).toBe(`z/release/default@${D("e")}`);
    });

    it(`fails a copy taking ${take.name} that the train dropped while it deployed, saying so`, async () => {
      const { product, main } = await afk();
      await releaseOf(product.id, main, "built", { user: "1000:1000", path: PATH });
      const head = take.head(product, main);
      const ended = await deploying(product, head, async () => {
        await db.dropReleaseBuilds([(await db.releaseBuildOf(product.id, main))!.id]);
      });
      expect(ended.state).toBe("failed");
      expect(ended.output?.split("\n").slice(-3).join("\n")).toContain(`afk ${main.slice(0, 7)}'s release was dropped from its cell's Zot while this copy deployed`);
    });
  }

  it("fails at once a copy whose release was dropped between its choice and its hold, building nothing", async () => {
    const { product, main } = await afk();
    await releaseOf(product.id, main, "built", { user: "1000:1000", path: PATH });
    await db.dropReleaseBuilds([(await db.releaseBuildOf(product.id, main))!.id]);
    const before = cellDeploys.asked.length;
    const { done } = await deployEnvironment(product, copyName(main), { sha: main, requestedBy: "session:s1", holder: "session:s1" });
    const ended = await done;
    expect(ended.state).toBe("failed");
    expect(ended.output).toContain("was dropped from its cell's Zot");
    expect(cellDeploys.asked).toHaveLength(before);
  });

  it("keeps holding what a copy's pods run once a redeploy at another commit fails before its install, and not once it is taken down (AFK-10882)", async () => {
    const { product, main } = await afk();
    await releaseOf(product.id, main, "built", { user: "1000:1000", path: PATH });
    const first = await deploying(product, main, async () => {});
    expect(first.state).toBe("deployed");
    const running = Object.values(first.images).filter((ref) => ref.includes("/release/"));
    expect(running.length).toBeGreaterThan(0);
    // A redeploy re-aims the row (startEnvironmentDeploy) and fails in its build, before deployInCell's images are written.
    const head = made!.branch();
    cellDeploys.during = async () => {
      throw new Error("the build failed");
    };
    let failed;
    try {
      failed = await (await deployEnvironment(product, first.name, { sha: head, requestedBy: "session:s1", holder: "session:s1" })).done;
    } finally {
      cellDeploys.during = null;
    }
    expect(failed).toMatchObject({ state: "failed", sha: head, images: first.images });
    const held = await heldInZot(product, "z", async () => []);
    for (const ref of running) expect(held.digests).toContainEqual({ repository: ref.split("@")[0], digest: ref.split("@")[1] });
    await db.updateEnvironment(failed!.id, { state: "failed", output: `${failed!.output}\n${TAKEN_DOWN}pod x sat in ImagePullBackOff` });
    // Other copies here run the same release, so the taken-down row is read alone: it holds nothing.
    const down = (await db.listEnvironments(product.id)).find((e) => e.id === failed!.id)!;
    expect(runsItsImages(down)).toBe(false);
  });
});

describe("a redeployed branch copy keeps holding what its pods may run (AFK-11168)", () => {
  let n = 0x11168;
  /** A release's own digests, apart from every other test's. */
  const digests = () => Object.fromEntries(["hub", "runner", "default"].map((i) => [i, `sha256:${(n++).toString(16).padStart(64, "0")}`]));
  const holds = (held: Awaited<ReturnType<typeof heldInZot>>, sha: string, d: Record<string, string>) => held.shas.has(sha) && held.digests.some((x) => x.repository === "z/release/default" && x.digest === d.default);

  /** A copy of a branch deployed from the release at its base, then a second release at main and a branch off it, which a redeploy takes from. */
  async function deployedThenMoved() {
    const { product, main: m1 } = await afk();
    const d1 = digests();
    await builtWith(product.id, m1, d1);
    const first = (await copyAt(product, made!.branch())).ended;
    expect(readTakenLine(first.output)?.release).toEqual({ sha: m1, chosen: "base" });
    expect(Object.values(first.images)).not.toContain(`z/release/default@${d1.default}`);
    const { main: m2 } = await afk();
    const d2 = digests();
    await builtWith(product.id, m2, d2);
    return { product, first, m1, d1, m2, d2, h2: made!.branch() };
  }

  /** The redeploy at `head`, with `during` standing in for the cell's builds and install. */
  async function redeploy(product: Product, name: ProductEnvironment["name"], head: string, during: (d: InCell) => Promise<void>) {
    cellDeploys.during = during;
    try {
      return await (await deployEnvironment(product, name, { sha: head, requestedBy: "session:s1", holder: "session:s1" })).done;
    } finally {
      cellDeploys.during = null;
    }
  }

  /** A redeploy that the hub's restart cuts off mid-deploy: the boot interrupts its row, and the old process never writes it again. */
  async function interruptedAtBoot(product: Product, name: ProductEnvironment["name"], head: string, before: (d: InCell) => Promise<void>) {
    let booted!: () => void;
    const boot = new Promise<void>((r) => (booted = r));
    cellDeploys.during = async (d) => {
      await before(d);
      await db.interruptEnvironmentDeploys();
      booted();
      await new Promise(() => {});
    };
    void deployEnvironment(product, name, { sha: head, requestedBy: "session:s1", holder: "session:s1" });
    await boot;
    cellDeploys.during = null;
    return (await db.listEnvironments(product.id)).find((e) => e.name === name)!;
  }

  const askedToInstall = async (d: InCell) => {
    await d.installing!({ hub: "z/products/afk/env-hub@built", ...Object.fromEntries(Object.entries(d.prebuilt ?? {}).map(([i, b]) => [i, b.ref])) });
  };

  it("holds the first release's commit and default toolchain once a redeploy taking from another fails in its build", async () => {
    const { product, first, m1, d1, m2, h2 } = await deployedThenMoved();
    const failed = await redeploy(product, first.name, h2, async () => {
      throw new Error("the build failed");
    });
    expect(failed).toMatchObject({ state: "failed", sha: h2 });
    expect(holds(await heldInZot(product, "z", async () => []), m1, d1)).toBe(true);
    expect(failed.installs?.map((s) => s.release)).toEqual([m1]);
    expect(m2).not.toBe(m1);
  });

  it("holds both releases and both default toolchains once a redeploy fails after it asked its cell to install", async () => {
    const { product, first, m1, d1, m2, d2, h2 } = await deployedThenMoved();
    const failed = await redeploy(product, first.name, h2, async (d) => {
      await askedToInstall(d);
      throw new Error("rollout status timed out");
    });
    expect(failed.state).toBe("failed");
    const held = await heldInZot(product, "z", async () => []);
    expect(holds(held, m1, d1)).toBe(true);
    expect(holds(held, m2, d2)).toBe(true);
  });

  it("holds the first release through an interrupt at boot, and both where the interrupt came after the ask to install", async () => {
    const before = await deployedThenMoved();
    const row = await interruptedAtBoot(before.product, before.first.name, before.h2, async () => {});
    expect(row).toMatchObject({ state: "interrupted", sha: before.h2, output: "afk restarted during this deploy" });
    expect(holds(await heldInZot(before.product, "z", async () => []), before.m1, before.d1)).toBe(true);

    const after = await deployedThenMoved();
    expect((await interruptedAtBoot(after.product, after.first.name, after.h2, askedToInstall)).state).toBe("interrupted");
    const held = await heldInZot(after.product, "z", async () => []);
    expect(holds(held, after.m1, after.d1)).toBe(true);
    expect(holds(held, after.m2, after.d2)).toBe(true);
  });

  it("holds only the new release once the redeploy's install has succeeded", async () => {
    const { product, first, m1, d1, m2, d2, h2 } = await deployedThenMoved();
    const done = await redeploy(product, first.name, h2, async () => {});
    expect(done.state).toBe("deployed");
    expect(done.installs?.map((s) => [s.sha, s.release])).toEqual([[h2, m2]]);
    const held = await heldInZot(product, "z", async () => []);
    expect(holds(held, m2, d2)).toBe(true);
    expect(held.shas.has(m1)).toBe(false);
    expect(held.digests).not.toContainEqual({ repository: "z/release/default", digest: d1.default });
  });

  it("starts a taken-down copy's record afresh at its re-aim, whose namespace went with it", async () => {
    const { product, first, m1, d1, h2 } = await deployedThenMoved();
    await db.updateEnvironment(first.id, { state: "failed", output: `${TAKEN_DOWN}pod x sat in ImagePullBackOff` });
    const failed = await redeploy(product, first.name, h2, async () => {
      throw new Error("the build failed");
    });
    expect(failed.installs).toEqual([]);
    expect(holds(await heldInZot(product, "z", async () => []), m1, d1)).toBe(false);
  });
});
