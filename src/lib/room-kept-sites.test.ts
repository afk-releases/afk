import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Which callers ask for room kept (AFK-12491, its plan's Derived 7). Room
 * kept is an option, and every caller that doesn't pass it picks and wakes
 * as before, so this holds the set of sites that pass it to what the plan
 * names, and names each caller that keeps today's pick or `wakeHeld`:
 *
 * - **The fit** (`room` on `pickForSession`, `accountForSession`, a pool's
 *   `pickAt` or `pickFrom`): the spawn and revive in `session-runner.ts`,
 *   `markHolds`, `offOldAccount`; and, to decide a wait, `wakeHeld`, the
 *   ready sweep's `roomFitOf`, the pick inside `pickForSession` itself, the
 *   pool route's New work line and the backtest's reservation.
 * - **`wakeHeld` and `startsHeld`** take room only where a third (or
 *   fourth) argument says so: `wakeRoleNow` and `reach`. A routed question's
 *   check (`question-routes.ts`) passes none.
 * - **`waitsForRoom`** is set by the work review alone; every other reach
 *   with `waitsForPool` (held answers, the origin-answers sweep, the
 *   found-work offer) keeps today's `wakeHeld`.
 * - **`finding: true`** marks the vulnerability monitor's wake, and the
 *   alert poll passes no `scheduled` at all.
 *
 * What it misses, so a Verify reads for them: an option built elsewhere and
 * spread in, and a caller reaching the pick through a function this file
 * doesn't name.
 */

const ROOT = path.resolve(__dirname, "../..");

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(path.join(ROOT, dir))) {
    const rel = path.join(dir, name);
    if (statSync(path.join(ROOT, rel)).isDirectory()) out.push(...sources(rel));
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$|-testing\.ts$/.test(name)) out.push(rel);
  }
  return out;
}

const FILES = sources("src").map((rel) => ({ rel, sf: ts.createSourceFile(rel, readFileSync(path.join(ROOT, rel), "utf8"), ts.ScriptTarget.Latest, true) }));

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  node.forEachChild((c) => walk(c, visit));
}

const calleeName = (call: ts.CallExpression): string | null =>
  ts.isIdentifier(call.expression) ? call.expression.text : ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : null;

const nameOf = (name: ts.PropertyName | undefined): string | null => (name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : null);
const propNames = (o: ts.ObjectLiteralExpression): string[] => o.properties.flatMap((p) => nameOf(p.name) ?? []);

/** Every call and every object literal in `src`, read in one walk as the file loads, so each case only filters them. */
const CALLS: { rel: string; call: ts.CallExpression }[] = [];
const LITERALS: { rel: string; props: string[] }[] = [];
for (const { rel, sf } of FILES) {
  walk(sf, (n) => {
    if (ts.isCallExpression(n)) CALLS.push({ rel, call: n });
    if (ts.isObjectLiteralExpression(n)) LITERALS.push({ rel, props: propNames(n) });
  });
}

/** Each site's file, for calls of `names` matching `when`. */
function sites(names: string[], when: (call: ts.CallExpression) => boolean): string[] {
  return CALLS.filter(({ call }) => names.includes(calleeName(call) ?? "") && when(call)).map(({ rel }) => rel).sort();
}

const asksRoom = (call: ts.CallExpression) => call.arguments.some((a) => ts.isObjectLiteralExpression(a) && propNames(a).includes("room"));

/** Every object literal in `src` holding `prop`, with the file and its properties. */
function literalsWith(prop: string): { rel: string; props: string[] }[] {
  return LITERALS.filter((l) => l.props.includes(prop));
}

describe("the callers that ask for room kept (AFK-12491)", () => {
  it("asks for the fit only at the spawn, a usage window's mark, the move off an old account and the places that decide a wait", () => {
    expect(sites(["pickForSession", "accountForSession", "pickAt", "pickFrom"], asksRoom)).toEqual([
      "src/app/api/pools/route.ts",
      "src/lib/limit-marks.ts",
      "src/lib/pick-replay/reservation.ts",
      "src/lib/ready-sweep.ts",
      "src/lib/role-wakes.ts",
      "src/lib/session-accounts.ts",
      "src/lib/session-pick.ts",
      "src/lib/session-runner.ts",
    ]);
  });

  it("keeps today's pick at every other caller: afk's own calls, the cleared rests, research and the level's pick", () => {
    const plain = sites(["pickForSession", "accountForSession", "pickAtLevel", "accountAtLevel", "leadAccountAt"], (c) => !asksRoom(c));
    for (const rel of ["src/lib/session-pick.ts", "src/lib/ready-sweep.ts", "src/lib/research/research.ts"]) expect(plain).toContain(rel);
  });

  it("asks wakeHeld and startsHeld for room only from wakeRoleNow and reach, and never from a routed question's check", () => {
    const withRoom = (call: ts.CallExpression) => call.arguments.length >= (calleeName(call) === "startsHeld" ? 4 : 3);
    expect(sites(["wakeHeld", "startsHeld"], withRoom)).toEqual(["src/lib/reach-run.ts", "src/lib/reach-run.ts", "src/lib/role-wakes.ts", "src/lib/role-wakes.ts"]);
    expect(sites(["wakeHeld", "startsHeld"], (c) => !withRoom(c))).toEqual(["src/lib/question-routes.ts", "src/lib/question-routes.ts"]);
  });

  it("sets waitsForRoom only on the work review's reach, so held answers, the origin-answers sweep and the found-work offer keep today's wakeHeld", () => {
    const pools = literalsWith("waitsForPool").filter((l) => l.props.includes("waitsForRoom"));
    expect(pools.map((l) => l.rel)).toEqual(["src/lib/filer-reach.ts"]);
    const kept = literalsWith("waitsForPool").filter((l) => !l.props.includes("waitsForRoom")).map((l) => l.rel);
    for (const rel of ["src/lib/held-answers.ts", "src/lib/answer-delivery.ts", "src/lib/filer-reach.ts"]) expect(kept).toContain(rel);
  });

  it("marks the vulnerability monitor's wake a finding's, and gives the alert poll's wakes no scheduled", () => {
    expect(literalsWith("finding").filter((l) => l.props.includes("scheduled")).map((l) => l.rel)).toEqual(["src/lib/vuln-monitor-sweep.ts"]);
    expect(literalsWith("scheduled").filter((l) => l.rel === "src/lib/alert-poll-sweep.ts")).toEqual([]);
  });

  it("marks the work review's notice to the product manager scheduled", () => {
    expect(literalsWith("untilPoolBack").filter((l) => l.rel === "src/lib/filer-reach.ts").map((l) => l.props.includes("scheduled"))).toEqual([true]);
  });
});
