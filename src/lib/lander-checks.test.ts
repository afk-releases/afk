/**
 * Main's checks on a landing (AFK-648), as pods in a fake cell: the lander's
 * own checks, held and judged guardrail changes, checks that hand files back,
 * declare their paths or name other repos, and a check's test report.
 *
 * One of the lander's test files, split from one by subject (AFK-4132). The
 * stand-ins every one of them opens with, and their shared world, are in
 * lander-stand-ins.ts and lander-testing.ts.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as storeDocs from "./store/bound/docs";
import * as storeGuardrailHolds from "./store/bound/guardrail-holds";
import * as storeJourneys from "./store/bound/journeys";
import * as storeLandings from "./store/bound/landings";
import * as storeProducts from "./store/bound/products";
import * as storeSessions from "./store/bound/sessions";
import * as storeSettings from "./store/bound/settings";
import { recorded } from "./check-place";
import { GITLEAKS_FOUND_EXIT } from "./public-guard";
import { LANDER_ROOT } from "./repo-path";
import { checksAt, ChecksUnreadError, holdLanding, landingsWaitingForRoom, regenerateSubject, requestLanding } from "./lander";
import { fakePlace, OWN_CHECKS, theirRuns, landingReport, AUTHOR, git, commit, world, cellChecks, push, land } from "./lander-testing";
// Its sandbox sets AFK_HOME, which ./repo-path and ./git-remote read at
// module load, so it is evaluated in vi.hoisted, ahead of every import.
const { places, sandbox } = await vi.hoisted(async () => await import("./lander-stand-ins"));


// Each case runs real git, dozens of processes, so a starved host takes it
// past the suite's 15 s (AFK-2468). In a cell pod at 2 CPUs beside eight busy
// loops, one run at 15 s timed out five cases at 15.07 to 15.16 s; two runs at
// 60 s passed whole, with 5 and 14 cases past 15 s, the slowest at 34 and 51 s.
vi.setConfig({ testTimeout: 60_000 });

// The stand-ins, lander-stand-ins.ts says what each is for. Every
// lander-*.test.ts file opens with the same seven, so each of its cases runs
// over the stand-ins it always had. vitest takes a vi.mock in any module, so a
// shared module imported first could hold them, as cells/sessions.fixture.ts
// holds its file's (AFK-9566).
vi.mock("./git-of-record", async (actual) => (await import("./lander-stand-ins")).gitOfRecordStandIn(await actual()));
vi.mock("./connections/app-routes", async (actual) => (await import("./lander-stand-ins")).appRoutesStandIn(await actual()));
vi.mock("./connections/land-routes", async (actual) => (await import("./lander-stand-ins")).gitHostsStandIn(await actual()));
vi.mock("./mac-service/session-jobs", async (actual) => (await import("./lander-stand-ins")).macJobsStandIn(await actual()));
vi.mock("./check-place", async (actual) => (await import("./lander-stand-ins")).checkPlaceStandIn(await actual()));
vi.mock("./shell-env", async () => (await import("./lander-stand-ins")).shellEnvStandIn());
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

describe("the dev server, which has no check place (AFK-2282)", () => {
  it("refuses a landing before it queues, saying a landing's checks run in a cell, and lands nothing", async () => {
    const { NO_CHECK_PLACE, placeFor } = await import("./check-place");
    const w = await world();
    // Off a hub, the real place: the stand-in hands it back where no world names one.
    places.of.delete(w.product.id);
    expect(placeFor(w.product).where).toBe("none");
    commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-2282", "dev");
    const before = git(w.repo.localPath, "rev-parse", "HEAD");
    await expect(land(w.product.id, "AFK-2282", "dev")).rejects.toThrow(`nothing landed: ${NO_CHECK_PLACE}`);
    expect(await storeLandings.listLandings(w.product.id, "app", 5)).toEqual([]);
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
  });
});

describe("the lander's own checks on every landing (AFK-1146)", () => {
  // gitleaks runs as a pod in a cell, which the fake cell answers by the tree it was offered.
  const world = cellChecks;
  it("refuses a secret on a repo that isn't public, even one a later commit removes", async () => {
    const w = await world();
    commit(w.work, "config.env", "KEY=LEAKME\n", "A key");
    commit(w.work, "config.env", "KEY=\n", "Take it out again");
    push(w.bare, w.work, "AFK-64", "key");
    const before = git(w.repo.localPath, "rev-parse", "HEAD");
    const done = await land(w.product.id, "AFK-64", "key");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toMatch(/gitleaks found a secret in a file one of this landing's commits adds or changes.*rewrite the branch so no commit carries it/);
    expect(done.result?.secrets).toMatch(/File: (\S+\/)?config\.env/);
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
    const runs = await storeLandings.checkRunsOfLanding(done.id);
    expect(runs.find((r) => r.name === "secrets")?.state).toBe("failed");
    // A marker the landing adds beside its own secret never counts.
    expect(w.asked.scans.at(-1)!.run).toMatch(/gitleaks dir \. "\$@" --ignore-gitleaks-allow/);
  });

  it("asks a quarter-GiB for a landing's scan, and refuses a landing whose scan is killed as a scan that couldn't finish (AFK-2582, AFK-2586)", async () => {
    const w = await world();
    commit(w.work, "big.txt", "OOMME\n", "Outgrows the scan");
    push(w.bare, w.work, "AFK-66", "oom");
    const before = git(w.repo.localPath, "rev-parse", "HEAD");
    const done = await land(w.product.id, "AFK-66", "oom");
    expect(done.state).toBe("failed");
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
    const secrets = (await storeLandings.checkRunsOfLanding(done.id)).find((r) => r.name === "secrets");
    expect(secrets?.state).toBe("failed");
    expect(secrets?.output).toMatch(/killed/);
    expect(w.asked.scans.at(-1)!.memoryBytes).toBe(256 * 1024 * 1024);
    // Killed at its limit, which a retry meets again: the change's side, with no infrastructure, and no word of a secret.
    expect(done.result?.error).toMatch(/^the lander's own secrets scan over this landing's additions couldn't finish, as it was killed at its memory limit of 256m, and a retry meets the same limit.*smaller landings/);
    expect(done.result?.error).not.toMatch(/found a secret|found nothing|rotate/);
    expect(done.result?.infrastructure).toBeUndefined();
    expect(done.result?.secrets).toContain("Killed");
  });

  it("refuses a landing whose scan stopped with exit 1 as the lander's side, and reads a finding only on its own exit code (AFK-2586)", async () => {
    const w = await world();
    commit(w.work, "x.txt", "STOPME\n", "Stops the scan");
    push(w.bare, w.work, "AFK-67", "stop");
    const done = await land(w.product.id, "AFK-67", "stop");
    expect(done.state).toBe("failed");
    expect(done.result).toMatchObject({ infrastructure: "scan", error: expect.stringMatching(/^the lander's own secrets scan stopped with exit 1 before it finished, on the lander's side rather than your change's: nothing landed\./), secrets: expect.stringContaining("Failed to load config") });
    expect(done.result?.error).not.toMatch(/found a secret|found nothing/);
    // gitleaks is asked to exit a code of the finding's own.
    expect(w.asked.scans.at(-1)!.run).toMatch(new RegExp(`--exit-code ${GITLEAKS_FOUND_EXIT}(?: |$)`));
  });

  it("records the tests, dependencies, long-files and shape findings without refusing, and passes a clean change", async () => {
    const w = await world({ "src/a.test.ts": 'it("one", () => {});\nit("two", () => {});\n', "old.test.ts": "it(\"x\", () => {});\n" });
    git(w.work, "pull", "-q");
    commit(w.work, "src/a.test.ts", 'it.skip("one", () => {});\n', "Thin the tests");
    git(w.work, "rm", "-q", "old.test.ts");
    git(w.work, ...AUTHOR, "commit", "-q", "-m", "Drop a test");
    commit(w.work, "src/long.ts", "x\n".repeat(2_001), "A long file");
    commit(w.work, "Dockerfile", "FROM alpine:3\n", "An image");
    push(w.bare, w.work, "AFK-65", "thin");
    const done = await land(w.product.id, "AFK-65", "thin");
    expect(done.state).toBe("landed");
    const runs = Object.fromEntries((await storeLandings.checkRunsOfLanding(done.id)).map((r) => [r.name, r]));
    expect(runs.secrets.state).toBe("passed");
    expect(runs.tests.state).toBe("passed");
    expect(runs.tests.output).toContain("deleted test file: old.test.ts");
    expect(runs.tests.output).toContain("fewer test cases: src/a.test.ts (2 removed, 1 added)");
    expect(runs.tests.output).toContain('adds a skip or only: src/a.test.ts: it.skip("one"');
    expect(runs.dependencies.output).toBe("nothing found: no lockfile resolves a new package");
    expect(runs["long-files"].state).toBe("passed");
    expect(runs["long-files"].output).toContain("src/long.ts: new, 2,001 lines");
    // The shape finding names what the change adds to what the product runs, and refuses nothing (AFK-2430).
    expect(runs.shape.state).toBe("passed");
    expect(runs.shape.output).toContain("adds image:app/Dockerfile (at Dockerfile)");
  });
});

describe("held guardrail changes (AFK-1004)", () => {
  const MANIFEST = "paths:\n  - fence/**\n";

  it("lands as now while the product's hold is off, and holds a change to a guardrail file once it is on", async () => {
    const w = await world({ ".afk/guardrails.yaml": MANIFEST, "fence/rule.txt": "deny\n" });
    commit(w.work, "fence/rule.txt", "allow\n", "Loosen the fence");
    push(w.bare, w.work, "AFK-71", "work");
    const { holdKey } = await import("./guardrails/hold");
    await storeSettings.setSetting(holdKey(w.product.id), "on");
    onTestFinished(async () => {
      await storeSettings.deleteSetting(holdKey(w.product.id));
    });

    const held = await land(w.product.id, "AFK-71", "work");
    expect(held.result).not.toHaveProperty("error");
    expect(held.state).toBe("held");
    expect(held.result).toMatchObject({ guardrail: { files: ["fence/rule.txt"] }, next: expect.stringMatching(/wait_for\(\{ guardrail: true \}\)/) });
    // No standard is accepted yet, so no verdict can come, and the Do hears so (AFK-5356).
    expect(held.result).toMatchObject({ firstDraft: null, next: expect.stringMatching(/no verdict can come yet/) });
    const { landingSaid } = await import("./landing-wait");
    expect(landingSaid("AFK-71", { repoName: w.repo.name }, "held", held.result as Record<string, unknown>)).toMatch(/^your landing on \S+ is held, and nothing has landed\. No verdict can come yet/);
    expect(landingSaid("AFK-71", { repoName: w.repo.name }, "held", {})).toMatch(/is held for the Security lead's verdict/);
    expect(git(w.repo.localPath, "log", "-1", "--format=%s")).toBe("add fence/rule.txt");
    const report = await landingReport(held);
    expect(report.state).toBe("held");

    // The Security lead's approve, under an accepted standard, is final (AFK-2863).
    const { judgeGuardrail } = await import("./guardrails/hold");
    const { SECURITY_STANDARD_TITLE } = await import("./domain/sessions");
    await storeDocs.setDocAccepted((await storeDocs.createDoc({ productId: w.product.id, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, "## The fence\n")).id, true);
    const hold = (held.result as { guardrail: { hold: string } }).guardrail.hold;
    expect(await judgeGuardrail(w.product.id, "judge", hold, { verdict: "approve", rule: "The fence", why: "It only tightens." })).toMatchObject({ outcome: "approved" });
    const landed = await land(w.product.id, "AFK-71", "work");
    expect(landed.state).toBe("landed");
    expect(git(w.repo.localPath, "show", "HEAD:fence/rule.txt")).toBe("allow");
  });

  it("leaves a landing that changes no guardrail file alone, and holds one that changes the manifest itself", async () => {
    const w = await world({ ".afk/guardrails.yaml": MANIFEST });
    const { holdKey } = await import("./guardrails/hold");
    await storeSettings.setSetting(holdKey(w.product.id), "on");
    onTestFinished(async () => {
      await storeSettings.deleteSetting(holdKey(w.product.id));
    });
    commit(w.work, "a.txt", "free\n", "Not a fence");
    push(w.bare, w.work, "AFK-72", "free");
    expect((await land(w.product.id, "AFK-72", "free")).state).toBe("landed");

    git(w.work, "fetch", "-q", "origin");
    git(w.work, "checkout", "-q", "-B", "unlist", "origin/main");
    commit(w.work, ".afk/guardrails.yaml", "paths:\n  - nothing/**\n", "Unlist the fence");
    push(w.bare, w.work, "AFK-72", "unlist");
    expect((await land(w.product.id, "AFK-72", "unlist")).state).toBe("held");
  });

  it("holds a landing that renames a guardrail file out of what the manifest lists, naming it (AFK-2557)", async () => {
    const w = await world({ ".afk/guardrails.yaml": MANIFEST, "fence/rule.txt": "deny\n" });
    const { holdKey } = await import("./guardrails/hold");
    await storeSettings.setSetting(holdKey(w.product.id), "on");
    onTestFinished(async () => {
      await storeSettings.deleteSetting(holdKey(w.product.id));
    });
    git(w.work, "pull", "-q");
    git(w.work, "mv", "fence/rule.txt", "rule.txt");
    git(w.work, ...AUTHOR, "commit", "-qm", "Move the rule where nothing guards it");
    push(w.bare, w.work, "AFK-73", "renamed");

    const held = await land(w.product.id, "AFK-73", "renamed");
    expect(held.state).toBe("held");
    expect(held.result).toMatchObject({ guardrail: { files: ["fence/rule.txt"] } });
    const hold = await storeGuardrailHolds.getGuardrailHold((held.result as { guardrail: { hold: string } }).guardrail.hold);
    expect(hold?.others).toEqual(["rule.txt"]);
    // The approver reads the rule's deletion, exactly as git prints it.
    expect(hold?.diff).toMatch(/^diff --git a\/fence\/rule\.txt b\/fence\/rule\.txt\ndeleted file mode/);
  });
});

describe("checks", () => {
  // gitleaks and the checks run as pods in a cell, which the fake cell answers.
  const world = cellChecks;
  const CHECKS = "image: alpine:3\nsetup: [echo setup]\nchecks:\n  ok: echo fine\n  bad: exit-1\n";

  it("runs main's gating checks in containers and lands nothing when one fails", async () => {
    const w = await world({ ".afk/checks.yaml": CHECKS });
    git(w.work, "pull", "-q");
    // The branch drops the failing check, but main's file is the one that runs.
    commit(w.work, ".afk/checks.yaml", "image: alpine:3\nchecks:\n  ok: echo fine\n", "Drop the bad check");
    push(w.bare, w.work, "AFK-5", "checked");
    const before = git(w.repo.localPath, "rev-parse", "HEAD");

    const done = await land(w.product.id, "AFK-5", "checked");
    expect(done.state).toBe("failed");
    // The failed check leads the headline, ahead of any check its failure stopped.
    expect(done.result?.error).toMatch(/^bad failed(, ok stopped)?: nothing landed/);
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
    const report = await landingReport(done);
    // `ok` runs beside `bad`, so it passes or is stopped by bad's failure (AFK-2483), whichever comes first.
    expect(report.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "ok", state: expect.stringMatching(/^(passed|stopped)$/) }),
        { name: "bad", state: "failed", ms: expect.any(Number), output: expect.stringContaining("check said no") },
      ]),
    );
    // Main's file ran, with its setup in each check's pod.
    expect(w.asked.find((a) => a.args.run === "exit-1")?.args.setup).toContain("echo setup");
  });

  it("lands once every gating check passes", async () => {
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n  later: { run: exit-1, on: schedule, every: 1d }\n" });
    git(w.work, "pull", "-q");
    commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-6", "green");
    const done = await land(w.product.id, "AFK-6", "green");
    expect(done.state).toBe("landed");
    expect((await theirRuns(done.id)).map((r) => [r.name, r.state])).toEqual([["ok", "passed"]]);
  });

  it("calls a setup that hit the network twice infrastructure, and says to retry rather than fix", async () => {
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nsetup: [net-down]\nchecks:\n  ok: echo fine\n" });
    git(w.work, "pull", "-q");
    commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-911", "blocked");
    const done = await land(w.product.id, "AFK-911", "blocked");
    expect(done.state).toBe("failed");
    const report = await landingReport(done);
    expect(report.infrastructure).toBe("network");
    // Setup runs in each check's pod, so it fails as the check, and its pod runs once more first.
    expect(report.networkErrors).toEqual([expect.stringMatching(/^ok: .*getaddrinfo EAI_AGAIN registry\.npmjs\.org/)]);
    expect(report.error).toMatch(/^ok failed on the network, not on your change: .*call land again with the same branch; there is nothing to fix/);
    expect(report.checks).toEqual([{ name: "ok", state: "failed", ms: expect.any(Number), output: expect.stringContaining("EAI_AGAIN") }]);
    expect(w.asked.filter((a) => a.args.run === "echo fine")).toHaveLength(2);
  });

  it("takes exit 75 as the network, and never retries or labels an ordinary red", async () => {
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nsetup: [exit-75]\nchecks:\n  ok: echo fine\n" });
    git(w.work, "pull", "-q");
    commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-911", "tempfail");
    const done = await land(w.product.id, "AFK-911", "tempfail");
    expect(done.result?.infrastructure).toBe("network");

    const red = await world({ ".afk/checks.yaml": "image: alpine:3\nsetup: [exit-1]\nchecks:\n  ok: echo fine\n" });
    git(red.work, "pull", "-q");
    commit(red.work, "x.txt", "x\n", "X");
    push(red.bare, red.work, "AFK-911", "red");
    const failed = await land(red.product.id, "AFK-911", "red");
    expect(failed.result?.infrastructure).toBeUndefined();
    expect(failed.result?.error).toMatch(/^ok failed: nothing landed\. Fix it/);
    expect(red.asked.filter((a) => a.args.run === "echo fine")).toHaveLength(1);
  });

  it("labels a check that failed on the network without running it again", async () => {
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  e2e: net-down\n" });
    git(w.work, "pull", "-q");
    commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-911", "e2e");
    const done = await land(w.product.id, "AFK-911", "e2e");
    expect(done.result?.infrastructure).toBe("network");
    expect(w.asked.filter((a) => a.args.run === "net-down")).toHaveLength(1);
  });

  it("calls a landing the network's where diagrams exits 75 and terraform meets GitHub's 504, and stops nothing (AFK-6219)", async () => {
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  diagrams: exit-75\n  terraform: registry-504\n  slow: lane-slow\n" });
    git(w.work, "pull", "-q");
    commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-6219", "registry-5xx");
    const done = await land(w.product.id, "AFK-6219", "registry-5xx");
    expect(done.state).toBe("failed");
    expect(done.result?.infrastructure).toBe("network");
    expect(done.result?.networkErrors).toEqual(expect.arrayContaining([expect.stringMatching(/^diagrams: exit 75/), expect.stringMatching(/^terraform: .*github\.com: bad response code: 504$/)]));
    expect(done.result?.error).toMatch(/on the network, not on your change: .*there is nothing to fix/);
    const states = Object.fromEntries((await theirRuns(done.id)).map((r) => [r.name, r.state]));
    expect(states).toEqual({ diagrams: "failed", terraform: "failed", slow: "passed" });
  });

  it("stops nothing for a check that failed on the network, and runs each check to its end where all pass (AFK-2483)", async () => {
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  fetch: net-down\n  slow: lane-slow\n  other: { run: lane-other, lane: l }\n  after: { run: echo after, lane: l }\n" });
    git(w.work, "pull", "-q");
    commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-2483", "net-no-stop");
    const done = await land(w.product.id, "AFK-2483", "net-no-stop");
    expect(done.state).toBe("failed");
    expect(done.result?.infrastructure).toBe("network");
    const states = Object.fromEntries((await theirRuns(done.id)).map((r) => [r.name, r.state]));
    expect(states).toEqual({ fetch: "failed", slow: "passed", other: "passed", after: "passed" });

    const ok = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  a: lane-a\n  b: { run: lane-b, lane: l }\n  c: { run: echo c, lane: l }\n" });
    git(ok.work, "pull", "-q");
    commit(ok.work, "x.txt", "x\n", "X");
    push(ok.bare, ok.work, "AFK-2483", "all-pass");
    const landed = await land(ok.product.id, "AFK-2483", "all-pass");
    expect(landed.state).toBe("landed");
    expect(Object.fromEntries((await theirRuns(landed.id)).map((r) => [r.name, r.state]))).toEqual({ a: "passed", b: "passed", c: "passed" });
  });

  it("reads no checks file only where the ref has none, never where git fails to read one it has (AFK-5913)", async () => {
    // Read as none, a checks file git failed to show landed a change with no check run.
    const repo = path.join(sandbox.home, "checks-at-5913");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q");
    const declared = commit(repo, ".afk/checks.yaml", "image: alpine:3\nchecks:\n  ok: echo fine\n", "Checks");
    // Read by its ref: what checksAt reads at a full commit is kept (AFK-14743), and the commit is read whole below.
    expect((await checksAt(repo, "HEAD"))?.checks.map((c) => c.name)).toEqual(["ok"]);
    git(repo, "rm", "-q", ".afk/checks.yaml");
    git(repo, ...AUTHOR, "commit", "-qm", "No checks");
    expect(await checksAt(repo, "HEAD")).toBeNull();
    // The file's blob gone from the object store: the tree still lists it, so git's failure is no absence.
    const blob = git(repo, "rev-parse", `${declared}:.afk/checks.yaml`);
    rmSync(path.join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    const unread = checksAt(repo, declared);
    await expect(unread).rejects.toBeInstanceOf(ChecksUnreadError);
    await expect(checksAt(repo, declared)).rejects.toThrow(/^git couldn't read [0-9a-f]{40}'s \.afk\/checks\.yaml: /);
  });

  it("refuses a branch whose own checks file would not parse", async () => {
    const w = await world();
    commit(w.work, ".afk/checks.yaml", "checks:\n  a: true\n", "Break the checks");
    push(w.bare, w.work, "AFK-7", "broken");
    const done = await land(w.product.id, "AFK-7", "broken");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toMatch(/your \.afk\/checks\.yaml does not parse/);
  });

  /* AFK-9911: a cell refuses a check whose services share a port before it
     runs, so a checks file declaring one is refused at landing, by the same
     words, wherever in the file it sits. */
  describe("a branch whose checks file declares a check no cell will run (AFK-9911)", () => {
    const svc = (a: number, b: number) => `{ run: echo s, services: { stub: { image: x, ports: [${a}] }, other: { image: y, ports: [${b}] } } }`;
    const refusal = /^your \.afk\/checks\.yaml is refused: s's services stub and other both listen on 8080, and a check's pod gives its services one loopback$/;
    const refused = async (main: string, theirs: string, branch: string) => {
      const w = await world({ ".afk/checks.yaml": main });
      git(w.work, "pull", "-q");
      commit(w.work, ".afk/checks.yaml", theirs, "Change the checks");
      push(w.bare, w.work, "AFK-9911", branch);
      const before = git(w.repo.localPath, "rev-parse", "HEAD");
      const done = await land(w.product.id, "AFK-9911", branch);
      expect(done.state).toBe("failed");
      expect(done.result?.error).toMatch(refusal);
      expect(await theirRuns(done.id)).toEqual([]);
      expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
    };

    it("refuses one the branch adds, before any check runs, and leaves main as it was", async () => {
      await refused("image: alpine:3\nchecks:\n  ok: echo fine\n", `image: alpine:3\nchecks:\n  ok: echo fine\n  s: ${svc(8080, 8080)}\n`, "adds");
    });

    it("refuses one the branch changes into a clash", async () => {
      await refused(`image: alpine:3\nchecks:\n  ok: echo fine\n  s: ${svc(8080, 8081)}\n`, `image: alpine:3\nchecks:\n  ok: echo fine\n  s: ${svc(8080, 8080)}\n`, "changes");
    });

    it("refuses one main already holds, where the branch changes the file elsewhere", async () => {
      await refused(`image: alpine:3\nchecks:\n  ok: echo fine\n  s: ${svc(8080, 8080)}\n`, `image: alpine:3\nchecks:\n  ok: echo fine\n  more: echo more\n  s: ${svc(8080, 8080)}\n`, "leaves");
    });

    it("lands a checks file whose services each listen on their own port, and a change that leaves the file alone", async () => {
      const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" });
      git(w.work, "pull", "-q");
      commit(w.work, ".afk/checks.yaml", `image: alpine:3\nchecks:\n  ok: echo fine\n  s: ${svc(8080, 8081)}\n`, "Fix the ports");
      push(w.bare, w.work, "AFK-9911", "sound");
      expect((await land(w.product.id, "AFK-9911", "sound")).state).toBe("landed");
      commit(w.work, "x.txt", "x\n", "X");
      push(w.bare, w.work, "AFK-9911", "untouched");
      expect((await land(w.product.id, "AFK-9911", "untouched")).state).toBe("landed");
    });
  });

  /* AFK-1850: main's journeys file gates, so a branch that changes it leaves
     it parsing, naming only the product's journeys and checks it declares. */
  const journeysFile = (ref: string, fast = "ok") =>
    `journeys:\n  ${ref}:\n    test: { file: e2e/pay.spec.ts, name: pays }\n    fast: ${fast}\n    slow: pnpm exec playwright test e2e/pay.spec.ts\n    surfaces: [{ kind: browser, name: Desk }]\n`;

  it("refuses a branch whose journeys file would not parse, saying why", async () => {
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" });
    git(w.work, "pull", "-q");
    commit(w.work, ".afk/journeys.yaml", "journeys:\n  AFK-1:\n    test: e2e/pay.spec.ts\n", "Break the journeys");
    push(w.bare, w.work, "AFK-1850", "broken-journeys");
    const done = await land(w.product.id, "AFK-1850", "broken-journeys");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toMatch(/your \.afk\/journeys\.yaml does not parse: journeys: AFK-1's test: must be a map/);
  });

  it("refuses a journeys file naming a ref no journey of the product has, or a check main lacks, and lands a sound one", async () => {
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: { run: echo fine, report: r.json }\n" });
    git(w.work, "pull", "-q");
    const journey = await storeJourneys.addJourney({ productId: w.product.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
    commit(w.work, ".afk/journeys.yaml", journeysFile("ZZ-424242", "nope"), "Name strangers");
    push(w.bare, w.work, "AFK-1850", "stranger");
    const refused = await land(w.product.id, "AFK-1850", "stranger");
    expect(refused.state).toBe("failed");
    expect(refused.result?.error).toMatch(/ZZ-424242 is not one of this product's journeys/);
    expect(refused.result?.error).toMatch(/fast: names nope, which \.afk\/checks\.yaml doesn't declare/);

    commit(w.work, ".afk/journeys.yaml", journeysFile(journey.ref), "Name its own");
    push(w.bare, w.work, "AFK-1850", "sound");
    expect((await land(w.product.id, "AFK-1850", "sound")).state).toBe("landed");
  });
});

describe("a guardrail change judged before main's checks (AFK-3286)", { timeout: 60_000 }, () => {
  // Over a cell's place and the fake cell, so main's checks are recorded as runs.
  const world = cellChecks;
  const MANIFEST = "paths:\n  - fence/**\n";
  const CHECKS = "image: alpine:3\nchecks:\n  ok: echo fine\n";
  const OWN = ["code-health", "dependencies", "long-files", "secrets", "shape", "tests"];
  const runsOf = async (id: string) => (await storeLandings.checkRunsOfLanding(id)).map((r) => r.name).sort();
  const holdOnFor = async (productId: string) => {
    const { holdKey } = await import("./guardrails/hold");
    await storeSettings.setSetting(holdKey(productId), "on");
    onTestFinished(async () => {
      await storeSettings.deleteSetting(holdKey(productId));
    });
  };
  const judge = async (productId: string, landing: { result?: Record<string, unknown> | null }, verdict: "approve" | "decline") => {
    const { judgeGuardrail } = await import("./guardrails/hold");
    const { SECURITY_STANDARD_TITLE } = await import("./domain/sessions");
    await storeDocs.setDocAccepted((await storeDocs.createDoc({ productId, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, "## The fence\n")).id, true);
    const hold = (landing.result as { guardrail: { hold: string } }).guardrail.hold;
    return judgeGuardrail(productId, "judge", hold, { verdict, rule: "The fence", why: verdict === "approve" ? "It only tightens." : "It loosens." });
  };

  it("holds a guardrail change with only the lander's own checks run, and runs main's once on the approve", async () => {
    const w = await world({ ".afk/guardrails.yaml": MANIFEST, ".afk/checks.yaml": CHECKS, "fence/rule.txt": "deny\n" });
    git(w.work, "pull", "-q");
    commit(w.work, "fence/rule.txt", "allow\n", "Loosen the fence");
    push(w.bare, w.work, "AFK-3286", "fence");
    await holdOnFor(w.product.id);

    const held = await land(w.product.id, "AFK-3286", "fence");
    expect(held.state).toBe("held");
    expect(await runsOf(held.id)).toEqual(OWN);
    expect(held.result?.next).toMatch(/Nothing has landed/);

    expect(await judge(w.product.id, held, "approve")).toMatchObject({ outcome: "approved" });
    const landed = await land(w.product.id, "AFK-3286", "fence");
    expect(landed.state).toBe("landed");
    expect(await runsOf(landed.id)).toEqual([...OWN, "ok"].sort());
    expect(git(w.repo.localPath, "show", "HEAD:fence/rule.txt")).toBe("allow");
  });

  it("runs none of main's checks on a declined change, then or on any later landing of it", async () => {
    const w = await world({ ".afk/guardrails.yaml": MANIFEST, ".afk/checks.yaml": CHECKS, "fence/rule.txt": "deny\n" });
    git(w.work, "pull", "-q");
    commit(w.work, "fence/rule.txt", "allow\n", "Loosen the fence");
    push(w.bare, w.work, "AFK-3286", "loosen");
    await holdOnFor(w.product.id);

    const held = await land(w.product.id, "AFK-3286", "loosen");
    expect(held.state).toBe("held");
    expect(await judge(w.product.id, held, "decline")).toMatchObject({ outcome: "declined" });
    const declined = await land(w.product.id, "AFK-3286", "loosen");
    expect(declined.state).toBe("declined");
    expect(await runsOf(held.id)).toEqual(OWN);
    // The exact change already declined ends at the confirming call, with no turn (AFK-4588).
    expect(await runsOf(declined.id)).toEqual([]);
  });

  it("runs main's checks and lands a guardrail change as now while the hold is off", async () => {
    const w = await world({ ".afk/guardrails.yaml": MANIFEST, ".afk/checks.yaml": CHECKS, "fence/rule.txt": "deny\n" });
    git(w.work, "pull", "-q");
    commit(w.work, "fence/rule.txt", "allow\n", "Loosen the fence");
    push(w.bare, w.work, "AFK-3286", "off");
    const landed = await land(w.product.id, "AFK-3286", "off");
    expect(landed.state).toBe("landed");
    expect(await runsOf(landed.id)).toEqual([...OWN, "ok"].sort());
  });

  it("judges again, as it would land, a change whose check hands back a guarded file", async () => {
    const checks = 'image: alpine:3\nchecks:\n  gen: { run: handback-ok, hands_back: [gen, "!gen/keep/**"] }\n';
    const w = await world({ ".afk/guardrails.yaml": "paths:\n  - gen/**\n", ".afk/checks.yaml": checks, "gen/out.txt": "stale\n", "gen/old.txt": "old\n", "gen/keep/a.txt": "kept\n" });
    git(w.work, "pull", "-q");
    commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-3286", "regen");
    await holdOnFor(w.product.id);

    // x.txt is unguarded, so main's check runs; what it hands back is guarded, so the change as it would land is held.
    const held = await land(w.product.id, "AFK-3286", "regen");
    expect(held.state).toBe("held");
    expect(held.result).toMatchObject({ guardrail: { files: ["gen/old.txt", "gen/out.txt"] }, regenerated: { checks: ["gen"] } });
    // The hand-back is scanned for secrets as a branch is, so `secrets` runs twice.
    expect([...new Set(await runsOf(held.id))]).toEqual([...OWN, "gen"].sort());
    const hold = await storeGuardrailHolds.getGuardrailHold((held.result as { guardrail: { hold: string } }).guardrail.hold);
    expect(hold?.diff).toContain("+regenerated");

    expect(await judge(w.product.id, held, "approve")).toMatchObject({ outcome: "approved" });
    const landed = await land(w.product.id, "AFK-3286", "regen");
    expect(landed.state).toBe("landed");
    expect(git(w.repo.localPath, "show", "HEAD:gen/out.txt")).toBe("regenerated");
  });
});

describe("a guardrail change judged while it queues (AFK-4588)", { timeout: 60_000 }, () => {
  const MANIFEST = "paths:\n  - fence/**\n";
  const CHECKS = "image: alpine:3\nchecks:\n  ok: echo fine\n";
  const RULE = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const holdOnFor = async (productId: string) => {
    const { holdKey } = await import("./guardrails/hold");
    await storeSettings.setSetting(holdKey(productId), "on");
    onTestFinished(async () => {
      await storeSettings.deleteSetting(holdKey(productId));
    });
  };
  const verdict = async (productId: string, holdId: string, v: "approve" | "decline") => {
    const { judgeGuardrail } = await import("./guardrails/hold");
    const { SECURITY_STANDARD_TITLE } = await import("./domain/sessions");
    await storeDocs.setDocAccepted((await storeDocs.createDoc({ productId, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, "## The fence\n")).id, true);
    return judgeGuardrail(productId, "judge", holdId, { verdict: v, rule: "The fence", why: v === "approve" ? "It only tightens." : "It loosens." });
  };
  /** The first landing's checks wait on its gate, so whatever is confirmed after it queues behind it. */
  const gated = (roomCell: string | null = null) => {
    let release!: () => void;
    let reached!: () => void;
    const open = new Promise<void>((r) => (release = r));
    const at = new Promise<void>((r) => (reached = r));
    let first: string | null = null;
    const place = {
      ...fakePlace({
        during: async (ctx) => {
          first ??= ctx.landingId ?? null;
          if (ctx.landingId !== first) return;
          reached();
          await open;
        },
      }),
      byRoom: async () => roomCell,
    };
    return { place, release, at };
  };
  function branchOff(w: Awaited<ReturnType<typeof world>>, name: string, file: string, text: string, message: string) {
    git(w.work, "fetch", "-q", "origin");
    git(w.work, "checkout", "-q", "-B", name, "origin/main");
    commit(w.work, file, text, message);
  }
  /** `land`'s confirming call, without waiting for the landing to end. */
  async function confirmed(productId: string, ref: string, branch: string) {
    const role = await storeSessions.createSession("product", productId, "Role");
    const req = { productId, repoName: "app", sessionId: role.id, ref, todoRef: ref, branch };
    const first = await requestLanding(req);
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const second = await requestLanding({ ...req, confirm: { what: `land ${branch}`, paths: first.preview.paths, diff: first.preview.diff } });
    if (!("landing" in second)) throw new Error("the confirming call should land");
    return second;
  }
  /** A world with a landing ahead, its checks held at its gate, and a guarded change confirmed behind it. */
  async function queuedBehind(ref: string, roomCell: string | null = null) {
    const g = gated(roomCell);
    const w = await world({ ".afk/guardrails.yaml": MANIFEST, ".afk/checks.yaml": CHECKS, "fence/rule.txt": RULE }, g.place);
    await holdOnFor(w.product.id);
    branchOff(w, "ahead", "ahead.txt", "ahead\n", "Ahead");
    push(w.bare, w.work, "AFK-9", "ahead");
    const ahead = (await confirmed(w.product.id, "AFK-9", "ahead")).landing;
    await g.at;
    branchOff(w, "fence", "fence/rule.txt", RULE.replace("line 1\n", "line one\n"), "Loosen the fence");
    push(w.bare, w.work, ref, "fence");
    const asked = Date.now();
    const behind = await confirmed(w.product.id, ref, "fence");
    return { w, g, ahead, behind, raisedIn: Date.now() - asked };
  }
  const runsOf = async (id: string) => (await storeLandings.checkRunsOfLanding(id)).map((r) => r.name);

  it("raises the hold at the confirming call, before the landing's turn, and says so on its row and the answer", async () => {
    const { w, g, ahead, behind } = await queuedBehind("AFK-4588");
    expect(behind.held?.guarded).toEqual(["fence/rule.txt"]);
    const landing = (await storeLandings.getLanding(behind.landing.id))!;
    expect(landing.state).toBe("queued");
    expect(landing.step).toBe("held for the Security lead's verdict while it queues");
    const hold = (await storeGuardrailHolds.getGuardrailHold(behind.held!.id))!;
    expect(hold).toMatchObject({ landingId: behind.landing.id, outcome: null, guarded: ["fence/rule.txt"] });
    expect(hold.diff).toContain("+line one");
    expect(await runsOf(behind.landing.id)).toEqual([]);
    g.release();
    expect((await holdLanding(ahead.id, 60_000))?.state).toBe("landed");
    await holdLanding(behind.landing.id, 60_000);
    void w;
  });

  it("waits for no room while it waits for the verdict, and waits for room again once approved (AFK-7973)", async () => {
    const { w, g, ahead, behind } = await queuedBehind("AFK-4588", "cell-1");
    const waiting = () => new Map([...landingsWaitingForRoom()].filter(([id]) => id === ahead.id || id === behind.landing.id));
    // The landing ahead is on the train, its pods not yet placed; the one held for a person waits for nobody's room.
    expect(waiting()).toEqual(new Map([[ahead.id, "cell-1"]]));
    expect(await verdict(w.product.id, behind.held!.id, "approve")).toMatchObject({ outcome: "approved" });
    expect(waiting()).toEqual(new Map([[ahead.id, "cell-1"], [behind.landing.id, "cell-1"]]));
    g.release();
    expect((await holdLanding(ahead.id, 60_000))?.state).toBe("landed");
    expect((await holdLanding(behind.landing.id, 60_000))?.state).toBe("landed");
    expect(waiting()).toEqual(new Map());
  });

  it("lands at its turn, with main's checks run once and no second land call, once approved while it queues", async () => {
    const { w, g, ahead, behind } = await queuedBehind("AFK-4588");
    expect(await verdict(w.product.id, behind.held!.id, "approve")).toMatchObject({ outcome: "approved" });
    // The Do sleeps on the landing, so nobody tells it to land again; the card keeps the place without the hold.
    const told = (await storeGuardrailHolds.getGuardrailHold(behind.held!.id))?.toldAt;
    expect(told).not.toBeNull();
    // The sweep re-tells only an untold hold, so it leaves this one, and the Do, alone.
    const { guardrailSweep } = await import("./guardrails/hold");
    await guardrailSweep();
    expect((await storeGuardrailHolds.getGuardrailHold(behind.held!.id))?.toldAt).toBe(told);
    expect((await storeLandings.getLanding(behind.landing.id))).toMatchObject({ state: "queued", step: null });
    g.release();
    expect((await holdLanding(ahead.id, 60_000))?.state).toBe("landed");
    const landed = await holdLanding(behind.landing.id, 60_000);
    expect(landed?.state).toBe("landed");
    expect((await runsOf(landed!.id)).filter((n) => n === "ok")).toHaveLength(1);
    expect(git(w.repo.localPath, "show", "HEAD:fence/rule.txt").split("\n")[0]).toBe("line one");
    expect((await storeLandings.listLandings(w.product.id, "app", 10)).filter((l) => l.ref === "AFK-4588")).toHaveLength(1);
  });

  it("ends the landing declined without a turn as soon as a decline comes while it queues", async () => {
    const { w, g, ahead, behind } = await queuedBehind("AFK-4588");
    await verdict(w.product.id, behind.held!.id, "decline");
    const ended = await holdLanding(behind.landing.id, 5_000);
    expect(ended?.state).toBe("declined");
    expect(ended?.result).toMatchObject({ guardrail: { hold: behind.held!.id, files: ["fence/rule.txt"] }, next: expect.stringMatching(/The Security lead declined it/) });
    // Its ahead still runs: the declined landing took no turn and ran nothing.
    expect((await storeLandings.getLanding(ahead.id))?.state).toBe("running");
    expect(await runsOf(behind.landing.id)).toEqual([]);
    g.release();
    expect((await holdLanding(ahead.id, 60_000))?.state).toBe("landed");
    await new Promise((r) => setTimeout(r, 200));
    expect((await storeLandings.getLanding(behind.landing.id))?.state).toBe("declined");
    expect(await runsOf(behind.landing.id)).toEqual([]);
  });

  it("ends held as today where no verdict has come by its turn, on the hold it raised", async () => {
    const { g, ahead, behind } = await queuedBehind("AFK-4588");
    g.release();
    expect((await holdLanding(ahead.id, 60_000))?.state).toBe("landed");
    const ended = await holdLanding(behind.landing.id, 60_000);
    expect(ended?.state).toBe("held");
    // An unmoved main gives the confirming call and the turn one digest, so the turn met the hold the call raised.
    expect(ended?.result).toMatchObject({ guardrail: { hold: behind.held!.id }, next: expect.stringMatching(/call land again with the same branch on an approve/) });
    expect((await storeGuardrailHolds.listGuardrailHolds(ended!.productId)).map((h) => h.id)).toEqual([behind.held!.id]);
    expect((await runsOf(ended!.id)).includes("ok")).toBe(false);
  });

  it("holds it afresh at its turn where main moved under the guarded file, though the queued hold was approved", async () => {
    const { w, g, ahead, behind } = await queuedBehind("AFK-4588");
    await verdict(w.product.id, behind.held!.id, "approve");
    // By hand on main, inside the change's context but off its own line, so the rebase applies and the patch differs.
    commit(w.repo.localPath, "fence/rule.txt", RULE.replace("line 4\n", "line four\n"), "By hand");
    g.release();
    expect((await holdLanding(ahead.id, 60_000))?.state).toBe("landed");
    const ended = await holdLanding(behind.landing.id, 60_000);
    expect(ended?.state).toBe("held");
    const fresh = (ended?.result as { guardrail: { hold: string } }).guardrail.hold;
    expect(fresh).not.toBe(behind.held!.id);
    expect((await storeGuardrailHolds.getGuardrailHold(behind.held!.id))?.outcome).toBe("approved");
    expect((await storeGuardrailHolds.getGuardrailHold(fresh))?.outcome).toBeNull();
  });

  it("leaves the hold open where its landing conflicts, for a re-land of the same patch to meet", async () => {
    const { w, g, ahead, behind } = await queuedBehind("AFK-4588");
    // By hand on main, on the change's own line, so its rebase conflicts while it queues.
    commit(w.repo.localPath, "fence/rule.txt", RULE.replace("line 1\n", "line uno\n"), "By hand, on the same line");
    g.release();
    expect((await holdLanding(ahead.id, 60_000))?.state).toBe("landed");
    expect((await holdLanding(behind.landing.id, 60_000))?.state).toBe("conflict");
    expect((await storeGuardrailHolds.getGuardrailHold(behind.held!.id))?.outcome).toBeNull();
    // Put back as it was, so the same patch lands again and meets the same hold rather than asking afresh.
    commit(w.repo.localPath, "fence/rule.txt", RULE, "Put it back by hand");
    const again = await confirmed(w.product.id, "AFK-4588", "fence");
    expect(again.held?.id).toBe(behind.held!.id);
    expect((await storeGuardrailHolds.getGuardrailHold(behind.held!.id))?.landingId).toBe(again.landing.id);
    await holdLanding(again.landing.id, 60_000);
  });

  it("judges nothing early with the hold off, and lands as now", async () => {
    const w = await world({ ".afk/guardrails.yaml": MANIFEST, ".afk/checks.yaml": CHECKS, "fence/rule.txt": RULE });
    git(w.work, "pull", "-q");
    commit(w.work, "fence/rule.txt", RULE.replace("line 1\n", "line one\n"), "Loosen the fence");
    push(w.bare, w.work, "AFK-4588", "off");
    const behind = await confirmed(w.product.id, "AFK-4588", "off");
    expect(behind.held).toBeUndefined();
    expect((await holdLanding(behind.landing.id, 60_000))?.state).toBe("landed");
  });
});

describe("checks that hand files back (AFK-2564)", () => {
  // Over a cell's place and the fake cell, which hands back what the check would.
  const world = cellChecks;
  const checks = (run: string) => `image: alpine:3\nchecks:\n  gen: { run: ${run}, hands_back: [gen, "!gen/keep/**"] }\n  ok: echo fine\n`;
  const handBackDirs = (w: { product: { slug: string } }) => {
    const trees = path.join(LANDER_ROOT, w.product.slug, ".trees");
    return existsSync(trees) ? readdirSync(trees).filter((d) => d.startsWith("handback-")) : [];
  };
  const MAIN = { "gen/out.txt": "stale\n", "gen/old.txt": "old\n", "gen/keep/a.txt": "kept\n" };

  it("subjects its commit as a statement ending in the landing's ref, within 72 characters however many checks hand back", async () => {
    const { SUBJECT_MAX, subjectLength } = await import("./commit-subject");
    expect(regenerateSubject(["copies"], "AFK-2738")).toBe("What copies handed back is regenerated (AFK-2738)");
    expect(regenerateSubject(["copies", "gen"], "AFK-2738")).toBe("What copies and gen handed back is regenerated (AFK-2738)");
    // The longest list of checks falls back, still a statement ending in the ref.
    const longest = ["copies", "generated-types", "openapi-client", "docs-store", "icons"];
    const subject = regenerateSubject(longest, "AFK-99999");
    expect(subject).toBe("What the checks handed back is regenerated (AFK-99999)");
    expect(subjectLength(subject)).toBeLessThanOrEqual(SUBJECT_MAX);
    // A landing with no todo has no ref to end with.
    expect(regenerateSubject(["copies"], null)).toBe("What copies handed back is regenerated");
  });

  it("lands what a passing check hands back as the lander's own commit on top of the change, recorded on the landing", async () => {
    const w = await world({ ...MAIN, ".afk/checks.yaml": checks("handback-ok") });
    git(w.work, "pull", "-q");
    const mine = commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-2564", "regen");
    const done = await land(w.product.id, "AFK-2564", "regen");
    expect(done.state).toBe("landed");
    const head = git(w.repo.localPath, "rev-parse", "HEAD");
    expect(done.landedSha).toBe(head);
    expect(done.result?.regenerated).toEqual({ sha: head, checks: ["gen"], paths: ["gen/old.txt", "gen/out.txt"] });
    // The change beneath it, rebased, as the branch carried it and with its session's trailer.
    expect(git(w.repo.localPath, "log", "-1", "--format=%s", "HEAD~1")).toBe("X");
    expect(git(w.repo.localPath, "log", "-1", "--format=%B", "HEAD~1")).toContain("Afk-Session:");
    expect(git(w.repo.localPath, "rev-parse", "HEAD~1")).not.toBe(mine);
    // The lander's own: the todo's trailer, never a session's, and signed.
    const message = git(w.repo.localPath, "log", "-1", "--format=%B");
    expect(message).toMatch(/^What gen handed back is regenerated \(AFK-2564\)\n/);
    expect(message).toContain("Afk-Todo: AFK-2564");
    expect(message).not.toContain("Afk-Session");
    expect(git(w.repo.localPath, "cat-file", "commit", "HEAD")).toContain("gpgsig -----BEGIN SSH SIGNATURE-----");
    expect(git(w.repo.localPath, "show", "--name-status", "--format=", "HEAD").split("\n")).toEqual(["D\tgen/old.txt", "M\tgen/out.txt"]);
    expect(readFileSync(path.join(w.repo.localPath, "gen/out.txt"), "utf8")).toBe("regenerated\n");
    expect(existsSync(path.join(w.repo.localPath, "gen/keep/a.txt"))).toBe(true);
    // Only the check that declares it is asked for what it hands back, and its directory is gone once read.
    expect(w.asked.find((a) => a.args.run === "handback-ok")?.args.handsBack).toBe(true);
    expect(w.asked.find((a) => a.args.run === "echo fine")?.args.handsBack).not.toBe(true);
    expect(handBackDirs(w)).toEqual([]);
  });

  it("lands the change alone where what was handed back changes nothing", async () => {
    const w = await world({ "gen/out.txt": "regenerated\n", ".afk/checks.yaml": checks("handback-same") });
    git(w.work, "pull", "-q");
    commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-2564", "same");
    const done = await land(w.product.id, "AFK-2564", "same");
    expect(done.state).toBe("landed");
    expect(done.result?.regenerated).toBeUndefined();
    expect(git(w.repo.localPath, "log", "-1", "--format=%s")).toBe("X");
  });

  it("scans what was handed back for secrets, as a branch's change is scanned", async () => {
    const w = await world({ ...MAIN, ".afk/checks.yaml": checks("handback-leak") });
    git(w.work, "pull", "-q");
    commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-2564", "leak");
    const before = git(w.repo.localPath, "rev-parse", "HEAD");
    const done = await land(w.product.id, "AFK-2564", "leak");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toMatch(/gitleaks found a secret in what the checks handed back/);
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
  });

  it("refuses what was handed back where its scan couldn't finish, never as a secret found (AFK-2586)", async () => {
    const w = await world({ ...MAIN, ".afk/checks.yaml": checks("handback-oom") });
    git(w.work, "pull", "-q");
    commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-2586", "back-oom");
    const before = git(w.repo.localPath, "rev-parse", "HEAD");
    const killed = await land(w.product.id, "AFK-2586", "back-oom");
    expect(killed.state).toBe("failed");
    expect(killed.result?.error).toMatch(/^the lander's own secrets scan over what the checks handed back couldn't finish, as it was killed at its memory limit of 256m, and a retry meets the same limit/);
    expect(killed.result?.error).not.toMatch(/found a secret/);
    expect(killed.result?.infrastructure).toBeUndefined();
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);

    const v = await world({ ...MAIN, ".afk/checks.yaml": checks("handback-stop") });
    git(v.work, "pull", "-q");
    commit(v.work, "x.txt", "x\n", "X");
    push(v.bare, v.work, "AFK-2586", "back-stop");
    const stopped = await land(v.product.id, "AFK-2586", "back-stop");
    expect(stopped.state).toBe("failed");
    expect(stopped.result).toMatchObject({ infrastructure: "scan", error: expect.stringMatching(/^the lander's own secrets scan stopped with exit 1 before it finished, on the lander's side/), secrets: expect.stringContaining("Failed to load config") });
    expect(stopped.result?.error).not.toMatch(/found a secret|found nothing/);
  });

  it("takes nothing back from a check that failed, and removes its directory", async () => {
    const w = await world({ ...MAIN, ".afk/checks.yaml": checks("handback-fail") });
    git(w.work, "pull", "-q");
    commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-2564", "fails");
    const done = await land(w.product.id, "AFK-2564", "fails");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toMatch(/^gen failed/);
    expect(done.result?.regenerated).toBeUndefined();
    expect(handBackDirs(w)).toEqual([]);
  });
});

describe("checks that declare their paths (AFK-2435)", () => {
  const world = cellChecks;
  // `src` fails wherever it runs, so a landing that runs it is failed and one that skips it lands.
  const CHECKS = 'image: alpine:3\nsetup: [echo setup]\nshared: [package.json]\nchecks:\n  src: { run: exit-1, paths: ["src/**"] }\n  always: echo fine\n';
  const FILES = { ".afk/checks.yaml": CHECKS, "src/a.ts": "a\n", "docs/a.md": "a\n", "package.json": "{}\n" };

  /** A branch off `base` making `change` in the work tree, pushed and landed. */
  async function landed(w: Awaited<ReturnType<typeof world>>, base: string, branch: string, change: (work: string) => void) {
    git(w.work, "checkout", "-q", "-B", branch, base);
    change(w.work);
    push(w.bare, w.work, "AFK-2435", branch);
    return await land(w.product.id, "AFK-2435", branch);
  }
  const edit = (file: string, text = "changed\n") => (work: string) => void commit(work, file, text, `Change ${file}`);

  it("skips a declaring check for a change outside its paths, recording why, and runs it for one inside", async () => {
    const w = await world(FILES);
    git(w.work, "pull", "-q");
    const base = git(w.work, "rev-parse", "HEAD");

    const docs = await landed(w, base, "docs", edit("docs/a.md"));
    expect(docs.state).toBe("landed");
    const runs = Object.fromEntries((await storeLandings.checkRunsOfLanding(docs.id)).map((r) => [r.name, r]));
    expect(runs.src).toMatchObject({ state: "skipped", output: "declares src/**, and this landing touches none of it: it changes docs/a.md" });
    // A check that declares no paths always runs, and so do the lander's own: never scoped, never skipped.
    expect(runs.always.state).toBe("passed");
    for (const own of OWN_CHECKS) expect(runs[own].state).toBe("passed");
    // land names the skip beside the checks that ran.
    expect((await landingReport(docs)).checks).toEqual(
      expect.arrayContaining([
        { name: "src", state: "skipped", output: expect.stringContaining("declares src/**") },
        { name: "always", state: "passed", ms: expect.any(Number) },
      ]),
    );

    const src = await landed(w, base, "src", edit("src/a.ts"));
    expect(src.state).toBe("failed");
    expect(src.result?.error).toMatch(/^src failed/);
  });

  const RUN_ALL: [string, (work: string) => void][] = [
    ["the checks file", edit(".afk/checks.yaml", `${CHECKS}# a comment\n`)],
    ["a lockfile", edit("pnpm-lock.yaml", "lockfileVersion: '9.0'\n")],
    ["a lockfile in a directory", edit("tools/go.sum", "x\n")],
    ["a shared path", edit("package.json", '{ "name": "x" }\n')],
    [
      "a rename out of its paths, by its old side",
      (work) => {
        git(work, "mv", "src/a.ts", "docs/a.ts");
        git(work, ...AUTHOR, "commit", "-qm", "Move a out of src");
      },
    ],
    [
      "a delete under its paths",
      (work) => {
        git(work, "rm", "-q", "src/a.ts");
        git(work, ...AUTHOR, "commit", "-qm", "Drop a");
      },
    ],
  ];
  it.each(RUN_ALL)("runs the declaring check for a change to %s", async (what, change) => {
    const w = await world(FILES);
    git(w.work, "pull", "-q");
    const done = await landed(w, git(w.work, "rev-parse", "HEAD"), what.replace(/\W+/g, "-"), change);
    expect(done.state).toBe("failed");
    expect((await theirRuns(done.id)).find((r) => r.name === "src")?.state).toBe("failed");
  });

  it("runs no setup where every gating check is skipped, and still lands", async () => {
    const w = await world({ ...FILES, ".afk/checks.yaml": 'image: alpine:3\nsetup: [exit-1]\nchecks:\n  src: { run: exit-1, paths: src }\n' });
    git(w.work, "pull", "-q");
    const done = await landed(w, git(w.work, "rev-parse", "HEAD"), "docs-only", edit("docs/a.md"));
    expect(done.state).toBe("landed");
    expect((await theirRuns(done.id)).map((r) => [r.name, r.state])).toEqual([["src", "skipped"]]);
  });
});

describe("checks that name other repos (AFK-910)", () => {
  const world = cellChecks;

  it("errors a check that names a repo the product doesn't have", async () => {
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ui: { run: x, repos: { nowhere: main } }\n" });
    git(w.work, "pull", "-q");
    commit(w.work, "x.txt", "x\n", "X");
    push(w.bare, w.work, "AFK-910", "norepo");
    const done = await land(w.product.id, "AFK-910", "norepo");
    expect((await landingReport(done)).checks).toEqual([{ name: "ui", state: "error", ms: expect.any(Number), output: expect.stringMatching(/has no repo nowhere: it has app/) }]);
  });
});

describe("a check's test report (AFK-3086)", () => {
  const report = (title: string) => JSON.stringify({ testResults: [{ name: "/work/src/memo.test.ts", assertionResults: [{ ancestorTitles: ["a memo"], title, status: "passed", failureMessages: ["AssertionError: expected 2 to be 1"] }] }] });
  const CHECKS = { ".afk/checks.yaml": "image: alpine:3\nchecks:\n  suite: { run: npx vitest run, report: test-results/vitest.json }\n" };

  it("lands a change whose report shows a pass on a retry, files one fix todo, and adds the next landing's sighting to it", async () => {
    const w = await world(CHECKS, fakePlace({ outcome: (c) => (c === "suite" ? { report: { text: report("reads once") } } : null) }));
    commit(w.work, "a.txt", "a\n", "a");
    push(w.bare, w.work, "AFK-1", "one");
    const first = await land(w.product.id, "AFK-1", "one");
    expect(first.state).toBe("landed");
    const flaky = first.result!.flaky as { check: string; file: string; name: string; todo: string; filed: boolean }[];
    expect(flaky).toEqual([{ check: "suite", file: "src/memo.test.ts", name: "a memo › reads once", todo: expect.any(String), filed: true }]);
    commit(w.work, "b.txt", "b\n", "b");
    push(w.bare, w.work, "AFK-2", "two");
    const second = await land(w.product.id, "AFK-2", "two");
    expect(second.state).toBe("landed");
    expect(second.result!.flaky).toEqual([{ ...flaky[0], filed: false }]);
    const todo = (await storeProducts.getTodo(flaky[0].todo))!;
    expect(todo.body).toContain(`landing ${first.id.slice(0, 8)} of \`s/AFK-1/one\` (AFK-1)`);
    expect(todo.body).toContain(`landing ${second.id.slice(0, 8)} of \`s/AFK-2/two\` (AFK-2)`);
    expect((await storeProducts.listOpenTodosForProduct(w.product.id)).map((t) => t.ref)).toEqual([todo.ref]);
  });

  it("gives a flake its sighting from a check that failed, and the landing still fails as its exit code says", async () => {
    const w = await world(CHECKS, fakePlace({ outcome: (c) => (c === "suite" ? { state: "failed", output: "1 test failed", report: { text: report("reads twice") } } : null) }));
    commit(w.work, "a.txt", "a\n", "a");
    push(w.bare, w.work, "AFK-3", "red");
    const l = await land(w.product.id, "AFK-3", "red");
    expect(l.state).toBe("failed");
    expect(l.result!.flaky).toEqual([expect.objectContaining({ name: "a memo › reads twice", filed: true })]);
  });

  it("says why a declared report went unread, and lands as its checks passed", async () => {
    const w = await world(CHECKS, fakePlace({ outcome: (c) => (c === "suite" ? { report: { missing: "the check wrote no report at test-results/vitest.json" } } : null) }));
    commit(w.work, "a.txt", "a\n", "a");
    push(w.bare, w.work, "AFK-4", "lost");
    const l = await land(w.product.id, "AFK-4", "lost");
    expect(l.state).toBe("landed");
    expect(l.result!.reportsUnread).toEqual(["suite: the check wrote no report at test-results/vitest.json"]);
    expect(await storeProducts.listOpenTodosForProduct(w.product.id)).toEqual([]);
  });
});
