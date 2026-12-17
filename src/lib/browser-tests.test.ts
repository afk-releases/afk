import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import config, { BROWSER_TESTS } from "../../vitest.config.mts";
import { parseChecks } from "./checks";

/**
 * Every browser test is in the `browser` project, and the scheduled `browser`
 * check runs it (AFK-14407). Each drives a real browser and skips where none
 * is, as in the suite's image, so one left in `app` holds nothing at landing,
 * and the read map, recorded where it skips, fails it in any pod with a
 * browser.
 */

const ROOT = path.resolve(__dirname, "../..");
type Project = { test?: { name?: string; include?: string[]; exclude?: string[] } };
const projects = (config as { test?: { projects?: Project[] } }).test?.projects ?? [];
const project = (name: string) => projects.find((p) => p.test?.name === name)?.test;

describe("the browser project", () => {
  it("takes every *.browser.test.ts, and app leaves them out", () => {
    expect(BROWSER_TESTS).toEqual(["**/*.browser.test.ts"]);
    expect(project("browser")?.include).toEqual(BROWSER_TESTS);
    expect(project("app")?.exclude).toEqual(expect.arrayContaining(BROWSER_TESTS));
  });

  it("is run by a scheduled check, and by no landing's", () => {
    const checks = parseChecks(readFileSync(path.join(ROOT, ".afk/checks.yaml"), "utf8")).checks;
    const running = checks.filter((c) => /--project[= ]browser\b/.test(c.run ?? ""));
    expect(running.map((c) => [c.name, c.on])).toEqual([["browser", "schedule"]]);
    expect(running[0].run).toContain("AFK_STILLS_BROWSER=\"$PWD/scripts/chrome-no-sandbox.sh\"");
  });
});
