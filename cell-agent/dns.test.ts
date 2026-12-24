import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Agent, DNS_BEFORE_POLICY, DNS_LABEL, readConfig, RESOLVER, researchPodArgs, sessionsNetworkPolicy, sessionSandbox, warmPool, type Kube, type SessionArgs } from "./agent.mts";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

// A session pod's DNS (AFK-1065): the cell's own resolver, which answers
// cluster names alone, never the cluster's DNS, which forwards the rest out.

const env = {
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example",
  HUB_JOIN: "https://join.example",
  CELL_ZOT_HOST: "zot.example",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_SESSIONS: JSON.stringify({ memory: "4Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
  CELL_GATEWAY: "1",
};
const cfg = readConfig(env);
const open = readConfig({ ...env, CELL_GATEWAY: "0" });
const client = { id: "c1", slug: "c1", name: "C1" };
const args: SessionArgs = {
  clientId: "c1",
  session: "0f7c0b1e-1111-4222-8333-444455556666",
  name: "s-0f7c0b1e-1111-4222-8333-444455556666",
  job: "do",
  product: "fixture",
  runnerImage: "afk/runner:abc",
  toolchain: { image: "afk/default:abc", uid: 1000, gid: 1000, path: "/usr/bin" },
  resources: { requests: { cpu: "100m", memory: "1Gi" }, limits: { memory: "1Gi" } },
  memoryBytes: 1024 ** 3,
  ticket: "afkboot.abcdefghijklmnopqrstuvwxyz",
};
const order = { clientId: "c1", pool: "warm-conversation", replicas: 1, runnerImage: args.runnerImage, toolchain: args.toolchain, resources: args.resources, memoryBytes: args.memoryBytes };
const RESOLVER_IP = "10.0.0.53";

describe("a session pod's DNS (AFK-1065)", () => {
  it("resolves through the cell's resolver alone, cold, warm or researching, and is labelled so", () => {
    const pods = [
      sessionSandbox(cfg, client, args, null, RESOLVER_IP).spec.podTemplate,
      sessionSandbox(cfg, client, researchPodArgs({ ...args, job: "research" }), null, RESOLVER_IP).spec.podTemplate,
      warmPool(cfg, client, order, null, RESOLVER_IP).template.spec.podTemplate,
    ];
    for (const pod of pods) {
      expect(pod.metadata.labels[DNS_LABEL]).toBe("cell");
      expect(pod.spec.dnsPolicy).toBe("None");
      expect(pod.spec.dnsConfig.nameservers).toEqual([RESOLVER_IP]);
      // The agent's `afk-cell-agent.<namespace>.svc` still resolves.
      expect(pod.spec.dnsConfig.searches).toContain("cluster.local");
      // A and AAAA one at a time, so neither is lost to a conntrack clash (AFK-1558).
      expect(pod.spec.dnsConfig.options).toEqual(expect.arrayContaining([{ name: "single-request" }, { name: "timeout", value: "2" }]));
      // Three sends in its two seconds, where a check's pod makes ten (AFK-15086).
      expect(pod.spec.dnsConfig.options).toContainEqual({ name: "attempts", value: "3" });
    }
  });

  it("is never made without the resolver's address, rather than falling back to the cluster's DNS", () => {
    expect(() => sessionSandbox(cfg, client, args)).toThrow(/resolver has no address/);
    expect(() => warmPool(cfg, client, order)).toThrow(/resolver has no address/);
  });

  it("stays on the cluster's DNS where the cell runs no gateway, since its pods then reach the internet themselves", () => {
    const pod = sessionSandbox(open, client, args).spec.podTemplate;
    expect(pod.spec.dnsPolicy).toBeUndefined();
    expect(pod.metadata.labels[DNS_LABEL]).toBeUndefined();
  });

  it("keeps a sessions namespace's pods off the cluster's DNS, but for pods made before the resolver", () => {
    const [policy, before] = sessionsNetworkPolicy(cfg, "fixture-c1-sessions", {});
    // Every pod: the resolver on its pods' port, and no kube-dns or address range at all.
    expect(policy.body.spec.podSelector).toEqual({});
    const egress = JSON.stringify(policy.body.spec.egress);
    expect(egress).not.toContain("kube-dns");
    expect(egress).not.toContain("ipBlock");
    const dns = policy.body.spec.egress[1];
    expect(dns.to).toEqual([{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "afk-cell-fixture" } }, podSelector: { matchLabels: { app: RESOLVER.app } } }]);
    expect(dns.ports).toEqual([{ port: 5353, protocol: "UDP" }, { port: 5353, protocol: "TCP" }]);
    // A pod made before (ClusterFirst, unlabelled) keeps kube-dns until it goes; no pod made now matches.
    expect(before.body.metadata.name).toBe("afk-cell-dns-before");
    expect(before.body.spec.podSelector).toEqual({ matchExpressions: [{ key: DNS_LABEL, operator: "DoesNotExist" }] });
    expect(before.body.spec.egress).toHaveLength(1);
    expect(before.body.spec.egress[0].ports.map((p: any) => p.port)).toEqual([53, 53]);
    expect(sessionSandbox(cfg, client, args, null, RESOLVER_IP).spec.podTemplate.metadata.labels).toHaveProperty([DNS_LABEL]);
  });

  it("drops the policy for pods made before the resolver once none is left, and never lets a later pod have it", async () => {
    expect(sessionsNetworkPolicy(cfg, "fixture-c1-sessions", {}, { dnsBefore: false })).toHaveLength(1);
    let pods: Record<string, any>[] = [{ metadata: { name: "old" } }];
    const calls: string[] = [];
    const kube = {
      list: async (p: string) => (calls.push(`list ${decodeURIComponent(p)}`), pods),
      remove: async (p: string) => void calls.push(`remove ${p}`),
    } as unknown as Kube;
    const agent = new Agent(cfg, kube);
    expect(await agent.dnsBefore("fixture-c1-sessions")).toBe(true);
    pods = [];
    expect(await agent.dnsBefore("fixture-c1-sessions")).toBe(false);
    expect(calls).toEqual([
      `list /api/v1/namespaces/fixture-c1-sessions/pods?labelSelector=!${DNS_LABEL}`,
      `list /api/v1/namespaces/fixture-c1-sessions/pods?labelSelector=!${DNS_LABEL}`,
      `remove /apis/networking.k8s.io/v1/namespaces/fixture-c1-sessions/networkpolicies/${DNS_BEFORE_POLICY}`,
    ]);
    // A namespace it can't read yet keeps it, rather than cutting a pod off.
    const refused = { list: async () => Promise.reject(new Error("forbidden")), remove: async () => {} } as unknown as Kube;
    expect(await new Agent(cfg, refused).dnsBefore("fixture-c1-sessions")).toBe(true);
  });

  it("reads the resolver's address from its Service once, and has none until the Service is there", async () => {
    const gets: string[] = [];
    let svc: Record<string, any> | null = null;
    const kube = { get: async (p: string) => (gets.push(p), svc) } as unknown as Kube;
    const agent = new Agent(cfg, kube);
    expect(await agent.cellResolver()).toBeNull();
    svc = { spec: { clusterIP: "10.0.0.53" } };
    expect(await agent.cellResolver()).toBe("10.0.0.53");
    expect(await agent.cellResolver()).toBe("10.0.0.53");
    expect(gets).toEqual(["/api/v1/namespaces/afk-cell-fixture/services/afk-dns", "/api/v1/namespaces/afk-cell-fixture/services/afk-dns"]);
    svc = { spec: { clusterIP: "None" } };
    expect(await new Agent(cfg, kube).cellResolver()).toBeNull();
    expect(await new Agent(open, kube).cellResolver()).toBeNull();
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

describe.skipIf(!helm)("the cell chart's resolver (AFK-1065)", () => {
  const render = (values: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-chart-"));
    try {
      cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
      stampStandIn(path.join(dir, "c"));
      writeFileSync(path.join(dir, "v.yaml"), values);
      const out = helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-fixture", "-f", path.join(dir, "v.yaml"), "--set", "part=cell"]);
      return out.split(/\n---\n/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const base = `name: fixture
hub: { machines: https://m.example.test, join: https://j.example.test }
zot: { hostname: zot.fixture.example.test }
`;
  const of = (docs: string[], kind: string, name: string) => docs.find((d) => d.includes(`kind: ${kind}\n`) && d.includes(`\n  name: ${name}\n`)) ?? "";

  it("forwards only the cluster's service zone, answering every other name NXDOMAIN itself", () => {
    const corefile = of(render(`${base}sessions: { memory: 12Gi }\n`), "ConfigMap", "afk-dns");
    const forwards = corefile.match(/forward .*/g);
    expect(forwards).toEqual(["forward . /etc/resolv.conf"]);
    // The one forward sits in the svc.cluster.local block, which closes before the catch-all.
    expect(corefile.indexOf("svc.cluster.local:5353 {")).toBeLessThan(corefile.indexOf("forward . "));
    expect(corefile.indexOf("forward . ")).toBeLessThan(corefile.indexOf(".:5353 {"));
    expect(corefile.slice(corefile.indexOf(".:5353 {"))).toMatch(/template ANY ANY \{\s+rcode NXDOMAIN\s+\}/);
    expect(corefile).toMatch(/\.:5353 \{\s+errors\s+log/);
  });

  it("lets only session, check and build pods and the fenced BuildKit reach it, and lets it reach only the cluster's DNS", () => {
    const docs = render(`${base}sessions: { memory: 12Gi }\n`);
    const policy = of(docs, "NetworkPolicy", "afk-dns");
    expect(policy).toContain("policyTypes: [Ingress, Egress]");
    expect(policy).toContain("matchLabels: { afk.dev-squad.com/cell: fixture, afk.dev-squad.com/purpose: sessions }");
    // Checks', builds' and the fenced BuildKit's (AFK-1457), which leave only through the gateway too.
    expect(policy).toContain("matchLabels: { afk.dev-squad.com/cell: fixture, afk.dev-squad.com/purpose: checks }");
    expect(policy).toContain("matchLabels: { afk.dev-squad.com/cell: fixture, afk.dev-squad.com/purpose: builds }");
    expect(policy).toContain("podSelector: { matchLabels: { app: buildkit-fenced } }");
    expect(policy).not.toContain("purpose: workloads");
    expect(policy).not.toContain("purpose: delivery");
    expect(policy.slice(policy.indexOf("egress:"))).toContain("podSelector: { matchLabels: { k8s-app: kube-dns } }");
    expect(policy).not.toContain("ipBlock");
    // The cell's own wide egress leaves it out, or that policy's 0.0.0.0/0 would be its too.
    expect(of(docs, "NetworkPolicy", "afk-cell-egress")).toContain("matchExpressions: [{ key: app, operator: NotIn, values: [afk-dns, buildkit-fenced] }]");
    expect(of(docs, "Deployment", "afk-dns")).toMatch(/image: registry\.k8s\.io\/coredns\/coredns:v[0-9.]+@sha256:[0-9a-f]{64}/);
  });

  it("keeps the one capability CoreDNS's binary carries, or the kernel refuses to exec it", () => {
    // AFK-1427: with every capability dropped, `exec /coredns: operation not permitted`.
    const dns = of(render(`${base}sessions: { memory: 12Gi }\n`), "Deployment", "afk-dns");
    expect(dns).toContain("capabilities: { drop: [ALL], add: [NET_BIND_SERVICE] }");
    expect(dns).toContain("allowPrivilegeEscalation: false");
  });

  it("runs only where the gateway does", () => {
    expect(of(render(base), "Deployment", "afk-dns")).toBe("");
    expect(of(render(`${base}sessions: { memory: 12Gi }\ngateway: { enabled: false }\n`), "Deployment", "afk-dns")).toBe("");
  });
});
