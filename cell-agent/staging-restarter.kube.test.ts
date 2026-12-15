import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { parseInstallOutput } from "../src/lib/delivery/install-output";
import type { Kube } from "./agent.mts";
import { startKubeApi, type KubeApi } from "./kube-api.fixture.ts";

// The soak's restarter on staging's cluster (AFK-5517) under its own
// admission policy (AFK-9138), as deploy/cluster-base/install.sh renders
// them for stg-hub-bundle, applied to a real kube-apiserver at the cells'
// version and written to as the restarter: a token the server mints for the
// rendered afk-stg-restarter, bound by the rendered Role. `kubectl rollout
// restart` is the strategic merge patch below, the one write the policy
// lets through. No controller runs, so afk-hub's Deployment is only stored.

const ROOT = path.join(__dirname, "..");
const RULE = "the soak's restarter may only restart afk-hub";
const HUB = "/apis/apps/v1/namespaces/afk/deployments/afk-hub";
const RESTARTED = "kubectl.kubernetes.io/restartedAt";

type Doc = { apiVersion: string; kind: string; metadata: { name: string; namespace?: string } };

/** What install.sh renders where hub.env says AFK_STAGING_READER=true, run against stand-ins for kubectl, helm and curl. */
function rendered(): Doc[] {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-stg-restarter-"));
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
    writeFileSync(path.join(inst, "hub.env"), "AFK_KUBE_CONTEXT=fixture\nAFK_CLUSTER_ISSUERS=issuers.yaml\nAFK_STAGING_READER=true\n");
    const r = spawnSync("bash", [path.join(ROOT, "deploy/cluster-base/install.sh"), inst], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, AFK_DELIVERY_MODE: "diff", AFK_DELIVERY_ID: "stg-hub-bundle@test" },
    });
    if (r.status !== 0) throw new Error(`install.sh exited ${r.status}: ${r.stderr}`);
    return parseInstallOutput(r.stdout).blocks.flatMap((b) => parseAllDocuments(b.stream).map((d) => d.toJS() as Doc)).filter(Boolean);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Where a rendered object is created: its kind's collection. */
const AT: Record<string, (d: Doc) => string> = {
  Namespace: () => "/api/v1/namespaces",
  ServiceAccount: (d) => `/api/v1/namespaces/${d.metadata.namespace}/serviceaccounts`,
  Role: (d) => `/apis/rbac.authorization.k8s.io/v1/namespaces/${d.metadata.namespace}/roles`,
  RoleBinding: (d) => `/apis/rbac.authorization.k8s.io/v1/namespaces/${d.metadata.namespace}/rolebindings`,
  ValidatingAdmissionPolicy: () => "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies",
  ValidatingAdmissionPolicyBinding: () => "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicybindings",
};

/** afk-hub's Deployment, as the hub chart makes one in essence: a pod template with labels and an annotation of its own. */
const hub = {
  apiVersion: "apps/v1",
  kind: "Deployment",
  metadata: { name: "afk-hub", namespace: "afk", labels: { app: "afk-hub" } },
  spec: {
    replicas: 2,
    selector: { matchLabels: { app: "afk-hub" } },
    template: {
      metadata: { labels: { app: "afk-hub" }, annotations: { "afk.dev-squad.com/config": "abc" } },
      spec: { serviceAccountName: "afk-hub", containers: [{ name: "hub", image: "zot.example.test/afk/afk-hub@sha256:" + "a".repeat(64), env: [{ name: "AFK_TIER", value: "0" }] }] },
    },
  },
};

const restart = (at: string) => ({ spec: { template: { metadata: { annotations: { [RESTARTED]: at } } } } });

let api: KubeApi;
let restarter: Kube;

beforeAll(async () => {
  api = await startKubeApi();
  const docs = rendered().filter((d) => /afk-stg-restarter/.test(d.metadata?.name ?? "") || d.metadata?.namespace === "afk-stg-restarter");
  expect(docs.map((d) => d.kind).sort()).toEqual(["Namespace", "Role", "RoleBinding", "Secret", "ServiceAccount", "ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding"]);
  await api.kube.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: "afk" } });
  for (const d of docs.filter((d) => d.kind !== "Secret")) await api.kube.create(AT[d.kind](d), d);
  await api.kube.create("/apis/apps/v1/namespaces/afk/deployments", hub);
  const minted = await api.kube.create("/api/v1/namespaces/afk-stg-restarter/serviceaccounts/afk-stg-restarter/token", {
    apiVersion: "authentication.k8s.io/v1",
    kind: "TokenRequest",
    spec: { expirationSeconds: 3600 },
  });
  restarter = api.as(minted.status.token);
  // The server enforces a new policy only once its informer holds it, so a
  // write the rule refuses is tried until the refusal shows.
  for (const until = Date.now() + 60_000; ; await new Promise((done) => setTimeout(done, 250))) {
    const refused = await restarter.patch(HUB, { spec: { replicas: 3 } }, "strategic").then(
      () => false,
      (e: Error) => (e.message.includes(RULE) ? true : Promise.reject(e)),
    );
    if (refused) break;
    await api.kube.patch(HUB, { spec: { replicas: 2 } });
    if (Date.now() > until) throw new Error(`the policy refused no write by the restarter within 60 s\n${api.log()}`);
  }
}, 180_000);
afterAll(async () => {
  await api?.stop();
});

describe("the soak's restarter under its policy (AFK-9138)", () => {
  it("restarts afk-hub, as kubectl rollout restart patches it, twice over", async () => {
    await restarter.patch(HUB, restart("2026-11-22T17:00:00Z"), "strategic");
    await restarter.patch(HUB, restart("2026-11-22T17:05:00Z"), "strategic");
    const read = await api.kube.get(HUB);
    expect(read?.spec.template.metadata.annotations).toEqual({ "afk.dev-squad.com/config": "abc", [RESTARTED]: "2026-11-22T17:05:00Z" });
  });

  it("refuses a change to the image, the command, the env or the service account, beside a restart or alone", async () => {
    const container = (c: Record<string, unknown>) => ({ spec: { template: { spec: { containers: [{ name: "hub", ...c }] } } } });
    for (const change of [
      container({ image: "evil.example.test/hub:latest" }),
      container({ command: ["sh", "-c", "id"] }),
      container({ env: [{ name: "AFK_TIER", value: "1" }] }),
      { spec: { template: { spec: { serviceAccountName: "default" } } } },
      { spec: { template: { metadata: { annotations: { [RESTARTED]: "2026-11-22T17:10:00Z" } }, spec: { containers: [{ name: "hub", image: "evil.example.test/hub:latest" }] } } } },
    ]) {
      await expect(restarter.patch(HUB, change, "strategic")).rejects.toThrow(RULE);
    }
    expect((await api.kube.get(HUB))?.spec.template.spec.containers[0].image).toBe(hub.spec.template.spec.containers[0].image);
  });

  it("refuses a change to anything else of afk-hub: its replicas, the template's labels or another annotation, its own labels", async () => {
    for (const change of [
      { spec: { replicas: 0 } },
      { spec: { paused: true } },
      { spec: { template: { metadata: { labels: { app: "afk-hub", extra: "1" } } } } },
      { spec: { template: { metadata: { annotations: { "afk.dev-squad.com/config": "changed" } } } } },
      { metadata: { labels: { app: "afk-hub", extra: "1" } } },
    ]) {
      await expect(restarter.patch(HUB, change, "strategic")).rejects.toThrow(RULE);
    }
  });

  it("holds no other writer: afk-hub's own deliverer still changes its image", async () => {
    await api.kube.patch(HUB, { spec: { template: { spec: { containers: [{ name: "hub", image: "zot.example.test/afk/afk-hub@sha256:" + "b".repeat(64) }] } } } }, "strategic");
    expect((await api.kube.get(HUB))?.spec.template.spec.containers[0].image).toMatch(/b{64}$/);
  });
});
