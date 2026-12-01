import { describe, expect, it } from "vitest";
import type { LandingGraphStep } from "./domain/chrome-status";
import { boxColumns, boxNodes, isGroup, listRows } from "./landing-layout";

/* AFK-4952: where a landing's page draws its repo's checks, the box's columns set by needs. */

const step = (name: string, needs: string[] = [], shard: { index: number; count: number } | null = null): LandingGraphStep => ({
  id: shard ? `check:${name}#${shard.index}` : `check:${name}`,
  label: shard ? `${name} ${shard.index} of ${shard.count}` : name,
  stage: "checks",
  group: shard ? `check:${name}` : null,
  state: "passed",
  detail: null,
  startedAt: null,
  ms: null,
  waitingSince: null,
  waitedMs: null,
  usualMs: null,
  needs: needs.map((n) => `check:${n}`),
});

const ids = (cols: ReturnType<typeof boxColumns>) => cols.map((c) => c.map((n) => n.label));

describe("the box of a landing's checks", () => {
  it("fills columns in the file's order, top to bottom then across, five to a column at most, where nothing needs anything", () => {
    const names = ["types", "guards", "copies", "suite-1", "suite-2", "suite-3", "suite-4", "mac-types", "mac-suite", "diagrams", "reach", "terraform", "e2e"];
    expect(ids(boxColumns(boxNodes(names.map((n) => step(n)))))).toEqual([names.slice(0, 5), names.slice(5, 10), names.slice(10)]);
    expect(ids(boxColumns(boxNodes([step("a"), step("b")])))).toEqual([["a", "b"]]);
    expect(boxColumns([])).toEqual([]);
  });

  it("sets each check one column right of the latest it needs, the needed first in the first column, and draws a sharded check as one node", () => {
    const shards = [1, 2, 3, 4].map((i) => step("suite", ["pool"], { index: i, count: 4 }));
    const steps = [step("types"), step("pool"), step("guards", ["pool"]), ...shards, step("build"), step("deploy", ["build"]), step("e2e", ["deploy", "suite"])];
    const nodes = boxNodes(steps);
    expect(nodes.find((n) => n.id === "check:suite")).toMatchObject({ label: "suite", needs: ["check:pool"] });
    expect(nodes.find((n) => n.id === "check:suite")!.steps.map((s) => s.label)).toEqual(["suite 1 of 4", "suite 2 of 4", "suite 3 of 4", "suite 4 of 4"]);
    expect(nodes.find((n) => n.id === "check:e2e")!.needs).toEqual(["check:deploy", "check:suite"]);
    expect(ids(boxColumns(nodes))).toEqual([["pool", "build", "types"], ["guards", "suite", "deploy"], ["e2e"]]);
  });

  it("drops a need on a check the landing didn't run, and never hangs on a loop", () => {
    expect(boxNodes([step("a", ["gone"])])[0].needs).toEqual([]);
    expect(ids(boxColumns(boxNodes([step("a", ["b"]), step("b", ["a"])])))).toHaveLength(2);
  });
});

/* AFK-4953: the same steps as Activity's region and a phone list them. */
describe("a landing's steps as a list", () => {
  const lander = (id: string, label: string, stage: LandingGraphStep["stage"], group: string | null = null): LandingGraphStep => ({ ...step(label), id, label, stage, group });
  const list = (checks: LandingGraphStep[]) =>
    listRows([
      lander("rebase", "Rebase onto main", "rebase"),
      lander("every:secrets", "secrets", "every", "every"),
      lander("every:shape", "shape", "every", "every"),
      ...checks,
      lander("fast-forward", "Fast-forward main", "main"),
      lander("push", "Push to GitHub", "main"),
    ]);
  const drawn = (rows: ReturnType<typeof listRows>) => rows.map((r) => `${r.gap ? "| " : ""}${r.through.map((t) => (t ? "│ " : "  ")).join("")}${r.depth > 0 ? (r.last ? "└ " : "├ ") : ""}${r.label}`);

  it("puts a check that others need first, what needs it under it on a wire, and the rest in the file's order", () => {
    const rows = list([
      step("types"),
      step("pool"),
      step("guards", ["pool"]),
      step("suite", ["pool"]),
      step("build"),
      step("deploy", ["build"]),
      step("e2e", ["deploy"]),
      step("reach"),
    ]);
    expect(drawn(rows)).toEqual([
      "Rebase onto main",
      "Every landing",
      "| pool",
      "├ guards",
      "└ suite",
      "build",
      "└ deploy",
      "  └ e2e",
      "types",
      "reach",
      "| Fast-forward main",
      "Push to GitHub",
    ]);
    expect(isGroup(rows[1])).toBe(true);
    expect(rows[1].steps.map((s) => s.id)).toEqual(["every:secrets", "every:shape"]);
    expect(isGroup(rows[0])).toBe(false);
  });

  it("keeps a wire running past a check whose own checks hang under it", () => {
    expect(drawn(list([step("pool"), step("guards", ["pool"]), step("deep", ["guards"]), step("suite", ["pool"])])).slice(2, 6)).toEqual(["| pool", "├ guards", "│ └ deep", "└ suite"]);
  });

  it("hangs a check with several needs from its latest, the one the graph draws furthest right", () => {
    const rows = list([step("a"), step("b", ["a"]), step("c", ["b", "a"]), step("d", ["a", "b"])]);
    expect(drawn(rows).slice(2, 6)).toEqual(["| a", "└ b", "  ├ c", "  └ d"]);
  });

  it("folds a sharded check to one row of its shards, and lists a loop through needs after the rest", () => {
    const rows = list([step("suite", [], { index: 1, count: 2 }), step("suite", [], { index: 2, count: 2 }), step("x", ["y"]), step("y", ["x"])]);
    const suite = rows.find((r) => r.id === "check:suite")!;
    expect(isGroup(suite)).toBe(true);
    expect(suite.steps.map((s) => s.label)).toEqual(["suite 1 of 2", "suite 2 of 2"]);
    expect(rows.map((r) => r.label)).toContain("x");
    expect(rows.map((r) => r.label)).toContain("y");
  });

  it("lists a queued landing's lander steps alone", () => {
    expect(drawn(list([]))).toEqual(["Rebase onto main", "Every landing", "| Fast-forward main", "Push to GitHub"]);
  });
});
