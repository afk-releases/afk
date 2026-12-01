import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import type { ReleaseBuild } from "../domain/delivery-chains";
import { releaseImages } from "../cells/release";
import { CELL_KEPT_RELEASES, COPY_IMAGE_SOURCES, COPY_IMAGES, copyImageInputs, keptReleases, readTakenLine, releaseToTakeFrom, rowImage, takenLine, type TakeWorld } from "./taken-images";

/**
 * Which images a copy of an afk branch takes from a built release and which
 * it builds (AFK-4395): only where an image's inputs are the same, by git
 * object id, at the release's commit as at the branch's head; the release
 * at the branch's base first, else the built release main carries that
 * leaves the most the same, and never one main doesn't carry.
 */

const ROOT = path.resolve(__dirname, "../../..");
const D = (c: string) => `sha256:${c.repeat(64)}`;

/** A repo holding afk's real hub, runner and default Dockerfiles and a file under each place they copy from. */
function repo() {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-taken-"));
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=s@afk.invalid", "-c", "user.name=s", ...a], { cwd: dir, encoding: "utf8" }).trim();
  const put = (p: string, text: string) => {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), text);
  };
  for (const f of ["images/hub/Dockerfile", "images/hub/Dockerfile.dockerignore", "images/runner/Dockerfile", "images/runner/Dockerfile.dockerignore", "images/default/Dockerfile", "package.json", "pnpm-lock.yaml"]) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    copyFileSync(path.join(ROOT, f), path.join(dir, f));
  }
  put("src/lib/protocol.ts", "export const v = 1;\n");
  put("src/components/Page.tsx", "export const page = 1;\n");
  put("runner/runner.mts", "export {};\n");
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "first");
  const commit = (p: string, more: string) => {
    put(p, `${existsSync(path.join(dir, p)) ? readFileSync(path.join(dir, p), "utf8") : ""}${more}\n`);
    git("add", ".");
    git("commit", "-qm", `change ${p}`);
    return git("rev-parse", "HEAD");
  };
  return { dir, git, commit, head: () => git("rev-parse", "HEAD") };
}

const row = (sha: string, over: Partial<ReleaseBuild> = {}): ReleaseBuild => ({
  id: `r-${sha.slice(0, 7)}`,
  productId: "p",
  sha,
  cellId: "cell-1",
  state: "built",
  images: {
    hub: { repository: "z/release/hub", digest: D("a"), tag: sha.slice(0, 12) },
    runner: { repository: "z/release/runner", digest: D("b"), tag: sha.slice(0, 12) },
    default: { repository: "z/release/default", digest: D("e"), tag: sha.slice(0, 12), config: { user: "1000:1000", path: "/usr/bin:/bin" } },
  },
  chart: null,
  output: null,
  createdAt: "",
  endedAt: null,
  deployCommit: null,
  deliveryId: null,
  ...over,
});

/** The reads a copy makes, from a real repo, its rows given. */
function world(r: ReturnType<typeof repo>, head: string, rows: ReleaseBuild[], main = "main"): TakeWorld {
  return {
    base: async () => r.git("merge-base", head, main),
    row: async (sha) => rows.find((x) => x.sha === sha) ?? null,
    built: async () => rows.filter((x) => x.state === "built"),
    carried: async (sha) => {
      try {
        r.git("merge-base", "--is-ancestor", sha, main);
        return true;
      } catch {
        return false;
      }
    },
    cellId: async () => "cell-1",
    inputs: (rev) => copyImageInputs(r.dir, rev),
    kept: async () => new Set(rows.map((x) => x.sha)),
  };
}

describe("the inputs a copy compares", () => {
  it("are read from where the release builds each image", () => {
    const built = Object.fromEntries(releaseImages("a".repeat(40)).map((i) => [i.name, { dockerfile: i.dockerfile, context: i.context }]));
    expect(COPY_IMAGE_SOURCES).toEqual({ hub: built.hub, default: built.default });
    expect(built.runner.dockerfile).toBe("images/runner/Dockerfile");
  });
});

describe("what a branch's copy builds and takes (AFK-4395)", () => {
  it("a branch changing only src/ outside src/lib builds the hub and takes the runner and default from the release at its base", async () => {
    const r = repo();
    const base = r.head();
    r.git("checkout", "-qb", "branch");
    const head = r.commit("src/components/Page.tsx", "export const more = 2;");
    const t = (await releaseToTakeFrom(head, world(r, head, [row(base)])))!;
    expect(t.release.sha).toBe(base);
    expect(t.chosen).toBe("base");
    expect(Object.keys(t.taken).sort()).toEqual(["default", "runner"]);
    expect(t.taken.runner!.ref).toBe(`z/release/runner@${D("b")}`);
    expect(t.toolchain).toEqual({ image: `z/release/default@${D("e")}`, uid: 1000, gid: 1000, path: "/usr/bin:/bin" });
    expect(Object.keys(t.notTaken)).toEqual(["hub"]);
  });

  it("a branch changing src/lib builds the runner too, since the runner copies it", async () => {
    const r = repo();
    const base = r.head();
    r.git("checkout", "-qb", "branch");
    const head = r.commit("src/lib/protocol.ts", "export const w = 2;");
    const t = (await releaseToTakeFrom(head, world(r, head, [row(base)])))!;
    expect(Object.keys(t.taken)).toEqual(["default"]);
    expect(t.notTaken.runner).toMatch(/inputs differ/);
  });

  it("a branch changing only images/runner/ builds the runner and the hub and takes the default", async () => {
    const r = repo();
    const base = r.head();
    r.git("checkout", "-qb", "branch");
    const head = r.commit("images/runner/Dockerfile", "# a comment");
    const t = (await releaseToTakeFrom(head, world(r, head, [row(base)])))!;
    expect(Object.keys(t.taken)).toEqual(["default"]);
    expect(Object.keys(t.notTaken).sort()).toEqual(["hub", "runner"]);
  });

  it("a branch changing only images/default/ takes the runner and leaves the default, which no copy builds", async () => {
    const r = repo();
    const base = r.head();
    r.git("checkout", "-qb", "branch");
    const head = r.commit("images/default/Dockerfile", "# a comment");
    const t = (await releaseToTakeFrom(head, world(r, head, [row(base)])))!;
    expect(Object.keys(t.taken)).toEqual(["runner"]);
    expect(t.toolchain).toBeNull();
    expect(t.notTaken.default).toMatch(/inputs differ/);
  });

  it("a release at the branch's own commit gives it every image, the hub included", async () => {
    const r = repo();
    const head = r.head();
    const t = (await releaseToTakeFrom(head, world(r, head, [row(head)])))!;
    expect(Object.keys(t.taken).sort()).toEqual(["default", "hub", "runner"]);
  });
});

describe("the release a branch's copy takes from (AFK-4395)", () => {
  it("is the one built at the branch's base, before a newer one main carries", async () => {
    const r = repo();
    const base = r.head();
    const later = r.commit("src/components/Page.tsx", "export const main = 3;");
    r.git("checkout", "-qb", "branch", base);
    const head = r.commit("src/components/Page.tsx", "export const branch = 4;");
    const t = (await releaseToTakeFrom(head, world(r, head, [row(later), row(base)])))!;
    expect(t.release.sha).toBe(base);
  });

  it("is otherwise a built release main carries, compared whole: a runner main changed since the base is built, not taken", async () => {
    const r = repo();
    const base = r.head();
    const later = r.commit("src/lib/protocol.ts", "export const main = 3;");
    r.git("checkout", "-qb", "branch", base);
    // The branch's own commits leave the runner alone, but main's runner gained what the branch lacks.
    const head = r.commit("src/components/Page.tsx", "export const branch = 4;");
    const t = (await releaseToTakeFrom(head, world(r, head, [row(later)])))!;
    expect(t.release.sha).toBe(later);
    expect(t.chosen).toBe("main");
    expect(Object.keys(t.taken)).toEqual(["default"]);
    expect(t.notTaken.runner).toMatch(/inputs differ/);
  });

  it("is never one main doesn't carry, however much it would leave the same", async () => {
    const r = repo();
    const base = r.head();
    const head = (r.git("checkout", "-qb", "branch"), r.commit("src/components/Page.tsx", "export const branch = 4;"));
    // Another branch's commit, with this branch's exact inputs but its own release row: never main's.
    r.git("checkout", "-qb", "other", head);
    const other = r.commit("README.md", "elsewhere");
    r.git("checkout", "-q", "main");
    const mainOnly = r.commit("src/lib/protocol.ts", "export const main = 3;");
    const t = (await releaseToTakeFrom(head, world(r, head, [row(other), row(mainOnly)])))!;
    expect(t.release.sha).toBe(mainOnly);
    expect(base).not.toBe(mainOnly);
  });

  it("is none where no built release in the cell leaves an image the same", async () => {
    const r = repo();
    const base = r.head();
    r.git("checkout", "-qb", "branch");
    const head = r.commit("src/components/Page.tsx", "x");
    for (const rows of [[], [row(base, { state: "failed" })], [row(base, { cellId: "cell-2" })]]) expect(await releaseToTakeFrom(head, world(r, head, rows))).toBeNull();
  });
});

describe("the releases a copy may take from: those the cell's Zot keeps", () => {
  it("count as many as the cell chart's zot.keepReleases, which its template reads with no default of its own", () => {
    const chart = path.join(ROOT, "deploy/cell/chart");
    expect((parseYaml(readFileSync(path.join(chart, "values.yaml"), "utf8")) as { zot: { keepReleases: number } }).zot.keepReleases).toBe(CELL_KEPT_RELEASES);
    const built = readFileSync(path.join(chart, "templates/zot.yaml"), "utf8").split("\n").find((l) => l.includes("^_built-[0-9a-f]{12}$"))!;
    expect(built).toContain("{{ .Values.zot.keepReleases }}");
  });

  it("are the newest three to publish in the cell", () => {
    const at = (c: string, endedAt: string, over: Partial<ReleaseBuild> = {}) => row(c.repeat(40), { endedAt, ...over });
    const rows = [at("1", "2026-11-08T10:00:00Z"), at("2", "2026-11-08T11:00:00Z"), at("3", "2026-11-08T12:00:00Z"), at("4", "2026-11-08T13:00:00Z"), at("5", "2026-11-08T14:00:00Z", { cellId: "cell-2" })];
    expect([...keptReleases(rows, "cell-1")].sort()).toEqual(["2", "3", "4"].map((c) => c.repeat(40)));
  });

  it("leave out a base whose release has lost its tag, taking a kept one main carries instead", async () => {
    const r = repo();
    const base = r.head();
    const later = r.commit("src/components/Page.tsx", "export const main = 3;");
    r.git("checkout", "-qb", "branch", base);
    const head = r.commit("src/components/Page.tsx", "export const branch = 4;");
    const w = { ...world(r, head, [row(later), row(base)]), kept: async () => new Set([later]) };
    expect((await releaseToTakeFrom(head, w))!.release.sha).toBe(later);
    expect(await releaseToTakeFrom(head, { ...w, kept: async () => new Set<string>() })).toBeNull();
  });
});

describe("the names a copy gives a taken image (AFK-4395)", () => {
  it("are release/<name>@sha256 by the row's digest, and nothing else", () => {
    expect(rowImage(row("a".repeat(40)), "runner")).toEqual({ ref: `z/release/runner@${D("b")}`, repository: "z/release/runner", digest: D("b"), tag: "aaaaaaaaaaaa" });
    const bad = (images: ReleaseBuild["images"]) => rowImage(row("a".repeat(40), { images }), "runner");
    expect(bad({ runner: { repository: "z/products/afk/env-runner", digest: D("b"), tag: "t" } })).toEqual({ why: expect.stringMatching(/isn't under release/) });
    expect(bad({ runner: { repository: "z/release/runner", digest: "latest", tag: "t" } })).toEqual({ why: expect.stringMatching(/has no runner image/) });
    expect(bad({})).toEqual({ why: expect.stringMatching(/has no runner image/) });
  });

  it("are read back from the deploy's last line, as the tools answer them", () => {
    const a = { built: { hub: "z/products/afk/env-hub@x" }, taken: { runner: `z/release/runner@${D("b")}` }, release: { sha: "a".repeat(40), chosen: "base" as const } };
    expect(readTakenLine(`▶ building\n${takenLine({ built: {}, taken: {} })}\n${takenLine(a)}\n✓ done`)).toEqual(a);
    expect(readTakenLine("no line")).toBeNull();
  });
});
