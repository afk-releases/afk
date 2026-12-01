import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * The lander's tests and dependencies findings reach the Verifies (AFK-1980):
 * worked out over a Do's branch for its Verify's brief, and read from the
 * landings that carried a range's unverified commits for a release Verify's.
 */
vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/landings")), ...(await import("./store/bound/products")) };
const { branchFindings, recordedFindings } = await import("./verify-findings");
const { rangeVerifyTask, verifyTask } = await import("./wakes");
const { verifyRulesBlock } = await import("./policies");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function repo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-verify-findings-"));
  git(dir, "init", "-q", "-b", "main");
  return dir;
}

function commit(dir: string, files: Record<string, string | null>, message: string): string {
  for (const [f, text] of Object.entries(files)) {
    const p = path.join(dir, f);
    if (text === null) rmSync(p);
    else {
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, text);
    }
  }
  git(dir, "add", "-A");
  git(dir, ...AUTHOR, "commit", "-qm", message);
  return git(dir, "rev-parse", "HEAD");
}

const lock = (pkgs: Record<string, string>) =>
  JSON.stringify({
    lockfileVersion: 3,
    packages: { "": { name: "app" }, ...Object.fromEntries(Object.entries(pkgs).map(([n, v]) => [`node_modules/${n}`, { version: v }])) },
  });

const AT = new Date("2026-10-23T12:00:00Z");

describe("a Do's Verify reads the lander's findings over its branch", () => {
  it("lists a deleted test and a days-old package with install scripts, in the brief", async () => {
    const dir = repo();
    const lines = (n: number) => "x\n".repeat(n);
    commit(dir, { "src/a.test.ts": 'it("works", () => {});\n', "package-lock.json": lock({ left: "1.0.0" }), "src/big.ts": lines(1_999) }, "main");
    git(dir, "checkout", "-q", "-b", "change");
    const head = commit(dir, { "src/a.test.ts": null, "package-lock.json": lock({ left: "1.0.0", fresh: "0.1.0" }), "src/big.ts": lines(2_001) }, "the change");
    git(dir, "checkout", "-q", "main"); // main is what HEAD names, as in afk's bare repo
    const lookup = async (name: string) => ({ publishedAt: "2026-10-21T12:00:00Z", installScripts: name === "fresh" ? ["postinstall"] : [] });

    const f = await branchFindings(dir, head, lookup, AT);
    expect(f.tests).toContain("deleted test file: src/a.test.ts");
    expect(f.dependencies).toContain("package-lock.json: fresh 0.1.0 (new) — published 2026-10-21 ⚠ 2d before this Verify; ⚠ install scripts: postinstall");
    expect(f.dependencies).not.toContain("left");
    expect(f.longFiles).toContain("src/big.ts: 1,999 → 2,001 lines");

    const brief = verifyTask("AFK-1", { round: 1, repoName: "afk", branch: "change", headSha: head, proof: "the suite", disputes: [], rulings: [] }, [], { findings: f });
    expect(brief).toContain("The lander's own findings over this change");
    expect(brief).toContain("deleted test file: src/a.test.ts");
    expect(brief).toContain("install scripts: postinstall");
    expect(brief).toContain("long-files: \"1 file taken past 2,000 lines");
  });

  it("says nothing was found on a change that touches neither", async () => {
    const dir = repo();
    commit(dir, { "README.md": "a\n" }, "main");
    git(dir, "checkout", "-q", "-b", "change");
    const head = commit(dir, { "README.md": "b\n" }, "the change");
    git(dir, "checkout", "-q", "main"); // main is what HEAD names, as in afk's bare repo
    const f = await branchFindings(dir, head, async () => ({ publishedAt: null, installScripts: [] }), AT);
    expect(f.tests).toMatch(/^nothing found/);
    expect(f.dependencies).toMatch(/^nothing found/);
    expect(f.longFiles).toMatch(/^nothing found/);
    expect(f.paths).toEqual(["README.md"]);
  });

  it("quotes the policy rules the branch's paths meet, in the brief (AFK-3345)", async () => {
    const dir = repo();
    commit(dir, { "README.md": "a\n" }, "main");
    git(dir, "checkout", "-q", "-b", "change");
    const head = commit(dir, { "src/app/page.tsx": "b\n" }, "the change");
    git(dir, "checkout", "-q", "main");
    const f = await branchFindings(dir, head, async () => ({ publishedAt: null, installScripts: [] }), AT);
    const standard = { id: "vs", title: "Verification standard", roleJob: "tech_lead", content: "## Core\n### 1.1 Core\n> Core rule.\n## Pages\nApplies to: `src/app/**`\n### 2.1 Page\n> Page rule.\n## Store\nApplies to: `src/lib/store/**`\n### 3.1 Store\n> Store rule." };
    const rules = verifyRulesBlock([standard], "afk", f.paths ?? null, f.unread);
    const brief = verifyTask("AFK-1", { round: 1, repoName: "afk", branch: "change", headSha: head, proof: "the suite", disputes: [], rulings: [] }, [], { findings: f, rules });
    expect(brief).toContain("its core (Core) and the parts Pages.");
    expect(brief).toContain("Core rule.");
    expect(brief).toContain("Page rule.");
    expect(brief).not.toContain("Store rule.");
  });

  it("says why, rather than failing, where the head shares no history with main", async () => {
    const dir = repo();
    commit(dir, { "README.md": "a\n" }, "main");
    git(dir, "checkout", "-q", "--orphan", "stray");
    const head = commit(dir, { "other.md": "b\n" }, "unrelated");
    git(dir, "checkout", "-q", "main"); // main is what HEAD names, as in afk's bare repo
    const f = await branchFindings(dir, head, async () => ({ publishedAt: null, installScripts: [] }), AT);
    expect(f.tests).toMatch(/^couldn't be worked out: .* shares no history with main/);
    expect(f.paths).toBeNull();
    expect(f.unread).toMatch(/shares no history with main/);
  });

  it("says why where HEAD names no branch, rather than guess main's name (AFK-2558)", async () => {
    const dir = repo();
    commit(dir, { "README.md": "a\n" }, "main");
    git(dir, "checkout", "-q", "-b", "change");
    const head = commit(dir, { "README.md": "b\n" }, "the change");
    git(dir, "checkout", "-q", "--detach", "main");
    const f = await branchFindings(dir, head, async () => ({ publishedAt: null, installScripts: [] }), AT);
    expect(f.tests).toBe("couldn't be worked out: main's name could not be read: the repo's HEAD on afk's remote names no branch");
  });
});

describe("a release Verify reads the recorded findings of its unverified commits", () => {
  it("maps each to the landing that carried it, quotes what found something, counts the clean and names what no landing carried", async () => {
    const product = await db.createProduct(`findings ${Math.random().toString(36).slice(2)}`);
    const dir = repo();
    const from = commit(dir, { "a.md": "0\n" }, "before the range");
    const c1 = commit(dir, { "a.md": "1\n" }, "one");
    const c2 = commit(dir, { "a.md": "2\n" }, "two");
    const c3 = commit(dir, { "a.md": "3\n" }, "three");
    const c4 = commit(dir, { "a.md": "4\n" }, "four");
    const c5 = commit(dir, { "a.md": "5\n" }, "five, by catch_up_main");
    const landed = async (ref: string, sha: string, runs: Record<string, string>) => {
      const l = await db.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref, branch: "b", headSha: sha });
      await db.updateLanding(l.id, { state: "landed", landedSha: sha });
      for (const [name, output] of Object.entries(runs)) {
        const r = await db.startCheckRun({ productId: product.id, repoName: "app", landingId: l.id, name, trigger: "land", sha });
        await db.finishCheckRun(r.id, "passed", output);
      }
    };
    await landed("AFK-explore", c1, { tests: "1 finding for the reviewers to weigh:\ndeleted test file: x.test.ts", dependencies: "nothing found: no lockfile resolves a new package", secrets: "ignored" });
    await landed("AFK-long", c2, { tests: "nothing found: no test deleted", dependencies: "nothing found: no lockfile resolves a new package", "long-files": "1 file taken past 2,000 lines, the length a session reads in one go, for the reviewers to weigh:\nsrc/big.ts: new, 2,100 lines" });
    await landed("AFK-role", c3, { tests: "nothing found: no test deleted", dependencies: "nothing found: no lockfile resolves a new package", "long-files": "nothing found: no file taken past 2,000 lines" });
    await landed("AFK-old", c4, {});

    const range = { repo: "app", from, to: c5, commits: 5, unverified: [c5, c4, c3, c2, c1].map((sha) => ({ sha })) };
    const f = await recordedFindings(product.id, dir, range);
    expect(f.found.map((x) => [x.ref, x.commits, x.tests?.includes("x.test.ts"), x.dependencies?.startsWith("nothing found")])).toEqual([
      ["AFK-long", [c2], false, true],
      ["AFK-explore", [c1], true, true],
    ]);
    expect(f.found[0].longFiles).toContain("src/big.ts: new, 2,100 lines");
    expect(f.found[1].longFiles).toBeNull();
    expect(f.clean).toBe(1);
    expect(f.unrecorded.map((x) => [x.ref, x.commits])).toEqual([["AFK-old", [c4]]]);
    expect(f.noLanding).toEqual([c5]);

    const brief = rangeVerifyTask({ target: "stg", chain: "app", ranges: [range] }, new Map([["app", f]]));
    expect(brief).toContain(`the landing from s/AFK-explore/ at ${c1.slice(0, 12)} (carrying ${c1.slice(0, 12)})`);
    expect(brief).toContain("deleted test file: x.test.ts");
    expect(brief).toContain("long-files: \"1 file taken past 2,000 lines");
    expect(brief).toContain("1 landing found nothing to weigh");
    expect(brief).toContain(`landed before the lander recorded findings (${c4.slice(0, 12)})`);
    expect(brief).toContain(`${c5.slice(0, 12)} reached main with no landing of its own`);
    expect(brief).not.toContain("ignored");
  });

  it("reads each landing's code-health run, counting one clean only by its first words, and one that gave no answer as found (AFK-10365)", async () => {
    const product = await db.createProduct(`health ${Math.random().toString(36).slice(2)}`);
    const dir = repo();
    const from = commit(dir, { "a.md": "0\n" }, "before the range");
    const c1 = commit(dir, { "a.md": "1\n" }, "one");
    const c2 = commit(dir, { "a.md": "2\n" }, "two");
    const c3 = commit(dir, { "a.md": "3\n" }, "three");
    const clean = { tests: "nothing found: no test deleted", dependencies: "nothing found: no lockfile resolves a new package", "long-files": "nothing found: no file taken past 2,000 lines", shape: "nothing found: no image changed" };
    const landed = async (ref: string, sha: string, health: { state: "passed" | "timed_out"; output: string }) => {
      const l = await db.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref, branch: "b", headSha: sha });
      await db.updateLanding(l.id, { state: "landed", landedSha: sha });
      for (const [name, output] of Object.entries(clean)) await db.finishCheckRun((await db.startCheckRun({ productId: product.id, repoName: "app", landingId: l.id, name, trigger: "land", sha })).id, "passed", output);
      await db.finishCheckRun((await db.startCheckRun({ productId: product.id, repoName: "app", landingId: l.id, name: "code-health", trigger: "land", sha })).id, health.state, health.output);
    };
    await landed("AFK-clean", c1, { state: "passed", output: "nothing found: no function taken past a Code health limit" });
    await landed("AFK-smell", c2, { state: "passed", output: "1 function past a Code health limit, for the reviewers to weigh:\n`src/a.ts:3` `a`: new, complexity 14 (limit 9)" });
    await landed("AFK-lost", c3, { state: "timed_out", output: "the code-health reading timed out before it finished:\n[afk] timed out" });

    const range = { repo: "app", from, to: c3, commits: 3, unverified: [c3, c2, c1].map((sha) => ({ sha })) };
    const f = await recordedFindings(product.id, dir, range);
    expect(f.clean).toBe(1);
    expect(f.found.map((x) => [x.ref, x.codeHealth])).toEqual([
      ["AFK-lost", "the reading gave no answer, so weigh the change's functions by eye: it timed out before it finished: [afk] timed out"],
      ["AFK-smell", "1 function past a Code health limit, for the reviewers to weigh:\n`src/a.ts:3` `a`: new, complexity 14 (limit 9)"],
    ]);
    const brief = rangeVerifyTask({ target: "stg", chain: "app", ranges: [range] }, new Map([["app", f]]));
    expect(brief).toContain("recorded tests, dependencies, long-files, shape and code-health findings");
    expect(brief).toContain('code-health: "1 function past a Code health limit, for the reviewers to weigh:\\n`src/a.ts:3` `a`: new, complexity 14 (limit 9)"');
  });

  it("carries the reading its ask took in a Do's Verify's brief, saying what it is (AFK-10365)", () => {
    const f = { tests: "nothing found", dependencies: "nothing found", longFiles: "nothing found", codeHealth: "nothing found: no function taken past a Code health limit" };
    const brief = verifyTask("AFK-1", { round: 1, repoName: "afk", branch: "change", headSha: "a".repeat(40), proof: "the suite", disputes: [], rulings: [] }, [], { findings: f });
    expect(brief).toContain("code-health: each function, file or duplicated block it takes past a Code health limit, as afk's reading at the Do's ask read the branch");
    expect(brief).toContain('code-health: "nothing found: no function taken past a Code health limit"');
    expect(verifyTask("AFK-1", { round: 1, repoName: "afk", branch: "change", headSha: "a".repeat(40), proof: "p", disputes: [], rulings: [] }, [], { findings: { ...f, codeHealth: undefined } })).not.toContain("code-health");
  });

  it("reads nothing for a range whose commits were all verified at their Do", async () => {
    const f = await recordedFindings("no-product", "/nowhere", { repo: "app", from: "a", to: "b", commits: 2 });
    expect(f).toEqual({ found: [], clean: 0, unrecorded: [], noLanding: [] });
    expect(rangeVerifyTask({ target: "stg", chain: "app", ranges: [{ repo: "app", from: "a".repeat(40), to: "b".repeat(40), commits: 2 }] }, new Map([["app", f]]))).not.toContain("recorded tests");
  });
});
