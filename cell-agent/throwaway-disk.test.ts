import { describe, expect, it } from "vitest";
import { readConfig, sessionSandbox, type SandboxArgs } from "./agent.mts";
import { isSyncerPod, tokensHeld, vclusterValues } from "./templates.mts";

/**
 * A Do's throwaway environment holds no managed disk (AFK-8179): its slim
 * cell's sessions keep their disk on the node (`sessions.local`), and the
 * virtual cluster's syncer keeps its store there too, while a cell's own
 * sessions and integration's syncer keep their claims.
 */

const env = {
  CELL_NAME: "integration",
  CELL_NAMESPACE: "afk-cell-integration",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.example.test",
  CELL_CLIENT_ROLE: "cluster-admin",
};
const sessions = { memory: "6Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "1Gi" };
const client = { id: "c1", slug: "personal", name: "Personal" };
const session = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
const args: SandboxArgs = {
  clientId: "c1",
  session,
  name: `s-${session}`.slice(0, 42),
  job: "do",
  product: "fixture",
  runnerImage: "afk/runner:689cdc740d75",
  toolchain: { image: "afk/default:689cdc740d75", uid: 1000, gid: 1000, path: "/usr/local/bin:/usr/bin:/bin" },
  resources: { requests: { cpu: "250m", memory: "2Gi" }, limits: { cpu: "2000m", memory: "2Gi" } },
  memoryBytes: 2 * 1024 ** 3,
  ticket: "afkboot.abcdefghijklmnopqrstuvwxyz012345",
};

describe("a session's disk in a throwaway environment's slim cell (AFK-8179)", () => {
  it("is an emptyDir of the sessions' disk, asked for as ephemeral-storage, with no claim", () => {
    const s = sessionSandbox(readConfig({ ...env, CELL_SESSIONS: JSON.stringify({ ...sessions, local: true }) }), client, args);
    expect(s.spec.volumeClaimTemplates).toEqual([]);
    const pod = s.spec.podTemplate.spec;
    expect(pod.volumes.find((v: { name: string }) => v.name === "disk")).toEqual({ name: "disk", emptyDir: { sizeLimit: "1Gi" } });
    const runner = pod.containers.find((c: { volumeMounts?: { name: string }[] }) => c.volumeMounts?.some((m) => m.name === "disk"));
    expect(runner.resources.requests).toEqual({ cpu: "250m", memory: "2Gi", "ephemeral-storage": "1Gi" });
  });

  it("keeps the autoscaler from draining its pod, whose disk would go with it (AFK-8293)", () => {
    const s = sessionSandbox(readConfig({ ...env, CELL_SESSIONS: JSON.stringify({ ...sessions, local: true }) }), client, args);
    expect(s.spec.podTemplate.metadata.annotations).toEqual({ "cluster-autoscaler.kubernetes.io/safe-to-evict": "false" });
  });

  it("stays a claim in any other cell", () => {
    const s = sessionSandbox(readConfig({ ...env, CELL_SESSIONS: JSON.stringify(sessions) }), client, args);
    expect(s.spec.volumeClaimTemplates).toEqual([expect.objectContaining({ metadata: expect.objectContaining({ name: "disk" }), spec: expect.objectContaining({ storageClassName: "managed-csi" }) })]);
    expect(s.spec.podTemplate.spec.volumes.some((v: { name: string }) => v.name === "disk")).toBe(false);
    expect(s.spec.podTemplate.metadata.annotations).toBeUndefined();
  });
});

describe("a throwaway environment's virtual cluster (AFK-8179)", () => {
  const cfg = { environments: { vcluster: { version: "unpinned" } } } as never;

  it("keeps the syncer's store on the node, and keeps the autoscaler off its pod, only where asked", () => {
    const set = vclusterValues(cfg, "ns", { throwaway: true }).controlPlane.statefulSet;
    expect(set.persistence).toEqual({ volumeClaim: { enabled: false }, dataVolume: [{ name: "data", emptyDir: { sizeLimit: "1Gi" } }] });
    expect(set.pods.annotations).toEqual({ "cluster-autoscaler.kubernetes.io/safe-to-evict": "false" });
    const kept = vclusterValues(cfg, "ns").controlPlane.statefulSet;
    expect(kept.persistence).toBeUndefined();
    expect(kept.pods).toBeUndefined();
  });

  it("finds the syncer whether a StatefulSet's or a Deployment's, never a pod synced from inside", () => {
    const deployment = { metadata: { name: "vcluster-7d9f8c6b5-x2x4p", labels: { app: "vcluster", release: "vcluster" } }, status: { startTime: "2026-11-18T06:00:05Z" } };
    const synced = { metadata: { name: "vcluster-x-afk-x-vcluster", labels: { app: "vcluster", "vcluster.loft.sh/managed-by": "vcluster" } } };
    expect(isSyncerPod({ metadata: { name: "vcluster-0" } })).toBe(true);
    expect(isSyncerPod(deployment)).toBe(true);
    expect(isSyncerPod(synced)).toBe(false);
    expect(tokensHeld([synced, deployment])).toEqual([]);
  });
});
