/**
 * The lander's code-health reading on every landing (AFK-10365, the
 * code-health plan's R3): its sixth own check, `code-health`, run in a pod
 * of its own beside the secrets scan's, recorded with the finding in words
 * and its counts as readings, and never refusing: a reading lost, killed or
 * timed out leaves the landing, and the secrets outcome, as they were.
 *
 * One of the lander's test files (AFK-4132). The stand-ins every one of them
 * opens with, and their shared world, are in lander-stand-ins.ts and
 * lander-testing.ts.
 */
import { describe, expect, it, vi } from "vitest";
import * as storeLandings from "./store/bound/landings";
import type { CheckPlace } from "./check-place";
import { GITLEAKS_FOUND_EXIT } from "./public-guard";
import { runLocally } from "./code-health/local-pod.fixture";
import { fakePlace, git, commit, world, push, land } from "./lander-testing";
// Its sandbox sets AFK_HOME, which ./repo-path and ./git-remote read at
// module load, so it is evaluated in vi.hoisted, ahead of every import.
await vi.hoisted(async () => await import("./lander-stand-ins"));

vi.setConfig({ testTimeout: 60_000 });

// The same stand-ins every lander-*.test.ts file opens with (lander-stand-ins.ts).
vi.mock("./git-of-record", async (actual) => (await import("./lander-stand-ins")).gitOfRecordStandIn(await actual()));
vi.mock("./connections/app-routes", async (actual) => (await import("./lander-stand-ins")).appRoutesStandIn(await actual()));
vi.mock("./connections/land-routes", async (actual) => (await import("./lander-stand-ins")).gitHostsStandIn(await actual()));
vi.mock("./mac-service/session-jobs", async (actual) => (await import("./lander-stand-ins")).macJobsStandIn(await actual()));
vi.mock("./check-place", async (actual) => (await import("./lander-stand-ins")).checkPlaceStandIn(await actual()));
vi.mock("./shell-env", async () => (await import("./lander-stand-ins")).shellEnvStandIn());
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

/** A function past the complexity limit: nine branches over the base's one. */
const BRANCHY = `export function a(x: number) {\n${Array.from({ length: 12 }, (_, i) => `  if (x === ${i}) x++;`).join("\n")}\n  return x;\n}\n`;

/** A place whose read runs run the reading's own command on this machine, as its pod would, and whose secrets scan says `secrets`. */
function readingPlace(read: CheckPlace["readReport"] = async (ctx, _file, check) => runLocally(ctx.clone, ctx.tree!.sha, check), secrets?: () => Record<string, unknown>) {
  const place = fakePlace({ outcome: (c) => (c === "secrets" && secrets ? secrets() : null) });
  const asked: string[] = [];
  return Object.assign(place, {
    readAsked: asked,
    readReport: (async (ctx, file, check, mounts) => {
      asked.push(check.name);
      return await read(ctx, file, check, mounts);
    }) as CheckPlace["readReport"],
  });
}

async function landChange(place: CheckPlace, files: Record<string, string>, message = "Change a") {
  const w = await world({ "a.ts": "export function a(x: number) {\n  return x;\n}\n" }, place);
  git(w.work, "pull", "-q");
  for (const [f, text] of Object.entries(files)) commit(w.work, f, text, message);
  push(w.bare, w.work, "AFK-10365", "health");
  const landing = await land(w.product.id, "AFK-10365", "health");
  const runs = await storeLandings.checkRunsOfLanding(landing.id);
  return { w, landing, run: runs.find((r) => r.name === "code-health") };
}

describe("the lander's code-health reading (AFK-10365)", () => {
  it("records code-health on a landing, in its pod, with each function past a limit and the counts as readings, and lands", async () => {
    const place = readingPlace();
    const { w, landing, run } = await landChange(place, { "a.ts": BRANCHY });
    expect(landing.state).toBe("landed");
    expect(place.readAsked).toEqual(["code-health"]);
    expect(run).toMatchObject({ state: "passed" });
    expect(run!.output).toMatch(/^1 function and 1 file past a Code health limit, for the reviewers to weigh:\n`a\.ts`: average complexity 1\.0 → 13\.0 \(limit [\d.]+\)\n`a\.ts:1` `a`: complexity 1 → 13 \(limit \d+\)/);
    const kept = (await storeLandings.checkReadingsOnMain(w.product.id)).find((r) => r.check === "code-health");
    expect(kept).toMatchObject({ trigger: "land", sha: landing.landedSha });
    expect(kept && "readings" in kept ? Object.fromEntries(kept.readings.map((r) => [r.name, r.value])) : null).toEqual({
      "functions read": 1,
      "functions with a smell": 1,
      "functions a commit body explains": 0,
      "files past a limit": 1,
      "duplicated blocks": 0,
      "files not read": 0,
      // AFK-11276: a, rewritten past its limits, is the one function new or changed, and it has a finding, so none is forgiven.
      "functions new or changed": 1,
      "functions new or changed, already past a limit and no worse": 0,
    });
  });

  it("counts a function a commit body names, by its path, its name and its limit, as explained", async () => {
    const { w, run } = await landChange(readingPlace(), { "a.ts": BRANCHY }, "Change a\n\na.ts's a is a table of cases, one branch a value, so it stays one function past its complexity limit.");
    expect(run!.state).toBe("passed");
    const kept = (await storeLandings.checkReadingsOnMain(w.product.id)).find((r) => r.check === "code-health");
    expect(kept && "readings" in kept ? kept.readings.find((r) => r.name === "functions a commit body explains")?.value : null).toBe(1);
  });

  it("reads nothing found, keeping the first words a clean reading is counted by, where the change takes nothing past a limit", async () => {
    const { run } = await landChange(readingPlace(), { "a.ts": "export function a(x: number) {\n  return x + 1;\n}\n" });
    expect(run).toMatchObject({ state: "passed", output: "nothing found: no function taken past a Code health limit" });
  });

  it("lands, its run ending as its pod did, where the reading times out, can't run or throws", async () => {
    const timedOut = await landChange(readingPlace(async () => ({ state: "timed_out", output: "[afk] timed out after 2 minutes", report: null })), { "a.ts": BRANCHY });
    expect(timedOut.landing.state).toBe("landed");
    expect(timedOut.run).toMatchObject({ state: "timed_out", output: expect.stringMatching(/^the code-health reading timed out before it finished:/) });
    const down = await landChange(readingPlace(async () => ({ state: "error", output: "the cell agent didn't answer", report: null })), { "a.ts": BRANCHY });
    expect(down.landing.state).toBe("landed");
    expect(down.run).toMatchObject({ state: "error" });
    const thrown = await landChange(readingPlace(async () => { throw new Error("the cell went away"); }), { "a.ts": BRANCHY });
    expect(thrown.landing.state).toBe("landed");
    expect(thrown.run).toMatchObject({ state: "error", output: expect.stringContaining("couldn't run: the cell went away") });
    // A reading that didn't finish keeps no counts, saying why.
    const kept = (await storeLandings.checkReadingsOnMain(thrown.w.product.id)).find((r) => r.check === "code-health");
    expect(kept).toMatchObject({ unread: expect.stringContaining("couldn't run") });
  });

  it("leaves the secrets outcome as gitleaks gave it when the reading is lost: a secret still refuses, and nothing else does", async () => {
    const found = () => ({ state: "failed", exitCode: GITLEAKS_FOUND_EXIT, output: "Finding: KEY=REDACTED" });
    const lost = await landChange(readingPlace(async () => ({ state: "failed", output: "OOMKilled", killed: "killed at its memory limit of 512 MiB", report: null }), found), { "a.ts": BRANCHY });
    expect(lost.landing.state).toBe("failed");
    expect(lost.landing.result?.error).toMatch(/^gitleaks found a secret/);
    expect(lost.landing.result?.secrets).toBe("Finding: KEY=REDACTED");
    expect(lost.run).toMatchObject({ state: "error", output: expect.stringMatching(/couldn't finish, as killed at its memory limit/) });
    const clean = await landChange(readingPlace(async () => ({ state: "failed", output: "OOMKilled", killed: "killed at its memory limit of 512 MiB", report: null })), { "a.ts": BRANCHY });
    expect(clean.landing.state).toBe("landed");
  });
});
