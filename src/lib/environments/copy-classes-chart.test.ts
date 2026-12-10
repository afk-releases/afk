import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { priorityClass, sessionClass, vclusterValues } from "../../../cell-agent/templates.mts";
import { helmTemplate } from "../delivery/helm-template.fixture";

/**
 * A copy's slim cell places its sessions by Kubernetes, as every cell does
 * (AFK-2631), so its agent names a class on each session pod, and the
 * virtual cluster refuses a pod whose class it lacks: afk's chart makes each
 * one the agent can name there, at the afk-cell chart's values.
 *
 * Each with no preemptionPolicy (AFK-11148): the copy's vcluster syncs a
 * session pod to the host with its class and priority blanked but its policy
 * kept, and the host's Priority admission, computing PreemptLowerPriority for
 * a pod with no class, refuses one whose virtual class said Never. Nothing
 * schedules inside the virtual cluster, so the policy there decides nothing.
 */

// The charts, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");

type Doc = { kind?: string; metadata?: { name?: string }; value?: number; preemptionPolicy?: string };

function classes(chart: string, sets: string[]): Map<string, Doc> {
  const out = helmTemplate(["template", "x", path.join(ROOT, chart), "-n", "x", ...sets.flatMap((s) => ["--set", s])]);
  const docs = parseAllDocuments(out).map((d) => d.toJS() as Doc | null);
  return new Map(docs.filter((d): d is Doc => d?.kind === "PriorityClass").map((d) => [d.metadata!.name!, d]));
}

const copyClasses = () => classes("deploy/integration/chart", ["env=do-copy-081d33c-3fa9", "image=hub", "host=h.example.com", "gateway.name=cell", "gateway.namespace=cell", "cell.runner=r", "cell.toolchain.image=t", "installWait=25"]);
const fenceClasses = () => classes("deploy/cell/chart", ["part=fence", "name=integration", "hub.machines=https://machines.example.com", "hub.join=https://join.example.com"]);

describe.skipIf(!helm)("a copy's session classes in afk's chart (AFK-2631)", () => {
  it("makes every class the slim cell's agent names on a session, at a cell's fence's value and with no policy for the host to refuse (AFK-11148)", () => {
    const copy = copyClasses();
    const fence = fenceClasses();
    const named = new Set<string>();
    for (const job of ["do", "explore", "verify", "tech_lead"])
      for (const person of [false, true])
        for (const verdict of [false, true])
          for (const incident of [false, true])
            for (const preempted of [0, 1, 2, 3, 5]) named.add(priorityClass({ cell: "integration", sessions: {} as never }, sessionClass(job, { person, verdict, preempted, incident })).priorityClassName!);
    expect(named.size).toBeGreaterThan(5);
    for (const name of named) {
      expect(copy.get(name), name).toBeDefined();
      expect(copy.get(name)!.value, name).toBe(fence.get(name)?.value);
      expect(copy.get(name)!.preemptionPolicy, name).toBeUndefined();
    }
  });

  it("sets no policy on any class it makes, where the fence's Do class evicts nobody (AFK-11148)", () => {
    const copy = copyClasses();
    const fence = fenceClasses();
    expect(fence.get("afk-cell-integration-do")?.preemptionPolicy).toBe("Never");
    expect([...copy.values()].filter((d) => d.preemptionPolicy !== undefined).map((d) => d.metadata?.name)).toEqual([]);
  });
});

describe("a copy's virtual cluster (AFK-11148)", () => {
  it("syncs no PriorityClass either way and names no class on a pod, so the host computes a synced pod's policy from no class", () => {
    const cfg = { cell: "devsquad", zotHost: "zot.example.test", mirrors: ["docker.io", "ghcr.io", "registry.k8s.io"], environments: { ingress: "gateway", gateway: { name: "environments", namespace: "afk-cell-devsquad" }, vcluster: { version: "0.37.3" } } };
    for (const v of [vclusterValues(cfg as never, "fixture-afk-do-copy"), vclusterValues(cfg as never, "fixture-afk-do-copy", { ownPolicies: true, egress: true, throwaway: true })]) {
      expect(v.sync.toHost.priorityClasses).toBeUndefined();
      expect(v.sync.fromHost.priorityClasses).toBeUndefined();
      expect(v.sync.toHost.pods.priorityClassName).toBeUndefined();
    }
  });
});
