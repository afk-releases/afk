import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The GitHub stand-in (AFK-10410) ships in no image. It lives under
 * `scripts/`, which no image's final stage copies: the runner's copies
 * `src/lib` and `runner` whole, and the hub's takes only its build's
 * outputs and the scripts it bundles by name. So two things hold it there:
 * nothing but the stand-in, its own script and the tests names it, so no
 * module an image carries or bundles reaches it; and no image's final stage
 * copies `scripts/` or the whole tree from the context.
 */

const ROOT = path.resolve(__dirname, "../..");
// Left out: what no image runs, and the evals a check hands back, which only the `copies` project reads (AFK-8151).
const SKIP = new Set(["node_modules", ".git", ".next", "docs", "evals", "evals-by-command"]);

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(path.join(ROOT, dir))) {
    if (SKIP.has(name)) continue;
    const rel = path.join(dir, name);
    if (statSync(path.join(ROOT, rel)).isDirectory()) files(rel, out);
    else out.push(rel);
  }
  return out;
}

describe("the GitHub stand-in", () => {
  it("is named by no module outside itself, its script and the tests", () => {
    const named = [".", "src", "runner", "cell-agent", "shell-agent", "mac-agent", "images", "plugin", "scripts", "e2e"]
      .flatMap((d) => (d === "." ? readdirSync(ROOT).filter((n) => !statSync(path.join(ROOT, n)).isDirectory()) : files(d)))
      .filter((f) => /\.(m?[jt]sx?|sh)$|Dockerfile$/.test(f))
      .filter((f) => !f.startsWith("scripts/github-stand-in") && !/\.(test|spec)\.m?tsx?$/.test(f))
      .filter((f) => readFileSync(path.join(ROOT, f), "utf8").includes("github-stand-in"));
    expect(named).toEqual([]);
  });

  it("is copied by no image's final stage", () => {
    const dockerfiles = ["images", "cell-agent"].flatMap((d) => files(d)).filter((f) => /(^|\/)Dockerfile$/.test(f));
    expect(dockerfiles.length).toBeGreaterThan(3);
    for (const f of dockerfiles) {
      const stages = readFileSync(path.join(ROOT, f), "utf8").split(/^FROM\s/m);
      const final = stages[stages.length - 1];
      const copies = [...final.matchAll(/^COPY\s+(?!--from)(?:--\S+\s+)*(.+)$/gm)].map((m) => m[1].trim().split(/\s+/).slice(0, -1));
      for (const sources of copies) for (const s of sources) expect(s === "." || s === "scripts" || s.startsWith("scripts/"), `${f}: COPY ${s}`).toBe(false);
    }
  });
});
