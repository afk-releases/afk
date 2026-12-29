import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { Agent, readConfig, VCLUSTER_API_BINDING, VCLUSTER_API_POLICY, wayOut, type Kube } from "./agent.mts";
import { startKubeApi, type KubeApi } from "./kube-api.fixture.ts";
import { stampStandIn } from "./chart-image.fixture";

// The cell's fence as a cell running sessionsKube holds it in one cluster
// (AFK-8137): what the chart renders for the fence release (the agent's
// ClusterRoles and admission.yaml's policies beside sessions-kube.yaml's) and
// the agent's own Role in its namespace, applied to a real kube-apiserver at
// the cells' version, and called as each identity the fence names, by a
// token the server mints: a session's (afk-session-do), an explorer's, and
// the cell agent's. The agent's own path for a Do's virtual environment runs
// through its own client as that last identity, so a read the client role
// doesn't grant fails here, not at a delivery (AFK-8268). The `kube` check
// runs it with the helm scripts/kube-api.sh fetches on its PATH; where helm
// or the server is missing, beforeAll throws and every case fails. No
// controller runs, so the server's admin stands in for one where a case
// needs it.

const CELL = "afk-cell-fixture";
const SESSIONS = "afk-sessions-kube";
const MADE = "made";
const ZOT = "zot.fixture.example.test";
const values = `name: fixture
hub: { machines: https://m.example.test, join: https://j.example.test }
zot: { hostname: ${ZOT} }
environments: { domain: cell.afk.example.com }
network: { webhookFromNode: true }
sessionsKube:
  enabled: true
  identities: [do]
  explorers: [{ product: shop }]
`;

type Doc = { apiVersion: string; kind: string; metadata: { name: string; namespace?: string } };

/** What the cell chart renders as `part` (the fence release, or the cell's own). */
function render(part: "fence" | "cell"): Doc[] {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-cell-fence-"));
  try {
    cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
    // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
    stampStandIn(path.join(dir, "c"));
    writeFileSync(path.join(dir, "v.yaml"), values);
    const out = execFileSync("helm", ["template", "f", path.join(dir, "c"), "-n", CELL, "-f", path.join(dir, "v.yaml"), "--set", `part=${part}`], { encoding: "utf8" });
    return parseAllDocuments(out)
      .map((d) => d.toJS() as Doc)
      .filter(Boolean);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ADMISSION = "/apis/admissionregistration.k8s.io/v1";
const CILIUM = "/apis/cilium.io/v2";
const RBAC = "/apis/rbac.authorization.k8s.io/v1";
/** Where a rendered object is created: its kind's collection. */
const AT: Record<string, (d: Doc) => string> = {
  Namespace: () => "/api/v1/namespaces",
  ServiceAccount: (d) => `/api/v1/namespaces/${d.metadata.namespace ?? CELL}/serviceaccounts`,
  Secret: (d) => `/api/v1/namespaces/${d.metadata.namespace ?? CELL}/secrets`,
  ClusterRole: () => `${RBAC}/clusterroles`,
  ClusterRoleBinding: () => `${RBAC}/clusterrolebindings`,
  Role: (d) => `${RBAC}/namespaces/${d.metadata.namespace ?? CELL}/roles`,
  RoleBinding: (d) => `${RBAC}/namespaces/${d.metadata.namespace ?? CELL}/rolebindings`,
  ValidatingAdmissionPolicy: () => `${ADMISSION}/validatingadmissionpolicies`,
  ValidatingAdmissionPolicyBinding: () => `${ADMISSION}/validatingadmissionpolicybindings`,
  MutatingAdmissionPolicy: () => `${ADMISSION}/mutatingadmissionpolicies`,
  MutatingAdmissionPolicyBinding: () => `${ADMISSION}/mutatingadmissionpolicybindings`,
  PriorityClass: () => "/apis/scheduling.k8s.io/v1/priorityclasses",
};
/** The policies the cases below need applied, by name: each identity's fence. */
const POLICIES = [
  "ValidatingAdmissionPolicy/afk-sessions-kube",
  "ValidatingAdmissionPolicy/afk-sessions-kube-egress",
  "ValidatingAdmissionPolicy/afk-cell-fixture-fence",
  "ValidatingAdmissionPolicy/afk-cell-fixture-environments",
  "ClusterRole/afk-sessions-kube",
  "ClusterRole/afk-sessions-kube-look",
  "ClusterRole/afk-cell-fixture-agent",
  "ClusterRole/afk-cell-fixture-client",
  "ClusterRole/afk-cell-fixture-deployer",
  "ClusterRole/afk-cell-fixture-vcluster",
  "ClusterRole/afk-cell-fixture-environment-api",
  "ValidatingAdmissionPolicy/afk-cell-fixture-environment-api",
];

/** CiliumNetworkPolicy's kind as the server serves it, its schema left open: no Cilium runs here. */
const CILIUM_POLICIES = {
  apiVersion: "apiextensions.k8s.io/v1",
  kind: "CustomResourceDefinition",
  metadata: { name: "ciliumnetworkpolicies.cilium.io" },
  spec: {
    group: "cilium.io",
    scope: "Namespaced",
    names: { kind: "CiliumNetworkPolicy", plural: "ciliumnetworkpolicies", singular: "ciliumnetworkpolicy" },
    versions: [{ name: "v2", served: true, storage: true, schema: { openAPIV3Schema: { type: "object", "x-kubernetes-preserve-unknown-fields": true } } }],
  },
};

let api: KubeApi;
let session: Kube;
let explorer: Kube;
let agentKube: Kube;
let n = 0;

async function token(ns: string, sa: string): Promise<string> {
  const minted = await api.kube.create(`/api/v1/namespaces/${ns}/serviceaccounts/${sa}/token`, {
    apiVersion: "authentication.k8s.io/v1",
    kind: "TokenRequest",
    spec: { expirationSeconds: 3600 },
  });
  return minted.status.token;
}

/** What a write as `as` came to: "made", or the refusal's words. */
const tried = (write: Promise<unknown>): Promise<string> =>
  write.then(
    () => "made",
    (e: Error) => e.message,
  );

type Container = Record<string, unknown>;
/** A pod in `ns`, its one container's image and fields from `c`, the rest of its spec from `spec`. */
const pod = (c: Container = {}, spec: Record<string, unknown> = {}) => ({
  apiVersion: "v1",
  kind: "Pod",
  metadata: { name: `probe-${++n}` },
  spec: { containers: [{ name: "c", image: `${ZOT}/afk/hub:1`, ...c }], ...spec },
});
const makePod = (as: Kube, ns: string, c?: Container, spec?: Record<string, unknown>) => tried(as.create(`/api/v1/namespaces/${ns}/pods`, pod(c, spec)));
const configMap = (as: Kube, ns: string) =>
  tried(as.create(`/api/v1/namespaces/${ns}/configmaps`, { apiVersion: "v1", kind: "ConfigMap", metadata: { name: `probe-${++n}` }, data: { a: "b" } }));

/** Tries `write` until `said` shows in its refusal: the server enforces a new policy only once its informer holds it. */
async function untilRefused(what: string, said: string, write: () => Promise<string>): Promise<void> {
  for (const until = Date.now() + 60_000; ; await new Promise((done) => setTimeout(done, 250))) {
    const got = await write();
    if (got.includes(said)) return;
    if (Date.now() > until) throw new Error(`${what} wasn't refused with "${said}" within 60 s: ${got}\n${api.log()}`);
  }
}

/** Waits until the server serves `collection`, a CRD's kind being served only once the CRD is established. */
async function untilServed(collection: string): Promise<void> {
  for (const until = Date.now() + 60_000; ; await new Promise((done) => setTimeout(done, 250))) {
    const served = await api.kube.list(collection).then(() => "", (e: Error) => e.message);
    if (!served) return;
    if (Date.now() > until) throw new Error(`${collection} wasn't served within 60 s: ${served}\n${api.log()}`);
  }
}

beforeAll(async () => {
  api = await startKubeApi();
  // The cell's own namespace and the agent's identity there, which the fence release names but a person's install makes.
  await api.kube.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: CELL } });
  // The environments' Gateway and its certificate are Envoy Gateway's and cert-manager's kinds, and the fence's
  // CiliumNetworkPolicies Cilium's, which hold no identity.
  const fence = render("fence").filter((d) => !["Gateway", "Certificate", "CiliumNetworkPolicy"].includes(d.kind));
  // Cilium's policy kind, which the agent writes in a fenced virtual environment under webhookFromNode (AFK-15220).
  await api.kube.create("/apis/apiextensions.k8s.io/v1/customresourcedefinitions", CILIUM_POLICIES);
  await untilServed(`${CILIUM}/ciliumnetworkpolicies`);
  const own = render("cell").filter((d) => ["Role/afk-cell-agent", "RoleBinding/afk-cell-agent", "ServiceAccount/afk-cell-agent"].includes(`${d.kind}/${d.metadata.name}`));
  expect(own).toHaveLength(3);
  const named = new Set(fence.map((d) => `${d.kind}/${d.metadata.name}`));
  expect(POLICIES.filter((p) => !named.has(p))).toEqual([]);
  // Every kind the fence renders here is one the server serves without a CRD: a new kind fails here, to be added to AT.
  expect([...new Set(fence.map((d) => d.kind))].filter((k) => !AT[k])).toEqual([]);
  for (const d of [...fence, ...own]) await api.kube.create(AT[d.kind](d), d);
  session = api.as(await token(SESSIONS, "afk-session-do"));
  explorer = api.as(await token(SESSIONS, "afk-session-explore-shop"));
  agentKube = api.as(await token(CELL, "afk-cell-agent"));
  // The server reads RBAC and each admission policy through informers that can lag what was just applied, so
  // nothing below starts until each policy a case's first assertion relies on has refused once, and each
  // identity's binding has let it through to admission (a refusal by a policy comes after RBAC's yes).
  const marked = { "afk.dev-squad.com/made-by": SESSIONS };
  await untilRefused("a session's afk- namespace", "makes no afk- namespace", () =>
    tried(session.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: `afk-${++n}`, labels: marked } })),
  );
  await untilRefused("the agent's namespace named for no cell", "the cell agent makes only namespaces named for its cell", () =>
    tried(agentKube.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: `elsewhere-${++n}` } })),
  );
  // An explorer's binding, by the read its first case makes; its writes RBAC refuses before admission.
  for (const until = Date.now() + 60_000; ; await new Promise((done) => setTimeout(done, 250))) {
    const read = await explorer.list("/api/v1/namespaces").then(() => "", (e: Error) => e.message);
    if (!read) break;
    if (Date.now() > until) throw new Error(`the explorer couldn't list namespaces within 60 s: ${read}\n${api.log()}`);
  }
  // afk-sessions-kube-egress: a pod in a marked namespace with no afk-sessions-egress there.
  const probe = `egress-probe-${++n}`;
  await session.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: probe, labels: marked } });
  await untilRefused("a pod where no egress is held", "ValidatingAdmissionPolicy 'afk-sessions-kube-egress'", () => makePod(session, probe));
  // A namespace as deploy/cell/sessions-kube-namespace.sh makes it: marked, with its egress held.
  await session.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: MADE, labels: marked } });
  await session.create(`/apis/networking.k8s.io/v1/namespaces/${MADE}/networkpolicies`, {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: "afk-sessions-egress" },
    spec: { podSelector: {}, policyTypes: ["Egress"], egress: [{ to: [{ podSelector: {} }] }] },
  });
  // The egress policy reads that NetworkPolicy as its param through an informer too, so a plain pod is tried until it is admitted.
  for (const until = Date.now() + 60_000; ; await new Promise((done) => setTimeout(done, 250))) {
    const got = await makePod(session, MADE);
    if (got === "made") break;
    if (Date.now() > until) throw new Error(`a plain pod beside afk-sessions-egress wasn't admitted within 60 s: ${got}\n${api.log()}`);
  }
}, 180_000);
afterAll(async () => {
  await api?.stop();
});

describe("a session's identity under the fence (AFK-8137)", () => {
  it("makes a plain pod from the cell's Zot in a namespace it made", async () => {
    expect(await makePod(session, MADE)).toBe("made");
    expect(await configMap(session, MADE)).toBe("made");
  });

  it("is refused a pod that mounts a Secret, or reads one into its environment", async () => {
    expect(await makePod(session, MADE, {}, { volumes: [{ name: "s", secret: { secretName: "anything" } }] })).toContain("mounts no host path, Secret or CSI volume");
    expect(await makePod(session, MADE, {}, { volumes: [{ name: "s", projected: { sources: [{ secret: { name: "anything" } }] } }] })).toContain("mounts no host path, Secret or CSI volume");
    expect(await makePod(session, MADE, { env: [{ name: "K", valueFrom: { secretKeyRef: { name: "anything", key: "k" } } }] })).toContain("reads no Secret into its environment");
    expect(await makePod(session, MADE, { envFrom: [{ secretRef: { name: "anything" } }] })).toContain("reads no Secret into its environment");
  });

  it("reads no Secret itself, even in a namespace it made", async () => {
    await api.kube.create(`/api/v1/namespaces/${MADE}/secrets`, { apiVersion: "v1", kind: "Secret", metadata: { name: "kept" }, stringData: { k: "v" } });
    await expect(session.get(`/api/v1/namespaces/${MADE}/secrets/kept`)).rejects.toThrow(/: 403\b/);
  });

  it("is refused an image on another host, another client's products, or Zot by another name", async () => {
    for (const image of ["registry.example.test/tool:1", `${ZOT}/products/globex/app:1`, "zot.example.test/afk/hub:1", `${ZOT}.evil.example.test/afk/hub:1`]) {
      expect(await makePod(session, MADE, { image })).toContain("in a pod's containers");
    }
    expect(await makePod(session, MADE, {}, { initContainers: [{ name: "i", image: "registry.example.test/tool:1" }] })).toContain("in a pod's initContainers");
    // What the gateway's mirrors and AFK-6331's open names let through.
    expect(await makePod(session, MADE, { image: `${ZOT}/mirror/docker.io/library/busybox:1` })).toBe("made");
    expect(await makePod(session, MADE, { image: "busybox:1" })).toBe("made");
  });

  it("is refused a privileged, escalating or host pod, or one running as another ServiceAccount", async () => {
    expect(await makePod(session, MADE, { securityContext: { privileged: true } })).toContain("no privileged or escalating containers");
    expect(await makePod(session, MADE, { securityContext: { allowPrivilegeEscalation: true } })).toContain("no privileged or escalating containers");
    expect(await makePod(session, MADE, { securityContext: { capabilities: { add: ["NET_ADMIN"] } } })).toContain("no added capability");
    expect(await makePod(session, MADE, {}, { hostNetwork: true })).toContain("never shares its node's network, processes or IPC");
    expect(await makePod(session, MADE, {}, { volumes: [{ name: "h", hostPath: { path: "/" } }] })).toContain("mounts no host path, Secret or CSI volume");
    expect(await makePod(session, MADE, {}, { serviceAccountName: "afk-cell-agent" })).toContain("runs as its namespace's default ServiceAccount");
  });

  it("is refused a workload whose template does what a pod may not", async () => {
    const deployment = {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: "probe" },
      spec: { selector: { matchLabels: { a: "b" } }, template: { metadata: { labels: { a: "b" } }, spec: pod({ image: "registry.example.test/tool:1" }).spec } },
    };
    expect(await tried(session.create(`/apis/apps/v1/namespaces/${MADE}/deployments`, deployment))).toContain("in a pod's containers");
  });

  it("writes in no namespace that isn't afk's to give it: one unmarked, the cell's, or its own", async () => {
    await api.kube.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: "someone" } });
    const words = "writes and execs only in a namespace it made";
    expect(await configMap(session, "someone")).toContain(words);
    expect(await makePod(session, "someone")).toContain(words);
    expect(await configMap(session, "default")).toContain(words);
    expect(await configMap(session, CELL)).toContain(words);
    expect(await configMap(session, SESSIONS)).toContain("never writes, execs or mints a token in its own namespace");
    // A namespace made without the mark is never its own.
    expect(await tried(session.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: `unmarked-${++n}` } }))).toContain(words);
  });

  it("makes no afk- namespace, nor one labelled a cell's, and keeps the mark on its own", async () => {
    const mark = { "afk.dev-squad.com/made-by": SESSIONS };
    expect(await tried(session.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: `afk-${++n}`, labels: mark } }))).toContain("makes no afk- namespace");
    expect(
      await tried(session.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: `cellish-${++n}`, labels: { ...mark, "afk.dev-squad.com/cell": "fixture" } } })),
    ).toContain("is no cell's");
    expect(await tried(session.patch(`/api/v1/namespaces/${MADE}`, { metadata: { labels: { "afk.dev-squad.com/made-by": null } } }))).toContain(`keeps afk.dev-squad.com/made-by=${SESSIONS}`);
  });

  it("is refused a pod in a namespace it made until that namespace's egress is held", async () => {
    const bare = `bare-${++n}`;
    await session.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: bare, labels: { "afk.dev-squad.com/made-by": SESSIONS } } });
    // With no policy there at all the binding finds no param, and its Deny refuses before the rule's own words.
    expect(await makePod(session, bare)).toContain("ValidatingAdmissionPolicy 'afk-sessions-kube-egress'");
    expect(await makePod(api.kube, bare)).toContain("ValidatingAdmissionPolicy 'afk-sessions-kube-egress'");
    const some = {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { name: "afk-sessions-egress", namespace: bare },
      spec: { podSelector: { matchLabels: { some: "pods" } }, policyTypes: ["Egress"], egress: [{ to: [{ podSelector: {} }] }] },
    };
    expect(await tried(session.create(`/apis/networking.k8s.io/v1/namespaces/${bare}/networkpolicies`, some))).toContain("afk-sessions-egress selects every pod in its namespace for Egress");
    // One the admin wrote selecting only some pods holds none.
    await api.kube.apply(`/apis/networking.k8s.io/v1/namespaces/${bare}/networkpolicies/afk-sessions-egress`, some);
    await untilRefused("a pod beside an egress policy holding only some pods", "needs NetworkPolicy afk-sessions-egress", () => makePod(session, bare));
  });

  it("changes neither its own binding nor the policies that hold it", async () => {
    expect(await tried(session.remove(`${ADMISSION}/validatingadmissionpolicybindings/afk-sessions-kube`))).not.toBe("made");
    expect(await tried(session.remove(`${RBAC}/clusterrolebindings/afk-session-do-narrow`))).not.toBe("made");
    expect(await api.kube.get(`${ADMISSION}/validatingadmissionpolicybindings/afk-sessions-kube`)).not.toBeNull();
  });
});

describe("an explorer's identity under the fence (AFK-8137)", () => {
  it("reads the cluster-scoped kinds, and asks what it may", async () => {
    expect((await explorer.list("/api/v1/namespaces")).map((ns) => ns.metadata.name)).toContain(MADE);
    const review = await explorer.create("/apis/authorization.k8s.io/v1/selfsubjectaccessreviews", {
      apiVersion: "authorization.k8s.io/v1",
      kind: "SelfSubjectAccessReview",
      spec: { resourceAttributes: { verb: "create", resource: "configmaps", namespace: MADE } },
    });
    expect(review.status.allowed).toBe(false);
  });

  it("writes nothing, even in a namespace a session made", async () => {
    expect(await configMap(explorer, MADE)).not.toBe("made");
    expect(await makePod(explorer, MADE)).not.toBe("made");
    await expect(explorer.get(`/api/v1/namespaces/${MADE}/configmaps`)).rejects.toThrow(/: 403\b/);
  });
});

describe("the cell agent's identity under the fence (AFK-8137)", () => {
  const client = { id: "c1", slug: "acme", name: "Acme" };
  const env = "do-copy-2ec8a29-d167";
  const ns = `fixture-shop-${env}`;
  const cfg = readConfig({
    CELL_NAME: "fixture",
    CELL_NAMESPACE: CELL,
    HUB_MACHINES: "https://machines.example.test",
    HUB_JOIN: "https://join.example.test",
    CELL_ZOT_HOST: ZOT,
    CELL_CLIENT_ROLE: "afk-cell-fixture-client",
    CELL_GATEWAY: "1",
    CELL_OPENBAO: "0",
    CELL_ENV_DOMAIN: "cell.afk.example.com",
    CELL_ENV_GATEWAY: JSON.stringify({ name: "environments", namespace: CELL }),
    CELL_ENV_INGRESS_PODS: JSON.stringify({ namespace: "envoy-gateway-system", labels: { app: "envoy" } }),
  });

  /** An agent on the server as afk-cell-agent, with helm and kubectl stand-ins that answer as an install would. */
  function stood(): { agent: Agent; dir: string } {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-cell-fence-agent-"));
    for (const [name, script] of [
      ["helm", `#!/bin/sh\necho "Release \\"$3\\" has been upgraded."\n`],
      ["kubectl", `#!/bin/sh\nfor a; do [ "$a" = apply ] && { cat > /dev/null; echo applied; exit 0; }; done\nfor a; do [ "$a" = json ] && { printf '{"items":[]}'; exit 0; }; done\necho ok\n`],
    ]) {
      writeFileSync(path.join(dir, name), script);
      chmodSync(path.join(dir, name), 0o755);
    }
    const agent = new Agent(cfg, agentKube);
    agent.served.set(client.id, client);
    agent.bindingPollMs = 100;
    agent.helm = path.join(dir, "helm");
    agent.kubectl = path.join(dir, "kubectl");
    return { agent, dir };
  }

  it("installs a Do's virtual environment through its own client, holding only the rendered roles", async () => {
    const { agent, dir } = stood();
    // vcluster's syncer stands in: its pod and its kubeconfig's Secret, once the namespace is there.
    const config = Buffer.from("apiVersion: v1\nclusters:\n- cluster:\n    server: https://localhost:8443\n").toString("base64");
    let done = false;
    const syncer = (async () => {
      for (const until = Date.now() + 120_000; !done && Date.now() < until; await new Promise((r) => setTimeout(r, 100))) {
        if (!(await api.kube.get(`/api/v1/namespaces/${ns}`))) continue;
        // Its pod, started, which the reads after the chart look for, before the Secret environmentTarget waits on.
        await api.kube.create(`/api/v1/namespaces/${ns}/pods`, { apiVersion: "v1", kind: "Pod", metadata: { name: "vcluster-0" }, spec: { containers: [{ name: "syncer", image: `${ZOT}/mirror/vcluster:1` }] } });
        await api.kube.patch(`/api/v1/namespaces/${ns}/pods/vcluster-0/status`, { status: { startTime: new Date().toISOString() } });
        await api.kube.create(`/api/v1/namespaces/${ns}/secrets`, { apiVersion: "v1", kind: "Secret", metadata: { name: "vc-vcluster" }, data: { config } });
        return;
      }
    })();
    try {
      // envInstall's own steps, in its order, each call the agent makes itself reaching the server as
      // afk-cell-agent. Its chart or manifests and its rollout go in through /tools/kubectl and helm as the
      // deployer or the virtual cluster's admin, never the agent, so they are left out.
      // A gateway token of the agent's shape, built so the secret scan reads no key in it (.gitleaks.toml).
      const gateway = { token: ["afkgw1", "fixture"].join("."), id: "g" };
      const way = wayOut(cfg, "env-install", { env, gateway } as never, client);
      const made = await agent.ensureEnvironment(client, "shop", env, way, { virtual: true });
      expect(made).toBe(ns);
      const log: string[] = [];
      const kc = await agent.environmentTarget(made, true, dir, log, way.fenced, true);
      expect(log).toContain("▶ its virtual cluster");
      // The reads after the chart: the pods whose tokens a syncer kept in annotations.
      await agent.sweepTokens(made, kc, log);
    } finally {
      done = true;
      await syncer;
      rmSync(dir, { recursive: true, force: true });
    }
    const made = await api.kube.get(`/api/v1/namespaces/${ns}`);
    expect(made?.metadata.labels).toMatchObject({ "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/purpose": "environment" });
    expect(await api.kube.get(`${RBAC}/namespaces/${ns}/rolebindings/afk-cell-agent`)).not.toBeNull();
    expect(await api.kube.get(`${RBAC}/clusterrolebindings/afk-cell-fixture-vc-${ns}`)).not.toBeNull();
    expect(await api.kube.get(`/api/v1/namespaces/${ns}/secrets/afk-egress`)).not.toBeNull();
    // Under webhookFromNode, its own binding of the environment API role there, and the policy it grants (AFK-15220).
    expect((await api.kube.get(`${RBAC}/namespaces/${ns}/rolebindings/${VCLUSTER_API_BINDING}`))?.roleRef.name).toBe("afk-cell-fixture-environment-api");
    expect((await api.kube.get(`${CILIUM}/namespaces/${ns}/ciliumnetworkpolicies/${VCLUSTER_API_POLICY}`))?.spec.egress).toEqual([
      { toEntities: ["kube-apiserver"], toPorts: [{ ports: [{ port: "6443", protocol: "TCP" }] }] },
    ]);
  }, 180_000);

  it("binds the environment API role in an environment's namespace alone, and writes no other Cilium policy (AFK-15220)", async () => {
    const workloads = "fixture-acme-workloads";
    await api.kube.create("/api/v1/namespaces", {
      apiVersion: "v1",
      kind: "Namespace",
      metadata: { name: workloads, labels: { "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/purpose": "workloads" } },
    });
    const bind = (at: string) =>
      tried(
        agentKube.create(`${RBAC}/namespaces/${at}/rolebindings`, {
          apiVersion: "rbac.authorization.k8s.io/v1",
          kind: "RoleBinding",
          metadata: { name: `${VCLUSTER_API_BINDING}-${++n}` },
          roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "afk-cell-fixture-environment-api" },
          subjects: [{ kind: "ServiceAccount", name: "afk-cell-agent", namespace: CELL }],
        }),
      );
    expect(await bind(workloads)).toContain("the cell agent binds only its cell's own roles");
    expect(await bind(ns)).toBe("made");
    // The role grants one policy by name: another in the environment, or any where the agent holds no binding, is RBAC's no.
    const policy = (name: string) => ({ apiVersion: "cilium.io/v2", kind: "CiliumNetworkPolicy", metadata: { name }, spec: { endpointSelector: {}, egress: [{ toEntities: ["host"] }] } });
    expect(await tried(agentKube.create(`${CILIUM}/namespaces/${ns}/ciliumnetworkpolicies`, policy("afk-cell-wider")))).toMatch(/: 403\b/);
    expect(await tried(agentKube.apply(`${CILIUM}/namespaces/${workloads}/ciliumnetworkpolicies/${VCLUSTER_API_POLICY}`, policy(VCLUSTER_API_POLICY)))).toMatch(/: 403\b/);
  });

  it("is refused a read in an environment the client role doesn't grant, as AFK-8268's was", async () => {
    await expect(agentKube.get(`/apis/apps/v1/namespaces/${ns}/statefulsets/vcluster`)).rejects.toThrow(/: 403\b/);
  });

  it("lists the cluster's own workloads cluster-wide, as the room beside its sessions is read, and gets none by name (AFK-10742)", async () => {
    expect(Array.isArray(await agentKube.list("/apis/apps/v1/deployments"))).toBe(true);
    expect(Array.isArray(await agentKube.list("/apis/apps/v1/statefulsets"))).toBe(true);
    // No CloudNativePG here: its clusters' list 404s, and the read counts the rest rather than none.
    expect(await new Agent(cfg, agentKube).readWorkloads()).not.toBeNull();
    await expect(agentKube.get("/apis/apps/v1/namespaces/kube-system/deployments/coredns")).rejects.toThrow(/: 403\b/);
  });

  it("reads no Secret where it hasn't bound the client role", async () => {
    await expect(agentKube.get(`/api/v1/namespaces/${MADE}/secrets/kept`)).rejects.toThrow(/: 403\b/);
  });

  it("makes no namespace outside its cell, and writes in none not labelled for it", async () => {
    expect(await tried(agentKube.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: "fixture-unlabelled" } }))).toContain(
      "the cell agent makes only namespaces named for its cell",
    );
    expect(
      await tried(agentKube.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: "globex-x", labels: { "afk.dev-squad.com/cell": "fixture" } } })),
    ).toContain("the cell agent makes only namespaces named for its cell");
    expect(
      await tried(
        agentKube.create(`${RBAC}/namespaces/${MADE}/rolebindings`, {
          apiVersion: "rbac.authorization.k8s.io/v1",
          kind: "RoleBinding",
          metadata: { name: "afk-cell-agent" },
          roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "afk-cell-fixture-client" },
          subjects: [{ kind: "ServiceAccount", name: "afk-cell-agent", namespace: CELL }],
        }),
      ),
    ).toContain("the cell agent writes only in namespaces labelled for its cell");
  });

  it("binds cluster-wide only the vcluster role", async () => {
    expect(
      await tried(
        agentKube.create(`${RBAC}/clusterrolebindings`, {
          apiVersion: "rbac.authorization.k8s.io/v1",
          kind: "ClusterRoleBinding",
          metadata: { name: `afk-cell-fixture-vc-${ns}-x` },
          roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "afk-cell-fixture-client" },
          subjects: [{ kind: "ServiceAccount", name: "vc-vcluster", namespace: ns }],
        }),
      ),
    ).not.toBe("made");
  });
});

describe("the one CiliumNetworkPolicy an environment holds (AFK-15220, AFK-15238)", () => {
  const env = "fixture-shop-do-afk-15238";
  const spec = () => ({
    endpointSelector: { matchLabels: { app: "vcluster" }, matchExpressions: [{ key: "vcluster.loft.sh/managed-by", operator: "DoesNotExist" }] },
    egress: [{ toEntities: ["kube-apiserver"], toPorts: [{ ports: [{ port: "6443", protocol: "TCP" }] }] }],
  });
  // A dry run, which admission judges and the server never stores, unless `keep`.
  const write = (name: string, body: Record<string, unknown>, at = env, keep = false) =>
    tried(
      api.kube.create(`${CILIUM}/namespaces/${at}/ciliumnetworkpolicies${keep ? "" : "?dryRun=All"}`, { apiVersion: "cilium.io/v2", kind: "CiliumNetworkPolicy", metadata: { name }, ...body }),
    );
  const said = "afk-cell-vcluster-api lets a virtual cluster's control plane reach the kube-apiserver entity on TCP 6443, and nothing else";

  beforeAll(async () => {
    await api.kube.create("/api/v1/namespaces", {
      apiVersion: "v1",
      kind: "Namespace",
      metadata: { name: env, labels: { "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/purpose": "environment" } },
    });
    const host = spec();
    host.egress[0].toEntities = ["host"];
    // The server enforces the policy only once its informer holds it.
    await untilRefused("a CNP to the host entity", said, () => write("afk-cell-vcluster-api", { spec: host }));
  }, 90_000);

  it("refuses, even to the cluster's admin, every spec but the agent's, and any other name or a specs list", async () => {
    const variants: [string, (s: ReturnType<typeof spec>) => Record<string, unknown>][] = [
      ["the host entity beside", (s) => ((s.egress[0].toEntities = ["kube-apiserver", "host"]), { spec: s })],
      ["the whole world", (s) => ((s.egress[0].toEntities = ["world"]), { spec: s })],
      ["the kubelet's port in its place", (s) => ((s.egress[0].toPorts[0].ports[0].port = "10250"), { spec: s })],
      ["any protocol", (s) => ((s.egress[0].toPorts[0].ports[0].protocol = "ANY"), { spec: s })],
      ["443 beside 6443", (s) => (s.egress[0].toPorts[0].ports.push({ port: "443", protocol: "TCP" }), { spec: s })],
      ["any port", (s) => ((s.egress[0] as Record<string, unknown>).toPorts = undefined, { spec: JSON.parse(JSON.stringify(s)) })],
      ["a second rule", (s) => (s.egress.push({ toEntities: ["remote-node"], toPorts: s.egress[0].toPorts }), { spec: s })],
      ["a synced pod's selector", (s) => ((s.endpointSelector.matchExpressions = []), { spec: s })],
      ["every pod", (s) => ((s.endpointSelector = {} as never), { spec: s })],
      ["an ingress rule beside", (s) => ({ spec: { ...s, ingress: [{ fromEntities: ["host"] }] } })],
      ["a specs list beside", (s) => ({ spec: s, specs: [{ endpointSelector: {}, egress: [{ toEntities: ["host"] }] }] })],
    ];
    for (const [what, make] of variants) expect([what, await write("afk-cell-vcluster-api", make(spec()))]).toEqual([what, expect.stringContaining(said)]);
    expect(await write("afk-cell-wider", { spec: spec() })).toContain("the only CiliumNetworkPolicy in an environment is the agent's afk-cell-vcluster-api");
  });

  it("admits exactly the agent's spec, and lets it be changed to nothing else", async () => {
    expect(await write("afk-cell-vcluster-api", { spec: spec() }, env, true)).toBe("made");
    const path = `${CILIUM}/namespaces/${env}/ciliumnetworkpolicies/afk-cell-vcluster-api`;
    const wider = spec();
    wider.egress[0].toEntities = ["host"];
    expect(await tried(api.kube.apply(path, { apiVersion: "cilium.io/v2", kind: "CiliumNetworkPolicy", metadata: { name: "afk-cell-vcluster-api", namespace: env }, spec: wider }))).toContain(said);
    expect((await api.kube.get(path))!.spec).toEqual(spec());
    // A namespace not an environment's is left to the cell's other rules.
    expect(await write("anything", { spec: { endpointSelector: {}, egress: [{ toEntities: ["host"] }] } }, MADE)).toBe("made");
  });
});

describe("which class a pod in a client's checks namespace names (AFK-14079)", () => {
  it("admits the landing and Do classes, and refuses a class above a landing or a Do's do-back tier", async () => {
    const ns = "fixture-acme-checks";
    await api.kube.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: ns, labels: { "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/purpose": "checks" } } });
    // The classes as the fence makes them where the cell runs sessions, which these values don't turn on.
    const classes: [string, number, string][] = [["landing", 5000, "PreemptLowerPriority"], ["do", 1000, "Never"], ["do-back-1", 1100, "Never"], ["conversation", 10000, "PreemptLowerPriority"]];
    for (const [c, value, preemptionPolicy] of classes) {
      await api.kube.create(AT.PriorityClass({} as Doc), { apiVersion: "scheduling.k8s.io/v1", kind: "PriorityClass", metadata: { name: `afk-cell-fixture-${c}` }, value, preemptionPolicy }).catch(() => {});
    }
    const named = (c: string) => makePod(api.kube, ns, {}, { priorityClassName: `afk-cell-fixture-${c}` });
    await untilRefused("a checks pod naming the conversation class", "may not name PriorityClass afk-cell-fixture-conversation", () => named("conversation"));
    expect(await named("do")).toBe("made");
    expect(await named("landing")).toBe("made");
    expect(await named("do-back-1")).toContain("may not name PriorityClass afk-cell-fixture-do-back-1");
  });
});
