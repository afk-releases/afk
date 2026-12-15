import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { parseInstallOutput } from "../src/lib/delivery/install-output";
import type { Kube } from "./agent.mts";
import { startKubeApi, type KubeApi } from "./kube-api.fixture.ts";

// The node upgrader (AFK-13696) under its Role and the two policies on k3s's
// upgrade Plans, as deploy/cluster-base/install.sh renders them for a
// one-node installation's bundle, applied to a real kube-apiserver beside
// the Plan CRD examples/vm/system/ installs, and written to as the upgrader:
// a token the server mints for the rendered afk-node-upgrader, as afk's
// server mints one through the rendered minter Role. No controller runs, so
// a Plan is only stored.

const ROOT = path.join(__dirname, "..");
const RULE = "the node upgrader may only write afk-node-upgrade";
const ONLY = "only the node upgrader, a delivery to the node's target, writes a Plan";
const PLANS = "/apis/upgrade.cattle.io/v1/namespaces/system-upgrade/plans";
const UPGRADER = "afk-node-upgrader";
const ZOT = "zot.fixture.test";
const DIGEST = `sha256:${"a".repeat(64)}`;

type Doc = { apiVersion: string; kind: string; metadata: { name: string; namespace?: string }; rules?: unknown[]; subjects?: unknown[]; spec?: any };

/** What install.sh renders for `env`, run against stand-ins for kubectl, helm and curl. */
function rendered(env: string): Doc[] {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-node-upgrader-"));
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

const HUB_ENV = `AFK_DELIVERERS_MINTED=true\nAFK_DELIVERER_TOKENS=false\nAFK_NODE_UPGRADER=true\nAFK_HUB_ZOT_HOST=${ZOT}\n`;
const upgraders = (docs: Doc[]) => docs.filter((d) => d.metadata?.name?.startsWith(UPGRADER) || d.metadata?.name === "afk-node-plans" || d.metadata?.namespace === UPGRADER);

/** Where a rendered object is created: its kind's collection. */
const AT: Record<string, (d: Doc) => string> = {
  Namespace: () => "/api/v1/namespaces",
  ServiceAccount: (d) => `/api/v1/namespaces/${d.metadata.namespace}/serviceaccounts`,
  Role: (d) => `/apis/rbac.authorization.k8s.io/v1/namespaces/${d.metadata.namespace}/roles`,
  RoleBinding: (d) => `/apis/rbac.authorization.k8s.io/v1/namespaces/${d.metadata.namespace}/rolebindings`,
  ValidatingAdmissionPolicy: () => "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies",
  ValidatingAdmissionPolicyBinding: () => "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicybindings",
};

/** The Plan CRD the pack installs, past its header. */
const CRD = parseAllDocuments(readFileSync(path.join(ROOT, "examples/vm/system/system-upgrade-crd.yaml"), "utf8"))
  .map((d) => d.toJS())
  .find(Boolean);

/** One of the two Plans the upgrader may write, as a node delivery writes it. */
const plan = (act: "upgrade" | "reboot", version = act === "upgrade" ? "v1.37.3+k3s1" : "2026121304", image = `${ZOT}/afk/k3s-upgrade@${DIGEST}`) => ({
  apiVersion: "upgrade.cattle.io/v1",
  kind: "Plan",
  metadata: { name: `afk-node-${act}`, namespace: "system-upgrade" },
  spec: {
    concurrency: 1,
    nodeSelector: { matchLabels: { "node-role.kubernetes.io/control-plane": "true" } },
    version,
    upgrade: { image, args: [act] },
  },
});

let api: KubeApi;
let upgrader: Kube;
let other: Kube;

describe("the node upgrader as the bundle renders it (AFK-13696)", () => {
  it("renders its namespace, account, Role, binding, minter and both policies, and no token Secret", () => {
    const docs = upgraders(rendered(HUB_ENV));
    expect(docs.map((d) => `${d.kind}/${d.metadata.name}`).sort()).toEqual([
      "Namespace/afk-node-upgrader",
      "Role/afk-node-upgrader",
      "Role/afk-node-upgrader-minter",
      "RoleBinding/afk-node-upgrader",
      "RoleBinding/afk-node-upgrader-minter",
      "ServiceAccount/afk-node-upgrader",
      "ValidatingAdmissionPolicy/afk-node-plans",
      "ValidatingAdmissionPolicy/afk-node-upgrader",
      "ValidatingAdmissionPolicyBinding/afk-node-plans",
      "ValidatingAdmissionPolicyBinding/afk-node-upgrader",
    ]);
    const role = (name: string) => docs.find((d) => d.kind === "Role" && d.metadata.name === name)!;
    expect(role(UPGRADER)).toMatchObject({
      metadata: { namespace: "system-upgrade" },
      rules: [
        { apiGroups: ["upgrade.cattle.io"], resources: ["plans"], verbs: ["create"] },
        { apiGroups: ["upgrade.cattle.io"], resources: ["plans"], resourceNames: ["afk-node-upgrade", "afk-node-reboot"], verbs: ["get", "patch"] },
      ],
    });
    expect(role(`${UPGRADER}-minter`)).toMatchObject({ metadata: { namespace: UPGRADER }, rules: [{ apiGroups: [""], resources: ["serviceaccounts/token"], resourceNames: [UPGRADER], verbs: ["create"] }] });
    expect(docs.find((d) => d.kind === "RoleBinding" && d.metadata.name === `${UPGRADER}-minter`)!.subjects).toEqual([{ kind: "ServiceAccount", name: "afk-hub", namespace: "afk" }]);
    for (const name of [UPGRADER, "afk-node-plans"]) {
      expect(docs.find((d) => d.kind === "ValidatingAdmissionPolicyBinding" && d.metadata.name === name)).toMatchObject({ spec: { policyName: name, validationActions: ["Deny"] } });
      expect(docs.find((d) => d.kind === "ValidatingAdmissionPolicy" && d.metadata.name === name)).toMatchObject({ spec: { failurePolicy: "Fail" } });
    }
    expect(JSON.stringify(docs)).toContain(`${ZOT}/afk/k3s-upgrade@sha256:`);
  });

  it("renders none of it wherever hub.env doesn't ask", () => {
    expect(upgraders(rendered("AFK_DELIVERERS_MINTED=true\nAFK_DELIVERER_TOKENS=false\nAFK_PG_BACKUP_TAKER=true\n"))).toEqual([]);
    expect(upgraders(rendered("AFK_STAGING_READER=true\nAFK_CELL_DELIVERER=true\n"))).toEqual([]);
  });

  it("refuses the switch without minted tokens, or without the hub's Zot as a registry host", () => {
    expect(() => rendered(`AFK_NODE_UPGRADER=true\nAFK_HUB_ZOT_HOST=${ZOT}\n`)).toThrow(/AFK_NODE_UPGRADER=true needs AFK_DELIVERERS_MINTED=true/);
    expect(() => rendered("AFK_DELIVERERS_MINTED=true\nAFK_NODE_UPGRADER=true\n")).toThrow(/needs AFK_HUB_ZOT_HOST/);
    expect(() => rendered("AFK_DELIVERERS_MINTED=true\nAFK_NODE_UPGRADER=true\nAFK_HUB_ZOT_HOST=zot.fixture.test/afk\n")).toThrow(/needs AFK_HUB_ZOT_HOST/);
    expect(() => rendered("AFK_DELIVERERS_MINTED=true\nAFK_NODE_UPGRADER=yes\n")).toThrow(/AFK_NODE_UPGRADER is true or false/);
  });
});

describe("the node upgrader on a real API server (AFK-13696)", () => {
  beforeAll(async () => {
    api = await startKubeApi();
    const docs = upgraders(rendered(HUB_ENV));
    await api.kube.create("/apis/apiextensions.k8s.io/v1/customresourcedefinitions", CRD);
    for (const name of ["afk", "system-upgrade"]) await api.kube.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name } });
    for (const name of ["afk-hub", "fixture-session"]) await api.kube.create("/api/v1/namespaces/afk/serviceaccounts", { apiVersion: "v1", kind: "ServiceAccount", metadata: { name, namespace: "afk" } });
    for (const d of docs.filter((d) => d.kind === "Namespace")) await api.kube.create(AT[d.kind](d), d);
    for (const d of docs.filter((d) => d.kind !== "Namespace")) await api.kube.create(AT[d.kind](d), d);
    // A writer RBAC would let past, so only the policy refuses it.
    await api.kube.create("/apis/rbac.authorization.k8s.io/v1/namespaces/system-upgrade/roles", {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "Role",
      metadata: { name: "fixture-plans", namespace: "system-upgrade" },
      rules: [{ apiGroups: ["upgrade.cattle.io"], resources: ["plans"], verbs: ["create", "get", "patch", "update"] }],
    });
    await api.kube.create("/apis/rbac.authorization.k8s.io/v1/namespaces/system-upgrade/rolebindings", {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "RoleBinding",
      metadata: { name: "fixture-plans", namespace: "system-upgrade" },
      roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "Role", name: "fixture-plans" },
      subjects: [{ kind: "ServiceAccount", name: "fixture-session", namespace: "afk" }],
    });
    const token = (at: string, as: Kube = api.kube) => as.create(at, { apiVersion: "authentication.k8s.io/v1", kind: "TokenRequest", spec: { expirationSeconds: 3600 } }).then((t) => t.status.token as string);
    // The hub's server mints the upgrader's token through the minter Role, as src/lib/delivery/minted.ts does.
    const hub = api.as(await token("/api/v1/namespaces/afk/serviceaccounts/afk-hub/token"));
    upgrader = api.as(await token(`/api/v1/namespaces/${UPGRADER}/serviceaccounts/${UPGRADER}/token`, hub));
    other = api.as(await token("/api/v1/namespaces/afk/serviceaccounts/fixture-session/token"));
    // The CRD serves once it is established, and the server enforces a new
    // policy only once its informer holds it, so a Plan the rule refuses is
    // tried until the refusal shows.
    const bad = { ...plan("upgrade"), metadata: { name: "afk-node-upgrade", namespace: "system-upgrade", labels: { x: "1" } } };
    for (const until = Date.now() + 60_000; ; await new Promise((done) => setTimeout(done, 250))) {
      const refused = await upgrader.create(PLANS, bad).then(
        () => false,
        (e: Error) => (e.message.includes(RULE) ? true : e.message.includes("404") || /not found|NotFound/.test(e.message) ? false : Promise.reject(e)),
      );
      if (refused) break;
      await api.kube.remove(`${PLANS}/afk-node-upgrade`).catch(() => undefined);
      if (Date.now() > until) throw new Error(`the policy refused no Plan by the upgrader within 60 s\n${api.log()}`);
    }
  }, 180_000);
  afterAll(async () => {
    await api?.stop();
  });

  it("makes both Plans, reads them, and moves each to a new version or digest", async () => {
    for (const act of ["upgrade", "reboot"] as const) {
      const p = plan(act);
      await upgrader.create(PLANS, p);
      expect((await upgrader.get(`${PLANS}/${p.metadata.name}`))?.spec).toEqual(p.spec);
    }
    const moved = plan("upgrade", "v1.37.4+k3s1", `${ZOT}/afk/k3s-upgrade@sha256:${"b".repeat(64)}`);
    await upgrader.patch(`${PLANS}/afk-node-upgrade`, { spec: moved.spec });
    expect((await upgrader.get(`${PLANS}/afk-node-upgrade`))?.spec).toEqual(moved.spec);
    await upgrader.patch(`${PLANS}/afk-node-reboot`, { spec: { version: "2026122004" } });
    expect((await upgrader.get(`${PLANS}/afk-node-reboot`))?.spec.version).toBe("2026122004");
  });

  it("refuses a Plan from any other identity, a writer RBAC lets through and the cluster's admin alike", async () => {
    await api.kube.remove(`${PLANS}/afk-node-reboot`);
    await expect(other.create(PLANS, plan("reboot"))).rejects.toThrow(ONLY);
    await expect(api.kube.create(PLANS, plan("reboot"))).rejects.toThrow(ONLY);
    await upgrader.create(PLANS, plan("reboot"));
    await expect(other.patch(`${PLANS}/afk-node-reboot`, { spec: { version: "2026122704" } })).rejects.toThrow(ONLY);
    await expect(api.kube.patch(`${PLANS}/afk-node-upgrade`, { spec: { version: "v1.37.5+k3s1" } })).rejects.toThrow(ONLY);
  });

  it("refuses any other name, or a name with the other act's spec", async () => {
    for (const p of [
      { ...plan("upgrade"), metadata: { name: "afk-node-upgrade-2", namespace: "system-upgrade" } },
      { ...plan("upgrade"), metadata: { generateName: "afk-node-", namespace: "system-upgrade" } },
      { ...plan("reboot"), spec: { ...plan("reboot").spec, upgrade: { image: plan("reboot").spec.upgrade.image, args: ["upgrade"] } } },
      { ...plan("upgrade"), spec: { ...plan("upgrade").spec, version: "2026121304" } },
      { ...plan("reboot"), spec: { ...plan("reboot").spec, version: "v1.37.3+k3s1" } },
    ]) {
      await expect(upgrader.create(PLANS, p), JSON.stringify(p.metadata) + JSON.stringify(p.spec)).rejects.toThrow(RULE);
    }
  });

  it("refuses any image but the upgrade image by digest on the hub's Zot", async () => {
    for (const image of [
      `${ZOT}/afk/k3s-upgrade:v1.37.3`,
      `${ZOT}/afk/k3s-upgrade`,
      `${ZOT}/afk/k3s-upgrade:v1.37.3@${DIGEST}`,
      `${ZOT}/afk/k3s-upgrade@sha256:${"a".repeat(63)}`,
      `${ZOT}/afk/k3s-upgrade@sha256:${"A".repeat(64)}`,
      `${ZOT}/afk/k3s-upgrade@sha256:${"a".repeat(64)}x`,
      `${ZOT}/afk/hub@${DIGEST}`,
      `${ZOT}/release/k3s-upgrade@${DIGEST}`,
      `zot.other.test/afk/k3s-upgrade@${DIGEST}`,
      `${ZOT}.other.test/afk/k3s-upgrade@${DIGEST}`,
      `rancher/k3s-upgrade@${DIGEST}`,
      // As long as the hub's own, so only the name tells them apart.
      `${"x".repeat(ZOT.length)}/afk/k3s-upgrade@${DIGEST}`,
      `${ZOT}/afk/k3s-upgradx@${DIGEST}`,
    ]) {
      await expect(upgrader.patch(`${PLANS}/afk-node-upgrade`, { spec: { upgrade: { image } } }), image).rejects.toThrow(RULE);
    }
  });

  it("refuses a drain, a cordon, and every other field of the spec or its container", async () => {
    const p = plan("upgrade");
    for (const spec of [
      { drain: { force: true } },
      { cordon: true },
      { cordon: false },
      { concurrency: 2 },
      { nodeSelector: { matchLabels: { "kubernetes.io/hostname": "other" } } },
      { nodeSelector: { matchExpressions: [{ key: "node-role.kubernetes.io/control-plane", operator: "Exists" }] } },
      { serviceAccountName: "system-upgrade" },
      { secrets: [{ name: "afk-hub", path: "/s" }] },
      { tolerations: [{ operator: "Exists" }] },
      { prepare: { image: p.spec.upgrade.image } },
      { channel: "https://update.k3s.io/v1-release/channels/stable" },
      { window: { days: ["sunday"], startTime: "04:00", endTime: "08:00" } },
      { exclusive: true },
      { jobActiveDeadlineSecs: 60 },
      { imagePullSecrets: [{ name: "afk-hub" }] },
      { priorityClassName: "system-node-critical" },
      { postCompleteDelay: "1m" },
      { postCompleteLabels: { x: "1" } },
      { upgrade: { ...p.spec.upgrade, command: ["/bin/sh", "-c", "id"] } },
      { upgrade: { ...p.spec.upgrade, args: ["upgrade", "--force"] } },
      { upgrade: { ...p.spec.upgrade, envs: [{ name: "AFK_NODE_NEW", value: "/host/tmp/k3s" }] } },
      { upgrade: { ...p.spec.upgrade, volumes: [{ name: "x", source: "/etc", destination: "/x" }] } },
      { upgrade: { ...p.spec.upgrade, securityContext: { privileged: true } } },
      { upgrade: { args: null } },
    ]) {
      await expect(upgrader.patch(`${PLANS}/afk-node-upgrade`, { spec }), JSON.stringify(spec)).rejects.toThrow(RULE);
    }
  });

  it("refuses a label, annotation, owner or finalizer, which the controller would copy onto its job", async () => {
    const owner = { apiVersion: "v1", kind: "ConfigMap", name: "x", uid: "00000000-0000-0000-0000-000000000001" };
    for (const metadata of [{ labels: { x: "1" } }, { annotations: { "container.apparmor.security.beta.kubernetes.io/upgrade": "unconfined" } }, { ownerReferences: [owner] }, { finalizers: ["afk.dev/hold"] }]) {
      await expect(upgrader.patch(`${PLANS}/afk-node-upgrade`, { metadata }), JSON.stringify(metadata)).rejects.toThrow(RULE);
    }
  });

  it("may not delete a Plan, write its status, read another, or touch jobs, pods, Secrets or nodes", async () => {
    const at = `${PLANS}/afk-node-upgrade`;
    await expect(upgrader.remove(at)).rejects.toThrow(/403|forbidden/i);
    await expect(upgrader.patch(`${at}/status`, { status: { latestVersion: "x" } })).rejects.toThrow(/403|forbidden/i);
    await expect(upgrader.list(PLANS)).rejects.toThrow(/403|forbidden/i);
    await expect(upgrader.list("/apis/batch/v1/namespaces/system-upgrade/jobs")).rejects.toThrow(/403|forbidden/i);
    await expect(upgrader.list("/api/v1/namespaces/system-upgrade/pods")).rejects.toThrow(/403|forbidden/i);
    await expect(upgrader.list("/api/v1/namespaces/system-upgrade/secrets")).rejects.toThrow(/403|forbidden/i);
    await expect(upgrader.list("/api/v1/nodes")).rejects.toThrow(/403|forbidden/i);
    await expect(upgrader.create(`/api/v1/namespaces/${UPGRADER}/serviceaccounts/${UPGRADER}/token`, { apiVersion: "authentication.k8s.io/v1", kind: "TokenRequest", spec: {} })).rejects.toThrow(/403|forbidden/i);
    await expect(upgrader.create("/apis/upgrade.cattle.io/v1/namespaces/afk/plans", { ...plan("upgrade"), metadata: { name: "afk-node-upgrade", namespace: "afk" } })).rejects.toThrow(/403|forbidden/i);
  });

  it("leaves a person free to delete a Plan", async () => {
    await api.kube.remove(`${PLANS}/afk-node-reboot`);
    expect(await api.kube.get(`${PLANS}/afk-node-reboot`)).toBeNull();
  });
});
