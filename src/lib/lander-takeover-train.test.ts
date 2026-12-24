/**
 * A takeover on a hub keeps each repo's train as it stood (AFK-8733): the
 * landings that were running go back first, in the order they joined their
 * train, so each rerun is checked on the base its last life was, asks its
 * cell for the same tree, and joins the pod that life left running. Where
 * the train moved for a reason of its own, the run its cell won't join
 * names the landing that moved, and its row keeps the commit its pod checked.
 *
 * One of the lander's test files (AFK-4132): its stand-ins are in
 * lander-stand-ins.ts and lander-testing.ts. The store's rows stand for
 * what the server that restarted left; the fake cell holds that server's
 * pods, each by the tree it checks.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { OTHER_TREE } from "./check-place/line-lost";
import * as storeCells from "./store/bound/cells";
import * as storeLandings from "./store/bound/landings";
import { cellWorld, commit, fakeCell, git, push } from "./lander-testing";
import { holdLanding, landingReport, requestLanding, takeOverLandings } from "./lander";

await vi.hoisted(async () => await import("./lander-stand-ins"));

vi.setConfig({ testTimeout: 60_000 });

vi.mock("./git-of-record", async (actual) => (await import("./lander-stand-ins")).gitOfRecordStandIn(await actual()));
vi.mock("./connections/app-routes", async (actual) => (await import("./lander-stand-ins")).appRoutesStandIn(await actual()));
vi.mock("./connections/land-routes", async (actual) => (await import("./lander-stand-ins")).gitHostsStandIn(await actual()));
vi.mock("./mac-service/session-jobs", async (actual) => (await import("./lander-stand-ins")).macJobsStandIn(await actual()));
// A hub's server, which leaves each resumed landing's runs in its cell for the rerun to join.
vi.mock("./check-place", async (actual) => {
  const real = (await actual()) as typeof import("./check-place");
  const standIn = (await import("./lander-stand-ins")).checkPlaceStandIn(real);
  const { cellPlace } = await import("./check-place/cell");
  return { ...standIn, placeFor: (p: Parameters<typeof real.placeFor>[0]) => (p ? standIn.placeFor(p) : cellPlace) };
});
vi.mock("./shell-env", async () => (await import("./lander-stand-ins")).shellEnvStandIn());
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

const CHECKS = "depth: 3\nimage: alpine:3\nchecks:\n  suite: { run: echo fine }\n";

/** A hub world whose cell adopts, and a landing asked for each branch, one file each, in the order given: queued, as a server's first call left it. */
async function train(...refs: string[]) {
  const w = await cellWorld({ ".afk/checks.yaml": CHECKS });
  await storeCells.reportCell(w.cellId, { name: "Test cell", provider: null, cluster: null, poolType: null, sessionBudget: 1, chartVersion: null, agentVersion: null, architectures: [], environments: null, adoptsChecks: true });
  const main = git(w.work, "rev-parse", "HEAD");
  const heads = new Map<string, string>();
  const landings = new Map<string, string>();
  for (const ref of refs) {
    git(w.work, "checkout", "-q", "-B", ref.toLowerCase(), main);
    heads.set(ref, commit(w.work, `${ref.toLowerCase()}.txt`, `${ref}\n`, `${ref}'s change (${ref})`));
    push(w.bare, w.work, ref, "work");
    const req = { productId: w.product.id, repoName: "app", sessionId: null, ref, todoRef: ref, branch: "work" };
    const first = await requestLanding(req);
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const { paths, diff } = first.preview;
    const l = await storeLandings.createLanding({ ...req, headSha: heads.get(ref)!, request: { todoRef: ref, signedOffBy: null, confirm: { what: `land ${ref}`, paths, diff }, overlaps: [], shares: [] } });
    landings.set(ref, l.id);
  }
  /** The tree of main with these landings' changes on it, in order: what a candidate on that base checks. */
  const treeOf = (...on: string[]) => {
    git(w.work, "checkout", "-q", "-B", "tree", main);
    for (const ref of on) git(w.work, "-c", "user.email=s@afk.invalid", "-c", "user.name=session", "cherry-pick", heads.get(ref)!);
    return git(w.work, "rev-parse", "HEAD^{tree}");
  };
  /** Left running on the train by the server that restarted: its row, its place there and what its base carried, and its suite's pod with the tree it checks. */
  const running = async (ref: string, joined: string, carries: string[], tree: string, left: Map<string, string>) => {
    const id = landings.get(ref)!;
    await storeLandings.updateLanding(id, { state: "running", step: "checking", result: { train: { joined, carries } } });
    const run = await storeLandings.startCheckRun({ productId: w.product.id, repoName: "app", landingId: id, name: "suite", trigger: "land", sha: "0".repeat(40), place: "cell" });
    left.set(`afk-check-${run.id.slice(0, 8).toLowerCase()}`, tree);
    return run;
  };
  return { w, landings, treeOf, running };
}

const suiteOf = async (landingId: string, runId: string) => (await storeLandings.checkRunsOfLanding(landingId)).find((r) => r.id === runId);

describe("a takeover keeps the train as it stood (AFK-8733)", () => {
  it("puts a queued landing first asked before the running ones behind them, so each rerun joins its pod", async () => {
    // 19 Nov's shape: AFK-5335's re-ask, queued at the takeover with the earliest first ask.
    const t = await train("RE-1", "ON-1", "ON-2");
    const left = new Map<string, string>();
    const a = await t.running("ON-1", "2026-11-19T07:15:00.000Z", [], t.treeOf("ON-1"), left);
    const b = await t.running("ON-2", "2026-11-19T07:15:40.000Z", [t.landings.get("ON-1")!], t.treeOf("ON-1", "ON-2"), left);
    const cell = await fakeCell(t.w.cellId, { left });

    await takeOverLandings();
    const ends = await Promise.all(["ON-1", "ON-2", "RE-1"].map((ref) => holdLanding(t.landings.get(ref)!, 60_000)));
    expect(ends.map((l) => l?.state)).toEqual(["landed", "landed", "landed"]);
    expect(cell.adopts.map((x) => x.how)).toEqual(["joined", "joined"]);
    for (const [landing, run] of [
      ["ON-1", a],
      ["ON-2", b],
    ] as const) {
      const row = await suiteOf(t.landings.get(landing)!, run.id);
      expect(row).toMatchObject({ state: "passed", output: expect.stringContaining("afk restarted while this check ran, and its cell joined its pod") });
      // Joined, it names the rerun's candidate, the same tree.
      expect(row?.sha).not.toBe("0".repeat(40));
    }
    // The queued landing went on the train behind them, so main carries it last.
    expect(git(t.w.repo.localPath, "log", "-3", "--format=%s").split("\n")).toEqual(["RE-1's change (RE-1)", "ON-2's change (ON-2)", "ON-1's change (ON-1)"]);
  });

  it("keeps a re-ask that joined the train last in its place, behind landings first asked after it", async () => {
    const t = await train("RE-1", "ON-1", "ON-2");
    const left = new Map<string, string>();
    const ids = (...refs: string[]) => refs.map((r) => t.landings.get(r)!);
    const runs = [
      await t.running("ON-1", "2026-11-19T07:15:00.000Z", [], t.treeOf("ON-1"), left),
      await t.running("ON-2", "2026-11-19T07:15:40.000Z", ids("ON-1"), t.treeOf("ON-1", "ON-2"), left),
      await t.running("RE-1", "2026-11-19T07:20:18.000Z", ids("ON-1", "ON-2"), t.treeOf("ON-1", "ON-2", "RE-1"), left),
    ];
    const cell = await fakeCell(t.w.cellId, { left });

    await takeOverLandings();
    const refs = ["ON-1", "ON-2", "RE-1"];
    expect((await Promise.all(refs.map((ref) => holdLanding(t.landings.get(ref)!, 60_000)))).map((l) => l?.state)).toEqual(["landed", "landed", "landed"]);
    expect(cell.adopts.map((x) => x.how)).toEqual(["joined", "joined", "joined"]);
    for (const [i, ref] of refs.entries()) expect((await suiteOf(t.landings.get(ref)!, runs[i].id))?.state).toBe("passed");
  });

  it("names the landing that failed ahead of a run its cell won't join, and keeps the commit its pod checked on its row", async () => {
    const t = await train("GONE-1", "ON-1");
    const left = new Map<string, string>();
    const gone = t.landings.get("GONE-1")!;
    // Its base carried a landing that failed meanwhile, so its pod checked a tree its rerun won't.
    await storeLandings.updateLanding(gone, { state: "failed", result: { error: "suite failed" } });
    const run = await t.running("ON-1", "2026-11-18T10:46:00.000Z", [gone], t.treeOf("GONE-1", "ON-1"), left);
    const cell = await fakeCell(t.w.cellId, { left });

    await takeOverLandings();
    const end = await holdLanding(t.landings.get("ON-1")!, 60_000);
    expect(end?.state).toBe("landed");
    expect(cell.adopts.map((x) => x.how)).toEqual(["lost"]);
    const row = await suiteOf(end!.id, run.id);
    expect(row).toMatchObject({ state: "interrupted", sha: "0".repeat(40) });
    expect(row?.output).toContain("its pod checked another tree than this run's: its landing was checked first on GONE-1's landing, which failed, then again without it");
    // Its last life's attempt is set apart under that landing, as `land` lists it.
    expect(end?.result?.checkedAgain).toEqual([expect.objectContaining({ carried: [gone], shas: ["0".repeat(40)] })]);
    const report = await landingReport(end!);
    expect(report.train).toBeUndefined();
    expect(report.checkedBefore).toEqual([expect.objectContaining({ checked: "checked first on GONE-1's landing, which failed, then again without it" })]);
  });

  it("reads the cell's agent's own words for a pod that checked another tree", () => {
    expect(readFileSync("cell-agent/agent.mts", "utf8")).toContain(`"${OTHER_TREE}"`);
  });
});
