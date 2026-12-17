import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { parseInstallOutput } from "../src/lib/delivery/install-output";
import type { Kube } from "./agent.mts";
import { startKubeApi, type KubeApi } from "./kube-api.fixture.ts";

// afk-pg's replica restarter and slot keeper (AFK-14112) under their Roles
// and the keeper's own admission policy, as deploy/cluster-base/install.sh
// renders them for hub-bundle, applied to a real kube-apiserver at the cells'
// version and written to as each: a token the server mints for the rendered
// account, as afk's server mints one through the rendered minter Role. The
// Cluster CRD stands in for CloudNativePG's with typed spec fields of the
// same shape, so the policy reads typed objects as it does on the hub; no
// operator runs, so a pod or a Cluster is only stored.

const ROOT = path.join(__dirname, "..");
const RULE = "afk-pg's slot keeper may only turn Cluster afk-pg's HA replication slots off or on";
const CLUSTERS = "/apis/postgresql.cnpg.io/v1/namespaces/afk/clusters";
const PODS = "/api/v1/namespaces/afk/pods";
const RESTARTER = "afk-pg-restarter";
const KEEPER = "afk-pg-slot-keeper";
const FORBIDDEN = /403|forbidden/i;

type Doc = { apiVersion: string; kind: string; metadata: { name: string; namespace?: string }; rules?: unknown[]; subjects?: unknown[] };

/** What install.sh renders for `env`, run against stand-ins for kubectl, helm and curl. */
function rendered(env: string): Doc[] {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-pg-replica-tools-"));
  try {
    const stand = (name: string, body: string) => {
      writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}`);
      chmodSync(path.join(dir, name), 0o755);
    };
    stand("kubectl", "exit 0\n");
    stand("helm", "exit 0\n");
    stand("curl", "for a; do :; done; v=${a#*/download/}; echo \"        image: registry.k8s.io/agent-sandbox/agent-sandbox-controller:${v%%/*}\"\n");
    const inst = path.join(dir, "hub");
    mkdirSync(inst);
    writeFileSync(path.join(inst, "issuers.yaml"), "# the installation's own issuers\n");
    writeFileSync(path.join(inst, "hub.env"), `AFK_KUBE_CONTEXT=fixture\nAFK_CLUSTER_ISSUERS=issuers.yaml\n${env}`);
    const r = spawnSync("bash", [path.join(ROOT, "deploy/cluster-base/install.sh"), inst], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, AFK_DELIVERY_MODE: "diff", AFK_DELIVERY_ID: "hub-bundle@test" },
    });
    if (r.status !== 0) throw new Error(`install.sh exited ${r.status}: ${r.stderr}`);
    return parseInstallOutput(r.stdout).blocks.flatMap((b) => parseAllDocuments(b.stream).map((d) => d.toJS() as Doc)).filter(Boolean);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const HUB_ENV = "AFK_DELIVERERS_MINTED=true\nAFK_DELIVERER_TOKENS=false\nAFK_PG_REPLICA_TOOLS=true\n";
const ours = (docs: Doc[]) => docs.filter((d) => [RESTARTER, KEEPER].some((n) => d.metadata?.name?.startsWith(n) || d.metadata?.namespace === n));

/** Where a rendered object is created: its kind's collection. */
const AT: Record<string, (d: Doc) => string> = {
  Namespace: () => "/api/v1/namespaces",
  ServiceAccount: (d) => `/api/v1/namespaces/${d.metadata.namespace}/serviceaccounts`,
  Role: (d) => `/apis/rbac.authorization.k8s.io/v1/namespaces/${d.metadata.namespace}/roles`,
  RoleBinding: (d) => `/apis/rbac.authorization.k8s.io/v1/namespaces/${d.metadata.namespace}/rolebindings`,
  ValidatingAdmissionPolicy: () => "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies",
  ValidatingAdmissionPolicyBinding: () => "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicybindings",
};

const str = { type: "string" };
const obj = (properties: Record<string, unknown>) => ({ type: "object", properties });

/** CloudNativePG's Cluster CRD as v1.30.2 shapes the fields this touches: typed objects, so the policy reads them as on the hub. */
const CRD = {
  apiVersion: "apiextensions.k8s.io/v1",
  kind: "CustomResourceDefinition",
  metadata: { name: "clusters.postgresql.cnpg.io" },
  spec: {
    group: "postgresql.cnpg.io",
    names: { kind: "Cluster", listKind: "ClusterList", plural: "clusters", singular: "cluster" },
    scope: "Namespaced",
    versions: [
      {
        name: "v1",
        served: true,
        storage: true,
        subresources: { status: {} },
        schema: {
          openAPIV3Schema: {
            type: "object",
            properties: {
              apiVersion: str,
              kind: str,
              metadata: { type: "object" },
              spec: obj({
                instances: { type: "integer" },
                imageName: str,
                primaryUpdateMethod: str,
                enablePDB: { type: "boolean" },
                storage: obj({ size: str, storageClass: str }),
                walStorage: obj({ size: str, storageClass: str }),
                postgresql: obj({ parameters: { type: "object", additionalProperties: str }, pg_hba: { type: "array", items: str } }),
                replicationSlots: obj({
                  highAvailability: obj({ enabled: { type: "boolean" }, slotPrefix: str, synchronizeReplicas: obj({ enabled: { type: "boolean" } }) }),
                  synchronizeReplicas: obj({ enabled: { type: "boolean" }, excludePatterns: { type: "array", items: str } }),
                  updateInterval: { type: "integer" },
                }),
                managed: obj({ roles: { type: "array", items: obj({ name: str, login: { type: "boolean" }, replication: { type: "boolean" }, superuser: { type: "boolean" } }) } }),
              }),
              status: obj({ currentPrimary: str, targetPrimary: str }),
            },
          },
        },
      },
    ],
  },
};

/** Cluster afk-pg as the hub has it, the operator's defaults filled. */
const AFK_PG = {
  apiVersion: "postgresql.cnpg.io/v1",
  kind: "Cluster",
  metadata: { name: "afk-pg", namespace: "afk", labels: { "app.kubernetes.io/name": "afk-hub" }, annotations: { "meta.helm.sh/release-name": "afk" } },
  spec: {
    instances: 2,
    imageName: "ghcr.io/cloudnative-pg/postgresql:18",
    primaryUpdateMethod: "switchover",
    storage: { size: "20Gi", storageClass: "managed-csi" },
    walStorage: { size: "32Gi", storageClass: "managed-csi" },
    postgresql: { parameters: { max_slot_wal_keep_size: "16384MB" }, pg_hba: ["hostnossl all all all reject"] },
    replicationSlots: { highAvailability: { enabled: true, slotPrefix: "_cnpg_" }, updateInterval: 30 },
  },
};

const pod = (name: string) => ({
  apiVersion: "v1",
  kind: "Pod",
  metadata: { name, namespace: "afk" },
  spec: { automountServiceAccountToken: false, containers: [{ name: "postgres", image: "ghcr.io/cloudnative-pg/postgresql:18" }] },
});

const AT_PG = `${CLUSTERS}/afk-pg`;
const ha = (enabled: boolean) => ({ spec: { replicationSlots: { highAvailability: { enabled } } } });

let api: KubeApi;
let restarter: Kube;
let keeper: Kube;

describe("afk-pg's replica tools as the bundle renders them (AFK-14112)", () => {
  it("renders on the hub each one's namespace, account, Role, binding and minter, the keeper's policy, and no token Secret", () => {
    const docs = ours(rendered(HUB_ENV));
    expect(docs.map((d) => `${d.kind}/${d.metadata.name}`).sort()).toEqual([
      "Namespace/afk-pg-restarter",
      "Namespace/afk-pg-slot-keeper",
      "Role/afk-pg-restarter",
      "Role/afk-pg-restarter-minter",
      "Role/afk-pg-slot-keeper",
      "Role/afk-pg-slot-keeper-minter",
      "RoleBinding/afk-pg-restarter",
      "RoleBinding/afk-pg-restarter-minter",
      "RoleBinding/afk-pg-slot-keeper",
      "RoleBinding/afk-pg-slot-keeper-minter",
      "ServiceAccount/afk-pg-restarter",
      "ServiceAccount/afk-pg-slot-keeper",
      "ValidatingAdmissionPolicy/afk-pg-slot-keeper",
      "ValidatingAdmissionPolicyBinding/afk-pg-slot-keeper",
    ]);
    const role = (name: string) => docs.find((d) => d.kind === "Role" && d.metadata.name === name)!;
    expect(role(RESTARTER)).toMatchObject({
      metadata: { namespace: "afk" },
      rules: [
        { apiGroups: [""], resources: ["pods"], resourceNames: ["afk-pg-1", "afk-pg-2"], verbs: ["delete"] },
        { apiGroups: ["postgresql.cnpg.io"], resources: ["clusters"], resourceNames: ["afk-pg"], verbs: ["get"] },
      ],
    });
    expect(role(KEEPER)).toMatchObject({ metadata: { namespace: "afk" }, rules: [{ apiGroups: ["postgresql.cnpg.io"], resources: ["clusters"], resourceNames: ["afk-pg"], verbs: ["get", "patch"] }] });
    for (const who of [RESTARTER, KEEPER]) {
      expect(role(`${who}-minter`)).toMatchObject({ metadata: { namespace: who }, rules: [{ apiGroups: [""], resources: ["serviceaccounts/token"], resourceNames: [who], verbs: ["create"] }] });
      expect(docs.find((d) => d.kind === "RoleBinding" && d.metadata.name === `${who}-minter`)!.subjects).toEqual([{ kind: "ServiceAccount", name: "afk-hub", namespace: "afk" }]);
    }
    expect(docs.find((d) => d.kind === "ValidatingAdmissionPolicyBinding")).toMatchObject({ spec: { policyName: KEEPER, validationActions: ["Deny"] } });
    expect(docs.find((d) => d.kind === "ValidatingAdmissionPolicy")).toMatchObject({ spec: { failurePolicy: "Fail" } });
  });

  it("renders none of it on staging's bundle, or wherever hub.env doesn't ask", () => {
    expect(ours(rendered("AFK_STAGING_READER=true\nAFK_CELL_DELIVERER=true\n"))).toEqual([]);
    expect(ours(rendered("AFK_DELIVERERS_MINTED=true\nAFK_DELIVERER_TOKENS=false\nAFK_PG_BACKUP_TAKER=true\n"))).toEqual([]);
  });

  it("refuses the switch without minted tokens, since neither identity has another, and a value not true or false", () => {
    expect(() => rendered("AFK_PG_REPLICA_TOOLS=true\n")).toThrow(/AFK_PG_REPLICA_TOOLS=true needs AFK_DELIVERERS_MINTED=true/);
    expect(() => rendered("AFK_DELIVERERS_MINTED=true\nAFK_PG_REPLICA_TOOLS=yes\n")).toThrow(/AFK_PG_REPLICA_TOOLS is true or false, not yes/);
  });
});

/**
 * The CRD serves once it is established, and the server enforces a new
 * policy only once its informer holds it, so Cluster afk-pg is made, and a
 * change the rule refuses tried, until the refusal shows.
 */
async function untilPolicyHolds() {
  const made = () =>
    api.kube.create(CLUSTERS, AFK_PG).then(
      () => true,
      (e: Error) => (/AlreadyExists|already exists|409/.test(e.message) ? true : /404|not found|NotFound/.test(e.message) ? false : Promise.reject(e)),
    );
  const refused = () =>
    keeper.patch(AT_PG, { spec: { instances: 3 } }).then(
      () => false,
      (e: Error) => (e.message.includes(RULE) ? true : Promise.reject(e)),
    );
  for (const until = Date.now() + 60_000; Date.now() < until; await new Promise((done) => setTimeout(done, 250))) {
    if (!(await made())) continue;
    if (await refused()) return;
    await api.kube.patch(AT_PG, { spec: { instances: 2 } });
  }
  throw new Error(`the policy refused no change by the keeper within 60 s\n${api.log()}`);
}

describe("afk-pg's replica tools on a real API server (AFK-14112)", () => {
  beforeAll(async () => {
    api = await startKubeApi();
    const docs = ours(rendered(HUB_ENV));
    await api.kube.create("/apis/apiextensions.k8s.io/v1/customresourcedefinitions", CRD);
    await api.kube.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: "afk" } });
    for (const sa of ["afk-hub", "default"]) await api.kube.create("/api/v1/namespaces/afk/serviceaccounts", { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: sa, namespace: "afk" } });
    for (const d of docs.filter((d) => d.kind === "Namespace")) await api.kube.create(AT[d.kind](d), d);
    for (const d of docs.filter((d) => d.kind !== "Namespace")) await api.kube.create(AT[d.kind](d), d);
    // The hub's server mints each one's token through its minter Role, as src/lib/delivery/minted.ts does.
    const hub = api.as((await api.kube.create("/api/v1/namespaces/afk/serviceaccounts/afk-hub/token", { apiVersion: "authentication.k8s.io/v1", kind: "TokenRequest", spec: { expirationSeconds: 3600 } })).status.token);
    const mint = async (who: string) =>
      api.as((await hub.create(`/api/v1/namespaces/${who}/serviceaccounts/${who}/token`, { apiVersion: "authentication.k8s.io/v1", kind: "TokenRequest", spec: { expirationSeconds: 3600 } })).status.token);
    restarter = await mint(RESTARTER);
    keeper = await mint(KEEPER);
    await untilPolicyHolds();
  }, 180_000);
  afterAll(async () => {
    await api?.stop();
  });

  it("lets the restarter delete afk-pg-1's and afk-pg-2's pods and read Cluster afk-pg", async () => {
    for (const name of ["afk-pg-1", "afk-pg-2"]) {
      await api.kube.create(PODS, pod(name));
      await restarter.remove(`${PODS}/${name}`);
    }
    expect((await restarter.get(AT_PG))?.spec.instances).toBe(2);
  });

  it("refuses the restarter any other pod, a read of a pod, a list, an eviction, a change to the Cluster or another Cluster", async () => {
    for (const name of ["afk-pg-3", "afk-hub-0"]) {
      await api.kube.create(PODS, pod(name));
      await expect(restarter.remove(`${PODS}/${name}`), name).rejects.toThrow(FORBIDDEN);
    }
    await api.kube.create(PODS, pod("afk-pg-1"));
    await expect(restarter.get(`${PODS}/afk-pg-1`)).rejects.toThrow(FORBIDDEN);
    await expect(restarter.list(PODS)).rejects.toThrow(FORBIDDEN);
    await expect(restarter.patch(`${PODS}/afk-pg-1`, { metadata: { labels: { x: "1" } } })).rejects.toThrow(FORBIDDEN);
    await expect(restarter.create(`${PODS}/afk-pg-1/eviction`, { apiVersion: "policy/v1", kind: "Eviction", metadata: { name: "afk-pg-1", namespace: "afk" } })).rejects.toThrow(FORBIDDEN);
    await expect(restarter.patch(AT_PG, ha(false))).rejects.toThrow(FORBIDDEN);
    await expect(restarter.remove(AT_PG)).rejects.toThrow(FORBIDDEN);
    await expect(restarter.list(CLUSTERS)).rejects.toThrow(FORBIDDEN);
    await expect(restarter.list("/api/v1/namespaces/afk/secrets")).rejects.toThrow(FORBIDDEN);
    await expect(restarter.create(`/api/v1/namespaces/${RESTARTER}/serviceaccounts/${RESTARTER}/token`, { apiVersion: "authentication.k8s.io/v1", kind: "TokenRequest", spec: {} })).rejects.toThrow(FORBIDDEN);
  });

  it("lets the keeper turn the HA slots off and on, and nothing of the Cluster else moves", async () => {
    const before = await api.kube.get(AT_PG);
    await keeper.patch(AT_PG, ha(false));
    expect((await keeper.get(AT_PG))?.spec.replicationSlots).toEqual({ highAvailability: { enabled: false, slotPrefix: "_cnpg_" }, updateInterval: 30 });
    await keeper.patch(AT_PG, ha(true));
    const after = await api.kube.get(AT_PG);
    expect(after?.spec).toEqual(before?.spec);
    expect(after?.metadata.labels).toEqual(before?.metadata.labels);
    expect(after?.metadata.annotations).toEqual(before?.metadata.annotations);
  });

  it("refuses the keeper any other change: another spec field, one the policy never names, the switch's neighbours, labels, annotations, owners, finalizers", async () => {
    const owner = { apiVersion: "v1", kind: "ConfigMap", name: "x", uid: "00000000-0000-0000-0000-000000000001" };
    for (const change of [
      { spec: { instances: 1 } },
      { spec: { imageName: "ghcr.io/cloudnative-pg/postgresql:17" } },
      { spec: { enablePDB: false } },
      { spec: { postgresql: { parameters: { max_slot_wal_keep_size: "-1" } } } },
      { spec: { managed: { roles: [{ name: "x", login: true, replication: true }] } } },
      { spec: { replicationSlots: { updateInterval: 5 } } },
      { spec: { replicationSlots: { synchronizeReplicas: { enabled: true } } } },
      { spec: { replicationSlots: { highAvailability: { slotPrefix: "_x_" } } } },
      { spec: { replicationSlots: { highAvailability: { enabled: false, slotPrefix: "_x_" } } } },
      { spec: { replicationSlots: { highAvailability: { synchronizeReplicas: { enabled: true } } } } },
      { spec: { replicationSlots: { highAvailability: null } } },
      { spec: { primaryUpdateMethod: null } },
      { spec: { replicationSlots: { updateInterval: null } } },
      { spec: { replicationSlots: { highAvailability: { slotPrefix: null } } } },
      { spec: { replicationSlots: null } },
      { metadata: { labels: { x: "1" } } },
      { metadata: { annotations: { "cnpg.io/reconciliationLoop": "disabled" } } },
      { metadata: { annotations: { "kubectl.kubernetes.io/restartedAt": "2026-12-14T16:00:00Z" } } },
      { metadata: { ownerReferences: [owner] } },
      { metadata: { finalizers: ["afk.dev/hold"] } },
    ]) {
      await expect(keeper.patch(AT_PG, change), JSON.stringify(change)).rejects.toThrow(RULE);
    }
  });

  it("refuses the keeper the status, a delete, another Cluster, pods and Secrets", async () => {
    await expect(keeper.patch(`${AT_PG}/status`, { status: { currentPrimary: "afk-pg-1" } })).rejects.toThrow(FORBIDDEN);
    await expect(keeper.remove(AT_PG)).rejects.toThrow(FORBIDDEN);
    await api.kube.create(CLUSTERS, { ...AFK_PG, metadata: { name: "other", namespace: "afk" } });
    await expect(keeper.patch(`${CLUSTERS}/other`, ha(false))).rejects.toThrow(FORBIDDEN);
    await expect(keeper.get(`${CLUSTERS}/other`)).rejects.toThrow(FORBIDDEN);
    await expect(keeper.create(CLUSTERS, { ...AFK_PG, metadata: { name: "made", namespace: "afk" } })).rejects.toThrow(FORBIDDEN);
    await expect(keeper.remove(`${PODS}/afk-pg-1`)).rejects.toThrow(FORBIDDEN);
    await expect(keeper.list("/api/v1/namespaces/afk/secrets")).rejects.toThrow(FORBIDDEN);
    await expect(keeper.create(`/api/v1/namespaces/${KEEPER}/serviceaccounts/${KEEPER}/token`, { apiVersion: "authentication.k8s.io/v1", kind: "TokenRequest", spec: {} })).rejects.toThrow(FORBIDDEN);
  });

  it("holds no other writer: the cluster's own admin still changes afk-pg as it likes", async () => {
    await api.kube.patch(AT_PG, { spec: { instances: 3 }, metadata: { annotations: { x: "1" } } });
    expect((await api.kube.get(AT_PG))?.spec.instances).toBe(3);
    await api.kube.patch(AT_PG, { spec: { instances: 2 }, metadata: { annotations: { x: null } } });
  });
});
