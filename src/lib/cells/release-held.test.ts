import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ReleaseBuild } from "../domain/delivery-chains";
import type { DeliveryTarget } from "../domain/releases";
import { bareRepoPath } from "../git-remote";
import { createProduct } from "../store/bound/products";
import { atMain, heldCopyBuilds, heldDigestTag, heldInZot, heldTag, inReleaseTurn, keepTaken, pinnedRead, releaseRound } from "./release";

// A release something holds, kept by a `_held-` tag of its own in the cell that built it, and given back to Zot's GC once nothing does (AFK-10747).
const ZOT = "zot.cell.example.test";
const MIN = 60_000;
const at = (min: number) => new Date(Date.UTC(2026, 10, 26, 12) + min * MIN).toISOString();
const hex = (n: number) => n.toString(16).padStart(6, "0") + "e".repeat(34);
const digest = (s: string) => `sha256:${Buffer.from(s).toString("hex").padEnd(64, "0").slice(0, 64)}`;

function row(n: number, o: { cell?: string; state?: ReleaseBuild["state"]; droppedAt?: string } = {}): ReleaseBuild {
  const sha = hex(n);
  const state = o.state ?? "built";
  return {
    id: `b${n}`,
    productId: "afk",
    sha,
    cellId: o.cell ?? "cell",
    state,
    images: state === "built" ? Object.fromEntries(["runner", "default"].map((name) => [name, { repository: `${ZOT}/release/${name}`, digest: digest(`${name}${n}`), tag: sha.slice(0, 12) }])) : {},
    chart: state === "built" ? { name: "afk-cell", version: "0.2.1", digest: digest(`tgz${n}`), manifest: digest(`chart${n}`), repository: `${ZOT}/release/charts/afk-cell` } : null,
    output: null,
    createdAt: at(n * 6),
    endedAt: at(n * 6 + 6),
    deployCommit: null,
    deliveryId: null,
    ...(o.droppedAt ? { droppedAt: o.droppedAt } : {}),
  };
}

type Asked = { cellId: string; action: string; args: { tag?: string; keep?: string[]; repositories?: string[]; artefacts?: { repository: string; digest: string }[] } };

/** A round's world: the cell's rows, what is held, and an agent that answers each task as `answer` says. */
function world(rows: ReleaseBuild[], held: () => Promise<{ shas: Set<string>; digests: { repository: string; digest: string }[]; unread: string[] }>, o: { cell?: string; answer?: (a: Asked) => unknown } = {}) {
  const asked: Asked[] = [];
  const dropped: { shas: string[] }[] = [];
  const byShas = new Map(rows.map((r) => [r.sha, r]));
  return {
    asked,
    dropped,
    w: {
      cellOf: async () => o.cell ?? "cell",
      rows: async () => rows,
      held: async () => held(),
      build: async (_: string, sha: string) => byShas.get(sha) ?? null,
      ask: (async (cellId: string, task: { action: string; args: Asked["args"] }) => {
        const a = { cellId, action: task.action, args: task.args };
        asked.push(a);
        const answer = o.answer?.(a);
        if (answer instanceof Error) throw answer;
        return answer ?? (task.action === "release-keep" ? { kept: (task.args.artefacts?.length ?? 0) } : { untagged: 0 });
      }) as never,
      drop: async (_p: unknown, h: { shas: Set<string> }) => (dropped.push({ shas: [...h.shas] }), null),
      now: () => Date.parse(at(60)),
    },
  };
}

const keeps = (asked: Asked[]) => asked.filter((a) => a.action === "release-keep").map((a) => `${a.cellId} ${a.args.tag}`);
const unholds = (asked: Asked[]) => asked.filter((a) => a.action === "release-unhold").map((a) => a.args.keep);

describe("the train's round of held releases (AFK-10747)", () => {
  it("keeps each held release by its own tag once, takes the tag off once nothing holds it, and drops on the same read", async () => {
    const rows = [row(1), row(2), row(3), row(4), row(5)];
    let shas = [hex(1), hex(2)];
    const cell = `cell ${Math.random()}`;
    const { asked, dropped, w } = world(rows.map((r) => ({ ...r, cellId: cell })), async () => ({ shas: new Set(shas), digests: [], unread: [] }), { cell });
    const p = { id: "afk" } as never;
    expect(await releaseRound(p, w)).toMatch(/afk 000001e ✓ kept as _held-000001e.*afk 000002e ✓ kept as _held-000002e/);
    expect(keeps(asked)).toEqual([`${cell} ${heldTag(hex(1))}`, `${cell} ${heldTag(hex(2))}`]);
    // Every artefact of the release, its chart's manifest too, in the repositories the cell's releases are in.
    expect(asked[0].args.artefacts!.map((a) => a.digest)).toEqual([digest("runner1"), digest("default1"), digest("chart1")]);
    expect(asked.find((a) => a.action === "release-unhold")!.args.repositories).toEqual([`${ZOT}/release/runner`, `${ZOT}/release/default`, `${ZOT}/release/charts/afk-cell`]);
    expect(unholds(asked)).toEqual([[heldTag(hex(1)), heldTag(hex(2))]]);
    expect(dropped).toEqual([{ shas: [hex(1), hex(2)] }]);
    // Asked again with nothing new: no keep, the same unhold, which deletes nothing more.
    asked.length = 0;
    await releaseRound(p, w);
    expect(keeps(asked)).toEqual([]);
    expect(unholds(asked)).toEqual([[heldTag(hex(1)), heldTag(hex(2))]]);
    // The first copy ends: its tag is left out of keep, and kept again once something holds it again.
    shas = [hex(2)];
    asked.length = 0;
    await releaseRound(p, w);
    expect(unholds(asked)).toEqual([[heldTag(hex(2))]]);
    shas = [hex(1), hex(2)];
    asked.length = 0;
    await releaseRound(p, w);
    expect(keeps(asked)).toEqual([`${cell} ${heldTag(hex(1))}`]);
  });

  it("keeps a release in the cell that built it, never one not built or already dropped, and a full copy's build by its digest", async () => {
    const cell = `cell ${Math.random()}`;
    const rows = [row(1, { cell: `${cell} old` }), row(2, { cell, state: "failed" }), row(3, { cell, droppedAt: at(40) }), row(4, { cell })];
    const loose = { repository: `${ZOT}/release/hub`, digest: digest("copy-hub") };
    const { asked, w } = world(rows, async () => ({ shas: new Set([hex(1), hex(2), hex(3), hex(4), hex(9)]), digests: [loose, { repository: `${ZOT}/release/runner`, digest: digest("runner4") }], unread: [] }), { cell });
    await releaseRound({ id: "afk" } as never, w);
    expect(keeps(asked)).toEqual([`${cell} old ${heldTag(hex(1))}`, `${cell} ${heldTag(hex(4))}`, `${cell} ${heldDigestTag(loose.digest)}`]);
    expect(asked.find((a) => a.args.tag === heldDigestTag(loose.digest))!.args.artefacts).toEqual([{ ...loose, signature: null }]);
    // Only the serving cell's tags are named to it.
    expect(unholds(asked)).toEqual([[heldTag(hex(4)), heldDigestTag(loose.digest)]]);
  });

  it("takes no tag off while a pin can't be read, and does nothing at all where the holds can't be read", async () => {
    const cell = `cell ${Math.random()}`;
    const rows = [row(1, { cell })];
    const unread = world(rows, async () => ({ shas: new Set([hex(1)]), digests: [], unread: ["aws-rehearsal-hub"] }), { cell });
    expect(await releaseRound({ id: "afk" } as never, unread.w)).toMatch(/✗ took no _held- tag off: aws-rehearsal-hub's pin couldn't be read, so it counts as held/);
    expect(keeps(unread.asked)).toEqual([`${cell} ${heldTag(hex(1))}`]);
    expect(unholds(unread.asked)).toEqual([]);
    expect(unread.dropped).toHaveLength(1);
    const thrown = world(rows, async () => Promise.reject(new Error("the store is away")), { cell });
    await expect(releaseRound({ id: "afk" } as never, thrown.w)).rejects.toThrow(/the store is away/);
    expect(thrown.asked).toEqual([]);
    expect(thrown.dropped).toEqual([]);
  });

  it("keeps a release again once held again after an unhold whose outcome a timeout left unknown", async () => {
    const cell = `cell ${Math.random()}`;
    let shas = [hex(1), hex(2)];
    let timeout = false;
    const rows = [row(1, { cell }), row(2, { cell })];
    const { asked, w } = world(rows, async () => ({ shas: new Set(shas), digests: [], unread: [] }), {
      cell,
      answer: (a) => (timeout && a.action === "release-unhold" ? new Error("the cell didn't answer release-unhold within 300 s") : undefined),
    });
    await releaseRound({ id: "afk" } as never, w);
    // The first copy ends, and the unhold that may have taken its tag off times out.
    shas = [hex(2)];
    timeout = true;
    await expect(releaseRound({ id: "afk" } as never, w)).rejects.toThrow(/didn't answer/);
    timeout = false;
    // A copy takes the same release again: its keep is asked, not taken as already made.
    asked.length = 0;
    expect(await keepTaken({ id: "afk" } as never, hex(1), { build: w.build, ask: w.ask })).toMatch(/✓ kept as _held-000001eeeeee in its cell's Zot: 3 manifests/);
    expect(keeps(asked)).toEqual([`${cell} ${heldTag(hex(1))}`]);
  });

  it("names an older agent's refusals in its line and keeps today's behaviour, asking the keep again next round", async () => {
    const cell = `cell ${Math.random()}`;
    let old = true;
    const { asked, dropped, w } = world([row(1, { cell })], async () => ({ shas: new Set([hex(1)]), digests: [], unread: [] }), {
      cell,
      answer: (a) => (old ? new Error(a.action === "release-keep" ? `${a.args.tag} is not a tag a release is kept by` : "no such task: release-unhold") : undefined),
    });
    const line = await releaseRound({ id: "afk" } as never, w);
    expect(line).toMatch(/afk 000001e ✗ not kept as _held-000001eeeeee: its cell's agent predates the tag/);
    expect(line).toMatch(/✗ took no _held- tag off: its cell's agent predates release-unhold/);
    expect(dropped).toHaveLength(1);
    old = false;
    asked.length = 0;
    expect(await releaseRound({ id: "afk" } as never, w)).toMatch(/afk 000001e ✓ kept as _held-000001eeeeee/);
    expect(keeps(asked)).toEqual([`${cell} ${heldTag(hex(1))}`]);
  });

  it("keeps a copy's release at its take unless this process already has, and names a refusal", async () => {
    const cell = `cell ${Math.random()}`;
    const r = row(7, { cell });
    const { asked, w } = world([r], async () => ({ shas: new Set(), digests: [], unread: [] }), { cell });
    const take = { build: w.build, ask: w.ask };
    expect(await keepTaken({ id: "afk" } as never, r.sha, take)).toBe(`afk 000007e ✓ kept as ${heldTag(r.sha)} in its cell's Zot: 3 manifests`);
    expect(await keepTaken({ id: "afk" } as never, r.sha, take)).toBe(`afk 000007e ✓ kept as ${heldTag(r.sha)} in its cell's Zot already`);
    expect(keeps(asked)).toEqual([`${cell} ${heldTag(r.sha)}`]);
    expect(await keepTaken({ id: "afk" } as never, hex(8), take)).toBeNull();
    const refused = world([row(9, { cell })], async () => ({ shas: new Set(), digests: [], unread: [] }), { cell, answer: (a) => new Error(`${a.args.tag} is not a tag a release is kept by`) });
    expect(await keepTaken({ id: "afk" } as never, hex(9), { build: refused.w.build, ask: refused.w.ask })).toMatch(/✗ not kept as _held-000009eeeeee: its cell's agent predates the tag/);
  });

  it("runs a copy's step after a round that began before it, and a round after it, in one turn across copies of the module", async () => {
    vi.resetModules();
    const one = await import("./release");
    vi.resetModules();
    const two = await import("./release");
    expect(one.inReleaseTurn).not.toBe(two.inReleaseTurn);
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const round = one.inReleaseTurn(async () => {
      order.push("round reads the holds");
      await gate;
      order.push("round takes tags off and drops");
    });
    const copy = two.inReleaseTurn(async () => void order.push("copy writes its hold and keeps its release"));
    const next = inReleaseTurn(async () => void order.push("next round reads the holds"));
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(["round reads the holds"]);
    release();
    await Promise.all([round, copy, next]);
    expect(order).toEqual(["round reads the holds", "round takes tags off and drops", "copy writes its hold and keeps its release", "next round reads the holds"]);
    // A step that throws leaves the turn to the next.
    await expect(inReleaseTurn(async () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(await inReleaseTurn(async () => "after")).toBe("after");
  });

  it("keeps both pins in one cell, a rehearsal's older one past staging's newer prepare, where `_pinned` holds only the newest (AFK-10482)", async () => {
    const p = await createProduct(`held pins ${Date.now()}`);
    const cell = `cell ${Math.random()}`;
    const rows = [row(1, { cell }), row(2, { cell }), row(3, { cell }), row(4, { cell }), row(5, { cell })];
    const { asked, w } = world(rows, () => heldInZot(p, ZOT, async () => ({ shas: [hex(1), hex(2)], unread: [] })), { cell });
    await releaseRound(p, w);
    expect(keeps(asked)).toEqual([`${cell} ${heldTag(hex(1))}`, `${cell} ${heldTag(hex(2))}`]);
  });

  it("holds a full copy's build while buildOnce holds it, by the digests it pushed under release/", async () => {
    const p = await createProduct(`held full ${Date.now()}`);
    const sha = hex(11);
    heldCopyBuilds().set(sha, [{ name: "hub", from: "release/hub", digest: digest("full-hub"), to: "x", tag: "t" }]);
    try {
      const cell = `cell ${Math.random()}`;
      const { asked, w } = world([row(1, { cell })], () => heldInZot(p, ZOT, async () => []), { cell });
      await releaseRound(p, w);
      expect(keeps(asked)).toEqual([`${cell} ${heldDigestTag(digest("full-hub"))}`]);
    } finally {
      heldCopyBuilds().delete(sha);
    }
  });
});

const helm = (name: string, script: string): DeliveryTarget => ({ name, spec: { kind: "helm", repo: "afk-deploy", context: "ctx", script, release: { from: "hub" } } }) as never;

describe("the pins a round reads (AFK-10747)", () => {
  it("names each pin it couldn't read, git failing or the file not JSON, and reads a file main doesn't have as no pin", async () => {
    const targets = [helm("rehearsal", "deploy/hub/install.sh rehearsal-hub"), helm("broken", "deploy/hub/install.sh broken-hub"), helm("away", "deploy/hub/install.sh away-hub"), helm("gone", "deploy/hub/install.sh gone-hub")];
    const files: Record<string, string | Error | null> = {
      "rehearsal-hub/release.json": JSON.stringify({ commit: hex(1) }),
      "broken-hub/release.json": "{",
      "away-hub/release.json": new Error("fatal: unable to read tree"),
      "gone-hub/release.json": null,
    };
    const read = await pinnedRead({ id: "afk" } as never, {
      targets: async () => targets,
      read: async (_p, _r, file) => {
        const f = files[file];
        if (f instanceof Error) throw f;
        return f;
      },
    });
    expect(read).toEqual({ shas: [hex(1)], unread: ["broken", "away"] });
  });

  it("reads main of the hub's own repo: a file main lacks is no pin, a repo the hub lacks is unread", async () => {
    const p = await createProduct(`pins git ${Date.now()}`);
    const bare = bareRepoPath(p.slug, "afk-deploy");
    mkdirSync(path.dirname(bare), { recursive: true });
    const work = mkdtempSync(path.join(tmpdir(), "pins-"));
    const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=s", ...a], { cwd, encoding: "utf8" });
    git(work, "init", "-q", "-b", "main");
    mkdirSync(path.join(work, "rehearsal-hub"));
    writeFileSync(path.join(work, "rehearsal-hub", "release.json"), JSON.stringify({ commit: hex(2) }));
    git(work, "add", ".");
    git(work, "commit", "-qm", "pin");
    execFileSync("git", ["clone", "-q", "--bare", work, bare], { cwd: tmpdir() });
    const targets = [helm("rehearsal", "deploy/hub/install.sh rehearsal-hub"), helm("gone", "deploy/hub/install.sh gone-hub"), { ...helm("elsewhere", "deploy/hub/install.sh x-hub"), spec: { ...helm("e", "x").spec, repo: "not-here", script: "deploy/hub/install.sh x-hub" } } as never];
    const got = await pinnedRead(p, { targets: async () => targets, read: atMain });
    expect(got).toEqual({ shas: [hex(2)], unread: ["elsewhere"] });
  });
});
