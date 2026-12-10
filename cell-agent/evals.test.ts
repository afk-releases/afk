import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { readConfig, type CheckArgs } from "./agent.mts";
import { checkPod, checkSecret, EVAL_APP, EVAL_POLICY, evalsOf, placementPatch, RUN_FORWARDER, sessionsNetworkPolicy, TREE_PORT } from "./templates.mts";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

// A plugin eval's pod on the cell's eval pool (AFK-4320).

const env = {
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/cell": "fixture" }),
  CELL_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/cell", value: "fixture" }),
  CELL_SESSIONS: JSON.stringify({ memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
  CELL_GATEWAY: "1",
};
const evalEnv = {
  CELL_EVALS_RUNTIME_CLASS: "kata-vm-isolation",
  CELL_EVALS_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/evals": "fixture" }),
  CELL_EVALS_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/evals", value: "fixture" }),
};
const plain = readConfig(env);
const cfg = readConfig({ ...env, ...evalEnv });
const client = { id: "c1", slug: "personal", name: "Personal" };
const net = { resolver: "10.0.0.53", zot: "10.0.0.5" };
const run: CheckArgs = {
  clientId: "c1",
  name: "afk-eval-0a1b2c3d",
  image: "mcr.microsoft.com/devcontainers/javascript-node:5.2.5-24-trixie",
  run: "corepack pnpm run eval -- --case do-todo-loose-end",
  setup: "corepack pnpm install --frozen-lockfile",
  setupImage: "mcr.microsoft.com/devcontainers/javascript-node:5.2.5-24-trixie",
  env: { NO_COLOR: "1" },
  memoryBytes: 4 * 1024 ** 3,
  cpuMillis: 2000,
  setupMemoryBytes: 3 * 1024 ** 3,
  setupCpuMillis: null,
  timeoutMs: 60 * 60_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
  gateway: { id: "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99", token: ["afkgw2", "s1", "c1", "p1", "eval", "acct", "1", "2", "ab"].join(".") },
  report: ".afk-eval/results/aggregate-result.json",
  eval: true,
};
const handBack = "h".repeat(32);

describe("the cell's eval pool (AFK-4320)", () => {
  it("is read from the fence's ConfigMap and is off where it names none, refusing one with no taint", () => {
    expect(plain.evals).toBeNull();
    expect(cfg.evals).toEqual({
      runtimeClass: "kata-vm-isolation",
      pool: { nodeSelector: { "afk.dev-squad.com/evals": "fixture" }, toleration: { key: "afk.dev-squad.com/evals", value: "fixture" } },
    });
    expect(() => evalsOf({ CELL_EVALS_RUNTIME_CLASS: "kata-vm-isolation" })).toThrow(/names no taint/);
    expect(() => evalsOf({ ...evalEnv, CELL_EVALS_RUNTIME_CLASS: "Kata VM" })).toThrow(/not a RuntimeClass/);
  });

  it("runs an eval's pod in the sessions namespace, on the eval pool under Kata, privileged as uid 1000 and nothing more", () => {
    const pod = checkPod(cfg, client, run, { net, gatewayCa: null, handBack });
    expect(pod.metadata.namespace).toBe("fixture-personal-sessions");
    expect(pod.metadata.labels).toMatchObject({ app: EVAL_APP, "afk.dev-squad.com/task": "eval", "afk.dev-squad.com/client": "c1" });
    const spec = pod.spec;
    expect(spec.runtimeClassName).toBe("kata-vm-isolation");
    expect(spec.nodeSelector).toEqual({ "afk.dev-squad.com/evals": "fixture" });
    expect(spec.tolerations).toEqual([{ key: "afk.dev-squad.com/evals", operator: "Equal", value: "fixture", effect: "NoSchedule" }]);
    expect(spec.securityContext).toEqual({ seccompProfile: { type: "RuntimeDefault" }, runAsUser: 1000, runAsGroup: 1000, runAsNonRoot: true, fsGroup: 1000 });
    expect(spec.automountServiceAccountToken).toBe(false);
    expect(spec.hostNetwork ?? false).toBe(false);
    expect(spec.hostPID ?? false).toBe(false);
    expect(spec.volumes.some((v: Record<string, unknown>) => "hostPath" in v || "secret" in v || "projected" in v)).toBe(false);
    const [check] = spec.containers;
    expect(check.securityContext).toEqual({ privileged: true, allowPrivilegeEscalation: true });
    // Only the eval's own container: its tree, setup and hand-back stay unprivileged, without NET_RAW (AFK-9774).
    const forwarder = spec.initContainers.find((c: Record<string, any>) => c.name === RUN_FORWARDER.name);
    for (const c of [...spec.initContainers, ...spec.containers.slice(1)].filter((c) => c !== forwarder)) expect(c.securityContext).toEqual({ allowPrivilegeEscalation: false, capabilities: { drop: ["NET_RAW"] } });
    // Its forwarder runs unprivileged as a uid of its own, with no capability at all.
    expect(forwarder.securityContext).toMatchObject({ runAsUser: 65534, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } });
    expect(forwarder.securityContext.privileged).toBeUndefined();
    // The model by the gateway's model listener, through the forwarder (AFK-9774); its token only in the run's Secret, which the forwarder alone reads.
    expect(forwarder.command.slice(3)).toEqual(["23128", "23180", "8080"]);
    expect(forwarder.env).toEqual([{ name: RUN_FORWARDER.env, valueFrom: { secretKeyRef: { name: run.name, key: "proxy" } } }]);
    expect(check.env).toContainEqual({ name: "ANTHROPIC_BASE_URL", value: "http://127.0.0.1:23180" });
    for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) expect(check.env).toContainEqual({ name: k, value: "http://127.0.0.1:23128" });
    expect(JSON.stringify([...spec.containers, ...spec.initContainers.filter((c: Record<string, any>) => c !== forwarder)])).not.toContain("secretKeyRef");
    expect(JSON.stringify(spec)).not.toContain(run.gateway!.token);
    // Its report goes back, passed or failed.
    expect(check.command[2]).toContain("cp -f -- \"/work/$2\" /afk-report/report");
    // The cell's pool's placement leaves it on the eval pool.
    expect(placementPatch(cfg, pod, { "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/client": "c1", "afk.dev-squad.com/purpose": "sessions" })).toEqual([]);
  });

  it("keeps an eval on the eval pool where the cell has a checks pool too (AFK-4739)", () => {
    const both = readConfig({ ...env, ...evalEnv, CELL_CHECKS_POOL: JSON.stringify({ key: "afk.dev-squad.com/checks", value: "fixture", arch: "amd64" }) });
    expect(both.checksPool).not.toBeNull();
    // Whatever pool the agent would offer a check, an eval's pod is placed on the eval pool alone.
    const spec = checkPod(both, client, run, { net, gatewayCa: null, handBack, keep: null, outputs: null, onPool: both.checksPool }).spec;
    expect(spec.nodeSelector).toEqual({ "afk.dev-squad.com/evals": "fixture" });
    expect(spec.tolerations).toEqual([{ key: "afk.dev-squad.com/evals", operator: "Equal", value: "fixture", effect: "NoSchedule" }]);
    // Nor does it spread as a check on the checks pool does (AFK-13505).
    expect(spec.topologySpreadConstraints).toBeUndefined();
  });

  it("puts its token in a Secret beside it in the sessions namespace", () => {
    const secret = checkSecret(cfg, client, run.name, run.gateway!, true);
    expect(secret.metadata).toMatchObject({ name: run.name, namespace: "fixture-personal-sessions", labels: { "afk.dev-squad.com/task": "eval" } });
  });

  it("refuses an eval where the cell names no eval pool, without its session's token, or with what only a check uses", () => {
    expect(() => checkPod(plain, client, run, { net, gatewayCa: null, handBack })).toThrow(/names no eval pool/);
    expect(() => checkPod(cfg, client, { ...run, gateway: undefined }, { net, gatewayCa: null, handBack })).toThrow(/leave only through/);
    expect(() => checkPod(cfg, client, { ...run, handsBack: true }, { net, gatewayCa: null, handBack })).toThrow(/tree, setup, command and report alone/);
    expect(() => checkPod(cfg, client, { ...run, name: "afk-check-0a1b2c3d" }, { net, gatewayCa: null, handBack })).toThrow(/not an eval pod's name/);
  });

  it("lets an eval's pod alone reach the agent's tree port in the sessions namespace", () => {
    const labels = { "afk.dev-squad.com/cell": "fixture" };
    expect(sessionsNetworkPolicy(plain, "fixture-personal-sessions", labels).map((p) => p.body.metadata.name)).not.toContain(EVAL_POLICY);
    const policy = sessionsNetworkPolicy(cfg, "fixture-personal-sessions", labels).find((p) => p.body.metadata.name === EVAL_POLICY)!;
    expect(policy.body.spec.podSelector).toEqual({ matchLabels: { app: EVAL_APP, "afk.dev-squad.com/task": "eval" } });
    expect(policy.body.spec.policyTypes).toEqual(["Egress"]);
    expect(policy.body.spec.egress).toEqual([
      { to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "afk-cell-fixture" } }, podSelector: { matchLabels: { app: "afk-cell-agent" } } }], ports: [{ port: TREE_PORT, protocol: "TCP" }] },
    ]);
  });
});

// The chart, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!helm)("the cell chart's eval pool (AFK-4320)", () => {
  const ROOT = path.join(__dirname, "..");
  const render = (...set: string[]) => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-chart-"));
    try {
      cpSync(path.join(ROOT, "deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
      stampStandIn(path.join(dir, "c"));
      // The fence's admission and ConfigMap, and the cell's own policies.
      return (["fence", "cell"] as const).flatMap((part) => {
        const out = helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-local", "-f", path.join(ROOT, "deploy/local/cells/local/values.yaml"), "--set", `part=${part}`, ...set.flatMap((s) => ["--set", s])]);
        return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const pool = ["evals.runtimeClassName=kata-vm-isolation", "evals.nodeSelector.afk\\.dev-squad\\.com/evals=local", "evals.toleration.key=afk.dev-squad.com/evals", "evals.toleration.value=local"];
  const fromEval = { namespaceSelector: { matchLabels: { "afk.dev-squad.com/cell": "local", "afk.dev-squad.com/purpose": "sessions" } }, podSelector: { matchLabels: { app: "afk-eval", "afk.dev-squad.com/task": "eval" } } };
  const ingressFroms = (docs: any[], name: string) => docs.find((d) => d.kind === "NetworkPolicy" && d.metadata.name === name)!.spec.ingress.flatMap((r: any) => (r.from ?? []).map((f: any) => ({ f, ports: r.ports })));

  it("names the pool to the agent and lets an eval's pod reach the agent's tree port, the gateway and the resolver", () => {
    const docs = render(...pool);
    expect(docs.find((d) => d.kind === "ConfigMap" && d.metadata.name === "afk-cell-sandbox")!.data).toEqual({
      CELL_EVALS_RUNTIME_CLASS: "kata-vm-isolation",
      CELL_EVALS_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/evals": "local" }),
      CELL_EVALS_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/evals", value: "local" }),
    });
    expect(ingressFroms(docs, "afk-cell-agent").filter((x: any) => JSON.stringify(x.f) === JSON.stringify(fromEval)).map((x: any) => x.ports)).toEqual([[{ port: 8082 }]]);
    expect(ingressFroms(docs, "afk-gateway").filter((x: any) => JSON.stringify(x.f) === JSON.stringify(fromEval)).map((x: any) => x.ports)).toEqual([[{ port: 3128 }, { port: 8080 }]]);
    expect(ingressFroms(docs, "afk-dns").some((x: any) => JSON.stringify(x.f) === JSON.stringify(fromEval))).toBe(true);
    const grant = docs.find((d) => d.kind === "ValidatingAdmissionPolicy" && d.metadata.name === "afk-cell-local-eval-grant")!;
    expect(grant.spec.failurePolicy).toBe("Fail");
    expect(grant.spec.variables.find((v: any) => v.name === "evalPod").expression).toContain('object.spec.runtimeClassName == "kata-vm-isolation"');
  });

  it("grants no pod privilege in a sessions or checks namespace, and lets none an eval's routes, where the cell names no eval pool", () => {
    const docs = render();
    expect(docs.find((d) => d.kind === "ConfigMap" && d.metadata.name === "afk-cell-sandbox")).toBeUndefined();
    const grant = docs.find((d) => d.kind === "ValidatingAdmissionPolicy" && d.metadata.name === "afk-cell-local-eval-grant")!;
    expect(grant.spec.variables.find((v: any) => v.name === "evalPod").expression.trim()).toBe("false");
    for (const name of ["afk-cell-agent", "afk-gateway", "afk-dns"]) expect(ingressFroms(docs, name).some((x: any) => JSON.stringify(x.f) === JSON.stringify(fromEval))).toBe(false);
  });
});
