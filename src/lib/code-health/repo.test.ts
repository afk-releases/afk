import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { Product, ProductRepo } from "../domain/products";
import { bareRepoPath } from "../git-remote";
import { LANDER_ROOT } from "../repo-path";
import { runLocally } from "./local-pod.fixture";

/** A reading of a product's repo (AFK-10364): main whole, or a branch on afk's remote against its merge base, in a clone of its own that goes once it's read. */

vi.mock("../check-place", async (actual) => ({
  ...(await actual<typeof import("../check-place")>()),
  placeFor: () => ({ where: "cell", readReport: async (ctx: { clone: string; tree?: { sha: string } }, _file: unknown, check: { run: string; report: string }) => runLocally(ctx.clone, ctx.tree!.sha, check) }),
}));

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const ifs = (name: string, n: number) => `export function ${name}(a: number) {\n${Array.from({ length: n }, (_, i) => `  if (a === ${i}) a++;`).join("\n")}\n  return a;\n}\n`;

function world() {
  const checkout = mkdtempSync(path.join(tmpdir(), "afk-health-repo-"));
  dirs.push(checkout);
  git(checkout, "init", "-q", "-b", "main");
  writeFileSync(path.join(checkout, "a.ts"), ifs("big", 12) + ifs("small", 1));
  git(checkout, "add", "-A");
  git(checkout, ...AUTHOR, "commit", "-qm", "main");
  const slug = `health-${Math.random().toString(36).slice(2)}`;
  const product = { id: "p", name: "Fixture", slug, clientId: "c", repos: [] } as unknown as Product;
  const repo = { name: "fixture", localPath: checkout } as unknown as ProductRepo;
  return { checkout, product, repo, slug };
}

describe("codeHealthOf", () => {
  it("reads main whole, then a branch pushed to afk's remote against its merge base, and leaves no clone behind", async () => {
    const { codeHealthOf } = await import("./repo");
    const { checkout, product, repo, slug } = world();
    const whole = await codeHealthOf(product, repo, null);
    if ("failed" in whole) throw new Error(whole.failed);
    expect(whole.base).toBeNull();
    expect(whole.findings.functions.map((f) => [f.name, f.isNew, f.figures.map((g) => g.key)])).toEqual([["big", false, ["complexity"]]]);

    git(checkout, "checkout", "-q", "-b", "work");
    writeFileSync(path.join(checkout, "a.ts"), ifs("big", 13) + ifs("small", 1));
    git(checkout, ...AUTHOR, "commit", "-qam", "worse");
    // As a push to afk's remote leaves it, past the remote's own hook, which only a session's token gets through.
    git(bareRepoPath(slug, repo.name), "fetch", "-q", checkout, "work:refs/heads/s/AFK-1/work");
    git(checkout, "checkout", "-q", "main");
    const branch = await codeHealthOf(product, repo, "s/AFK-1/work");
    if ("failed" in branch) throw new Error(branch.failed);
    expect(branch.base).toBe(git(checkout, "rev-parse", "main"));
    expect(branch.findings.functions.map((f) => [f.name, f.figures.map((g) => [g.key, g.before, g.after])])).toEqual([["big", [["complexity", 13, 14]]]]);
    expect(readdirSync(path.join(LANDER_ROOT, slug, ".trees")).filter((d) => d.startsWith("health-"))).toEqual([]);
  });

  it("says where a branch isn't on afk's remote, or isn't a branch's name", async () => {
    const { codeHealthOf } = await import("./repo");
    const { product, repo } = world();
    expect(await codeHealthOf(product, repo, "s/AFK-1/none")).toEqual({ failed: 'fixture has no branch "s/AFK-1/none" on afk\'s remote' });
    expect(await codeHealthOf(product, repo, "--upload-pack=x")).toEqual({ failed: 'fixture has no branch "--upload-pack=x" on afk\'s remote' });
  });
});
