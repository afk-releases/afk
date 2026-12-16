import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { releaseFile } from "../delivery/release-copy";
import type { ReleaseBuild } from "../domain/delivery-chains";
import type { DeliveryTarget } from "../domain/releases";
import { heldInZot, keepPinned, PINNED_TAG, pinnedShas, RELEASE_DROP_AFTER_MS, releaseDropPlan } from "./release";
import { createProduct } from "../store/bound/products";

// A rehearsal hub's pinned release, kept in the cell that built it until its delivery copies it (AFK-7102).
const ZOT = "zot.cell.example.test";
const MIN = 60_000;
const at = (min: number) => new Date(Date.UTC(2026, 10, 18, 12) + min * MIN).toISOString();
const hex = (n: number) => n.toString(16).padStart(6, "0") + "d".repeat(34);
const digest = (s: string) => `sha256:${Buffer.from(s).toString("hex").padEnd(64, "0").slice(0, 64)}`;

function row(n: number, start: number, o: { cell?: string; state?: ReleaseBuild["state"]; droppedAt?: string } = {}): ReleaseBuild {
  const sha = hex(n);
  const state = o.state ?? "built";
  return {
    id: `b${n}`,
    productId: "afk",
    sha,
    cellId: o.cell ?? "cell",
    state,
    images: state === "built" ? Object.fromEntries(["hub", "runner"].map((name) => [name, { repository: `${ZOT}/release/${name}`, digest: digest(`${name}${n}`), tag: sha.slice(0, 12) }])) : {},
    chart: null,
    output: null,
    createdAt: at(start),
    endedAt: at(start + 6),
    deployCommit: null,
    deliveryId: null,
    ...(o.droppedAt ? { droppedAt: o.droppedAt } : {}),
  };
}

const helm = (name: string, script: string, from: string | null): DeliveryTarget =>
  ({ name, spec: { kind: "helm", repo: "afk-deploy", context: "ctx", script, ...(from ? { release: { from } } : {}) } }) as never;

describe("the releases rehearsals pin (AFK-7102)", () => {
  it("reads each release.json a target copying its release names at its repo's main, and nothing else", async () => {
    const files: Record<string, string> = {
      "rehearsal-hub/release.json": JSON.stringify({ commit: hex(1), cell: "devsquad" }),
      "hub/release.json": JSON.stringify({ commit: hex(2), cell: "devsquad" }),
      "broken-hub/release.json": "{",
    };
    const read: string[] = [];
    const targets = [
      helm("aws-rehearsal-hub", "deploy/hub/install.sh rehearsal-hub", "hub"),
      helm("hub", "deploy/hub/install.sh hub", null),
      helm("taken-down", "deploy/hub/install.sh gone-hub", "hub"),
      helm("broken", "deploy/hub/install.sh broken-hub", "hub"),
      { name: "env", spec: { kind: "kubernetes" } } as never,
    ];
    const shas = await pinnedShas({ id: "afk" } as never, {
      targets: async () => targets,
      read: async (_p, repo, file) => (read.push(`${repo}:${file}`), files[file] ?? null),
    });
    expect(shas).toEqual([hex(1)]);
    expect(read).toEqual(["afk-deploy:rehearsal-hub/release.json", "afk-deploy:gone-hub/release.json", "afk-deploy:broken-hub/release.json"]);
  });

  it("keeps the pinned release as _pinned in the cell that built it, and asks again only once the pin moves", async () => {
    const asked: { cell: string; tag: string; sha: string }[] = [];
    let pinned = [hex(1)];
    const rows = new Map([row(1, 0), row(2, 6)].map((r) => [r.sha, r]));
    const world = {
      pinned: async () => pinned,
      build: async (_: string, sha: string) => rows.get(sha) ?? null,
      keep: async (cell: string, tag: string, r: Pick<ReleaseBuild, "images" | "chart">) => {
        asked.push({ cell, tag, sha: [...rows.values()].find((b) => b.images === r.images)!.sha });
        return "✓ kept as _pinned in its cell's Zot: 2 manifests";
      },
    };
    const p = { id: `pinned ${Math.random()}` } as never;
    expect(await keepPinned(p, world)).toMatch(/^afk 000001d ✓ kept as _pinned/);
    expect(await keepPinned(p, world)).toBeNull();
    pinned = [hex(2)];
    await keepPinned(p, world);
    expect(asked).toEqual([
      { cell: "cell", tag: PINNED_TAG, sha: hex(1) },
      { cell: "cell", tag: PINNED_TAG, sha: hex(2) },
    ]);
  });

  it("asks again after an agent that predates the tag, and keeps nothing not built or already dropped", async () => {
    const rows = new Map([row(1, 0), row(2, 6, { state: "failed" }), row(3, 12, { droppedAt: at(30) })].map((r) => [r.sha, r]));
    let answer = "✗ not kept as _pinned: its cell's agent predates the tag, so the cell's Zot may prune it";
    const asked: string[] = [];
    const world = (shas: string[]) => ({
      pinned: async () => shas,
      build: async (_: string, sha: string) => rows.get(sha) ?? null,
      keep: async (cell: string) => (asked.push(cell), answer),
    });
    const p = { id: `pinned ${Math.random()}` } as never;
    expect(await keepPinned(p, world([hex(2), hex(3), hex(9)]))).toBeNull();
    expect(await keepPinned(p, world([hex(1)]))).toMatch(/predates the tag/);
    answer = "✓ kept as _pinned in its cell's Zot: 2 manifests";
    expect(await keepPinned(p, world([hex(1)]))).toMatch(/✓/);
    expect(asked).toEqual(["cell", "cell"]);
  });

  it("keeps the newest of several pins in one cell, and names the others", async () => {
    const rows = new Map([row(1, 0), row(2, 6)].map((r) => [r.sha, r]));
    const kept: string[] = [];
    const line = await keepPinned({ id: `pinned ${Math.random()}` } as never, {
      pinned: async () => [hex(1), hex(2)],
      build: async (_: string, sha: string) => rows.get(sha) ?? null,
      keep: async (_c: string, _t: string, r: Pick<ReleaseBuild, "images" | "chart">) => (kept.push(r.images.hub.digest), "✓ kept"),
    });
    expect(kept).toEqual([digest("hub2")]);
    expect(line).toMatch(/✗ afk 000001d pinned too, and only afk 000002d is kept as _pinned/);
  });

  it("spares a pinned release from the train's drop, and drops one no target names as before", async () => {
    const p = await createProduct(`pinned drop ${Date.now()}`);
    const rows = [row(1, 0), row(2, 6), row(3, 12), row(4, 18), row(5, 24), row(6, 30)];
    const later = Date.parse(at(36)) + RELEASE_DROP_AFTER_MS;
    const pinned = await heldInZot(p, ZOT, async () => [hex(1)]);
    expect(releaseDropPlan(rows, "cell", pinned, later).drop.map((r) => r.id)).toEqual(["b2", "b3"]);
    const unpinned = await heldInZot(p, ZOT, async () => []);
    expect(releaseDropPlan(rows, "cell", unpinned, later).drop.map((r) => r.id)).toEqual(["b1", "b2", "b3"]);
  });
  it("pins the release.json the copy reads, for the same install script", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pinned-"));
    mkdirSync(path.join(dir, "rehearsal-hub"));
    writeFileSync(path.join(dir, "rehearsal-hub", "release.json"), JSON.stringify({ commit: hex(4) }));
    const script = "  deploy/hub/install.sh   rehearsal-hub --wait";
    const read: string[] = [];
    await pinnedShas({ id: "afk" } as never, {
      targets: async () => [helm("aws-rehearsal-hub", script, "hub")],
      read: async (_p, _repo, file) => (read.push(file), null),
    });
    expect(read.map((f) => path.join(dir, f))).toEqual([await releaseFile(dir, script)]);
  });

  it("shares what each cell keeps across copies of the module, as the train's clock and the prepare route load it", async () => {
    const r = row(7, 0, { cell: `cell ${Math.random()}` });
    const asked: string[] = [];
    const world = { pinned: async () => [r.sha], build: async () => r, keep: async (cell: string) => (asked.push(cell), "✓ kept") };
    vi.resetModules();
    const one = await import("./release");
    vi.resetModules();
    const two = await import("./release");
    expect(one.keepPinned).not.toBe(two.keepPinned);
    expect(await one.keepPinned({ id: "afk" } as never, world)).toMatch(/✓/);
    expect(await two.keepPinned({ id: "afk" } as never, world)).toBeNull();
    expect(asked).toEqual([r.cellId]);
  });
});
