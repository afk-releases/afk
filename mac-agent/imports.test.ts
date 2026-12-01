import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { entries, unnamedImports } from "../src/lib/node-imports.ts";

// The Mac agent's half of runner-imports.test.ts (AFK-2300), in its own suite
// so that the app's suite reads nothing under mac-agent/ (AFK-2436).
const ROOT = path.resolve(__dirname, "..");

describe("what node runs of the Mac agent names every module it loads (AFK-2300)", () => {
  it("gives each relative import its extension, and each file exists", () => {
    const { misses, seen } = unnamedImports(ROOT, entries(ROOT, ["mac-agent"]));
    expect(misses).toEqual([]);
    expect([...seen].some((f) => f.endsWith("mac-agent/agent.mts"))).toBe(true);
  });

  // The hub serves these by name, from its own checkout: agentSource() in
  // coordinator.ts, the mac.mjs route and next.config.ts's tracing. The app's
  // suite reads agent.mts only for its hash, so this is what holds a rename.
  it("keeps the files the hub serves by name", () => {
    for (const f of ["agent.mts", "mac.mjs"]) expect(existsSync(path.join(ROOT, "mac-agent", f))).toBe(true);
  });
});
