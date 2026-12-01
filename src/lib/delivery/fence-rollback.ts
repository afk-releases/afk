import type { DeliveryTarget } from "../domain/releases";
import { CELL_SCRIPT } from "./candidates";

/**
 * A cell fence's rollback that can't render (AFK-7419). A fence delivery
 * renders the cell's values at its version under the afk-cell chart the
 * live hub names (deploy/cell/install.sh), never under the chart that
 * version last ran with, so a chart that has since come to require a value
 * refuses every fence version from before it. Where the evaluation of a
 * rollback to a version the target ran before dies on Helm refusing that
 * render, the delivery is refused rather than failed: a retry renders the
 * same values under the same chart, and the way back is a commit on main
 * that reverts the change, delivered through the chain. Anything else the
 * diff dies on (a lost port-forward to the hub's Zot, a chart pull, the
 * cell running another chart) stays a failure, since a retry can pass it.
 */

/** Whether a target installs a cell's fence. */
export function isCellFence(target: Pick<DeliveryTarget, "spec">): boolean {
  return target.spec.kind === "helm" && target.spec.script.trim().split(/\s+/)[0] === CELL_SCRIPT;
}

// Helm's own refusals of a chart's render: a template's `fail` or a function erroring, a template that can't be
// read, and values the chart's schema refuses. Each starts a line of Helm's stderr.
const HELM_RENDER = /^Error: (?:execution error at \(afk-cell\/templates\/|template: |values don't meet the specifications of the schema)/;

/** Helm's refusal of the render in a script's output, as Helm printed it, or null where the script died of something else. */
export function helmRenderRefusal(output: string): string | null {
  const lines = output.split("\n");
  const at = lines.findIndex((l) => HELM_RENDER.test(l.trim()));
  if (at < 0) return null;
  // A schema's refusal lists what it refused on the lines after, up to a blank one.
  const end = lines.findIndex((l, i) => i > at && l.trim() === "");
  return lines
    .slice(at, end < 0 ? undefined : end)
    .map((l) => l.trim())
    .join(" ");
}

// Below candidates.ts, which this module imports, so afk-holds.ts reads it too (AFK-11285).
export { renderedChart } from "./rendered-chart";

/** Why a fence's rollback is refused, naming the chart, Helm's line and the way back through the chain. */
export function fenceRollbackRefusal(o: { target: string; version: string; runs: string; chart: string | null; helm: string; before: string[] }): string {
  const short = (sha: string) => sha.slice(0, 7);
  const chart = o.chart ? `afk-cell ${o.chart}` : "the afk-cell chart";
  const to = [...o.before, o.target].join(", then to ");
  return [
    `a rollback of ${o.target} to ${short(o.version)}, which it ran before, can't render under ${chart}, the chart the live hub names: ${o.helm}.`,
    `${short(o.version)}'s values are from before that chart required them, so no retry renders them.`,
    `The way back is a commit on main that reverts what ${o.target}'s newest delivery (${short(o.runs)}) changed, keeping the values ${chart} requires, delivered to ${to}.`,
  ].join(" ");
}
