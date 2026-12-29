import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { helmTemplate } from "../../src/lib/delivery/helm-template.fixture";

// examples/vm's hub and cell values (AFK-13694) as afk's charts render them:
// the claims the cell's BuildKits and keeps make stay on Azure disks while
// sessions' homes take TopoLVM's class, no QEMU from the cell chart, evals
// under Kata, and the door's one proxy and the environments Gateway's each on
// its own address with no NodePort.
// Where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../..");
const AGENT = `afk/agent:fixture@sha256:${"0".repeat(64)}`;
const docs = (chart: string, ns: string, values: string, more: string[] = []) =>
  parseAllDocuments(helmTemplate(["template", "fixture", path.join(ROOT, chart), "-n", ns, "-f", path.join(ROOT, values), ...more]))
    .map((d) => d.toJS())
    .filter(Boolean) as any[];
const cell = (part: "cell" | "fence") => docs("deploy/cell/chart", "afk-cell-example", "examples/vm/cells/example/values.yaml", ["--set", `part=${part}`, "--set", `agentImage=${AGENT}`]);
const env = (d: any, name: string) => d.spec.template.spec.containers.flatMap((c: any) => c.env ?? []).find((e: any) => e.name === name)?.value;

describe.skipIf(!helm)("examples/vm's cell values (AFK-13694)", () => {
  it("names managed-csi for BuildKit's, the fenced BuildKits' and the kept outputs' claims, and topolvm-sessions for sessions' homes alone (criterion 8)", () => {
    const rendered = cell("cell");
    const claims = Object.fromEntries(rendered.filter((d) => d.kind === "PersistentVolumeClaim").map((d) => [d.metadata.name, d.spec.storageClassName]));
    expect(claims).toMatchObject({ "afk-cell-keeps": "managed-csi", "buildkit-state": "managed-csi" });
    const fenced = rendered.find((d) => d.kind === "PodTemplate" && d.metadata.name === "buildkit-fenced");
    expect(fenced.metadata.annotations["afk.dev-squad.com/storage-class"]).toBe("managed-csi");
    const agent = rendered.find((d) => d.kind === "Deployment" && d.metadata.name.endsWith("agent"));
    expect(JSON.parse(env(agent, "CELL_SESSIONS"))).toMatchObject({ storageClass: "topolvm-sessions", learnedPercentile: 50 });
    expect(Object.values(claims)).not.toContain("topolvm-sessions");
  });

  it("renders no QEMU DaemonSet, since the node's own binfmt is a system component", () => {
    expect([...cell("cell"), ...cell("fence")].filter((d) => d.kind === "DaemonSet").map((d) => d.metadata.name)).not.toContain("binfmt");
  });

  it("renders the fence with evals under kata-vm-isolation, the eval pod marked by its toleration", () => {
    const sandbox = cell("fence").find((d) => d.kind === "ConfigMap" && d.metadata.name === "afk-cell-sandbox");
    expect(sandbox.data).toMatchObject({ CELL_EVALS_RUNTIME_CLASS: "kata-vm-isolation", CELL_EVALS_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/evals", value: "example" }) });
  });

  it("gives the environments Gateway an EnvoyProxy whose Service opens no NodePort, so Cilium's LB-IPAM alone answers 443 (AFK-13879)", () => {
    const fence = cell("fence");
    const gateway = fence.find((d) => d.kind === "Gateway" && d.metadata.name === "environments");
    expect(gateway.spec.infrastructure.parametersRef).toEqual({ group: "gateway.envoyproxy.io", kind: "EnvoyProxy", name: "environments" });
    const proxy = fence.find((d) => d.kind === "EnvoyProxy" && d.metadata.name === "environments");
    expect(proxy.metadata.namespace).toBe("afk-cell-example");
    expect(proxy.spec.provider).toEqual({ type: "Kubernetes", kubernetes: { envoyService: { allocateLoadBalancerNodePorts: false, externalTrafficPolicy: "Local" } } });
  });

  it("leaves a cell that sets no envoyProxy with the environments Gateway as before: no EnvoyProxy, no infrastructure (AFK-13879)", () => {
    const fence = docs("deploy/cell/chart", "afk-cell-fixture", "deploy/cell/chart/values.yaml", ["--set", "part=fence", "--set", `agentImage=${AGENT}`, "--set", "name=fixture", "--set", "environments.domain=fixture.example.com"]);
    const gateway = fence.find((d) => d.kind === "Gateway" && d.metadata.name === "environments");
    expect(gateway.spec.gatewayClassName).toBe("envoy");
    expect(gateway.spec.infrastructure).toBeUndefined();
    expect(fence.filter((d) => d.kind === "EnvoyProxy")).toEqual([]);
  });

  it("lets the node's own API server reach the agent's webhooks by Cilium's host entity (AFK-13695)", () => {
    // The webhooks render where the cell verifies afk's release signatures,
    // as install.sh sets once the hub's release.json names a key.
    const fence = docs("deploy/cell/chart", "afk-cell-example", "examples/vm/cells/example/values.yaml", ["--set", "part=fence", "--set", `agentImage=${AGENT}`, "--set-string", "releaseVerify.key=-----BEGIN PUBLIC KEY-----fixture"]);
    const webhooks = fence.find((d) => d.kind === "CiliumNetworkPolicy" && d.metadata.name === "afk-cell-agent-webhooks");
    expect(JSON.stringify(webhooks.spec)).toContain('"fromEntities":["host"]');
    // And the agent's way back to that API server, on k3s's 6443 alone (AFK-15215).
    const api = fence.find((d) => d.kind === "CiliumNetworkPolicy" && d.metadata.name === "afk-cell-api-server");
    expect(api.spec.egress).toEqual([{ toEntities: ["kube-apiserver"], toPorts: [{ ports: [{ port: "6443", protocol: "TCP" }] }] }]);
  });
});

describe.skipIf(!helm)("examples/vm's hub values (AFK-13694)", () => {
  it("runs one door proxy whose Service opens no NodePort, so Cilium's LB-IPAM alone answers 443 (criterion 9)", () => {
    const proxy = docs("deploy/hub/chart", "afk", "examples/vm/hub/values.yaml").find((d) => d.kind === "EnvoyProxy" && d.metadata.name === "afk-hub-door");
    expect(proxy.spec.provider.kubernetes.envoyService).toEqual({ allocateLoadBalancerNodePorts: false, externalTrafficPolicy: "Local" });
    expect(proxy.spec.provider.kubernetes.envoyDeployment.replicas).toBeUndefined();
    expect(proxy.spec.provider.kubernetes.envoyPDB).toBeUndefined();
  });
});
