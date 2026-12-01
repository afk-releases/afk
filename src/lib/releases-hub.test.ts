import { BY_PLATFORM } from "./domain/todos";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { HubReleaseView } from "./domain/chrome-status";
import type { HelmTargetSpec } from "./domain/releases";
import type { DocMeta } from "./domain/documents";

/**
 * afk's release row on a hub (AFK-1726): the workshop, the hub and the
 * cells, which follow the hub's chart by themselves; a todo's journey
 * reaching the cells once the hub carries its commit; and the move onto the
 * hub listing who waits on it, in the repo each wait names.
 */
const hub = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-releases-hub-"));
  return {
    view: null as HubReleaseView | null,
    running: "",
    cells: [] as { kind: string; name: string; state: string; chartVersion: string | null }[],
    chart: "0.1.55" as string | null,
  };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));
vi.mock("./release-train", () => ({
  hubReleaseRow: async () => hub.view,
  installable: (p: NonNullable<HubReleaseView["prepared"]>) => p.state === "evaluated" || !p.stale,
  runningVersion: () => hub.running,
}));
vi.mock("./cells/coordinator", () => ({ cellsAtChart: async () => ({ cells: hub.cells, chart: hub.chart ? { version: hub.chart } : null }) }));
vi.mock("./release-evidence", () => ({
  releaseEvidence: async () => null,
  releaseEvidenceReads: async () => "",
  keptReleaseEvidence: async () => ({ value: null, at: new Date().toISOString(), refreshing: false }),
}));

const db = { ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/products")), ...(await import("./store/bound/todo-writes")), ...(await import("./store/bound/chains")) };
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { readMove, readReleases } = await import("./releases-read");
const { journeyThing } = await import("./todo-journey");
const { placeCarries, rowPlace } = await import("./place-carries");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function commit(cwd: string, file: string, text: string): string {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, ...AUTHOR, "commit", "-qm", file);
  return git(cwd, "rev-parse", "HEAD");
}

const world = {
  health: async () => null,
  onSale: async () => null,
  head: async () => null,
};
const ops = { opsPolicyFor: async () => null, getDoc: async () => null };

/** afk with repos afk and afk-deploy, whose hub target runs afk at the commit `afk.commit` pins. */
async function anAfk() {
  const p = await db.createProduct(`afk hub ${Math.random().toString(36).slice(2)}`);
  const repos: Record<string, string> = {};
  for (const name of ["afk", "afk-deploy"]) {
    const r = await db.createProductRepo(p.id, name);
    mkdirSync(r.localPath, { recursive: true });
    git(r.localPath, "init", "-q", "-b", "main");
    repos[name] = r.localPath;
  }
  const running = commit(repos.afk, "a.txt", "running");
  const landed = commit(repos.afk, "a.txt", "landed");
  const built = commit(repos.afk, "a.txt", "built");
  const after = commit(repos.afk, "a.txt", "after");
  commit(repos["afk-deploy"], "afk.commit", `${running}\n`);
  const deploy = commit(repos["afk-deploy"], "afk.commit", `${built}\n`);
  const product = (await db.getProduct(p.id))!;
  for (const name of ["afk", "afk-deploy"]) await prepareBare(bareRepoPath(product.slug, name), repos[name]);
  const spec: HelmTargetSpec = { kind: "helm", repo: "afk-deploy", script: "deploy/hub/install.sh hub", context: "hub", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" } };
  await db.putDeliveryTarget(product.id, "hub", spec);
  process.env.AFK_RELEASE_TARGET = `${product.slug}/hub`;
  hub.running = running;
  hub.view = {
    target: `${product.slug}/hub`,
    latest: null,
    built: { id: "b1", sha: built, createdAt: "2026-10-21T08:00:00.000Z", chart: hub.chart },
    building: null,
    prepared: null,
    step: null,
    error: null,
  };
  return { product, running, landed, built, after, deploy };
}

beforeAll(() => {
  process.env.AFK_HUB = "1";
});
afterAll(() => {
  delete process.env.AFK_HUB;
  delete process.env.AFK_RELEASE_TARGET;
});

describe("afk's release row on a hub", () => {
  it("has main as its workshop where no integration follows main (AFK-5519)", async () => {
    const { product, after } = await anAfk();
    const afkRepo = product.repos.find((r) => r.name === "afk")!;
    commit(afkRepo.localPath, ".afk/environment.yaml", "follows_main: false\nmanifests: deploy/\n");
    const group = (await readReleases(product.id, { world: { ...world, head: async () => after }, ops, keep: false }))!.groups[0];
    expect(group.places[0]).toMatchObject({ key: "workshop", label: "Workshop", line: "afk's main", url: null });
    expect(group.rows[0].cells[0]).toMatchObject({ version: after, commit: true });
  });

  it("has the cells follow the hub's chart: caught up, then behind", async () => {
    const { product } = await anAfk();
    hub.cells = [{ kind: "hosted", name: "acme", state: "connected", chartVersion: "0.1.55" }];
    const group = (await readReleases(product.id, { world, ops, keep: false }))!.groups[0];
    expect(group.places.map((p) => p.key)).toEqual(["workshop", "hub", "cells"]);
    expect(group.rows[0].cells[2]).toMatchObject({ version: "afk-cell 0.1.55", commit: false, follows: true });

    hub.cells = [{ kind: "hosted", name: "acme", state: "connected", chartVersion: "0.1.54" }];
    const behind = (await readReleases(product.id, { world, ops, keep: false }))!.groups[0].rows[0];
    expect(behind.cells[2]).toMatchObject({ follows: false, line: "acme at 0.1.54" });
    expect(behind.moves[1].quiet).toBe("each cell upgrades to the chart the hub names");
  });

  it("takes a todo's journey to the cells once the hub carries its commit, and on its way while a cell is behind", async () => {
    const { product, landed } = await anAfk();
    const read = async () => {
      const row = (await readReleases(product.id, { world, ops, keep: false }))!.groups[0].rows[0];
      // As the journey reads it: each place as the row has it, the hub's version a commit of afk's.
      return journeyThing(row, "afk", (i, v) => placeCarries(product, rowPlace(row.places[i], []), "afk", landed, v));
    };
    // The hub runs a commit from before the landing: cells waits behind it.
    hub.cells = [{ kind: "hosted", name: "acme", state: "connected", chartVersion: "0.1.55" }];
    expect((await read()).places.map((p) => p.reached)).toEqual([false, false, false]);

    hub.running = hub.view!.built!.sha;
    expect((await read()).places).toEqual([
      { label: "Workshop", reached: true, at: null, next: null },
      { label: "hub", reached: true, at: null, next: null },
      { label: "cells", reached: true, at: null, next: null },
    ]);

    hub.cells = [{ kind: "hosted", name: "acme", state: "connected", chartVersion: "0.1.54" }];
    expect((await read()).places[2]).toEqual({
      label: "cells",
      reached: false,
      at: null,
      next: { words: "each cell upgrades to the chart the hub names", you: false, underWay: true },
    });
  });

  it("lists who waits on the hub's move: an afk wait against the build, and any wait against the prepared delivery", async () => {
    const { product, landed, after, deploy } = await anAfk();
    hub.cells = [];
    const waits = async (title: string, repo: string, commit: string) => {
      const t = await db.createTodo(product.id, title, { creator: "agent" });
      await db.setTodoAwait(BY_PLATFORM, t.id, { kind: "delivery", target: "hub", repo, commit });
      return t.ref;
    };
    const carried = await waits("Read the landed change on the hub", "afk", landed);
    await waits("Read a later change on the hub", "afk", after);
    const deployWait = await waits("Read afk-deploy's pin on the hub", "afk-deploy", deploy);

    const built = (await readMove(product.id, "afk", 0, { world, ops, keep: false }))!;
    expect(built.version).toBe(hub.view!.built!.sha);
    // With no delivery yet there is no afk-deploy commit to read a wait on afk-deploy against.
    expect(built.waiting.map((w) => w.ref)).toEqual([carried]);

    const d = await db.recordEvaluation({ productId: product.id, target: "hub", version: deploy, changes: [], changeText: "", pins: {}, sessionId: null, job: null });
    hub.view = { ...hub.view!, prepared: { buildId: "b1", sha: hub.view!.built!.sha, deployCommit: deploy, deliveryId: d.id, state: "evaluated", changeText: "", judgement: null, output: null, stale: false } };
    const prepared = (await readMove(product.id, "afk", 0, { world, ops, keep: false }))!;
    expect(prepared.waiting.map((w) => w.ref).sort()).toEqual([carried, deployWait].sort());
  });

  // AFK-4278: a prepared release stays the hub's move, built and installable, after newer builds.
  it("keeps an evaluated prepared release as the hub's move once newer releases have built", async () => {
    const { product, built, after, deploy } = await anAfk();
    hub.cells = [];
    const d = await db.recordEvaluation({ productId: product.id, target: "hub", version: deploy, changes: [], changeText: "", pins: {}, sessionId: null, job: null });
    hub.view = {
      ...hub.view!,
      built: { id: "b3", sha: after, createdAt: "2026-10-21T09:00:00.000Z", chart: hub.chart },
      prepared: { buildId: "b1", sha: built, deployCommit: deploy, deliveryId: d.id, state: "evaluated", changeText: "", judgement: null, output: null, stale: true },
    };
    const move = (await readMove(product.id, "afk", 0, { world, ops, keep: false }))!;
    expect(move.version).toBe(built);
    expect(move.deliveryId).toBe(d.id);
    expect(move.gates.find((g) => g.key === "built")).toMatchObject({ mark: "met" });
    expect(move.gates.find((g) => g.key === "install")).toMatchObject({ install: true });
  });

  // AFK-5520: a built release nothing has prepared waits on the ops manager, with no press to offer.
  it("says the ops manager prepares a built release nothing has prepared, with no Install now and nothing marked yours", async () => {
    const { product, after } = await anAfk();
    hub.cells = [];
    hub.view = { ...hub.view!, built: { id: "b3", sha: after, createdAt: "2026-10-21T09:00:00.000Z", chart: hub.chart }, prepared: null };
    const move = (await readMove(product.id, "afk", 0, { world, ops, keep: false }))!;
    expect(move.version).toBe(after);
    expect(move.gates.find((g) => g.key === "install")).toMatchObject({ label: "the ops manager prepares it and puts it on staging", mark: "not-yet" });
    expect(move.gates.some((g) => g.mark === "you" || g.install)).toBe(false);
  });

  // AFK-5520 on AFK-9441: where afk prepares the hub's builds (afkPreparesHub), the gate says so; anywhere else the ops manager does.
  it("says afk prepares a built release nothing has prepared only where afk prepares it", async () => {
    const { product, after, deploy } = await anAfk();
    hub.cells = [];
    hub.view = { ...hub.view!, built: { id: "b3", sha: after, createdAt: "2026-10-21T09:00:00.000Z", chart: hub.chart }, prepared: null };
    const helm = (dir: string, place?: { installation: string; rung: "staging" | "production"; group: string }): HelmTargetSpec => ({ kind: "helm", repo: "afk-deploy", script: `deploy/hub/install.sh ${dir}`, context: dir, credential: null, health: null, source: { repo: "afk", pin: "afk.commit" }, ...(place ? { place } : {}) });
    await db.putDeliveryTarget(product.id, "stg-hub", helm("stg-hub", { installation: "Staging", rung: "staging", group: "afk" }));
    await db.putDeliveryTarget(product.id, "pre-hub", helm("pre-hub"));
    await db.putDeliveryChain(product.id, "hub", { artefact: "afk's release", steps: [{ target: "stg-hub", gates: [] }, { target: "hub", gates: [] }] }, "afk-deploy", deploy);
    const lines = (names: string[]) => ({
      opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as unknown as DocMeta,
      getDoc: async () => ({ content: `# Ops policy\n\n\`\`\`ops-schedule\n${names.join("\n")}\n\`\`\`\n` }),
    });
    const gate = async (ops: ReturnType<typeof lines>) => (await readMove(product.id, "afk", 0, { world, ops, keep: false }))!.gates.find((g) => g.key === "install");
    const both = lines(["deliver: stg-hub by afk", "deliver: pre-hub by afk", "deliver: hub by afk"]);
    expect(await gate(both)).toMatchObject({ label: "afk prepares it and puts it on staging", mark: "not-yet" });
    // The hub's line alone names afk: the ops manager still prepares.
    expect(await gate(lines(["deliver: stg-hub by ops_manager", "deliver: hub by afk"]))).toMatchObject({ label: "the ops manager prepares it and puts it on staging" });
    // The step before the hub stands on no staging place: afk prepares nothing there, so neither does the gate say it does.
    await db.putDeliveryChain(product.id, "hub", { artefact: "afk's release", steps: [{ target: "pre-hub", gates: [] }, { target: "hub", gates: [] }] }, "afk-deploy", deploy);
    expect(await gate(both)).toMatchObject({ label: "the ops manager prepares it and puts it on staging" });
  });
});
