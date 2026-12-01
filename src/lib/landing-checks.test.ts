import { describe, expect, it } from "vitest";
import { parseChecks } from "./checks";
import { afterHandBack, gatingChecks, landingGroups } from "./landing-checks";

/** afk's own shape in small: a check that hands back, a suite, and a guard that needs a pool. */
const file = parseChecks(
  [
    "image: alpine:3",
    "checks:",
    "  pool: { run: make pool }",
    "  guards: { run: run guards, needs: [pool] }",
    '  copies: { run: regenerate, hands_back: [gen, "!gen/keep/**"] }',
    "  after-copies: { run: read gen, needs: [copies] }",
    "  suite: { run: run suite }",
  ].join("\n"),
);
const checks = gatingChecks(file);
const all = new Set(checks.map((c) => c.name));
const names = (cs: { name: string }[]) => cs.map((c) => c.name);

describe("what a landing keeps once the candidate ahead gained its hand-back commit (AFK-7991)", () => {
  const handed = { checks: ["copies"], paths: ["gen/out.txt"] };

  it("runs again only the checks the commit names and those that need them, and keeps the rest", () => {
    const after = afterHandBack(checks, handed, ["gen/out.txt"], all)!;
    expect(names(after.run)).toEqual(["copies", "after-copies"]);
    expect(names(after.kept)).toEqual(["pool", "guards", "suite"]);
  });

  it("runs again a check that didn't pass, with what it needs", () => {
    const after = afterHandBack(checks, handed, ["gen/out.txt"], new Set(["pool", "copies", "after-copies", "suite"]))!;
    expect(names(after.run)).toEqual(["pool", "guards", "copies", "after-copies"]);
    expect(names(after.kept)).toEqual(["suite"]);
  });

  it("runs everything again where the landing's tree moved outside what was handed back", () => {
    expect(afterHandBack(checks, handed, ["gen/out.txt", "src/a.ts"], all)).toBeNull();
  });

  it("keeps them where the tree moved by other files its check owns, as a hand-back of its own on the way does", () => {
    expect(names(afterHandBack(checks, handed, ["gen/out.txt", "gen/more.txt"], all)!.kept)).toEqual(["pool", "guards", "suite"]);
    expect(afterHandBack(checks, handed, ["gen/keep/a.txt"], all)).toBeNull();
  });

  it("runs everything again where the commit changes a path outside its check's hands_back", () => {
    expect(afterHandBack(checks, { checks: ["copies"], paths: ["gen/keep/a.txt"] }, ["gen/keep/a.txt"], all)).toBeNull();
    expect(afterHandBack(checks, { checks: ["copies"], paths: ["elsewhere.txt"] }, [], all)).toBeNull();
  });

  it("runs everything again where the commit names a check that declares no hands_back, or none of this landing's", () => {
    expect(afterHandBack(checks, { checks: ["suite"], paths: ["gen/out.txt"] }, ["gen/out.txt"], all)).toBeNull();
    expect(afterHandBack(checks, { checks: ["gone"], paths: ["gen/out.txt"] }, ["gen/out.txt"], all)).toBeNull();
  });

  it("keeps everything but the named checks where the tree didn't move at all", () => {
    expect(names(afterHandBack(checks, handed, [], all)!.run)).toEqual(["copies", "after-copies"]);
  });
});

describe("a landing's two runs of checks, where the branch changes the file (AFK-9937)", () => {
  const base = parseChecks(
    [
      "image: alpine:3",
      "checks:",
      "  pool: { run: make pool, pod: quick }",
      "  guards: { run: run guards, needs: [pool], pod: quick }",
      "  suite: run suite",
      '  copies: { run: regenerate, hands_back: [gen, "!gen/keep/**"] }',
      "",
    ].join("\n"),
  );
  const groupsOf = (branch: string) => {
    const g = landingGroups(base, parseChecks(branch));
    if ("refused" in g) throw new Error(g.refused);
    return g;
  };

  it("runs a dropped check and its needs as main declares them, renamed with their needs and pod, handing nothing back", () => {
    const g = groupsOf("image: alpine:3\nchecks:\n  pool: make pool\n  suite: run suite\n  copies: { run: regenerate, hands_back: [gen] }\n");
    expect(g.floor!.checks.map((c) => [c.name, c.declared, c.needs, c.pod, c.handsBack])).toEqual([
      ["pool.main", "pool", [], "quick.main", null],
      ["guards.main", "guards", ["pool.main"], "quick.main", null],
    ]);
    expect(g.changed).toEqual({ added: [], changed: ["pool", "copies"], dropped: ["guards"] });
    // The branch's checks, each bound to main's hands_back for it.
    expect(g.branch.checks.find((c) => c.name === "copies")!.handsBack).toEqual(["gen", "!gen/keep/**"]);
  });

  it("runs no floor where the branch drops no gating check, and hands back nothing from a check main doesn't declare", () => {
    const g = groupsOf("image: alpine:3\nchecks:\n  pool: make pool\n  guards: { run: run guards, needs: [pool] }\n  suite: run suite\n  copies: { run: regenerate, hands_back: [gen] }\n  fresh: { run: regenerate, hands_back: [gen] }\n");
    expect(g.floor).toBeNull();
    expect(g.branch.checks.find((c) => c.name === "fresh")!.handsBack).toBeNull();
    expect(g.changed.added).toEqual(["fresh"]);
  });

  it("counts a change to the default image, env, setup or keep as changing each check it reaches", () => {
    const same = "checks:\n  pool: { run: make pool, pod: quick }\n  guards: { run: run guards, needs: [pool], pod: quick }\n  suite: run suite\n  copies: { run: regenerate, hands_back: [gen, \"!gen/keep/**\"] }\n";
    expect(groupsOf(`image: alpine:3\n${same}`).changed).toEqual({ added: [], changed: [], dropped: [] });
    expect(groupsOf(`image: busybox:1\n${same}`).changed.changed).toEqual(["pool", "guards", "suite", "copies"]);
    expect(groupsOf(`image: alpine:3\nenv: { A: b }\n${same}`).changed.changed).toHaveLength(4);
  });

  it("lists each pull only the branch's file makes, keyed with its check's arch, as the change's (AFK-10003)", () => {
    const main = parseChecks("image: alpine:3\nsetup: [echo hi]\nchecks:\n  suite: { run: run suite, services: { db: { image: postgres:16 } } }\n  arm: { run: run arm, image: node:24, arch: arm64 }\n  built: { run: run built, build: { dockerfile: Dockerfile } }\n");
    const images = (branch: string) => {
      const g = landingGroups(main, parseChecks(branch));
      if ("refused" in g) throw new Error(g.refused);
      return g.images;
    };
    // Every image main's file declares, wherever the branch moves it, is main's: none is the change's.
    expect(images("image: alpine:3\nsetup: [echo hi]\nchecks:\n  other: { run: run other, services: { cache: { image: postgres:16 } } }\n  arm: { run: run arm, image: node:24, arch: arm64 }\n")).toEqual([]);
    // A new tag, a new default image setup runs in, and a new service image are the branch's.
    expect(images("image: alpine:3.20\nsetup: [echo hi]\nchecks:\n  suite: { run: run suite, image: alpine:3, services: { db: { image: postgres:17 } } }\n")).toEqual([
      { image: "alpine:3.20", arch: null },
      { image: "postgres:17", arch: null },
    ]);
    // The same image on another arch is another pull, and so the change's; a build names no image.
    expect(images("image: alpine:3\nsetup: [echo hi]\nchecks:\n  arm: { run: run arm, image: node:24 }\n  suite: { run: run suite, arch: amd64 }\n  built: { run: run built, build: { dockerfile: Dockerfile.two } }\n")).toEqual([
      { image: "node:24", arch: null },
      { image: "alpine:3", arch: "amd64" },
    ]);
  });

  it("refuses a branch declaring a floor's name, or a floor name past what a cell takes", () => {
    expect(landingGroups(base, parseChecks("image: alpine:3\nchecks:\n  pool: make pool\n  suite: run suite\n  guards.main: x\n  copies: regenerate\n"))).toMatchObject({ refused: expect.stringMatching(/^it declares guards\.main/) });
    const long = "x".repeat(97);
    expect(landingGroups(parseChecks(`image: alpine:3\nchecks:\n  ${long}: run it\n`), parseChecks("image: alpine:3\nchecks:\n  other: run it\n"))).toMatchObject({ refused: expect.stringMatching(/passes the 100 characters a cell takes$/) });
  });
});
