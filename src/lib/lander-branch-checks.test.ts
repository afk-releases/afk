/**
 * A landing that changes the checks file, on a product that holds guardrail
 * changes (AFK-9937): each gating check runs as the branch declares it, with
 * the branch's whole file, and a gating check of main's that the branch
 * drops runs as main declares it, with main's whole file, as `<name>.main`.
 * Real landings with real git, over the cell's place and the fake cell.
 *
 * One of the lander's test files, split from one by subject (AFK-4132). The
 * stand-ins every one of them opens with, and their shared world, are in
 * lander-stand-ins.ts and lander-testing.ts.
 */
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as storeDocs from "./store/bound/docs";
import * as storeSettings from "./store/bound/settings";
import { theirRuns, git, commit, world, cellChecks, push, land } from "./lander-testing";
// Its sandbox sets AFK_HOME, which ./repo-path and ./git-remote read at
// module load, so it is evaluated in vi.hoisted, ahead of every import.
await vi.hoisted(async () => await import("./lander-stand-ins"));

// Each case runs real git, dozens of processes (AFK-2468).
vi.setConfig({ testTimeout: 60_000 });

// The stand-ins, lander-stand-ins.ts says what each is for. Every
// lander-*.test.ts file opens with the same seven (AFK-9566).
vi.mock("./git-of-record", async (actual) => (await import("./lander-stand-ins")).gitOfRecordStandIn(await actual()));
vi.mock("./connections/app-routes", async (actual) => (await import("./lander-stand-ins")).appRoutesStandIn(await actual()));
vi.mock("./connections/land-routes", async (actual) => (await import("./lander-stand-ins")).gitHostsStandIn(await actual()));
vi.mock("./mac-service/session-jobs", async (actual) => (await import("./lander-stand-ins")).macJobsStandIn(await actual()));
vi.mock("./check-place", async (actual) => (await import("./lander-stand-ins")).checkPlaceStandIn(await actual()));
vi.mock("./shell-env", async () => (await import("./lander-stand-ins")).shellEnvStandIn());
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

/** The product holds guardrail changes until the case is over. */
async function holdOnFor(productId: string) {
  const { holdKey } = await import("./guardrails/hold");
  await storeSettings.setSetting(holdKey(productId), "on");
  onTestFinished(async () => {
    await storeSettings.deleteSetting(holdKey(productId));
  });
}

/** Land the branch, approving the hold its change to the checks file raises, as the Security lead would. */
async function landApproved(productId: string, ref: string, branch: string) {
  const held = await land(productId, ref, branch);
  expect(held.state).toBe("held");
  expect(held.result).toMatchObject({ guardrail: { files: [".afk/checks.yaml"] } });
  const { judgeGuardrail } = await import("./guardrails/hold");
  const { SECURITY_STANDARD_TITLE } = await import("./domain/sessions");
  await storeDocs.setDocAccepted((await storeDocs.createDoc({ productId, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, "## The fence\n")).id, true);
  const hold = (held.result as { guardrail: { hold: string } }).guardrail.hold;
  expect(await judgeGuardrail(productId, "judge", hold, { verdict: "approve", rule: "The fence", why: "A floor of main's checks still runs." })).toMatchObject({ outcome: "approved" });
  return await land(productId, ref, branch);
}

const MAIN = [
  "image: alpine:3",
  "env: { MODE: main }",
  "setup: [echo main-setup]",
  "keep: [node_modules]",
  "checks:",
  "  kept: echo main-kept",
  "  build: echo main-build",
  "  gone: { run: echo main-gone, needs: [build] }",
  "  later: echo main-later",
  "",
].join("\n");

const BRANCH = [
  "image: busybox:1",
  "env: { MODE: branch }",
  "setup: [echo branch-setup]",
  "keep: [node_modules]",
  "checks:",
  "  kept: echo branch-kept",
  "  build: echo branch-build",
  "  added: echo branch-added",
  "  later: { run: echo main-later, on: schedule, every: 24h }",
  "",
].join("\n");

const runOf = (asked: { args: Record<string, any> }[], run: string) => asked.find((a) => a.args.run === run)?.args;

describe("a landing that changes the checks file where the hold is on (AFK-9937)", () => {
  it("runs the branch's checks with its whole file, and those it drops as main declares them, with main's", async () => {
    const w = await cellChecks({ ".afk/checks.yaml": MAIN });
    await holdOnFor(w.product.id);
    commit(w.work, ".afk/checks.yaml", BRANCH, "The checks change");
    push(w.bare, w.work, "AFK-9937", "checks");

    const done = await landApproved(w.product.id, "AFK-9937", "checks");
    expect(done.result).not.toHaveProperty("error");
    expect(done.state).toBe("landed");
    const runs = await theirRuns(done.id);
    expect(runs.map((r) => r.name).sort()).toEqual(["added", "build", "build.main", "gone.main", "kept", "later.main"]);
    expect(runs.every((r) => r.state === "passed")).toBe(true);
    // The branch's group: its own commands, image, env, setup and keep, for its landing.
    for (const run of ["echo branch-kept", "echo branch-build", "echo branch-added"]) {
      expect(runOf(w.asked, run)).toMatchObject({ image: "busybox:1", setupImage: "busybox:1", env: expect.objectContaining({ MODE: "branch" }), setup: expect.stringContaining("branch-setup"), keep: expect.objectContaining({ landing: done.id }) });
    }
    // The floor: what the branch dropped, and what it needs, as main declares them, staging nothing for the landing.
    for (const [run, name] of [["echo main-gone", "gone"], ["echo main-build", "build"], ["echo main-later", "later"]]) {
      const args = runOf(w.asked, run);
      expect(args).toMatchObject({ image: "alpine:3", setupImage: "alpine:3", env: expect.objectContaining({ MODE: "main", AFK_CHECK: name }), setup: expect.stringContaining("main-setup") });
      expect(args!.keep).toBeDefined();
      expect(args!.keep).not.toHaveProperty("landing");
    }
    // Main's declaration of a check the branch alters runs nowhere; one it moves to a schedule runs as main's.
    expect(runOf(w.asked, "echo main-kept")).toBeUndefined();
    // The floor's need is main's: gone.main waited on build.main, never the branch's build.
    expect(runs.find((r) => r.name === "gone.main")?.needs).toEqual(["build.main"]);
    // What the branch did to the file, on the landing's result.
    expect(done.result?.checksFile).toEqual({ added: ["added"], changed: ["kept", "build"], dropped: ["gone", "later"] });
    expect(git(w.repo.localPath, "show", "HEAD:.afk/checks.yaml")).toBe(BRANCH.trimEnd());
  });

  it("runs a dropped check with main's env, setup and image whatever the branch makes of them, and fails the landing on its failure", async () => {
    // gone.main fails only once ok's pod is asked for, so the stop it raises never takes ok before its ask (AFK-11162).
    const w = await cellChecks({ ".afk/checks.yaml": "image: alpine:3\nenv: { MODE: main }\nsetup: [echo main-setup]\nchecks:\n  ok: slow-ok\n  gone: exit-1 after-slow\n" });
    await holdOnFor(w.product.id);
    commit(w.work, ".afk/checks.yaml", "image: busybox:1\nenv: { MODE: branch }\nsetup: [echo branch-setup]\nchecks:\n  ok: slow-ok\n", "Drop gone");
    push(w.bare, w.work, "AFK-9937", "drop");

    const done = await landApproved(w.product.id, "AFK-9937", "drop");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toMatch(/^gone\.main failed/);
    expect(runOf(w.asked, "exit-1 after-slow")).toMatchObject({ image: "alpine:3", setupImage: "alpine:3", env: expect.objectContaining({ MODE: "main" }), setup: expect.stringContaining("main-setup") });
    expect(runOf(w.asked, "slow-ok")).toMatchObject({ image: "busybox:1", env: expect.objectContaining({ MODE: "branch" }) });
    expect(done.result?.checksFile).toEqual({ added: [], changed: ["ok"], dropped: ["gone"] });
    expect(git(w.repo.localPath, "log", "-1", "--format=%s")).not.toBe("Drop gone");
  });

  it("stops the branch's checks at the floor's first failure on its code, and the floor's at the branch's", async () => {
    const w = await cellChecks({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  gone: slow-gone\n" });
    await holdOnFor(w.product.id);
    commit(w.work, ".afk/checks.yaml", "image: alpine:3\nchecks:\n  red: exit-1 after-slow\n", "Swap the checks");
    push(w.bare, w.work, "AFK-9937", "stop");

    const done = await landApproved(w.product.id, "AFK-9937", "stop");
    expect(done.state).toBe("failed");
    const runs = Object.fromEntries((await theirRuns(done.id)).map((r) => [r.name, r.state]));
    expect(runs).toEqual({ red: "failed", "gone.main": "stopped" });
    // Its pod was asked to stop, rather than waited on.
    expect(w.asked.stopped).toHaveLength(1);
    expect(done.result?.error).toMatch(/^red failed, gone\.main stopped/);
  });

  const HAND = (run: string, globs: string) => `image: alpine:3\nchecks:\n  gen: { run: ${run}, hands_back: ${globs} }\n`;

  it("hands back only within main's globs for a check, refusing a file outside them", async () => {
    const w = await cellChecks({ ".afk/checks.yaml": HAND("handback-ok", '[gen, "!gen/keep/**"]'), "gen/out.txt": "stale\n" });
    await holdOnFor(w.product.id);
    commit(w.work, ".afk/checks.yaml", HAND("handback-stray", '["**"]'), "Widen what gen hands back");
    push(w.bare, w.work, "AFK-9937", "wide");
    const done = await landApproved(w.product.id, "AFK-9937", "wide");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toMatch(/^the check gen handed back elsewhere\.txt, outside what its hands_back: owns \(gen, !gen\/keep\/\*\*\)/);
  });

  it("asks nothing back of a check only the branch declares", async () => {
    const w = await cellChecks({ ".afk/checks.yaml": HAND("handback-ok", "[gen]"), "gen/out.txt": "stale\n" });
    await holdOnFor(w.product.id);
    // regen waits on gen, so the stop its failure raises never takes gen before its ask (AFK-11162).
    commit(w.work, ".afk/checks.yaml", `${HAND("handback-ok", "[gen]")}  regen: { run: handback-ok, hands_back: [gen], needs: [gen] }\n`, "Add regen");
    push(w.bare, w.work, "AFK-9937", "fresh");
    const done = await landApproved(w.product.id, "AFK-9937", "fresh");
    const asks = new Map(w.asked.filter((a) => a.args.run === "handback-ok").map((a) => [a.args.env.AFK_CHECK, a.args]));
    expect(asks.get("gen")?.handsBack).toBe(true);
    expect(asks.get("regen")?.handsBack).toBeFalsy();
    // Told not to hand back, the fake pod says the file is stale, as a check that only verifies would.
    expect(done.state).toBe("failed");
    expect(done.result?.error).toMatch(/^regen failed/);
    expect(done.result?.checksFile).toEqual({ added: ["regen"], changed: [], dropped: [] });
  });

  it("refuses a branch that declares a name the floor would run under", async () => {
    const w = await cellChecks({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  gone: echo main-gone\n" });
    await holdOnFor(w.product.id);
    commit(w.work, ".afk/checks.yaml", "image: alpine:3\nchecks:\n  gone.main: echo branch\n", "Take the floor's name");
    push(w.bare, w.work, "AFK-9937", "clash");
    const done = await landApproved(w.product.id, "AFK-9937", "clash");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toMatch(/your \.afk\/checks\.yaml is refused: it declares gone\.main/);
    expect(w.asked.filter((a) => !a.args.run.includes("gitleaks"))).toEqual([]);
  });

  it("holds every change to the checks file for the Security lead's verdict, though the repo has no manifest", async () => {
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" });
    await holdOnFor(w.product.id);
    commit(w.work, ".afk/checks.yaml", "image: alpine:3\nchecks:\n  ok: echo fine\n  more: echo more\n", "Add more");
    push(w.bare, w.work, "AFK-9937", "held");
    const held = await land(w.product.id, "AFK-9937", "held");
    expect(held.state).toBe("held");
    expect(held.result).toMatchObject({ guardrail: { files: [".afk/checks.yaml"] } });
  });

  it("runs main's declarations, as before, where the hold is off", async () => {
    const w = await cellChecks({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo main-ok\n  gone: echo main-gone\n" });
    commit(w.work, ".afk/checks.yaml", "image: busybox:1\nchecks:\n  ok: echo branch-ok\n  added: echo branch-added\n", "Change the checks");
    push(w.bare, w.work, "AFK-9937", "off");
    const done = await land(w.product.id, "AFK-9937", "off");
    expect(done.state).toBe("landed");
    expect((await theirRuns(done.id)).map((r) => r.name).sort()).toEqual(["gone", "ok"]);
    expect(runOf(w.asked, "echo main-ok")).toMatchObject({ image: "alpine:3" });
    expect(runOf(w.asked, "echo branch-ok")).toBeUndefined();
    expect(done.result).not.toHaveProperty("checksFile");
  });

  it("fails the landing on its change where an image only the branch declares won't pull twice, naming the image (AFK-10003)", async () => {
    const w = await cellChecks({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  suite: echo fine\n" });
    await holdOnFor(w.product.id);
    commit(w.work, ".afk/checks.yaml", "image: alpine:3\nchecks:\n  suite: { run: echo fine, image: unpullable:2 }\n", "The suite moves to a new image");
    push(w.bare, w.work, "AFK-10003", "image");

    const done = await landApproved(w.product.id, "AFK-10003", "image");
    expect(done.state).toBe("failed");
    expect(done.result).not.toHaveProperty("infrastructure");
    expect(done.result?.error).toMatch(/^suite interrupted: nothing landed\. Fix it, push again and call land\.$/);
    // Run again once, as a first pull its cell's Zot syncs may time out, then the change's.
    expect(w.asked.filter((a) => a.args.run === "echo fine")).toHaveLength(2);
    const runs = await theirRuns(done.id);
    expect(runs.filter((r) => r.name === "suite")).toHaveLength(2);
    const last = runs.filter((r) => r.name === "suite").at(-1)!;
    expect(last.output).toContain("lost to the line a second time");
    expect(last.output).toContain("its check image unpullable:2, which your branch declares and the base's checks file doesn't, didn't pull");
  });

  it("still ends on the network where the branch changes the file but the image that won't pull is main's (AFK-10003)", async () => {
    const w = await cellChecks({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  suite: { run: echo fine, image: unpullable:1 }\n  other: echo main-other\n" });
    await holdOnFor(w.product.id);
    commit(w.work, ".afk/checks.yaml", "image: alpine:3\nchecks:\n  suite: { run: echo fine, image: unpullable:1 }\n  other: echo branch-other\n", "Another check changes");
    push(w.bare, w.work, "AFK-10003", "same-image");

    const done = await landApproved(w.product.id, "AFK-10003", "same-image");
    expect(done.state).toBe("failed");
    expect(done.result).toMatchObject({ infrastructure: "network", error: expect.stringMatching(/^suite interrupted on the network, not on your change: nothing landed\./) });
    expect(w.asked.filter((a) => a.args.run === "echo fine")).toHaveLength(2);
  });
});
