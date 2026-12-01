/**
 * A takeover on a hub keeps a resumed landing's runs that ended before the
 * restart (AFK-5485): its rerun asks the cell for each one's kept answer,
 * which the cell gives only for the same tree, and a run kept stays its
 * check's end on its own row, re-pointed at the rerun's candidate. Every
 * other way runs the check again on a new row, the old one as it ended. A
 * kept failure comes back before the landings behind take its candidate.
 *
 * One of the lander's test files (AFK-4132): its stand-ins are in
 * lander-stand-ins.ts and lander-testing.ts. The store's rows stand for
 * what the server that restarted left; the fake cell holds that server's
 * pods and the answers it kept, each by the tree it checked.
 */
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { keptLine } from "./check-place/cell";
import * as storeCells from "./store/bound/cells";
import * as storeLandings from "./store/bound/landings";
import { cellWorld, commit, fakeCell, git, landingReport, push } from "./lander-testing";
import { holdLanding, requestLanding, takeOverLandings } from "./lander";

await vi.hoisted(async () => await import("./lander-stand-ins"));

vi.setConfig({ testTimeout: 60_000 });

vi.mock("./git-of-record", async (actual) => (await import("./lander-stand-ins")).gitOfRecordStandIn(await actual()));
vi.mock("./connections/app-routes", async (actual) => (await import("./lander-stand-ins")).appRoutesStandIn(await actual()));
vi.mock("./connections/land-routes", async (actual) => (await import("./lander-stand-ins")).gitHostsStandIn(await actual()));
vi.mock("./mac-service/session-jobs", async (actual) => (await import("./lander-stand-ins")).macJobsStandIn(await actual()));
// A hub's server, which leaves each resumed landing's runs in its cell for the rerun.
vi.mock("./check-place", async (actual) => {
  const real = (await actual()) as typeof import("./check-place");
  const standIn = (await import("./lander-stand-ins")).checkPlaceStandIn(real);
  const { cellPlace } = await import("./check-place/cell");
  return { ...standIn, placeFor: (p: Parameters<typeof real.placeFor>[0]) => (p ? standIn.placeFor(p) : cellPlace) };
});
vi.mock("./shell-env", async () => (await import("./lander-stand-ins")).shellEnvStandIn());
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

const CHECKS = "depth: 3\nimage: alpine:3\nchecks:\n  suite: { run: echo fine }\n";
const OLD = "0".repeat(40);
const PASSED = { setup: { code: 0, reason: "Completed", output: "setup" }, check: { code: 0, reason: "Completed", output: "fine" }, error: null };
const FAILED = { setup: { code: 0, reason: "Completed", output: "setup" }, check: { code: 1, reason: "Error", output: "check said no" }, error: null };

afterEach(() => {
  delete process.env.AFK_KEPT_ASK_MS;
});

/** A hub world whose cell adopts, and a landing asked for each branch, one file each, in the order given; `files` are each branch's besides. */
async function train(refs: string[], files: Record<string, Record<string, string>> = {}, checks = CHECKS) {
  const w = await cellWorld({ ".afk/checks.yaml": checks });
  await storeCells.reportCell(w.cellId, { name: "Test cell", provider: null, cluster: null, poolType: null, sessionBudget: 1, chartVersion: null, agentVersion: null, architectures: [], environments: null, adoptsChecks: true });
  const main = git(w.work, "rev-parse", "HEAD");
  const heads = new Map<string, string>();
  const landings = new Map<string, string>();
  for (const ref of refs) {
    git(w.work, "checkout", "-q", "-B", ref.toLowerCase(), main);
    for (const [file, text] of Object.entries(files[ref] ?? {})) commit(w.work, file, text, `${ref}'s ${file} (${ref})`);
    heads.set(ref, commit(w.work, `${ref.toLowerCase()}.txt`, `${ref}\n`, `${ref}'s change (${ref})`));
    push(w.bare, w.work, ref, "work");
    const req = { productId: w.product.id, repoName: "app", sessionId: null, ref, todoRef: ref, branch: "work" };
    const first = await requestLanding(req);
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const { paths, diff } = first.preview;
    const l = await storeLandings.createLanding({ ...req, headSha: heads.get(ref)!, request: { todoRef: ref, signedOffBy: null, confirm: { what: `land ${ref}`, paths, diff }, overlaps: [], shares: [] } });
    landings.set(ref, l.id);
  }
  /** The tree of main with these landings' changes on it, in order. */
  const treeOf = (...on: string[]) => {
    git(w.work, "checkout", "-q", "-B", "tree", main);
    for (const ref of on) git(w.work, "-c", "user.email=s@afk.invalid", "-c", "user.name=session", "rev-list", "--reverse", `${main}..${heads.get(ref)!}`).split("\n").filter(Boolean).forEach((c) => git(w.work, "-c", "user.email=s@afk.invalid", "-c", "user.name=session", "cherry-pick", c));
    return git(w.work, "rev-parse", "HEAD^{tree}");
  };
  /** Left running on the train by the server that restarted, with a suite run that `ended` (or still ran) on its row. */
  const leftWith = async (ref: string, joined: string, carries: string[], ended: { state: "passed" | "failed" | "running"; output?: string; reusedFrom?: string }) => {
    const id = landings.get(ref)!;
    await storeLandings.updateLanding(id, { state: "running", step: "checking", result: { train: { joined, carries } } });
    const run = await storeLandings.startCheckRun({ productId: w.product.id, repoName: "app", landingId: id, name: "suite", trigger: "land", sha: OLD, place: "cell" });
    if (ended.state !== "running") await storeLandings.finishCheckRun(run.id, ended.state, ended.output ?? (ended.state === "passed" ? "fine" : "check said no"), ended.reusedFrom ?? null, "2026-11-22T10:00:30.000Z");
    return { id, run, pod: `afk-check-${run.id.slice(0, 8).toLowerCase()}`, row: (await storeLandings.checkRunsOfLanding(id)).find((r) => r.id === run.id)! };
  };
  return { w, landings, treeOf, leftWith };
}

const suites = async (landingId: string) => (await storeLandings.checkRunsOfLanding(landingId)).filter((r) => r.name === "suite");

describe("a takeover keeps the runs that ended for the same tree (AFK-5485)", () => {
  it("keeps a pass its cell answers for: one row, re-pointed, its line first, its times and state as they were", async () => {
    const t = await train(["ON-1"]);
    const left = await t.leftWith("ON-1", "2026-11-22T10:00:00.000Z", [], { state: "passed" });
    const cell = await fakeCell(t.w.cellId, { kept: new Map([[left.pod, { tree: t.treeOf("ON-1"), result: PASSED }]]) });

    await takeOverLandings();
    const end = await holdLanding(left.id, 60_000);
    expect(end?.state).toBe("landed");
    expect(cell.adopts).toEqual([expect.objectContaining({ name: left.pod, how: "kept" })]);
    // No pod ran the suite again.
    expect(cell.filter((a) => a.args.run === "echo fine")).toEqual([]);
    const rows = await suites(left.id);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toMatchObject({ id: left.run.id, state: "passed", startedAt: left.row.startedAt, endedAt: left.row.endedAt });
    expect(row.sha).not.toBe(OLD);
    expect(row.output).toBe(`${keptLine({ id: left.run.id, sha: OLD }, row.sha)}\nfine`);
    // `land` lists it among the rerun's own checks, not an attempt set aside.
    const report = await landingReport(end!);
    expect(report.checks).toEqual([expect.objectContaining({ name: "suite", state: "passed" })]);
    expect(report.checkedBefore).toBeUndefined();
  });

  it("keeps a run kept before, after a second takeover, its new line over the old", async () => {
    const t = await train(["ON-1"]);
    const before = `${keptLine({ id: "f".repeat(36), sha: "1".repeat(40) }, OLD)}\nfine`;
    const left = await t.leftWith("ON-1", "2026-11-22T10:00:00.000Z", [], { state: "passed", output: before });
    await fakeCell(t.w.cellId, { kept: new Map([[left.pod, { tree: t.treeOf("ON-1"), result: PASSED }]]) });

    await takeOverLandings();
    expect((await holdLanding(left.id, 60_000))?.state).toBe("landed");
    const [row] = await suites(left.id);
    expect(row.id).toBe(left.run.id);
    expect(row.output).toBe(`${keptLine({ id: left.run.id, sha: OLD }, row.sha)}\n${before}`);
  });

  it.each([
    ["another tree", (tree: string) => ({ tree: `${tree.slice(0, -1)}0`, result: PASSED }), "lost"],
    ["a kept end that differs from its row's", (tree: string) => ({ tree, result: FAILED }), "kept"],
  ])("runs the check again on a new row where its cell answers for %s, the old row as it ended", async (_why, kept, how) => {
    const t = await train(["ON-1"]);
    const left = await t.leftWith("ON-1", "2026-11-22T10:00:00.000Z", [], { state: "passed" });
    const cell = await fakeCell(t.w.cellId, { kept: new Map([[left.pod, kept(t.treeOf("ON-1"))]]) });

    await takeOverLandings();
    expect((await holdLanding(left.id, 60_000))?.state).toBe("landed");
    expect(cell.adopts.map((a) => a.how)).toEqual([how]);
    const rows = await suites(left.id);
    expect(rows.find((r) => r.id === left.run.id)).toEqual(left.row);
    // It ran on a pod of its own, under its new row's name.
    expect(rows.filter((r) => r.id !== left.run.id).map((r) => r.state)).toEqual(["passed"]);
    expect(cell.filter((a) => a.args.run === "echo fine").map((a) => a.args.name)).not.toContain(left.pod);
  });

  it("runs the check again on a new row where its row's re-point fails, and fails nothing else", async () => {
    const t = await train(["ON-1"]);
    const left = await t.leftWith("ON-1", "2026-11-22T10:00:00.000Z", [], { state: "passed" });
    const cell = await fakeCell(t.w.cellId, { kept: new Map([[left.pod, { tree: t.treeOf("ON-1"), result: PASSED }]]) });
    const write = vi.spyOn(storeLandings, "keepEndedCheckRun").mockRejectedValueOnce(new Error("the store went away"));
    onTestFinished(() => write.mockRestore());

    await takeOverLandings();
    expect((await holdLanding(left.id, 60_000))?.state).toBe("landed");
    expect(cell.adopts.map((a) => a.how)).toEqual(["kept"]);
    const rows = await suites(left.id);
    expect(rows.find((r) => r.id === left.run.id)).toEqual(left.row);
    expect(rows.filter((r) => r.id !== left.run.id).map((r) => r.state)).toEqual(["passed"]);
  });

  it("keeps the run where its re-point landed though the write said it failed, reading its row back", async () => {
    const t = await train(["ON-1"]);
    const left = await t.leftWith("ON-1", "2026-11-22T10:00:00.000Z", [], { state: "passed" });
    const cell = await fakeCell(t.w.cellId, { kept: new Map([[left.pod, { tree: t.treeOf("ON-1"), result: PASSED }]]) });
    const real = storeLandings.keepEndedCheckRun;
    const write = vi.spyOn(storeLandings, "keepEndedCheckRun").mockImplementationOnce(async (...a) => {
      await real(...a);
      throw new Error("the answer was lost on the way back");
    });
    onTestFinished(() => write.mockRestore());

    await takeOverLandings();
    expect((await holdLanding(left.id, 60_000))?.state).toBe("landed");
    const rows = await suites(left.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: left.run.id, state: "passed" });
    expect(rows[0].sha).not.toBe(OLD);
    expect(cell.filter((a) => a.args.run === "echo fine")).toEqual([]);
  });

  it("runs the check again where its cell never made the pod, making none under the old name", async () => {
    const t = await train(["ON-1"]);
    const left = await t.leftWith("ON-1", "2026-11-22T10:00:00.000Z", [], { state: "passed" });
    const cell = await fakeCell(t.w.cellId);

    await takeOverLandings();
    expect((await holdLanding(left.id, 60_000))?.state).toBe("landed");
    expect(cell.adopts.map((a) => a.how)).toEqual(["unstarted"]);
    expect((await suites(left.id)).find((r) => r.id === left.run.id)).toEqual(left.row);
    expect(cell.filter((a) => a.args.run === "echo fine").map((a) => a.args.name)).toEqual([expect.not.stringMatching(left.pod)]);
  });

  it("runs the check again where its cell doesn't answer within the bound", async () => {
    process.env.AFK_KEPT_ASK_MS = "300";
    const t = await train(["ON-1"]);
    const left = await t.leftWith("ON-1", "2026-11-22T10:00:00.000Z", [], { state: "passed" });
    const cell = await fakeCell(t.w.cellId, { kept: new Map([[left.pod, { tree: t.treeOf("ON-1"), result: PASSED, hold: true }]]) });

    await takeOverLandings();
    expect((await holdLanding(left.id, 60_000))?.state).toBe("landed");
    expect((await suites(left.id)).find((r) => r.id === left.run.id)).toEqual(left.row);
    expect(cell.filter((a) => a.args.run === "echo fine")).toHaveLength(1);
  });

  it("asks nothing for a change to the checks file, read at the base", async () => {
    const t = await train(["ON-1"], { "ON-1": { ".afk/checks.yaml": `${CHECKS}  other: { run: echo fine, paths: [nothing/**] }\n` } });
    const left = await t.leftWith("ON-1", "2026-11-22T10:00:00.000Z", [], { state: "passed" });
    const cell = await fakeCell(t.w.cellId, { kept: new Map([[left.pod, { tree: t.treeOf("ON-1"), result: PASSED }]]) });

    await takeOverLandings();
    expect((await holdLanding(left.id, 60_000))?.state).toBe("landed");
    expect(cell.adopts).toEqual([]);
    expect((await suites(left.id)).find((r) => r.id === left.run.id)).toEqual(left.row);
  });

  it("asks nothing for a run reused rather than run, which made no pod", async () => {
    const t = await train(["ON-1"]);
    const left = await t.leftWith("ON-1", "2026-11-22T10:00:00.000Z", [], { state: "passed", reusedFrom: "2".repeat(40) });
    const cell = await fakeCell(t.w.cellId, { kept: new Map([[left.pod, { tree: t.treeOf("ON-1"), result: PASSED }]]) });

    await takeOverLandings();
    expect((await holdLanding(left.id, 60_000))?.state).toBe("landed");
    expect(cell.adopts).toEqual([]);
  });

  it("comes back failing on a kept failure before the landing behind takes its candidate, so that one joins its pod", async () => {
    const t = await train(["AHEAD-1", "FAIL-1", "BEHIND-1"]);
    const ahead = await t.leftWith("AHEAD-1", "2026-11-22T10:00:00.000Z", [], { state: "running" });
    const failing = await t.leftWith("FAIL-1", "2026-11-22T10:00:10.000Z", [ahead.id], { state: "failed" });
    // Checked on a base that left the failing landing out, as its train had it.
    const behind = await t.leftWith("BEHIND-1", "2026-11-22T10:00:20.000Z", [ahead.id], { state: "running" });
    const cell = await fakeCell(t.w.cellId, {
      left: new Map([
        [ahead.pod, t.treeOf("AHEAD-1")],
        [behind.pod, t.treeOf("AHEAD-1", "BEHIND-1")],
      ]),
      kept: new Map([[failing.pod, { tree: t.treeOf("AHEAD-1", "FAIL-1"), result: FAILED }]]),
    });

    await takeOverLandings();
    const ends = await Promise.all([ahead, failing, behind].map((l) => holdLanding(l.id, 60_000)));
    expect(ends.map((l) => l?.state)).toEqual(["landed", "failed", "landed"]);
    expect(Object.fromEntries(cell.adopts.map((a) => [a.name, a.how]))).toEqual({ [ahead.pod]: "joined", [failing.pod]: "kept", [behind.pod]: "joined" });
    // Nothing ran a pod again.
    expect(cell.filter((a) => a.args.run === "echo fine")).toEqual([]);
    expect(await suites(failing.id)).toEqual([expect.objectContaining({ id: failing.run.id, state: "failed", startedAt: failing.row.startedAt, endedAt: failing.row.endedAt })]);
    expect(ends[1]?.result?.error).toContain("suite failed");
  });
});
