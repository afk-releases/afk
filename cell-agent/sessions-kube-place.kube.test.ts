import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import type { Kube } from "./agent.mts";
import { startKubeApi, type KubeApi } from "./kube-api.fixture.ts";
import { stampStandIn } from "./chart-image.fixture";

// Where a pod in a namespace a session's identity made runs (AFK-4916): the
// fence's afk-sessions-kube-placement and afk-sessions-kube-place, as the cell
// chart renders them for afk-devsquad's shape, applied to a real
// kube-apiserver at the cells' version, as sessions-kube-claims.kube.test.ts
// does. Pods are made as a session's identity and as the server's admin,
// who stands in for a workload's controller. No scheduler runs, so a pod's
// placement is read from the spec admission left it.

const SESSIONS = "afk-sessions-kube";
const MADE = "made";
const ENV = { key: "afk.dev-squad.com/environments", operator: "Equal", value: "fixture", effect: "NoSchedule" };
const SPOT = { key: "kubernetes.azure.com/scalesetpriority", operator: "Equal", value: "spot", effect: "NoSchedule" };
const NODE_RULE = "names no node";
const PLACE_RULE = "runs on the environments' placement";
const LABEL_RULE = "selects no other pool's label (kubernetes.azure.com/mode)";
const TAINT_RULE = "tolerates no other pool's taint";
const values = `name: fixture
hub: { machines: https://m.example.test, join: https://j.example.test }
zot: { hostname: zot.fixture.example.test }
pool:
  nodeSelector: { afk.dev-squad.com/checks: fixture }
  toleration: { key: afk.dev-squad.com/checks, value: fixture }
steady:
  nodeSelector: { kubernetes.azure.com/mode: system }
environments:
  pool: { key: afk.dev-squad.com/environments, value: fixture, spot: true }
sessionsKube:
  enabled: true
  identities: [do]
`;

type Doc = { apiVersion: string; kind: string; metadata: { name: string; namespace?: string } };

function render(): Doc[] {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-sessions-place-"));
  try {
    cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
    // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
    stampStandIn(path.join(dir, "c"));
    writeFileSync(path.join(dir, "v.yaml"), values);
    const out = execFileSync(
      "helm",
      ["template", "f", path.join(dir, "c"), "-n", "afk-cell-fixture", "-f", path.join(dir, "v.yaml"), "--set", "part=fence", "--show-only", "templates/sessions-kube.yaml"],
      { encoding: "utf8" },
    );
    return parseAllDocuments(out)
      .map((d) => d.toJS() as Doc)
      .filter(Boolean);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ADMISSION = "/apis/admissionregistration.k8s.io/v1";
/** Where a rendered object is created: its kind's collection. */
const AT: Record<string, (d: Doc) => string> = {
  Namespace: () => "/api/v1/namespaces",
  ServiceAccount: (d) => `/api/v1/namespaces/${d.metadata.namespace}/serviceaccounts`,
  ClusterRole: () => "/apis/rbac.authorization.k8s.io/v1/clusterroles",
  ClusterRoleBinding: () => "/apis/rbac.authorization.k8s.io/v1/clusterrolebindings",
  ValidatingAdmissionPolicy: () => `${ADMISSION}/validatingadmissionpolicies`,
  ValidatingAdmissionPolicyBinding: () => `${ADMISSION}/validatingadmissionpolicybindings`,
  MutatingAdmissionPolicy: () => `${ADMISSION}/mutatingadmissionpolicies`,
  MutatingAdmissionPolicyBinding: () => `${ADMISSION}/mutatingadmissionpolicybindings`,
};
/** The rendered objects the placement needs: the identity, its write role and binding, the policies that hold it, and the placing one. */
const NEEDED = [
  "Namespace/afk-sessions-kube",
  "ServiceAccount/afk-session-do",
  "ClusterRole/afk-sessions-kube",
  "ClusterRoleBinding/afk-session-do-narrow",
  "ValidatingAdmissionPolicy/afk-sessions-kube",
  "ValidatingAdmissionPolicyBinding/afk-sessions-kube",
  "ValidatingAdmissionPolicy/afk-sessions-kube-egress",
  "ValidatingAdmissionPolicyBinding/afk-sessions-kube-egress",
  "ValidatingAdmissionPolicy/afk-sessions-kube-place",
  "ValidatingAdmissionPolicyBinding/afk-sessions-kube-place",
  "MutatingAdmissionPolicy/afk-sessions-kube-placement",
  "MutatingAdmissionPolicyBinding/afk-sessions-kube-placement",
];

let api: KubeApi;
let session: Kube;
let n = 0;

type Spec = { nodeName?: string; nodeSelector?: Record<string, string>; tolerations?: Record<string, string>[] };
/** A pod made in the made namespace as `as`: the spec admission left it, or the refusal's words. */
async function make(as: Kube, spec: Spec = {}): Promise<Spec | string> {
  const pod = {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: `probe-${++n}` },
    spec: { containers: [{ name: "c", image: "zot.fixture.example.test/afk/hub:1" }], ...spec },
  };
  return as.create(`/api/v1/namespaces/${MADE}/pods`, pod).then(
    (made) => made.spec as Spec,
    (e: Error) => e.message,
  );
}

beforeAll(async () => {
  api = await startKubeApi();
  const docs = render().filter((d) => NEEDED.includes(`${d.kind}/${d.metadata.name}`));
  expect(docs.map((d) => `${d.kind}/${d.metadata.name}`).sort()).toEqual([...NEEDED].sort());
  for (const d of docs) await api.kube.create(AT[d.kind](d), d);
  const minted = await api.kube.create(`/api/v1/namespaces/${SESSIONS}/serviceaccounts/afk-session-do/token`, {
    apiVersion: "authentication.k8s.io/v1",
    kind: "TokenRequest",
    spec: { expirationSeconds: 3600 },
  });
  session = api.as(minted.status.token);
  // A namespace as deploy/cell/sessions-kube-namespace.sh makes it: marked, with its egress held.
  await session.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: MADE, labels: { "afk.dev-squad.com/made-by": SESSIONS } } });
  await session.create(`/apis/networking.k8s.io/v1/namespaces/${MADE}/networkpolicies`, {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: "afk-sessions-egress" },
    spec: { podSelector: {}, policyTypes: ["Egress"], egress: [{ to: [{ podSelector: {} }] }] },
  });
  // The server enforces a new policy only once its informer holds it, so a bare pod is tried until it comes back placed.
  for (const until = Date.now() + 60_000; ; await new Promise((done) => setTimeout(done, 250))) {
    const made = await make(session);
    if (typeof made !== "string" && made.nodeSelector) break;
    if (Date.now() > until) throw new Error(`no pod was placed within 60 s: ${JSON.stringify(made)}\n${api.log()}`);
  }
  // The placing policy's informer says nothing of the refusing one's (AFK-9368), so a pod naming a node is tried until afk-sessions-kube-place refuses it.
  for (const until = Date.now() + 60_000; ; await new Promise((done) => setTimeout(done, 250))) {
    const made = await make(session, { nodeName: "aks-system-0" });
    if (typeof made === "string" && made.includes(NODE_RULE)) break;
    if (Date.now() > until) throw new Error(`no pod naming a node was refused with "${NODE_RULE}" within 60 s: ${JSON.stringify(made)}\n${api.log()}`);
  }
}, 180_000);
afterAll(async () => {
  await api?.stop();
});

describe("a pod in a namespace a session's identity made (AFK-4916)", () => {
  it("is placed on the environments' pool, whether the identity or a controller makes it", async () => {
    for (const as of [session, api.kube]) {
      const spec = (await make(as)) as Spec;
      expect(spec.nodeSelector).toEqual({ "afk.dev-squad.com/environments": "fixture" });
      expect(spec.tolerations).toEqual(expect.arrayContaining([ENV, SPOT]));
    }
  });

  it("has a value it names for the placement's own label overridden", async () => {
    const spec = (await make(session, { nodeSelector: { "afk.dev-squad.com/environments": "elsewhere", disk: "ssd" } })) as Spec;
    expect(spec.nodeSelector).toEqual({ "afk.dev-squad.com/environments": "fixture", disk: "ssd" });
  });

  it("is refused naming a node, by the identity and by a controller alike", async () => {
    for (const as of [session, api.kube]) expect(await make(as, { nodeName: "aks-system-0" })).toContain(NODE_RULE);
  });

  it("is refused tolerating another pool, or every taint by naming no key", async () => {
    expect(await make(session, { tolerations: [{ key: "afk.dev-squad.com/checks", operator: "Equal", value: "fixture", effect: "NoSchedule" }] })).toContain(TAINT_RULE);
    expect(await make(session, { tolerations: [{ operator: "Exists" }] })).toContain(TAINT_RULE);
  });

  it("is refused selecting the cell's own nodes' label, which would leave it Pending", async () => {
    expect(await make(session, { nodeSelector: { "kubernetes.azure.com/mode": "system" } })).toContain(LABEL_RULE);
  });

  it("can't have its placement policies changed by the identity", async () => {
    const said = await session.remove(`${ADMISSION}/mutatingadmissionpolicybindings/afk-sessions-kube-placement`).then(
      () => "",
      (e: Error) => e.message,
    );
    expect(said).not.toBe("");
  });

  // Last, since it takes the placing policy away: OVH's MKS serves none.
  it("is refused unplaced where nothing places it, naming the placement to add", async () => {
    await api.kube.remove(`${ADMISSION}/mutatingadmissionpolicybindings/afk-sessions-kube-placement`);
    let said: Spec | string = {};
    for (const until = Date.now() + 60_000; typeof said !== "string"; await new Promise((done) => setTimeout(done, 250))) {
      said = await make(session);
      if (Date.now() > until) throw new Error(`a bare pod was still placed after 60 s\n${api.log()}`);
    }
    expect(said).toContain(PLACE_RULE);
    expect(said).toContain("nodeSelector afk.dev-squad.com/environments=fixture");
    const spec = (await make(session, { nodeSelector: { "afk.dev-squad.com/environments": "fixture" }, tolerations: [ENV, SPOT] })) as Spec;
    expect(spec.tolerations).toEqual(expect.arrayContaining([ENV, SPOT]));
  });
});
