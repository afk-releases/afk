import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bucketLog, changeTogether, partsOf, readChanges, refOfNamespace, type Change, type LandedSha } from "./change-together";
import type { ShapeItem } from "./shape";

const item = (kind: ShapeItem["kind"], repo: string, at: string, paths: string[]): ShapeItem => ({ key: `${kind}:${repo}/${at}`, kind, name: at, repo, paths, detail: null, from: "repo" });

const change = (ref: string, files: Record<string, string[]>): Change => ({ ref, files: new Map(Object.entries(files)) });

describe("a product's parts", () => {
  it("are each repo, then each image or chart with a directory of its own, never the repo's root, a manifest or a store item", () => {
    const parts = partsOf(
      ["app", "ops"],
      [
        item("image", "app", "agent/Dockerfile", ["agent/Dockerfile"]),
        item("image", "app", "Dockerfile", ["Dockerfile"]),
        item("chart", "app", "deploy/chart", ["deploy/chart/"]),
        item("workload", "app", "k8s/x.yaml#Deployment/x", ["k8s/x.yaml"]),
        item("image", "app", "agent/Dockerfile.dev", ["agent/Dockerfile.dev"]),
        { key: "run:tier", kind: "run", name: "tier", repo: "app", paths: [], detail: null, from: "store" },
      ],
    );
    expect(parts.map((p) => [p.key, p.dir])).toEqual([
      ["repo:app", null],
      ["repo:ops", null],
      ["image:app/agent/Dockerfile", "agent"],
      ["chart:app/deploy/chart", "deploy/chart"],
    ]);
  });
});

describe("what changes together", () => {
  const parts = partsOf(["app", "ops"], [item("image", "app", "agent/Dockerfile", ["agent/Dockerfile"])]);

  it("counts a part crossed where a change touching it also changed its repo outside it, or another repo", () => {
    const t = changeTogether(parts, [
      change("A-1", { app: ["agent/a.ts"] }),
      change("A-2", { app: ["agent/a.ts", "src/b.ts"] }),
      change("A-3", { app: ["agent/a.ts"], ops: ["x.tf"] }),
      change("A-4", { app: ["src/b.ts"] }),
    ]);
    const agent = t.parts.find((p) => p.part.key === "image:app/agent/Dockerfile")!;
    expect([agent.touching, agent.crossed]).toEqual([3, 2]);
    const app = t.parts.find((p) => p.part.key === "repo:app")!;
    expect([app.touching, app.crossed]).toEqual([4, 1]);
    expect(t.changes).toBe(4);
  });

  it("gives each pair the changes touching either and both, at the floor of 10, and never a part with its own repo", () => {
    const changes = [
      ...Array.from({ length: 4 }, (_, i) => change(`B-${i}`, { app: ["src/a.ts"], ops: ["x.tf"] })),
      ...Array.from({ length: 6 }, (_, i) => change(`C-${i}`, { app: ["src/a.ts"] })),
    ];
    const t = changeTogether(parts, changes);
    expect(t.pairs.map((p) => [p.a.key, p.b.key, p.either, p.both])).toEqual([["repo:app", "repo:ops", 10, 4]]);
    expect(changeTogether(parts, changes.slice(1)).pairs).toEqual([]);
  });
});

describe("reading the changes from git", () => {
  it("names a todo by its landing's namespace", () => {
    expect(refOfNamespace("s/AFK-12/")).toBe("AFK-12");
  });

  it("buckets each commit to the landing whose landed commit begins its run, leaving the store's own uncounted", () => {
    const log = ["\u0001c5", "", "a.ts", "\u0001c4", "", "docs/store/x.md", "\u0001c3", "", "b.ts", "\u0001c2", "", "c.ts", "\u0001c1", "", "d.ts"].join("\n");
    const landings: LandedSha[] = [
      { repo: "app", ref: "s/A-2/", sha: "c5", counted: true },
      { repo: "app", ref: "store", sha: "c4", counted: false },
      { repo: "app", ref: "s/A-1/", sha: "c3", counted: true },
    ];
    expect(Object.fromEntries(bucketLog(log, landings))).toEqual({ c5: ["a.ts"], c3: ["b.ts", "c.ts", "d.ts"] });
  });

  it("reads each landing's files from a repo's main, grouped by todo across repos, a repo's oldest only marking where the next begins", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "afk-change-"));
    try {
      const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" }).trim();
      const commit = (dir: string, file: string) => {
        mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        writeFileSync(path.join(dir, file), file);
        git(dir, "add", "-A");
        git(dir, "commit", "-q", "-m", file);
        return git(dir, "rev-parse", "HEAD");
      };
      const app = path.join(root, "app");
      const ops = path.join(root, "ops");
      for (const d of [app, ops]) {
        mkdirSync(d);
        git(d, "init", "-q");
      }
      const base = commit(app, "README.md");
      commit(app, "agent/a.ts");
      const one = commit(app, "src/b.ts");
      const two = commit(app, "agent/c.ts");
      const opsBase = commit(ops, "README.md");
      const three = commit(ops, "x.tf");
      const landed: LandedSha[] = [
        { repo: "ops", ref: "s/A-2/", sha: three, counted: true },
        { repo: "app", ref: "s/A-2/", sha: two, counted: true },
        { repo: "app", ref: "s/A-1/", sha: one, counted: true },
        { repo: "ops", ref: "s/A-0/", sha: opsBase, counted: true },
        { repo: "app", ref: "store", sha: base, counted: false },
      ];
      const { changes, missing } = await readChanges(landed, (repo) => path.join(root, repo));
      expect(missing).toEqual([]);
      const byRef = Object.fromEntries(changes.map((c) => [c.ref, Object.fromEntries(c.files)]));
      expect(byRef).toEqual({ "A-2": { ops: ["x.tf"], app: ["agent/c.ts"] }, "A-1": { app: ["src/b.ts", "agent/a.ts"] } });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads a landing's files however many commits lie between it and the oldest, past the 5,000 it once stopped at (AFK-8984)", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "afk-change-"));
    try {
      const dir = path.join(root, "app");
      mkdirSync(dir);
      const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
      git("init", "-q");
      // 5,012 commits in one fast-import: the oldest landing, 5,010 between, then the one after it. A hundred files to a
      // directory, since one flat directory of them had fast-import write 12.5 million tree entries, 3 s of the case (AFK-9667).
      const lines: string[] = [];
      for (let i = 1; i <= 5_012; i++) {
        const file = i === 5_011 ? "late/landed.ts" : `d${Math.floor(i / 100)}/f${i}.ts`;
        lines.push("commit refs/heads/main", `committer t <t@t> ${1_700_000_000 + i} +0000`, "data 1", "x", `M 644 inline ${file}`, "data 1", "y", "");
      }
      execFileSync("git", ["-C", dir, "fast-import", "--quiet"], { cwd: dir, input: lines.join("\n") + "\n" });
      const shas = git("rev-list", "main").split("\n");
      const landed: LandedSha[] = [
        { repo: "app", ref: "s/A-3/", sha: shas[0], counted: true },
        { repo: "app", ref: "s/A-2/", sha: shas[1], counted: true },
        { repo: "app", ref: "s/A-1/", sha: shas[5_011], counted: true },
      ];
      const { changes, missing } = await readChanges(landed, () => dir);
      expect(missing).toEqual([]);
      const a2 = changes.find((c) => c.ref === "A-2")!;
      expect(a2.files.get("app")).toHaveLength(5_010);
      expect(a2.files.get("app")![0]).toBe("late/landed.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
