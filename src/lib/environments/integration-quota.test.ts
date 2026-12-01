import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";
import { bytesOf } from "../../../cell-agent/agent.mts";
import { quotaOf, vclusterValues } from "../../../cell-agent/templates.mts";

/**
 * afk-integration's slim cell admits only what its namespace's quota holds
 * (AFK-3051). Its pods all run in the environment's namespace, under the
 * client quota afk's cell chart gives by default, so integration's own pods,
 * its slim cell's whole session budget and the reserve beside it must fit
 * inside that quota. The reserve counts on top: the hub counts only
 * sessions' Sandboxes, so a cold conversation may take the whole budget
 * while a warm pod still stands.
 */

// The chart, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");
const MiB = 1024 ** 2;

/** The cell chart's defaults: integration deploys under them. */
const CELL_VALUES = parse(readFileSync(path.join(ROOT, "deploy/cell/chart/values.yaml"), "utf8"));

/** What the cell's LimitRange gives a container that names no memory request (`clientLimits`, AFK-8992). */
const DEFAULT_REQUEST = bytesOf(CELL_VALUES.clientLimits.defaultRequest.memory);

/**
 * Integration's pods the chart doesn't render, as `kubectl get resourcequota
 * afk-cell -n devsquad-afk-integration` counted them at 08:50 UTC on 27 Oct
 * 2026: the virtual cluster's control plane, at the values the agent gives it;
 * its CoreDNS, at the vcluster chart's own request; and agent-sandbox's
 * controller, installed inside it from the release manifest, which names none.
 */
function outsideTheChart(): number {
  const plane = vclusterValues({ environments: { vcluster: { version: "unpinned" } } } as never).controlPlane.statefulSet.resources.requests.memory;
  return bytesOf(plane) + bytesOf("64Mi") + DEFAULT_REQUEST;
}

/** A pod's memory request as a quota counts it: its containers' sum, or its largest init container where that is more. */
function podRequest(spec: { initContainers?: any[]; containers: any[] }): number {
  const of = (c: any) => (c.resources?.requests?.memory ? bytesOf(c.resources.requests.memory) : DEFAULT_REQUEST);
  return Math.max(spec.containers.reduce((n, c) => n + of(c), 0), ...(spec.initContainers ?? []).map(of));
}

/** The chart's long-lived pods, rendered at the values the environment deploys with: hooks run and go. */
function chartPods(): number {
  const out = execFileSync(
    "helm",
    [
      "template",
      "afk-integration",
      path.join(ROOT, "deploy/integration/chart"),
      "-n",
      "devsquad-afk-integration",
      ...["image=hub", "host=integration-afk.cell.afk.example.com", "gateway.name=cell", "gateway.namespace=cell", "cell.runner=runner", "cell.toolchain.image=toolchain", "installWait=25"].flatMap((s) => ["--set", s]),
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return parseAllDocuments(out)
    .map((d) => d.toJS())
    .filter((d) => d?.spec?.template?.spec && !d.metadata?.annotations?.["helm.sh/hook"])
    .reduce((n, d) => n + (d.spec.replicas ?? 1) * podRequest(d.spec.template.spec), 0);
}

describe.skipIf(!helm)("afk-integration's namespace (AFK-3051)", () => {
  // An environment's quota (AFK-8992): its own where the chart names one, else `clientQuota`.
  const quota = bytesOf(quotaOf({ quota: CELL_VALUES.clientQuota, quotas: CELL_VALUES.clientQuotas }, "environments")["requests.memory"]);
  const { sessions } = parse(readFileSync(path.join(ROOT, "deploy/integration/chart/values.yaml"), "utf8")).cell;

  it("holds integration's own pods, its slim cell's budget and the reserve beside it inside the quota", () => {
    const own = chartPods() + outsideTheChart();
    expect(own / MiB).toBe(1984);
    expect((own + bytesOf(sessions.memory) + bytesOf(sessions.reserve)) / MiB).toBeLessThanOrEqual(quota / MiB);
  });

  it("admits two of the fixture board's Dos at once beside the warm pod", () => {
    const sizes = parse(readFileSync(path.join(ROOT, "deploy/integration/chart/values.yaml"), "utf8")).cell.sessionSizes;
    const doBytes = Math.max(...Object.values(sizes).map((s: any) => s.do.memoryBytes));
    expect(bytesOf(sessions.memory) - bytesOf(sessions.reserve)).toBeGreaterThanOrEqual(2 * doBytes);
  });
});
