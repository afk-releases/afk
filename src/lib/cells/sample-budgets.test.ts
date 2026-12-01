import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { bytesOf } from "../../../cell-agent/agent.mts";
import { SESSION_SIZES } from "./sessions";

/**
 * Every installation sample's cell (examples/<pack>/cells/<cell>) can
 * start a Do (AFK-6115). The hub admits a Do only where the cell's budget,
 * less its reserve, holds it, so a sample at 4Gi beside the 1536Mi reserve
 * started none, and a profile grown past a sample's budget fails here first.
 */

const EXAMPLES = path.resolve(__dirname, "../../../examples");
const MiB = 1024 * 1024;
const largest = Math.max(...Object.values(SESSION_SIZES).map((s) => s.memoryBytes));

/** The room the hub leaves a Do: the budget less the reserve, as `fits` reads it. */
function doRoom(values: { sessions?: { memory?: string; reserve?: string } }): number {
  const { memory, reserve = "1536Mi" } = values.sessions ?? {};
  return memory ? bytesOf(memory) - bytesOf(reserve) : 0;
}

const samples = readdirSync(EXAMPLES).flatMap((pack) => {
  const cells = path.join(EXAMPLES, pack, "cells");
  try {
    return readdirSync(cells).map((cell) => path.join(cells, cell, "values.yaml"));
  } catch {
    return [];
  }
});

describe("the installation samples' session budgets", () => {
  it("finds both packs' cells", () => {
    expect(samples.map((p) => path.relative(EXAMPLES, p))).toEqual(expect.arrayContaining(["aws/cells/example/values.yaml", "azure/cells/example/values.yaml"]));
  });

  it.each(samples.map((p) => [path.relative(EXAMPLES, p), p]))("%s holds the largest job profile beside its reserve", (_, p) => {
    const room = doRoom(parse(readFileSync(p, "utf8")));
    expect(room / MiB, `budget less reserve, in MiB, against ${largest / MiB}MiB`).toBeGreaterThanOrEqual(largest / MiB);
  });

  it("refuses the 4Gi the samples once had", () => {
    expect(doRoom({ sessions: { memory: "4Gi", reserve: "1536Mi" } })).toBeLessThan(largest);
    expect(doRoom({ sessions: { memory: "6144Mi", reserve: "1536Mi" } })).toBe(largest);
  });
});
