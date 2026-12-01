import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import type { Kube } from "./agent.mts";
import { startKubeApi, type KubeApi } from "./kube-api.fixture.ts";
import { stampStandIn } from "./chart-image.fixture";

// The fence's afk-sessions-kube-environments policy on a session's exec,
// attach and ephemeral containers (AFK-9139), as the cell chart renders it,
// applied to a real kube-apiserver at the cells' version and called as a
// session's identity, as sessions-kube-claims.kube.test.ts does. No kubelet
// runs, so a CONNECT admission lets through fails after it, on the pod's
// node, and a refusal is told apart by the policy's own words.
const PAST = '"nowhere" not found';

const SESSIONS = "afk-sessions-kube";
const OFF = "integration";
const BEHIND = "do-copy";
const FENCE = "afk.dev-squad.com/fence";
// Namespaces on the chart's default closed list (deploy/cell/chart/values.yaml), and two off it.
const HUB = "afk";
const IN_MARKED = "zot";
const IN_ENV = "openbao";
const UNMADE = "elsewhere";
const MADE = "made-here";
const EXEC_RULE = "a session's identity execs and attaches in no pod of an own environment outside the gateway";
// The afk-sessions-kube policy's fail-closed rule (AFK-1933), by its opening words: the line goes on to name the escapes.
const MADE_RULE = "a session's identity writes and execs only in a namespace it made";
const MADE_BY = { "afk.dev-squad.com/made-by": "afk-sessions-kube" };
const LABEL_RULE = `carries the label ${FENCE}`;
const values = `name: fixture
hub: { machines: https://m.example.test, join: https://j.example.test }
zot: { hostname: zot.fixture.example.test }
sessionsKube:
  enabled: true
  identities: [do]
  ownProducts: [afk]
`;

type Doc = { apiVersion: string; kind: string; metadata: { name: string; namespace?: string } };

function render(): Doc[] {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-sessions-exec-"));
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

/** Where a rendered object is created: its kind's collection. */
const AT: Record<string, (d: Doc) => string> = {
  Namespace: () => "/api/v1/namespaces",
  ServiceAccount: (d) => `/api/v1/namespaces/${d.metadata.namespace}/serviceaccounts`,
  ClusterRole: () => "/apis/rbac.authorization.k8s.io/v1/clusterroles",
  ClusterRoleBinding: () => "/apis/rbac.authorization.k8s.io/v1/clusterrolebindings",
  ValidatingAdmissionPolicy: () => "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies",
  ValidatingAdmissionPolicyBinding: () => "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicybindings",
};
/** The rendered objects the rules need: the identity, its write role and binding, and both policies that hold it. */
const NEEDED = new Set([
  "Namespace",
  "ServiceAccount",
  "ClusterRole/afk-sessions-kube",
  "ClusterRoleBinding",
  "ValidatingAdmissionPolicy/afk-sessions-kube",
  "ValidatingAdmissionPolicyBinding/afk-sessions-kube",
  "ValidatingAdmissionPolicy/afk-sessions-kube-environments",
  "ValidatingAdmissionPolicyBinding/afk-sessions-kube-environments",
]);

const env = (name: string, egress?: string) => ({
  apiVersion: "v1",
  kind: "Namespace",
  metadata: { name, labels: { "afk.dev-squad.com/purpose": "environment", "afk.dev-squad.com/product": "afk", ...(egress ? { "afk.dev-squad.com/egress": egress } : {}) } },
});
// The agent's afk-cell-fenced, in the shape the param rule asks (sessions-kube.test.ts holds the agent's to it).
const fenced = {
  apiVersion: "networking.k8s.io/v1",
  kind: "NetworkPolicy",
  metadata: { name: "afk-cell-fenced" },
  spec: { podSelector: { matchExpressions: [{ key: FENCE, operator: "Exists" }] }, policyTypes: ["Egress"] },
};
// On a node no kubelet serves, so a CONNECT admission lets through fails there.
const pod = (name: string, labels: Record<string, string> = {}) => ({
  apiVersion: "v1",
  kind: "Pod",
  metadata: { name, labels },
  spec: { nodeName: "nowhere", containers: [{ name: "c", image: "zot.fixture.example.test/afk/hub:1" }] },
});

let api: KubeApi;
let session: Kube;

/** What a CONNECT was answered: the error's words, a refusal's or, past admission, the missing node's. */
async function connect(ns: string, name: string, sub: string, query: string): Promise<string> {
  return session.create(`/api/v1/namespaces/${ns}/pods/${name}/${sub}?${query}`, {}).then(
    () => "",
    (e: Error) => e.message,
  );
}
const exec = (ns: string, name: string) => connect(ns, name, "exec", "command=sh&stdout=true");
const attach = (ns: string, name: string) => connect(ns, name, "attach", "stdout=true");
const forward = (ns: string, name: string) => connect(ns, name, "portforward", "ports=8080");
const debug = (ns: string, name: string) =>
  session
    .patch(`/api/v1/namespaces/${ns}/pods/${name}/ephemeralcontainers`, {
      spec: { ephemeralContainers: [{ name: "debugger", image: "zot.fixture.example.test/afk/hub:1", stdin: true, tty: true }] },
    }, "strategic")
    .then(
      () => "",
      (e: Error) => e.message,
    );

beforeAll(async () => {
  api = await startKubeApi();
  const docs = render().filter((d) => NEEDED.has(d.kind) || NEEDED.has(`${d.kind}/${d.metadata.name}`));
  expect(docs.map((d) => `${d.kind}/${d.metadata.name}`).sort()).toEqual([
    "ClusterRole/afk-sessions-kube",
    "ClusterRoleBinding/afk-session-do-narrow",
    "Namespace/afk-sessions-kube",
    "ServiceAccount/afk-session-do",
    "ValidatingAdmissionPolicy/afk-sessions-kube",
    "ValidatingAdmissionPolicy/afk-sessions-kube-environments",
    "ValidatingAdmissionPolicyBinding/afk-sessions-kube",
    "ValidatingAdmissionPolicyBinding/afk-sessions-kube-environments",
  ]);
  for (const d of docs) await api.kube.create(AT[d.kind](d), d);
  // The narrow role grants no ephemeral container, so RBAC alone refuses kubectl debug today. This
  // grants it here, so the case shows the policy holds it too, should the role ever grow one.
  await api.kube.create(AT.ClusterRole({} as Doc), {
    apiVersion: "rbac.authorization.k8s.io/v1",
    kind: "ClusterRole",
    metadata: { name: "fixture-debug" },
    rules: [{ apiGroups: [""], resources: ["pods/ephemeralcontainers"], verbs: ["update", "patch"] }],
  });
  await api.kube.create(AT.ClusterRoleBinding({} as Doc), {
    apiVersion: "rbac.authorization.k8s.io/v1",
    kind: "ClusterRoleBinding",
    metadata: { name: "fixture-debug" },
    roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "fixture-debug" },
    subjects: [{ kind: "ServiceAccount", name: "afk-session-do", namespace: SESSIONS }],
  });
  const minted = await api.kube.create(`/api/v1/namespaces/${SESSIONS}/serviceaccounts/afk-session-do/token`, {
    apiVersion: "authentication.k8s.io/v1",
    kind: "TokenRequest",
    spec: { expirationSeconds: 3600 },
  });
  session = api.as(minted.status.token);
  // afk-integration's shape, and a Do's copy behind the gateway, each with a pod of the environment's own and a labelled one.
  for (const [ns, egress] of [[OFF, undefined], [BEHIND, "gateway"]] as const) {
    await api.kube.create("/api/v1/namespaces", env(ns, egress));
    await api.kube.create(`/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies`, fenced);
    await api.kube.create(`/api/v1/namespaces/${ns}/pods`, pod("hub"));
    await api.kube.create(`/api/v1/namespaces/${ns}/pods`, pod("probe", { [FENCE]: "true" }));
  }
  // The hub's namespace on the default closed list, and two more closed ones carrying each escape the rule
  // allows: the mark of a namespace made here, and an own environment's labels behind the gateway, where
  // the environments policy lets everything past. Then one nobody made, and one made here.
  const closedEnv = env(IN_ENV, "gateway");
  for (const [ns, labels] of [
    [HUB, {}],
    [IN_MARKED, MADE_BY],
    [IN_ENV, closedEnv.metadata.labels],
    [UNMADE, {}],
    [MADE, MADE_BY],
  ] as const) {
    await api.kube.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: ns, labels } });
    await api.kube.create(`/api/v1/namespaces/${ns}/pods`, pod("zot"));
  }
  // The server enforces a new policy only once its informer holds it, so an exec the rule refuses is tried until the refusal shows.
  for (const until = Date.now() + 60_000; ; await new Promise((done) => setTimeout(done, 250))) {
    // A write, not a CONNECT, shows the fail-closed rule loaded, so a policy that stops matching CONNECT fails the cases below.
    const wrote = await session.create(`/api/v1/namespaces/${HUB}/configmaps`, { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "probe" } }).then(
      () => "",
      (e: Error) => e.message,
    );
    if ((await exec(OFF, "hub")).includes(EXEC_RULE) && wrote.includes(MADE_RULE)) break;
    if (Date.now() > until) throw new Error(`the policy refused no exec within 60 s\n${api.log()}`);
  }
}, 180_000);
afterAll(async () => {
  await api?.stop();
});

describe("a session's exec, attach and debug in an own environment outside the gateway (AFK-9139)", () => {
  it("refuses an exec and an attach on a pod of the environment's own", async () => {
    expect(await exec(OFF, "hub")).toContain(EXEC_RULE);
    expect(await attach(OFF, "hub")).toContain(EXEC_RULE);
  });

  it("refuses them on a labelled pod too, since admission never sees the pod an exec names", async () => {
    expect(await exec(OFF, "probe")).toContain(EXEC_RULE);
    expect(await attach(OFF, "probe")).toContain(EXEC_RULE);
  });

  it("lets a port-forward through, which reaches a pod's ports and not the internet", async () => {
    expect(await forward(OFF, "hub")).toContain(PAST);
  });

  it("refuses an ephemeral container on a pod without the fence label, and lets one onto a labelled pod", async () => {
    expect(await debug(OFF, "hub")).toContain(LABEL_RULE);
    expect(await debug(OFF, "probe")).toBe("");
  });
});

describe("a session's exec in a Do's own environment behind the gateway (AFK-9139)", () => {
  it("keeps today's rules: exec, attach, port-forward and debug go past admission", async () => {
    for (const said of [await exec(BEHIND, "hub"), await attach(BEHIND, "hub"), await forward(BEHIND, "hub")]) expect(said).toContain(PAST);
    expect(await debug(BEHIND, "hub")).toBe("");
  });
});

describe("a session's exec, attach and port-forward in a namespace it may not write in (AFK-10904)", () => {
  const all = async (ns: string) => [await exec(ns, "zot"), await attach(ns, "zot"), await forward(ns, "zot")];

  it("refuses all three in the hub's namespace, on the closed list", async () => {
    for (const said of await all(HUB)) expect(said).toContain(MADE_RULE);
  });

  it("refuses them in a closed namespace carrying the mark of one made here", async () => {
    for (const said of await all(IN_MARKED)) expect(said).toContain(MADE_RULE);
  });

  it("refuses them in a closed namespace labelled an own environment behind the gateway", async () => {
    for (const said of await all(IN_ENV)) expect(said).toContain(MADE_RULE);
  });

  it("refuses them in a namespace nobody made, off the closed list", async () => {
    for (const said of await all(UNMADE)) expect(said).toContain(MADE_RULE);
  });

  it("lets all three past admission in a namespace made here", async () => {
    for (const said of await all(MADE)) expect(said).toContain(PAST);
  });
});
