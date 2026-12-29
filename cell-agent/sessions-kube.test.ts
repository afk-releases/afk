import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

type Rule = {
  apiGroups: string[];
  resources: string[];
  verbs: string[];
  resourceNames?: string[];
};
type Doc = {
  kind: string;
  metadata: { name: string; namespace?: string };
  rules?: Rule[];
  roleRef?: { name: string };
  subjects?: { name: string }[];
  spec?: {
    validations?: { expression: string; message: string }[];
    paramKind?: { apiVersion: string; kind: string };
    paramRef?: { name: string; namespace?: string; parameterNotFoundAction: string };
    matchConstraints?: { namespaceSelector?: unknown; resourceRules?: { resources: string[]; operations: string[] }[] };
    matchConditions?: unknown[];
    ingress?: { from: unknown[] }[];
    endpointSelector?: unknown;
    egress?: Record<string, unknown>[];
  };
};

// What the cluster-wide role may read: cluster-scoped kinds alone, so no
// namespace's contents are read but where a RoleBinding puts them (AFK-2708).
const CLUSTER_SCOPED = new Set([
  "/namespaces",
  "/nodes",
  "metrics.k8s.io/nodes",
  "storage.k8s.io/storageclasses",
  "apiextensions.k8s.io/customresourcedefinitions",
  "scheduling.k8s.io/priorityclasses",
  "node.k8s.io/runtimeclasses",
  "networking.k8s.io/ingressclasses",
  "admissionregistration.k8s.io/validatingadmissionpolicies",
  "admissionregistration.k8s.io/validatingadmissionpolicybindings",
  "admissionregistration.k8s.io/mutatingadmissionpolicies",
  "admissionregistration.k8s.io/mutatingadmissionpolicybindings",
  "admissionregistration.k8s.io/validatingwebhookconfigurations",
  "admissionregistration.k8s.io/mutatingwebhookconfigurations",
]);
const READS = ["get", "list", "watch"];

describe.skipIf(!helm)("the fence's sessionsKube roles (AFK-1933, AFK-2708)", () => {
  // `present`: render as though every namespace named were there, which a template's `lookup` never sees.
  // `edit`: rewrite the template first, as `present` does, for what else a `lookup` would read on a cluster.
  const render = (values: string, present = false, part = "fence", template = "sessions-kube.yaml", edit?: (t: string) => string): Doc[] => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-sessions-kube-"));
    try {
      cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      const t = path.join(dir, "c/templates/sessions-kube.yaml");
      if (present) writeFileSync(t, readFileSync(t, "utf8").replace(/lookup "v1" "Namespace" "" \S+/g, "true"));
      if (edit) writeFileSync(t, edit(readFileSync(t, "utf8")));
      // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
      stampStandIn(path.join(dir, "c"));
      writeFileSync(path.join(dir, "v.yaml"), values);
      const out = helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-fixture", "-f", path.join(dir, "v.yaml"), "--set", `part=${part}`, "--show-only", `templates/${template}`]);
      return parseAllDocuments(out)
        .map((d) => d.toJS() as Doc)
        .filter(Boolean);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const values = `name: fixture
hub: { machines: https://m.example.test, join: https://j.example.test }
zot: { hostname: zot.fixture.example.test }
sessionsKube:
  enabled: true
  identities: [do, ops-manager]
  reads: [default]
  stateReads: [afk-cell-fixture]
  restoreDrill: { source: afk, cluster: afk-pg, objectStore: afk-backups, identity: ops-manager }
`;
  const role = (docs: Doc[], name: string) => docs.find((d) => d.kind === "ClusterRole" && d.metadata.name === name)?.rules ?? [];
  const reads = (rules: Rule[]) => rules.filter((r) => r.verbs.some((v) => READS.includes(v)) && !r.verbs.some((v) => !READS.includes(v)));
  const pairs = (rules: Rule[]) => rules.flatMap((r) => r.apiGroups.flatMap((g) => r.resources.map((res) => `${g}/${res}`)));

  it("reads cluster-wide only cluster-scoped kinds, each by name", () => {
    const got = pairs(reads(role(render(values), "afk-sessions-kube")));
    expect(got.length).toBeGreaterThan(0);
    for (const p of got) expect(CLUSTER_SCOPED, p).toContain(p);
    // The fence's own admission policies, so an identity reads what holds its pods (AFK-4916).
    for (const kind of ["validatingadmissionpolicies", "validatingadmissionpolicybindings", "mutatingadmissionpolicies", "mutatingadmissionpolicybindings"]) {
      expect(got).toContain(`admissionregistration.k8s.io/${kind}`);
    }
  });

  it("binds nothing in a namespace it can't look up, so a template renders no RoleBinding", () => {
    expect(render(values).filter((d) => d.kind === "RoleBinding" || d.kind === "Role")).toEqual([]);
  });

  it("binds only the reads role, by name", () => {
    const binds = role(render(values), "afk-sessions-kube").filter((r) => r.verbs.includes("bind"));
    expect(binds).toEqual([{ apiGroups: ["rbac.authorization.k8s.io"], resources: ["clusterroles"], verbs: ["bind"], resourceNames: ["afk-sessions-kube-read"] }]);
    const rbac = role(render(values), "afk-sessions-kube").filter((r) => r.apiGroups.includes("rbac.authorization.k8s.io"));
    expect(pairs(rbac).sort()).toEqual(["rbac.authorization.k8s.io/clusterroles", "rbac.authorization.k8s.io/rolebindings"]);
  });

  it("reads no Secret in a namespace, and only state where it is other clients' work", () => {
    const docs = render(values);
    const read = pairs(role(docs, "afk-sessions-kube-read"));
    expect(read).not.toContain("/secrets");
    expect(read).toContain("/pods/log");
    const state = pairs(role(docs, "afk-sessions-kube-state"));
    for (const p of ["/secrets", "/configmaps", "/pods/log", "/serviceaccounts"]) expect(state).not.toContain(p);
    expect(state).toContain("/pods");
    expect(state).toContain("/events");
  });

  it("reads the door's Gateway API and Envoy Gateway kinds only in gatewayReads, as the jobs' identities alone (AFK-10911)", () => {
    const gateway = values.replace("  stateReads: [afk-cell-fixture]\n", "  stateReads: [afk-cell-fixture]\n  gatewayReads: [afk]\n  ownProducts: [afk]\n").replace(
      "  restoreDrill:",
      "  explorers:\n    - product: afk\n      reads: [fixture-afk-integration]\n      stateReads: [afk-cell-fixture]\n  restoreDrill:",
    );
    const docs = render(gateway, true);
    const rules = role(docs, "afk-sessions-kube-gateway");
    expect(reads(rules)).toEqual(rules);
    expect(pairs(rules).sort()).toEqual([
      "gateway.envoyproxy.io/backendtrafficpolicies",
      "gateway.envoyproxy.io/clienttrafficpolicies",
      "gateway.networking.k8s.io/gateways",
      "gateway.networking.k8s.io/httproutes",
    ]);
    // The state role, bound where other clients' environments route, reads none of them.
    expect(pairs(role(docs, "afk-sessions-kube-state")).filter((p) => p.startsWith("gateway."))).toEqual([]);
    const bound = docs.filter((d) => d.roleRef?.name === "afk-sessions-kube-gateway");
    expect(bound.map((d) => `${d.kind} ${d.metadata.namespace}`)).toEqual(["RoleBinding afk"]);
    expect(bound[0].subjects?.map((s) => s.name)).toEqual(["afk-session-do", "afk-session-ops-manager"]);
    expect(render(values, true).filter((d) => d.roleRef?.name === "afk-sessions-kube-gateway")).toEqual([]);
  });

  it("makes no read role under cluster-admin, which is the exception the policy names", () => {
    const docs = render(values.replace("enabled: true", "enabled: true\n  access: cluster-admin"));
    expect(docs.filter((d) => d.kind === "ClusterRole")).toEqual([]);
  });

  describe("egress from a namespace it made (AFK-4317)", () => {
    const policy = (docs: Doc[], name: string) => docs.find((d) => d.kind === "ValidatingAdmissionPolicy" && d.metadata.name === name);
    const MADE = { matchLabels: { "afk.dev-squad.com/made-by": "afk-sessions-kube" } };

    it("refuses every pod there, whoever makes it, unless afk-sessions-egress in its own namespace holds its egress", () => {
      const docs = render(values);
      const egress = policy(docs, "afk-sessions-kube-egress");
      expect(egress?.spec?.paramKind).toEqual({ apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy" });
      expect(egress?.spec?.matchConstraints?.namespaceSelector).toEqual(MADE);
      expect(egress?.spec?.matchConstraints?.resourceRules?.map((r) => [r.resources, r.operations])).toEqual([[["pods"], ["CREATE"]]]);
      // A workload's pods are its controller's, so no match on the sessions' usernames.
      expect(egress?.spec?.matchConditions).toBeUndefined();
      const rule = egress?.spec?.validations?.[0].expression ?? "";
      expect(rule).toContain('"Egress" in params.spec.policyTypes');
      expect(rule).toContain("params.spec.podSelector.matchLabels");
      const binding = docs.find((d) => d.kind === "ValidatingAdmissionPolicyBinding" && d.metadata.name === "afk-sessions-kube-egress");
      expect(binding?.spec?.paramRef).toEqual({ name: "afk-sessions-egress", parameterNotFoundAction: "Deny" });
    });

    it("holds every policy the identities write there to its own namespace and the cell's resolver", () => {
      const rules = policy(render(values), "afk-sessions-kube")?.spec?.validations ?? [];
      const held = rules.find((v) => v.message.startsWith("a NetworkPolicy a session's identity writes in a namespace it made"));
      expect(held?.expression).toContain("has(r.to) && size(r.to) > 0");
      expect(held?.expression).toContain("!has(p.namespaceSelector) && !has(p.ipBlock)");
      expect(held?.expression).toContain('{"kubernetes.io/metadata.name": "afk-cell-fixture"}');
      expect(held?.expression).toContain('{"app": "afk-dns"}');
      expect(held?.expression).toContain('string(q.port) == "5353"');
      expect(held?.expression).not.toContain("ingress");
      for (const m of [
        "afk-sessions-egress selects every pod in its namespace for Egress",
        "a session's identity removes afk-sessions-egress only with its namespace",
        "a namespace a session's identity made keeps afk.dev-squad.com/made-by=afk-sessions-kube",
      ])
        expect(rules.map((v) => v.message)).toContain(m);
    });

    it("lets pods in a made namespace reach afk-dns only where the cell turns the identities on", () => {
      const cell = `name: fixture
hub: { machines: https://m.example.test, join: https://j.example.test }
zot: { hostname: zot.fixture.example.test }
sessions: { memory: 8Gi }
`;
      const from = (v: string) =>
        JSON.stringify(render(v, false, "cell", "dns.yaml").find((d) => d.kind === "NetworkPolicy" && d.metadata.name === "afk-dns")?.spec?.ingress);
      expect(from(cell)).not.toContain("made-by");
      expect(from(`${cell}sessionsKube: { enabled: true, identities: [do] }\n`)).toContain(JSON.stringify({ namespaceSelector: MADE }));
    });
  });

  describe("where a pod in a namespace it made runs (AFK-4916)", () => {
    type Placed = Doc & {
      metadata: { annotations?: Record<string, string> };
      spec: { variables?: { name: string; expression: string }[]; mutations?: { jsonPatch: { expression: string } }[] };
    };
    const MADE = { matchLabels: { "afk.dev-squad.com/made-by": "afk-sessions-kube" } };
    const ENV = { key: "afk.dev-squad.com/environments", operator: "Equal", value: "fixture", effect: "NoSchedule" };
    const SPOT = { key: "kubernetes.azure.com/scalesetpriority", operator: "Equal", value: "spot", effect: "NoSchedule" };
    const pools = `pool:
  nodeSelector: { afk.dev-squad.com/checks: fixture }
  toleration: { key: afk.dev-squad.com/checks, value: fixture }
steady:
  nodeSelector: { kubernetes.azure.com/mode: system }
evals:
  nodeSelector: { afk.dev-squad.com/evals: fixture }
  toleration: { key: afk.dev-squad.com/evals, value: fixture }
buildkit:
  pool: { key: afk.dev-squad.com/builds, value: fixture, spot: true }
environments:
  pool: { key: afk.dev-squad.com/environments, value: fixture, spot: true }
`;
    // An MKS cell's shape: no MutatingAdmissionPolicy, and the steady client pool where environments run.
    const webhook = `pool:
  nodeSelector: { afk.dev-squad.com/cell: fixture }
  toleration: { key: afk.dev-squad.com/cell, value: fixture }
  placeByPolicy: false
steady:
  nodeSelector: { afk.dev-squad.com/steady: "true" }
steadyPool:
  nodeSelector: { agentpool: steadyfixture }
  toleration: { key: afk.dev-squad.com/steady-pool, value: fixture }
`;
    const placed = (docs: Doc[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name) as Placed | undefined;
    const hold = (docs: Doc[]) => placed(docs, "ValidatingAdmissionPolicy", "afk-sessions-kube-place");
    const placing = (docs: Doc[]) => placed(docs, "MutatingAdmissionPolicy", "afk-sessions-kube-placement");
    const others = (p?: Placed) => JSON.parse(p?.spec.variables?.find((v) => v.name === "others")?.expression ?? "[]") as string[];

    it("places every pod there, whoever makes it, on the environments' pool where the cluster serves the policy", () => {
      const docs = render(`${values}${pools}`);
      const p = placing(docs);
      expect(p?.spec?.matchConstraints?.namespaceSelector).toEqual(MADE);
      expect(p?.spec?.matchConstraints?.resourceRules?.map((r) => [r.resources, r.operations])).toEqual([[["pods"], ["CREATE"]]]);
      // A workload's pods are its controller's, so no match on the sessions' usernames.
      expect(JSON.stringify(p?.spec?.matchConditions)).not.toContain("userInfo");
      const patch = p?.spec.mutations?.[0].jsonPatch.expression ?? "";
      expect(patch).toContain('key: "afk.dev-squad.com/environments", operator: "Equal", value: "fixture", effect: "NoSchedule"');
      expect(patch).toContain('key: "kubernetes.azure.com/scalesetpriority", operator: "Equal", value: "spot"');
      expect(patch).toContain('jsonpatch.escapeKey("afk.dev-squad.com/environments"), value: "fixture"');
      expect(placed(docs, "MutatingAdmissionPolicyBinding", "afk-sessions-kube-placement")?.spec).toEqual({ policyName: "afk-sessions-kube-placement" });
    });

    it("refuses a pod there off that placement: one naming a node, missing its label, or naming another pool or every taint", () => {
      const docs = render(`${values}${pools}`);
      const h = hold(docs);
      expect(h?.spec?.matchConstraints?.namespaceSelector).toEqual(MADE);
      expect(h?.spec?.matchConditions).toBeUndefined();
      expect(JSON.parse(h?.metadata.annotations?.["afk.dev-squad.com/node-selector"] ?? "")).toEqual({ "afk.dev-squad.com/environments": "fixture" });
      expect(JSON.parse(h?.metadata.annotations?.["afk.dev-squad.com/tolerations"] ?? "")).toEqual([ENV, SPOT]);
      // Every other pool's taint and labels, the cell's own nodes' too; never the placement's own.
      expect(others(h)).toEqual(["afk.dev-squad.com/builds", "afk.dev-squad.com/checks", "afk.dev-squad.com/evals", "kubernetes.azure.com/mode"]);
      const [node, selects, otherLabel, tolerates, ...more] = h?.spec?.validations ?? [];
      expect(more).toEqual([]);
      expect(node.expression).toBe('!has(object.spec.nodeName) || object.spec.nodeName == ""');
      expect(selects.expression).toContain('object.spec.nodeSelector[?"afk.dev-squad.com/environments"].orValue("") == "fixture"');
      expect(otherLabel.expression).toContain("variables.others.exists(k, k in object.spec.nodeSelector)");
      // Kubernetes' own node.kubernetes.io/* tolerations come on every pod, so pools are refused by name.
      expect(tolerates.expression).toContain('has(t.key) && t.key != "" && !(t.key in variables.others)');
      expect(tolerates.message).toContain("afk.dev-squad.com/environments=fixture:NoSchedule, kubernetes.azure.com/scalesetpriority=spot:NoSchedule");
      const binding = placed(docs, "ValidatingAdmissionPolicyBinding", "afk-sessions-kube-place");
      expect(binding?.spec).toEqual({ policyName: "afk-sessions-kube-place", validationActions: ["Deny"] });
    });

    it("holds the policies under the name the identities may never change", () => {
      const rules = placed(render(`${values}${pools}`), "ValidatingAdmissionPolicy", "afk-sessions-kube")?.spec?.validations ?? [];
      expect(rules.find((v) => v.message === "a session's identity never changes the policy that holds it")?.expression).toContain('request.name.startsWith("afk-sessions-kube")');
    });

    it("refuses only, on the steady client pool, where the cluster serves no MutatingAdmissionPolicy", () => {
      const docs = render(`${values}${webhook}`);
      expect(placing(docs)).toBeUndefined();
      const h = hold(docs);
      // The steady pool's own labels, unlike its taint, where it names them.
      expect(JSON.parse(h?.metadata.annotations?.["afk.dev-squad.com/node-selector"] ?? "")).toEqual({ agentpool: "steadyfixture" });
      expect(JSON.parse(h?.metadata.annotations?.["afk.dev-squad.com/tolerations"] ?? "")).toEqual([
        { key: "afk.dev-squad.com/steady-pool", operator: "Equal", value: "fixture", effect: "NoSchedule" },
      ]);
      expect(others(h)).toEqual(["afk.dev-squad.com/cell", "afk.dev-squad.com/steady"]);
    });

    // The placement is decided twice: here, and by admission.yaml's chain for an environment's pods. This holds
    // the hold's placement to the one the environments' placing policy patches, shape by shape, so neither drifts.
    it("names exactly the placement the environments' placing policy gives an environment's pods", () => {
      const steadyOnly = `pool:
  toleration: { key: afk.dev-squad.com/cell, value: fixture }
steadyPool:
  toleration: { key: afk.dev-squad.com/steady-pool, value: fixture }
`;
      const poolOnly = `pool:
  toleration: { key: afk.dev-squad.com/cell, value: fixture }
`;
      // An MKS cell's chain is the same; only its webhook places, so it renders here with the policies.
      const shapes: [string, string][] = [
        [pools, "environments-pool"],
        [`${pools}cloud: aws\n`, "environments-pool"],
        [webhook.replace("  placeByPolicy: false\n", ""), "steady-pool"],
        [steadyOnly, "steady-pool"],
        [poolOnly, "pool"],
      ];
      for (const [shape, name] of shapes) {
        const h = hold(render(`${values}${shape}`));
        const env = render(`${values}${shape}`, false, "fence", "admission.yaml").find(
          (d) => d.kind === "MutatingAdmissionPolicy" && d.metadata.name === `afk-cell-fixture-${name}`,
        ) as Placed | undefined;
        const patch = env?.spec.mutations?.[0].jsonPatch.expression ?? "";
        const tolerations = [...new Map([...patch.matchAll(/Object\.spec\.tolerations\{key: "([^"]+)", operator: "Equal", value: "([^"]+)", effect: "NoSchedule"\}/g)].map((m) => [m[1], { key: m[1], operator: "Equal", value: m[2], effect: "NoSchedule" }])).values()];
        const selector = Object.fromEntries([...new Set([...patch.matchAll(/escapeKey\("([^"]+)"\), value: "([^"]+)"/g)].map((m) => `${m[1]}\n${m[2]}`))].map((kv) => kv.split("\n")));
        expect(tolerations.length, name).toBeGreaterThan(0);
        expect(JSON.parse(h?.metadata.annotations?.["afk.dev-squad.com/tolerations"] ?? ""), name).toEqual(tolerations);
        expect(JSON.parse(h?.metadata.annotations?.["afk.dev-squad.com/node-selector"] ?? ""), name).toEqual(selector);
      }
    });

    it("adds no Spot toleration on AWS, whose Spot nodes carry no taint", () => {
      const tolerations = hold(render(`${values}${pools}cloud: aws\n`))?.metadata.annotations?.["afk.dev-squad.com/tolerations"];
      expect(JSON.parse(tolerations ?? "")).toEqual([ENV]);
    });

    it("renders neither where the cell names no pool, whose own pods run anywhere", () => {
      const docs = render(values);
      expect(hold(docs)).toBeUndefined();
      expect(placing(docs)).toBeUndefined();
    });
  });

  describe("egress from an own environment outside the gateway (AFK-7072)", () => {
    const own = values.replace("  reads: [default]", "  ownProducts: [afk]\n  reads: [default]");
    const policy = (docs: Doc[]) => docs.find((d) => d.kind === "ValidatingAdmissionPolicy" && d.metadata.name === "afk-sessions-kube-environments");
    const FENCE = "afk.dev-squad.com/fence";

    it("holds the identities' pods and workloads in an own product's environment off the gateway, by afk-cell-fenced there", () => {
      const docs = render(own);
      const p = policy(docs);
      expect(p?.spec?.paramKind).toEqual({ apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy" });
      expect(p?.spec?.matchConstraints?.namespaceSelector).toEqual({
        matchExpressions: [
          { key: "afk.dev-squad.com/purpose", operator: "In", values: ["environment"] },
          { key: "afk.dev-squad.com/product", operator: "In", values: ["afk"] },
          // A Do's own environment is behind the gateway, and keeps the main policy's rules alone.
          { key: "afk.dev-squad.com/egress", operator: "NotIn", values: ["gateway"] },
        ],
      });
      expect(p?.spec?.matchConstraints?.resourceRules?.map((r) => [r.resources, r.operations])).toEqual([
        [["pods", "pods/ephemeralcontainers"], ["CREATE", "UPDATE"]],
        // Exec and attach, never port-forward, which reaches a pod's ports and not the internet (AFK-9139).
        [["pods/exec", "pods/attach"], ["CONNECT"]],
        [["*"], ["CREATE", "UPDATE"]],
      ]);
      // The environment's own pods, which its deployer and controllers make, keep their way out.
      expect(JSON.stringify(p?.spec?.matchConditions)).toContain('request.userInfo.username.startsWith(\\"system:serviceaccount:afk-sessions-kube:\\")');
      const binding = docs.find((d) => d.kind === "ValidatingAdmissionPolicyBinding" && d.metadata.name === "afk-sessions-kube-environments");
      expect(binding?.spec?.paramRef).toEqual({ name: "afk-cell-fenced", parameterNotFoundAction: "Deny" });
    });

    it("refuses an exec or attach, a pod, template or ephemeral container without the fence label, and an afk-cell-fenced that lets a labelled pod out", () => {
      const p = policy(render(own)) as Doc & { spec: { variables: { name: string; expression: string }[] } };
      const labelled = p.spec.variables.find((v) => v.name === "labelled")?.expression ?? "";
      for (const at of ["object.metadata.labels", "object.spec.template.metadata.labels", "object.spec.jobTemplate.spec.template.metadata.labels"])
        expect(labelled).toContain(`"${FENCE}" in ${at}`);
      const [connect, label, param, ...more] = p.spec.validations ?? [];
      expect(more).toEqual([]);
      // Every exec and attach there (AFK-9139): admission sees the exec's options, never the pod's labels.
      expect(connect.expression).toBe('request.operation != "CONNECT"');
      expect(label.expression).toBe('request.operation == "CONNECT" || variables.labelled');
      expect(param.expression).toContain("size(params.spec.podSelector.matchExpressions) == 1");
      expect(param.expression).toContain(`e.key == "${FENCE}" && e.operator == "Exists"`);
      expect(param.expression).toContain("!has(params.spec.egress) || size(params.spec.egress) == 0");
    });

    it("renders nothing where the cell names no own product", () => {
      expect(policy(render(values))).toBeUndefined();
    });

    it("holds the agent's afk-cell-fenced to the shape the param rule asks", async () => {
      const { networkPolicies, FENCED_POLICY } = await import("./templates.mts");
      const cfg = { cell: "fixture", denyCidrs: ["10.0.0.0/8"] } as unknown as Parameters<typeof networkPolicies>[0];
      const fenced = networkPolicies(cfg, "fixture-afk-integration", {}, { environment: true, ownPolicies: true }).find((m) => m.body.metadata.name === FENCED_POLICY);
      expect(fenced?.body.spec).toEqual({ podSelector: { matchExpressions: [{ key: FENCE, operator: "Exists" }] }, policyTypes: ["Ingress", "Egress"] });
    });
  });

  describe("egress from a fenced namespace (AFK-6561)", () => {
    const fenced = values.replace(
      "  restoreDrill:",
      `  fenced:
    - { namespace: afk-restore-drill, identity: ops-manager }
  fencedEgress:
    afk-restore-drill: { hosts: [backups.blob.example.test, login.example.test], searchDomains: [abc.nodes.example.test] }
  restoreDrill:`,
    );
    const DRILL = { "k8s:io.kubernetes.pod.namespace": "afk-restore-drill" };
    const cilium = (docs: Doc[]) => docs.filter((d) => d.kind === "CiliumClusterwideNetworkPolicy");
    const withCilium = (l7: string) => (t: string) =>
      t.replace('lookup "v1" "ConfigMap" "kube-system" "cilium-config"', `(dict "data" (dict "enable-l7-proxy" "${l7}"))`);

    it("holds the namespace by name to its own pods, the API server on 443 or 6443, and its hosts on 443, with DNS for their names alone", () => {
      const [policy, ...rest] = cilium(render(fenced));
      expect(rest).toEqual([]);
      expect(policy.metadata.name).toBe("afk-sessions-fenced-afk-restore-drill");
      expect(policy.spec?.endpointSelector).toEqual({ matchLabels: DRILL });
      const https = [{ ports: [{ port: "443", protocol: "TCP" }] }];
      const [own, dns, api, hosts, ...more] = policy.spec?.egress ?? [];
      expect(more).toEqual([]);
      expect(own).toEqual({ toEndpoints: [{ matchLabels: DRILL }] });
      // The API server on 443, or on 6443 where it runs on the node, as k3s's does (AFK-15219).
      expect(api).toEqual({ toEntities: ["kube-apiserver"], toPorts: [{ ports: [{ port: "443", protocol: "TCP" }, { port: "6443", protocol: "TCP" }] }] });
      expect(hosts).toEqual({ toFQDNs: [{ matchName: "backups.blob.example.test" }, { matchName: "login.example.test" }], toPorts: https });
      expect(dns.toEndpoints).toEqual([{ matchLabels: { "k8s:io.kubernetes.pod.namespace": "kube-system", "k8s:k8s-app": "kube-dns" } }]);
      const names = (dns.toPorts as { rules: { dns: { matchName: string }[] } }[])[0].rules.dns.map((r) => r.matchName);
      // Each host as written and under each name the pods' search list makes, so glibc's search reaches the bare name.
      expect(names).toEqual(
        ["backups.blob.example.test", "login.example.test"].flatMap((h) => [
          h,
          `${h}.afk-restore-drill.svc.cluster.local`,
          `${h}.svc.cluster.local`,
          `${h}.cluster.local`,
          `${h}.abc.nodes.example.test`,
        ]),
      );
      expect(JSON.stringify(policy)).not.toMatch(/matchPattern|toCIDR|world|"all"/);
    });

    it("lets no NetworkPolicy the identities write there add an egress rule", () => {
      const rules = render(fenced).find((d) => d.kind === "ValidatingAdmissionPolicy" && d.metadata.name === "afk-sessions-kube")?.spec?.validations ?? [];
      const held = rules.find((v) => v.message === "a NetworkPolicy a session's identity writes in a fenced namespace has no egress rule");
      expect(held?.expression).toContain("variables.fenced.exists(f, f.namespace == variables.target)");
      expect(held?.expression).toContain("size(object.spec.egress) == 0");
      // The hosts stay out of the fenced variable, since CEL compiles no map of mixed types.
      expect(JSON.stringify(render(fenced))).toContain('[{\\"identity\\":\\"ops-manager\\",\\"namespace\\":\\"afk-restore-drill\\"}]');
    });

    it("renders nothing for a cell with no fenced namespace", () => {
      expect(cilium(render(values))).toEqual([]);
    });

    it("refuses an entry with no hosts, or a host that isn't a name", () => {
      expect(() => render(fenced.replace(/  fencedEgress:\n.*\n/, ""))).toThrow(/names no hosts for fenced namespace afk-restore-drill/);
      expect(() => render(fenced.replace("login.example.test", '"login.example.test/x"'))).toThrow(/is not a host name/);
      expect(() => render(fenced.replace("abc.nodes.example.test", '"*.example.test"'))).toThrow(/is not a host name/);
    });

    it("refuses a cluster whose Cilium has no DNS proxy, so no policy goes unenforced", () => {
      expect(() => render(fenced, false, "fence", "sessions-kube.yaml", withCilium("false"))).toThrow(/turn on aks-hub's FQDN policies first/);
      expect(cilium(render(fenced, false, "fence", "sessions-kube.yaml", withCilium("true")))).toHaveLength(1);
    });
  });

  describe("where a node pulls their pods' images from (AFK-6562)", () => {
    // Driven through a real kube-apiserver v1.36 as each identity: these hold the rendered policy to that shape.
    const policy = (v: string) => render(v).find((d) => d.kind === "ValidatingAdmissionPolicy" && d.metadata.name === "afk-sessions-kube") as Doc & {
      spec: { variables: { name: string; expression: string }[] };
    };
    const own = values.replace("  reads: [default]", "  ownProducts: [afk, Shop]\n  reads: [default]");
    const variable = (v: string, name: string) => policy(v).spec.variables.find((x) => x.name === name)?.expression ?? "";
    const imageRules = (v: string) => (policy(v).spec.validations ?? []).filter((r) => r.message.startsWith("an image a session's identity writes"));

    it("opens afk's own paths on the cell's Zot by host, and an own product's products/ alone", () => {
      expect(JSON.parse(variable(own, "open"))).toEqual([
        "zot.fixture.example.test/afk/",
        "zot.fixture.example.test/mirror/",
        "zot.fixture.example.test/release/",
        "zot.fixture.example.test/products/afk/",
        "zot.fixture.example.test/products/shop/",
      ]);
      expect(JSON.parse(variable(values, "open"))).not.toContain("zot.fixture.example.test/products/");
      expect(variable(values, "mirrors")).toContain('"ghcr.io"');
      expect(variable(values, "mirrors")).toContain('"registry-1.docker.io"');
    });

    it("holds every image they write: containers, init and ephemeral containers, image volumes, kubectl debug's, and CloudNativePG's", () => {
      const rules = imageRules(values);
      const where = rules.map((r) => r.message.replace(/^an image a session's identity writes (.*) is on the cell's Zot.*$/, "$1"));
      expect(where).toEqual([
        "in a pod's containers",
        "in a pod's initContainers",
        "in a pod's ephemeralContainers",
        "as a pod's image volume",
        "as an ephemeral container kubectl debug adds",
        "as a CloudNativePG Cluster's imageName or an extension's image",
        "as a CloudNativePG Pooler's PgBouncer image",
        "in a CloudNativePG image catalog",
      ]);
      // AFK-6331's openImage, so a name for Zot it doesn't recognise, or a bare image ID, is refused as it is pulled there.
      for (const r of rules) {
        expect(r.expression).toContain("variables.open.exists(p, r.startsWith(p))");
        expect(r.expression).toContain("f in variables.mirrors");
        expect(r.expression).toContain('n != "sha256"');
      }
      expect(rules[4].expression).toContain('request.subResource == "ephemeralcontainers"');
      expect(rules[5].expression).toContain("x.image.reference");
      expect(rules[6].expression).toContain("object.spec.pgbouncer.image");
      for (const field of ['"clusterimagecatalogs"', "i.extensions", "object.spec.componentImages"]) expect(rules[7].expression).toContain(field);
      expect(variable(values, "podSpecs")).toContain('request.resource.resource == "poolers"');
    });

    it("holds an ephemeral container kubectl debug adds as the containers loop holds a pod's", () => {
      const rule = (policy(values).spec.validations ?? []).find((r) => r.message.startsWith("an ephemeral container kubectl debug adds as a session's identity"));
      expect(rule?.expression).toContain('request.subResource == "ephemeralcontainers"');
      for (const held of ["c.securityContext.privileged", "c.securityContext.allowPrivilegeEscalation", "c.securityContext.capabilities.add", "e.valueFrom.secretKeyRef", "e.secretRef"])
        expect(rule?.expression).toContain(held);
    });
  });

  describe("explorers (AFK-4348)", () => {
    const explorers = values.replace(
      "  restoreDrill:",
      `  ownProducts: [afk]
  explorers:
    - product: afk
      reads: [fixture-afk-integration]
      watches: [fixture-dev-squad-sessions, fixture-dev-squad-checks, fixture-dev-squad-builds, fixture-dev-squad-delivery]
      stateReads: [afk, afk-cell-fixture]
    - product: other
      reads: [fixture-other-integration]
      watches: [fixture-other-client-sessions]
  restoreDrill:`,
    );
    const explorer = (docs: Doc[], product: string) =>
      docs.filter((d) => d.subjects?.some((s) => s.name === `afk-session-explore-${product}`)).map((d) => `${d.kind} ${d.metadata.namespace ?? ""} ${d.roleRef?.name}`);

    it("makes each its own ServiceAccount and token, and binds it cluster-wide only to the cluster-scoped reads", () => {
      const docs = render(explorers);
      for (const p of ["afk", "other"]) {
        expect(docs.some((d) => d.kind === "ServiceAccount" && d.metadata.name === `afk-session-explore-${p}`)).toBe(true);
        expect(docs.some((d) => d.kind === "Secret" && d.metadata.name === `afk-session-explore-${p}-token`)).toBe(true);
      }
      const look = role(docs, "afk-sessions-kube-look");
      expect(look.length).toBeGreaterThan(0);
      expect(reads(look)).toEqual(look);
      for (const p of pairs(look)) expect(CLUSTER_SCOPED, p).toContain(p);
      expect(explorer(docs, "other")).toEqual(["ClusterRoleBinding  afk-sessions-kube-look"]);
    });

    it("binds each role only in the namespaces its entry names, and nothing of another product's", () => {
      const docs = render(explorers, true);
      expect(explorer(docs, "afk").sort()).toEqual(
        [
          "ClusterRoleBinding  afk-sessions-kube-look",
          "RoleBinding fixture-afk-integration afk-sessions-kube-read",
          "RoleBinding fixture-dev-squad-sessions afk-sessions-kube-watch",
          "RoleBinding fixture-dev-squad-checks afk-sessions-kube-watch",
          "RoleBinding fixture-dev-squad-builds afk-sessions-kube-watch",
          "RoleBinding fixture-dev-squad-delivery afk-sessions-kube-watch",
          "RoleBinding afk afk-sessions-kube-state",
          "RoleBinding afk-cell-fixture afk-sessions-kube-state",
        ].sort(),
      );
      expect(explorer(docs, "other").sort()).toEqual(
        [
          "ClusterRoleBinding  afk-sessions-kube-look",
          "RoleBinding fixture-other-integration afk-sessions-kube-read",
          "RoleBinding fixture-other-client-sessions afk-sessions-kube-watch",
        ].sort(),
      );
      // The jobs' identities keep their own bindings, with no explorer among their subjects.
      const fence = docs.filter((d) => d.kind === "RoleBinding" && /^afk-sessions-kube-(read|state)$/.test(d.metadata.name));
      for (const b of fence) expect(b.subjects?.map((s) => s.name)).toEqual(["afk-session-do", "afk-session-ops-manager"]);
    });

    it("reads only events, quotas and limit ranges where it watches: no pod, job, Sandbox or log", () => {
      const watch = role(render(explorers), "afk-sessions-kube-watch");
      expect(reads(watch)).toEqual(watch);
      expect(pairs(watch).sort()).toEqual(["/events", "/limitranges", "/resourcequotas", "events.k8s.io/events"]);
    });

    it("refuses at admission every write, delete and exec as an explorer, but its own reviews", () => {
      const policy = render(explorers).find((d) => d.kind === "ValidatingAdmissionPolicy");
      const rule = policy?.spec?.validations?.find((v) => v.message === "an explorer's identity writes, deletes and execs nothing");
      expect(rule?.expression).toContain('"system:serviceaccount:afk-sessions-kube:afk-session-explore-" + e');
      expect(rule?.expression).toContain('request.operation == "CREATE"');
      expect(rule?.expression).toContain("selfsubjectaccessreviews");
      const yaml = JSON.stringify(policy);
      expect(yaml).toContain('[\\"afk\\",\\"other\\"]');
    });

    it("keeps its roles under cluster-admin, which is the jobs' exception and never an explorer's", () => {
      const docs = render(explorers.replace("enabled: true", "enabled: true\n  access: cluster-admin"));
      expect(
        docs
          .filter((d) => d.kind === "ClusterRole")
          .map((d) => d.metadata.name)
          .sort(),
      ).toEqual(["afk-sessions-kube-look", "afk-sessions-kube-read", "afk-sessions-kube-state", "afk-sessions-kube-watch"]);
      expect(explorer(docs, "afk")).toEqual(["ClusterRoleBinding  afk-sessions-kube-look"]);
    });

    it("refuses an entry that reads state for a product not its own, or names a closed namespace", () => {
      expect(() => render(explorers.replace("watches: [fixture-other-client-sessions]", "watches: [fixture-other-client-sessions]\n      stateReads: [afk]"))).toThrow(
        /other reads state only as one of ownProducts/,
      );
      expect(() => render(explorers.replace("reads: [fixture-other-integration]", "reads: [fixture-other-integration, openbao]"))).toThrow(/openbao is closed/);
      expect(() => render(explorers.replace("identities: [do, ops-manager]", "identities: [do, ops-manager, explore-afk]"))).toThrow(/explorer's name/);
    });
  });
});
