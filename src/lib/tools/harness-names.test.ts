import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DECLARED_TOOL_CARD, DELIVERY_TOOL, DRAFTED_TODO_CARD, OPS_POLICY_TOOL, REPO_GUARDS_CARD, UPSTREAM_ISSUE_CARD } from "@/lib/transcript";
import { everySurface } from "./whole-catalogue";

const SRC = resolve(__dirname, "../..");

/**
 * The names under the harness prefix that are no tool: the cards a write
 * parks on (named so nothing reads them as the CLI's own), and a retired
 * card the source still explains.
 */
const NOT_TOOLS = new Set(
  [OPS_POLICY_TOOL, DECLARED_TOOL_CARD, DELIVERY_TOOL, DRAFTED_TODO_CARD, REPO_GUARDS_CARD, UPSTREAM_ISSUE_CARD, "mcp__harness__production_action"].map((n) =>
    n.slice("mcp__harness__".length),
  ),
);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [path] : [];
  });
}

/**
 * AFK-1110: a briefing, a rule or a card that names `mcp__harness__x` names
 * a tool some surface serves — the drift that left `present` in a role's
 * briefing after the tool was retired (AFK-1119).
 */
describe("every harness tool the source names", () => {
  it("is served on some surface", async () => {
    const served = new Set((await everySurface()).map(({ tool }) => tool.name));
    const unserved: string[] = [];
    for (const path of sources(SRC)) {
      for (const [, name] of readFileSync(path, "utf8").matchAll(/mcp__harness__([a-z_]+)/g)) {
        if (!served.has(name) && !NOT_TOOLS.has(name)) unserved.push(`${relative(SRC, path)}: ${name}`);
      }
    }
    expect(unserved).toEqual([]);
  });
});
