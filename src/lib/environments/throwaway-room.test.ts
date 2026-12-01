import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";
import { bytesOf, cpuMillisOf, podRequests } from "../../../cell-agent/agent.mts";
import { vclusterValues } from "../../../cell-agent/templates.mts";
import type { RoomResources } from "../cells/types";
import { addResources, NO_RESOURCES } from "./room-resources";

/**
 * A Do's throwaway environment of afk (env do-*: a pinned copy or a Do's
 * own) holds no managed disk (AFK-8179): its home, its Postgres and its slim
 * cell's sessions' disks are emptyDirs on the node, each asked for as
 * ephemeral-storage, while integration keeps its claims. The hub judges a
 * copy by `throwaway.room`, which must be what its pods ask.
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

/** The chart's objects, rendered for environment `env`. */
function rendered(env: string): Record<string, any>[] {
  const out = execFileSync(
    "helm",
    [
      "template",
      "afk-integration",
      path.join(ROOT, "deploy/integration/chart"),
      "-n",
      `devsquad-afk-${env}`,
      ...[`env=${env}`, "image=hub", "host=integration-afk.cell.afk.example.com", "gateway.name=cell", "gateway.namespace=cell", "cell.runner=runner", "cell.toolchain.image=toolchain", "installWait=25"].flatMap((s) => ["--set", s]),
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return parseAllDocuments(out)
    .map((d) => d.toJS())
    .filter(Boolean);
}

const workload = (objects: Record<string, any>[], name: string) => objects.find((o) => o.metadata?.name === name && o.spec?.template)!;
const claims = (objects: Record<string, any>[]) => [
  ...objects.filter((o) => o.kind === "PersistentVolumeClaim").map((o) => o.metadata.name),
  ...objects.flatMap((o) => (o.spec?.volumeClaimTemplates ?? []).map((t: Record<string, any>) => `${o.metadata.name}/${t.metadata.name}`)),
];
const sessionsOf = (objects: Record<string, any>[]) =>
  JSON.parse(workload(objects, "afk-cell-agent").spec.template.spec.containers.find((c: any) => c.name === "agent").env.find((e: any) => e.name === "CELL_SESSIONS").value);

/**
 * What a throwaway's pods ask that the chart doesn't render, as the copy
 * do-copy-5ff6903-824d's pods asked at 09:50 UTC on 18 Nov 2026: the
 * virtual cluster's syncer at the agent's values, with the vcluster chart's
 * own 1Gi of ephemeral-storage; its CoreDNS; and agent-sandbox's
 * controller, from the release manifest.
 */
function outsideTheChart(): RoomResources {
  const syncer = vclusterValues({ environments: { vcluster: { version: "unpinned" } } } as never, undefined, { throwaway: true }).controlPlane.statefulSet.resources.requests;
  return [
    { cpuMillis: cpuMillisOf(syncer.cpu), memoryBytes: bytesOf(syncer.memory), diskBytes: bytesOf("1Gi") },
    { cpuMillis: 20, memoryBytes: bytesOf("64Mi"), diskBytes: 0 },
    { cpuMillis: 100, memoryBytes: bytesOf("128Mi"), diskBytes: 0 },
  ].reduce(addResources, NO_RESOURCES);
}

describe.skipIf(!helm)("a Do's throwaway environment of afk (AFK-8179)", () => {
  // Rendered once the suite runs, never at collection, where a skipped describe's body still runs.
  let copy: Record<string, any>[] = [];
  let integration: Record<string, any>[] = [];
  let values: Record<string, any> = {};
  beforeAll(() => {
    copy = rendered("do-copy-0be3eff-1a09");
    integration = rendered("integration");
    values = parse(readFileSync(path.join(ROOT, "deploy/integration/chart/values.yaml"), "utf8"));
  });

  it("keeps integration's home and Postgres on managed disks, and its sessions' disks claims", () => {
    expect(claims(integration).sort()).toEqual(["afk-integration-home", "afk-integration-pg/data"]);
    expect(sessionsOf(integration).local).toBeUndefined();
    expect(workload(integration, "afk-hub").spec.template.metadata.annotations).toBeUndefined();
  });

  it("gives a copy or a Do's own environment no claim: its home, Postgres and sessions' disks on the node, each asked for", () => {
    for (const objects of [copy, rendered("do-afk-8179")]) {
      expect(claims(objects)).toEqual([]);
      const hub = workload(objects, "afk-hub").spec.template;
      expect(hub.spec.volumes.find((v: any) => v.name === "home")).toEqual({ name: "home", emptyDir: { sizeLimit: values.throwaway.home } });
      expect(hub.spec.containers.find((c: any) => c.name === "afk").resources.requests["ephemeral-storage"]).toBe(values.throwaway.home);
      expect(hub.metadata.annotations["cluster-autoscaler.kubernetes.io/safe-to-evict"]).toBe("false");
      const pg = workload(objects, "afk-integration-pg").spec.template;
      expect(pg.spec.volumes.find((v: any) => v.name === "data")).toEqual({ name: "data", emptyDir: { sizeLimit: values.throwaway.postgres } });
      expect(pg.spec.containers[0].resources.requests["ephemeral-storage"]).toBe(values.throwaway.postgres);
      expect(pg.metadata.annotations["cluster-autoscaler.kubernetes.io/safe-to-evict"]).toBe("false");
      expect(sessionsOf(objects)).toMatchObject({ local: true, disk: values.throwaway.sessionDisk });
    }
  });

  it("says in throwaway.room what a copy's pods ask, as the hub judges a copy by it", () => {
    // A container naming no request takes the cell's LimitRange default (`clientManifests`), as integration's do.
    const defaulted = (c: Record<string, any>) => ({ ...c, resources: { ...c.resources, requests: c.resources?.requests ?? { cpu: "100m", memory: "128Mi" } } });
    const pods = copy
      .filter((o) => o.spec?.template?.spec && !o.metadata?.annotations?.["helm.sh/hook"])
      .map((o) => o.spec.template.spec)
      .map((spec) => podRequests({ spec: { ...spec, containers: spec.containers.map(defaulted), initContainers: (spec.initContainers ?? []).map(defaulted) } }));
    const asked = [...pods, outsideTheChart()].reduce(addResources, NO_RESOURCES);
    const room = values.throwaway.room;
    expect({ cpuMillis: cpuMillisOf(room.cpu), memoryBytes: bytesOf(room.memory), diskBytes: bytesOf(room.disk) }).toEqual(asked);
  });
});
