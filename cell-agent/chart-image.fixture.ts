import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * The agent's image as a release stamps it into the afk-cell chart's values
 * (AFK-4677), at a release's length. A chart naming none renders no agent
 * (AFK-7337), so every test that renders the cell part stamps this first.
 */
export const STAND_IN_AGENT_IMAGE = `afk/agent:${"0".repeat(12)}@sha256:${"0".repeat(64)}`;

/** The chart copied at `chart` with its values' `agentImage` stamped, as `stampChartImage` in agent.mts stamps a release's. */
export function stampStandIn(chart: string, image = STAND_IN_AGENT_IMAGE): void {
  const file = path.join(chart, "values.yaml");
  const values = readFileSync(file, "utf8");
  if (!/^agentImage: ""$/m.test(values)) throw new Error(`${file} holds no empty agentImage line to stamp`);
  writeFileSync(file, values.replace(/^agentImage: ""$/m, `agentImage: "${image}"`));
}
