import { describe, expect, it } from "vitest";
import { changeOf, type ChangedPath, type LandingChange } from "./landing-change";
import { dependencyFindings, describeDependencyFindings, describeTestFindings, lockfilePackages, LOOKUPS_AT_ONCE, testFindings, type PackageLookup } from "./landing-findings";

/** The lander's own findings on a landing (AFK-1146), from text alone: no git, no registry. */

/** A changed path, with the lines its patch adds and removes. */
function changed(path: string, status: ChangedPath["status"], added: string[] = [], removed: string[] = []): ChangedPath {
  const lines = (texts: string[]) => texts.map((text, i) => ({ line: i + 1, text }));
  return { path, status, added: added.length, deleted: removed.length, patch: { text: "", added: lines(added), removed: lines(removed) } };
}

const change = (...files: ChangedPath[]): LandingChange => ({ base: "a", head: "b", files });

describe("tests", () => {
  it("names deleted test files, thinned cases, new skips and edited goldens", () => {
    const f = testFindings(
      change(
        changed("tests/old_test.py", "D", [], ["def test_one():"]),
        changed("src/a.test.ts", "M", ['  it.only("two", () => {'], ['  it("one", () => {', '  it("two", () => {']),
        changed("src/__snapshots__/a.test.ts.snap", "M"),
        changed("testdata/new.golden", "A"),
        changed("src/b.ts", "M", ["  // it.skip is only a word here"]),
      ),
    );
    expect(f.deleted).toEqual(["tests/old_test.py"]);
    expect(f.fewerCases).toEqual([{ path: "src/a.test.ts", removed: 2, added: 1 }]);
    expect(f.skips).toEqual([{ path: "src/a.test.ts", line: 'it.only("two", () => {' }]);
    // A new golden is a new test's, not an edit.
    expect(f.goldens).toEqual(["src/__snapshots__/a.test.ts.snap"]);
    expect(describeTestFindings(f).split("\n")[0]).toBe("4 findings for the reviewers to weigh:");
  });

  it("reads a patch by its structure, so a line whose text looks like a header is still a line (AFK-2557)", () => {
    // An added line `++ b/x.ts` prints as `+++ b/x.ts`, and a removed `-- a/x` as `--- a/x`: once taken for headers.
    const patch = [
      "diff --git a/src/a.test.ts b/src/a.test.ts",
      "--- a/src/a.test.ts",
      "+++ b/src/a.test.ts",
      "@@ -1,2 +1,2 @@",
      "--- a/x",
      '-  it("gone", () => {',
      "+++ b/src/other.ts",
      '+  it.skip("kept", () => {',
      "",
    ].join("\n");
    const f = testFindings(changeOf("a", "b", "M\0src/a.test.ts\0", "2\t2\tsrc/a.test.ts\0", patch));
    expect(f.skips).toEqual([{ path: "src/a.test.ts", line: 'it.skip("kept", () => {' }]);
    expect(f.fewerCases).toEqual([]);
  });

  it("says plainly when there is nothing", () => {
    expect(describeTestFindings(testFindings(change(changed("src/a.ts", "M"))))).toMatch(/^nothing found/);
  });
});

describe("dependencies", () => {
  const PNPM_BEFORE = "lockfileVersion: '9.0'\npackages:\n  left-pad@1.2.0:\n    resolution: {integrity: x}\n  '@scope/kept@2.0.0':\n    resolution: {integrity: x}\n";
  const PNPM_AFTER = "lockfileVersion: '9.0'\npackages:\n  left-pad@1.3.0:\n    resolution: {integrity: x}\n  '@scope/kept@2.0.0':\n    resolution: {integrity: x}\n  evil@0.0.1:\n    resolution: {integrity: x}\n";

  it("reads pnpm 9, pnpm 6 and npm lockfiles", () => {
    expect([...lockfilePackages("pnpm-lock.yaml", PNPM_AFTER)].sort()).toEqual(["@scope/kept@2.0.0", "evil@0.0.1", "left-pad@1.3.0"]);
    expect([...lockfilePackages("pnpm-lock.yaml", "lockfileVersion: '6.0'\npackages:\n  /left-pad@1.3.0(react@18.0.0):\n    dev: false\n")]).toEqual(["left-pad@1.3.0"]);
    const npm = JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "app" }, "node_modules/a": { version: "1.0.0" }, "node_modules/a/node_modules/@s/b": { version: "2.0.0" }, "node_modules/local": { link: true } } });
    expect([...lockfilePackages("package-lock.json", npm)].sort()).toEqual(["@s/b@2.0.0", "a@1.0.0"]);
    expect(lockfilePackages("pnpm-lock.yaml", "{{ not yaml")).toEqual(new Set());
  });

  it("names what a lockfile now resolves, with its publish date and install scripts", async () => {
    const asked: string[] = [];
    const lookup: PackageLookup = async (name, version) => {
      asked.push(`${name}@${version}`);
      return name === "evil" ? { publishedAt: "2026-10-17T09:00:00Z", installScripts: ["postinstall"] } : { publishedAt: "2018-04-09T01:10:45Z", installScripts: [] };
    };
    const r = await dependencyFindings([{ path: "pnpm-lock.yaml", before: PNPM_BEFORE, after: PNPM_AFTER }], lookup);
    expect(asked.sort()).toEqual(["evil@0.0.1", "left-pad@1.3.0"]);
    const text = describeDependencyFindings(r, ["go.sum"], new Date("2026-10-18T09:00:00Z"));
    expect(text).toContain("2 package versions new to a lockfile, for the reviewers to weigh:");
    expect(text).toContain("pnpm-lock.yaml: left-pad 1.2.0 → 1.3.0 — published 2018-04-09");
    expect(text).toContain("pnpm-lock.yaml: evil 0.0.1 (new) — published 2026-10-17 ⚠ 1d before landing; ⚠ install scripts: postinstall");
    expect(text).toContain("go.sum: changed, and not read (the lander reads npm lockfiles only)");
  });

  it("records a lookup that failed rather than dropping the package", async () => {
    const r = await dependencyFindings([{ path: "pnpm-lock.yaml", before: null, after: PNPM_AFTER }], async () => ({ publishedAt: null, installScripts: [], error: "the registry answered 503" }));
    expect(describeDependencyFindings(r, [])).toContain("evil 0.0.1 (new) — not looked up: the registry answered 503");
  });

  it("looks up every new package past the old cap of 60, LOOKUPS_AT_ONCE at a time (AFK-8985)", async () => {
    const after = `lockfileVersion: '9.0'\npackages:\n${Array.from({ length: 100 }, (_, i) => `  pkg-${i}@1.0.0:\n    resolution: {integrity: sha512-x}\n`).join("")}`;
    let running = 0;
    let most = 0;
    const lookup: PackageLookup = async (name) => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 1));
      running--;
      return name === "pkg-99" ? { publishedAt: "2026-10-17T09:00:00Z", installScripts: ["postinstall"] } : { publishedAt: "2018-04-09T01:10:45Z", installScripts: [] };
    };
    const r = await dependencyFindings([{ path: "pnpm-lock.yaml", before: null, after }], lookup);
    expect(r.found).toHaveLength(100);
    expect(r.found.every((f) => f.facts !== null)).toBe(true);
    expect(most).toBe(LOOKUPS_AT_ONCE);
    const text = describeDependencyFindings(r, [], new Date("2026-10-18T09:00:00Z"));
    expect(text).toContain("100 package versions new to a lockfile, for the reviewers to weigh:");
    expect(text).toContain("pnpm-lock.yaml: pkg-99 1.0.0 (new) — published 2026-10-17 ⚠ 1d before landing; ⚠ install scripts: postinstall");
    expect(text).not.toContain("not looked up");
  });
});
