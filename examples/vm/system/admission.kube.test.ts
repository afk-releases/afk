import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";
import type { Kube } from "../../../cell-agent/agent.mts";
import { startKubeApi, type KubeApi } from "../../../cell-agent/kube-api.fixture.ts";

// The one node's admission (AFK-13694), as examples/vm/system/install.sh
// applies it for a cell named fixture, on a real kube-apiserver at the cells'
// version with agent-sandbox's CRDs, written to by service accounts the
// server mints tokens for, each bound to cluster-admin so RBAC lets every
// write through and admission alone decides. No controller or kubelet runs,
// so a pod or a claim is only stored.

const ADMISSION = path.join(__dirname, "admission.yaml");
const CELL = "fixture";
/** The cell chart's rootless BuildKit, which admission.yaml names. */
const BUILDKIT = (parse(readFileSync(path.join(__dirname, "../../../deploy/cell/chart/values.yaml"), "utf8")) as { images: { buildkit: string } }).images.buildkit;
const SESSIONS = "afk-fixture-sessions";
const PODS = (ns: string) => `/api/v1/namespaces/${ns}/pods`;
const CLAIMS = (ns: string) => `/api/v1/namespaces/${ns}/persistentvolumeclaims`;
const CONFIGMAPS = (ns: string) => `/api/v1/namespaces/${ns}/configmaps`;
const ROLES = (ns: string) => `/apis/rbac.authorization.k8s.io/v1/namespaces/${ns}/roles`;
const SANDBOXES = `/apis/agents.x-k8s.io/v1beta1/namespaces/${SESSIONS}/sandboxes`;
const TEMPLATES = `/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/${SESSIONS}/sandboxtemplates`;

const POLICY_AT: Record<string, string> = {
  ValidatingAdmissionPolicy: "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies",
  ValidatingAdmissionPolicyBinding: "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicybindings",
  MutatingAdmissionPolicy: "/apis/admissionregistration.k8s.io/v1/mutatingadmissionpolicies",
  MutatingAdmissionPolicyBinding: "/apis/admissionregistration.k8s.io/v1/mutatingadmissionpolicybindings",
};

let api: KubeApi;
/** A client for each identity a case writes as, by its service account's namespace and name. */
const as: Record<string, Kube> = {};
const ACCOUNTS = [
  ["agent-sandbox-system", "agent-sandbox-controller"],
  [`afk-cell-${CELL}`, "afk-cell-agent"],
  ["afk-deliver-cell", "afk-deliver-cell"],
  ["topolvm-system", "topolvm-controller"],
  ["kube-system", "replicaset-controller"],
] as const;

let n = 0;
const named = (prefix: string) => `${prefix}-${++n}`;
const container = (securityContext?: Record<string, unknown>) => ({ name: "c", image: "registry.example/fixture@sha256:" + "0".repeat(64), ...(securityContext ? { securityContext } : {}) });
const pod = (spec: Record<string, unknown>) => ({ apiVersion: "v1", kind: "Pod", metadata: { name: named("pod") }, spec: { containers: [container({ allowPrivilegeEscalation: false })], ...spec } });
/** A pod labelled as the cell's eval pod is, under Kata. */
const evalPod = (spec: Record<string, unknown>, labels: Record<string, string> = { app: "afk-eval", "afk.dev-squad.com/task": "eval" }) => {
  const p = pod({ runtimeClassName: "kata-vm-isolation", ...spec });
  return { ...p, metadata: { ...p.metadata, labels } };
};
const claim = (storageClassName: string, extra: Record<string, unknown> = {}) => ({
  apiVersion: "v1",
  kind: "PersistentVolumeClaim",
  metadata: { name: named("home") },
  spec: { accessModes: ["ReadWriteOnce"], storageClassName, resources: { requests: { storage: "16Gi" } }, ...extra },
});
const homes = (storageClassName: string) => [{ metadata: { name: "home" }, spec: { accessModes: ["ReadWriteOnce"], storageClassName, resources: { requests: { storage: "16Gi" } } } }];
const podTemplate = { spec: { containers: [container({ allowPrivilegeEscalation: false })] } };
const sandbox = (storageClassName: string) => ({ apiVersion: "agents.x-k8s.io/v1beta1", kind: "Sandbox", metadata: { name: named("sandbox") }, spec: { podTemplate, volumeClaimTemplates: homes(storageClassName) } });
const template = (storageClassName: string) => ({ apiVersion: "extensions.agents.x-k8s.io/v1beta1", kind: "SandboxTemplate", metadata: { name: named("template") }, spec: { podTemplate, volumeClaimTemplates: homes(storageClassName) } });

beforeAll(async () => {
  api = await startKubeApi();
  for (const [name, labels] of [
    ["topolvm-system", {}],
    ["afk-binfmt", {}],
    ["agent-sandbox-system", {}],
    [`afk-cell-${CELL}`, {}],
    ["afk-deliver-cell", {}],
    ["afk", {}],
    ["elsewhere", {}],
    [SESSIONS, { "afk.dev-squad.com/cell": CELL, "afk.dev-squad.com/purpose": "sessions" }],
    ["afk-other-sessions", { "afk.dev-squad.com/cell": "other", "afk.dev-squad.com/purpose": "sessions" }],
  ] as const) {
    await api.kube.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name, labels } });
  }
  await api.kube.create("/apis/node.k8s.io/v1/runtimeclasses", { apiVersion: "node.k8s.io/v1", kind: "RuntimeClass", metadata: { name: "kata-vm-isolation" }, handler: "kata-qemu-runtime-rs" });
  for (const [ns, name] of ACCOUNTS) {
    await api.kube.create(`/api/v1/namespaces/${ns}/serviceaccounts`, { apiVersion: "v1", kind: "ServiceAccount", metadata: { name, namespace: ns } });
    await api.kube.create("/apis/rbac.authorization.k8s.io/v1/clusterrolebindings", {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "ClusterRoleBinding",
      metadata: { name: `fixture-${ns}-${name}` },
      roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "cluster-admin" },
      subjects: [{ kind: "ServiceAccount", name, namespace: ns }],
    });
    const t = await api.kube.create(`/api/v1/namespaces/${ns}/serviceaccounts/${name}/token`, { apiVersion: "authentication.k8s.io/v1", kind: "TokenRequest", spec: { expirationSeconds: 3600 } });
    as[`${ns}:${name}`] = api.as(t.status.token);
  }
  const docs = parseAllDocuments(readFileSync(ADMISSION, "utf8").replaceAll("__CELL__", CELL)).map((d) => d.toJS() as { kind: string });
  for (const d of docs) await api.kube.create(POLICY_AT[d.kind], d);
  // The server enforces a new policy only once its informer holds it, so a
  // write each policy refuses is tried until the refusals show. The mutating
  // and validating policies reach their informers apart, so the validating
  // one can refuse the pod the mutating one would have mended: that try is
  // still waiting too.
  const deliverer = as["afk-deliver-cell:afk-deliver-cell"];
  for (const until = Date.now() + 60_000; ; await new Promise((done) => setTimeout(done, 250))) {
    const refused = await Promise.all([
      deliverer.create(CONFIGMAPS("kube-system"), { apiVersion: "v1", kind: "ConfigMap", metadata: { name: named("probe") } }).then(() => false, () => true),
      api.kube.create(PODS("elsewhere"), pod({ containers: [container({ privileged: true })] })).then(() => false, () => true),
      api.kube.create(CLAIMS(SESSIONS), claim("topolvm-sessions")).then(() => false, () => true),
      api.kube.create(SANDBOXES, sandbox("topolvm-sessions")).then(() => false, () => true),
      api.kube.create(PODS("elsewhere"), pod({ containers: [container()] })).then((p) => p.spec.containers[0].securityContext?.allowPrivilegeEscalation === false, () => false),
    ]);
    if (refused.every(Boolean)) break;
    if (Date.now() > until) throw new Error(`the policies weren't all enforced within 60 s (${refused})\n${api.log()}`);
  }
}, 180_000);
afterAll(async () => {
  await api?.stop();
});

describe("writes in the node's system namespaces (criterion 10)", () => {
  const configMap = () => ({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: named("cm") } });

  it("refuses them to a cluster-admin deliverer, in kube-system and in a namespace the pack adds", async () => {
    const deliverer = as["afk-deliver-cell:afk-deliver-cell"];
    for (const ns of ["kube-system", "topolvm-system", "afk-binfmt", "kube-node-lease"]) {
      await expect(deliverer.create(CONFIGMAPS(ns), configMap()), ns).rejects.toThrow(/may not write configmaps in system namespace/);
    }
    await expect(deliverer.create("/api/v1/namespaces/kube-system/serviceaccounts/replicaset-controller/token", { apiVersion: "authentication.k8s.io/v1", kind: "TokenRequest", spec: {} })).rejects.toThrow(/may not write serviceaccounts in system namespace kube-system/);
    await expect(deliverer.create(PODS("afk-binfmt"), pod({}))).rejects.toThrow(/may not write pods in system namespace afk-binfmt/);
  });

  it("refuses the cell's deliverer a Role in kube-system, the cell agent's system reads among them", async () => {
    const deliverer = as["afk-deliver-cell:afk-deliver-cell"];
    const role = (name: string) => ({ apiVersion: "rbac.authorization.k8s.io/v1", kind: "Role", metadata: { name }, rules: [{ apiGroups: [""], resources: ["pods"], verbs: ["get"] }] });
    await expect(deliverer.create(ROLES("kube-system"), role(`afk-cell-${CELL}-agent-system-reads`))).rejects.toThrow(/may not write roles in system namespace kube-system/);
    await expect(deliverer.create(ROLES("topolvm-system"), role(`afk-cell-${CELL}-agent-system-reads`))).rejects.toThrow(/may not write roles/);
  });

  it("lets a person, Kubernetes' controllers and a component in its own namespace write, and a component nowhere else", async () => {
    await api.kube.create(CONFIGMAPS("kube-system"), configMap());
    await as["kube-system:replicaset-controller"].create(CONFIGMAPS("topolvm-system"), configMap());
    await as["topolvm-system:topolvm-controller"].create(CONFIGMAPS("topolvm-system"), configMap());
    await expect(as["topolvm-system:topolvm-controller"].create(CONFIGMAPS("kube-system"), configMap())).rejects.toThrow(/may not write configmaps in system namespace kube-system/);
  });
  it("passes every cluster-scoped write but a Namespace, the API server's own Service addresses included", async () => {
    const clusterRole = () => ({ apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRole", metadata: { name: named("fixture-reads") }, rules: [] });
    await api.kube.create("/apis/rbac.authorization.k8s.io/v1/clusterroles", clusterRole());
    await as["afk-deliver-cell:afk-deliver-cell"].create("/apis/rbac.authorization.k8s.io/v1/clusterroles", clusterRole());
    const service = await api.kube.create("/api/v1/namespaces/elsewhere/services", { apiVersion: "v1", kind: "Service", metadata: { name: named("svc") }, spec: { ports: [{ port: 80 }] } });
    expect(service.spec.clusterIP).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    await expect(as["afk-deliver-cell:afk-deliver-cell"].create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: "kata-system" } })).rejects.toThrow(/may not write namespaces/);
  });
});

describe("privilege outside the system namespaces (criteria 10 and 5)", () => {
  it("sets allowPrivilegeEscalation false on each container and init container that leaves it unset", async () => {
    const made = await api.kube.create(PODS("afk"), pod({ initContainers: [container()], containers: [container(), container({ runAsUser: 1000 })].map((c, i) => ({ ...c, name: `c${i}` })) }));
    expect([...made.spec.initContainers, ...made.spec.containers].map((c: any) => c.securityContext)).toEqual([
      { allowPrivilegeEscalation: false },
      { allowPrivilegeEscalation: false },
      { allowPrivilegeEscalation: false, runAsUser: 1000 },
    ]);
  });

  it("refuses a container that asks to escalate, runs privileged or adds SYS_ADMIN, in a hub's namespace or a client's", async () => {
    for (const [ns, c] of [
      ["afk", container({ allowPrivilegeEscalation: true })],
      ["elsewhere", container({ privileged: true })],
      [SESSIONS, container({ capabilities: { add: ["SYS_ADMIN"] } })],
    ] as const) {
      await expect(api.kube.create(PODS(ns), pod({ containers: [c] })), `${ns} ${JSON.stringify(c)}`).rejects.toThrow(/sets allowPrivilegeEscalation false/);
    }
    await expect(api.kube.create(PODS("elsewhere"), pod({ initContainers: [{ ...container({ privileged: true }), name: "i" }] }))).rejects.toThrow(/every init container sets allowPrivilegeEscalation false/);
  });

  it("admits an eval's privileged pod under Kata, and binfmt's privileged install in afk-binfmt", async () => {
    await api.kube.create(PODS(SESSIONS), evalPod({ containers: [container({ privileged: true, allowPrivilegeEscalation: true })] }));
    await api.kube.create(PODS("afk-binfmt"), pod({ initContainers: [{ ...container({ privileged: true }), name: "install" }] }));
  });

  it("lets the cell's rootless buildkitd escalate, for newuidmap, and nothing else in or beside it (AFK-13852)", async () => {
    const cell = `afk-cell-${CELL}`;
    const buildkitd = (more: Record<string, unknown> = {}, sc: Record<string, unknown> = { runAsUser: 1000, runAsGroup: 1000 }) => ({ name: "buildkitd", image: BUILDKIT, securityContext: { seccompProfile: { type: "Unconfined" }, ...sc }, ...more });
    const bk = (app: string, containers: unknown[]) => ({ apiVersion: "v1", kind: "Pod", metadata: { name: named("buildkit"), labels: { app } }, spec: { containers: [...containers, { ...container(), name: "disk" }] } });
    // Each refused case asks to escalate outright, since one left unset is
    // set false and admitted.
    const esc = (more: Record<string, unknown> = {}, sc: Record<string, unknown> = {}) => buildkitd(more, { runAsUser: 1000, runAsGroup: 1000, allowPrivilegeEscalation: true, ...sc });
    const made = await api.kube.create(PODS(cell), bk("buildkit", [buildkitd()]));
    expect(made.spec.containers.map((c: any) => c.securityContext.allowPrivilegeEscalation)).toEqual([undefined, false]);
    await api.kube.create(PODS(cell), bk("buildkit-fenced", [buildkitd({}, { runAsUser: 1000, allowPrivilegeEscalation: true })]));
    for (const [why, ns, p] of [
      ["another namespace", "afk", bk("buildkit", [esc()])],
      ["another app", cell, bk("agent", [esc()])],
      ["another image", cell, bk("buildkit", [esc({ image: "docker.io/moby/buildkit:v0.35.2@sha256:" + "1".repeat(64) })])],
      ["another container", cell, bk("buildkit", [esc({ name: "other" })])],
      ["as root", cell, bk("buildkit", [esc({}, { runAsUser: 0 })])],
      ["privileged", cell, bk("buildkit", [esc({}, { privileged: true })])],
      ["adding a capability", cell, bk("buildkit", [esc({}, { capabilities: { add: ["SETUID"] } })])],
      ["a second container escalating", cell, bk("buildkit", [esc(), { ...container({ allowPrivilegeEscalation: true }), name: "side" }])],
    ] as const) {
      await expect(api.kube.create(PODS(ns), p), why).rejects.toThrow(/sets allowPrivilegeEscalation false/);
    }
  });

  it("refuses privilege under Kata to any pod but the eval's in the cell's sessions namespace", async () => {
    await api.kube.create("/api/v1/namespaces", { apiVersion: "v1", kind: "Namespace", metadata: { name: "fixture-environment", labels: { "afk.dev-squad.com/cell": CELL, "afk.dev-squad.com/purpose": "environment" } } });
    const privileged = { containers: [container({ privileged: true, allowPrivilegeEscalation: true })] };
    for (const [why, ns, p] of [
      ["in afk", "afk", evalPod(privileged)],
      ["in a client's namespace", "elsewhere", evalPod(privileged)],
      ["in an environment", "fixture-environment", evalPod(privileged)],
      ["in another cell's sessions", "afk-other-sessions", evalPod(privileged)],
      ["unlabelled in the sessions namespace", SESSIONS, evalPod(privileged, {})],
      ["labelled but not under Kata", SESSIONS, { ...evalPod(privileged), spec: { ...evalPod(privileged).spec, runtimeClassName: undefined } }],
    ] as const) {
      await expect(api.kube.create(PODS(ns), p), why).rejects.toThrow(/sets allowPrivilegeEscalation false/);
    }
  });

  it("refuses a pod that mounts a path of the node's, /dev/kvm among them, an eval's included", async () => {
    for (const p of ["/dev/kvm", "/dev", "/var/lib/rancher/k3s"]) {
      await expect(api.kube.create(PODS("elsewhere"), pod({ volumes: [{ name: "d", hostPath: { path: p } }] })), p).rejects.toThrow(/mounts a path of the node's/);
      await expect(api.kube.create(PODS(SESSIONS), evalPod({ containers: [container({ privileged: true })], volumes: [{ name: "d", hostPath: { path: p } }] })), p).rejects.toThrow(/mounts a path of the node's/);
    }
  });

  it("refuses a pod in the node's network, process or IPC namespace, or on a port of the node's", async () => {
    for (const spec of [{ hostNetwork: true }, { hostPID: true }, { hostIPC: true }, { containers: [{ ...container({ allowPrivilegeEscalation: false }), ports: [{ containerPort: 80, hostPort: 8080 }] }] }]) {
      await expect(api.kube.create(PODS("afk"), pod(spec)), JSON.stringify(spec)).rejects.toThrow(/shares the node's network, process or IPC namespace, or takes a port/);
    }
  });
});

describe("sessions' homes on topolvm-sessions (criterion 7)", () => {
  const controller = () => as["agent-sandbox-system:agent-sandbox-controller"];
  const agent = () => as[`afk-cell-${CELL}:afk-cell-agent`];

  it("admits a Filesystem claim from agent-sandbox's controller in the cell's sessions namespace", async () => {
    await controller().create(CLAIMS(SESSIONS), claim("topolvm-sessions"));
    await controller().create(CLAIMS(SESSIONS), claim("topolvm-sessions", { volumeMode: "Filesystem" }));
  });

  it("refuses one from anyone else, in the hub's or another cell's namespace, or in Block mode", async () => {
    await expect(agent().create(CLAIMS(SESSIONS), claim("topolvm-sessions"))).rejects.toThrow(/only agent-sandbox's controller makes a claim/);
    await expect(api.kube.create(CLAIMS(SESSIONS), claim("topolvm-sessions"))).rejects.toThrow(/only agent-sandbox's controller makes a claim/);
    await expect(controller().create(CLAIMS("afk"), claim("topolvm-sessions"))).rejects.toThrow(/only in cell fixture's sessions namespaces/);
    await expect(controller().create(CLAIMS("afk-other-sessions"), claim("topolvm-sessions"))).rejects.toThrow(/only in cell fixture's sessions namespaces/);
    await expect(controller().create(CLAIMS(SESSIONS), claim("topolvm-sessions", { volumeMode: "Block" }))).rejects.toThrow(/Filesystem-mode claims alone/);
  });

  it("leaves a claim on any other class alone", async () => {
    await api.kube.create(CLAIMS("afk"), claim("managed-csi"));
  });

  it("admits a Sandbox or SandboxTemplate naming it only from the cell's agent, and a Sandbox from the controller", async () => {
    await agent().create(SANDBOXES, sandbox("topolvm-sessions"));
    await agent().create(TEMPLATES, template("topolvm-sessions"));
    await controller().create(SANDBOXES, sandbox("topolvm-sessions"));
    await expect(controller().create(TEMPLATES, template("topolvm-sessions"))).rejects.toThrow(/only cell fixture's agent writes/);
    await expect(as["afk-deliver-cell:afk-deliver-cell"].create(SANDBOXES, sandbox("topolvm-sessions"))).rejects.toThrow(/only cell fixture's agent writes/);
    await expect(api.kube.create(TEMPLATES, template("topolvm-sessions"))).rejects.toThrow(/only cell fixture's agent writes/);
    await as["afk-deliver-cell:afk-deliver-cell"].create(SANDBOXES, sandbox("managed-csi"));
  });
});
