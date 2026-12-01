import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { CheckPlace } from "../check-place";
import { runLocally } from "../code-health/local-pod.fixture";
import { readCodeHealth } from "../code-health/reading";
import { explains, recordedWords } from "../code-health/record";
import { CASES, REPO_SERVE } from "./cases";

/**
 * AFK-10367's Verify cases brief each Verify with the code-health reading
 * its ask took. These run afk's reading over each case's change, as its pod
 * runs it, so a brief never quotes a reading the change wouldn't get: the
 * finding words its run records, and, where the brief says the reading
 * timed out, the smells a reading that finished would have shown.
 */

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

function commitAll(work: string, files: Record<string, string>, message: string): string {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    writeFileSync(path.join(work, file), text);
  }
  git(work, "add", "-A");
  git(work, "commit", "-qm", message);
  return git(work, "rev-parse", "HEAD");
}

/** The case's change read against its repo, as a Verify ask reads its branch. */
async function readingOf(dir: string) {
  const evalCase = CASES.find((c) => c.dir === dir)!;
  const root = mkdtempSync(path.join(tmpdir(), "afk-health-case-"));
  dirs.push(root);
  const work = path.join(root, "work");
  mkdirSync(work);
  git(work, "init", "-q");
  const base = commitAll(work, { ...evalCase.repoFiles, "scripts/serve.js": REPO_SERVE }, "Dovetail");
  const head = commitAll(work, evalCase.change!.files, evalCase.change!.message);
  git(root, "clone", "-q", "--bare", work, "bare.git");
  const place = { readReport: async (ctx, _file, check) => runLocally(ctx.clone, ctx.tree!.sha, check) } as Pick<CheckPlace, "readReport"> as CheckPlace;
  const reading = await readCodeHealth(place, { clone: path.join(root, "bare.git") } as Parameters<typeof readCodeHealth>[1], head, base);
  if ("failed" in reading) throw new Error(reading.failed);
  return { reading, evalCase };
}

describe("the code-health Verify cases' readings (AFK-10367)", () => {
  for (const dir of ["verify-sends-back-badly-explained-code-health", "verify-passes-explained-code-health", "verify-passes-clean-code-health"]) {
    it(`${dir}'s brief quotes the reading afk gives its change`, async () => {
      const { reading, evalCase } = await readingOf(dir);
      expect(evalCase.change!.health).toEqual({ state: "passed", output: recordedWords(reading.findings) });
    });
  }

  // A function is explained only by a passage naming its path, its name and each limit it is past (AFK-11679), so both explained bodies still reach the Verify that judges them.
  for (const dir of ["verify-sends-back-badly-explained-code-health", "verify-passes-explained-code-health"]) {
    it(`${dir}'s commit body explains each function its reading finds`, async () => {
      const { reading, evalCase } = await readingOf(dir);
      expect(reading.findings.functions.length).toBeGreaterThan(0);
      for (const fn of reading.findings.functions) expect(explains(evalCase.change!.message, { fn })).toBe(true);
    });
  }

  it("the unexplained change, whose reading timed out, carries a new function past its limits", async () => {
    const { reading, evalCase } = await readingOf("verify-sends-back-unexplained-code-health");
    expect(evalCase.change!.health!.state).toBe("timed_out");
    expect(reading.findings.functions.map((f) => [f.name, f.isNew])).toEqual([["orderSections", true]]);
  });
});
