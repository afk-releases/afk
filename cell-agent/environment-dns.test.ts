import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  Agent,
  CELL_LABEL,
  EGRESS_LABEL,
  ENV_DNS_MARKER,
  ENV_RESOLVER,
  environmentDnsPatch,
  environmentManifests,
  placementReview,
  podsOffResolver,
  readConfig,
  type Kube,
  wayOut,
} from "./agent.mts";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

// A Do's own environment's DNS (AFK-1622): its pods resolve through the
// cell's resolver, on the environments' port, never the cluster's DNS, which
// forwards outside names, so a lookup carries nothing out of the cell.

const env = {
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_DENY_CIDRS: JSON.stringify(["10.244.0.0/16"]),
  CELL_ENV_DOMAIN: "cell.afk.example.com",
  CELL_ENV_GATEWAY: JSON.stringify({ name: "environments", namespace: "afk-cell-fixture" }),
  CELL_ENV_INGRESS_PODS: JSON.stringify({ namespace: "envoy-gateway-system", labels: { "gateway.envoyproxy.io/owning-gateway-name": "environments" } }),
  CELL_SESSIONS: JSON.stringify({ memory: "4Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
  CELL_GATEWAY: "1",
  CELL_BUILDKIT_FENCED: "1",
};
const cfg = readConfig(env);
const client = { id: "c1", slug: "acme", name: "Acme" };
const gw = { token: "afkgw1.env-1.c1.p1.environment.1700000000.1700003600.abcdef", id: "env-1" };
const NS = "fixture-shop-do-afk-1622";
const RESOLVER_IP = "10.0.0.54";
const policyOf = (m: { body: Record<string, any> }[], name = "afk-cell") => m.find((x) => x.body.kind === "NetworkPolicy" && x.body.metadata.name === name)?.body;
const fencedLabels = { [CELL_LABEL]: "fixture", [EGRESS_LABEL]: "gateway", "afk.dev-squad.com/client": "c1", "afk.dev-squad.com/purpose": "environment" };

/** Apply a JSONPatch of `add`s at the top of the spec, as the API server would. */
const patched = (pod: Record<string, any>, ops: Record<string, any>[]) => {
  const out = structuredClone(pod);
  for (const op of ops) {
    const [, , key] = String(op.path).split("/");
    out.spec[key] = op.value;
  }
  return out;
};

describe("a Do's own environment's policy, once the fence holds its DNS (AFK-1622)", () => {
  const m = environmentManifests(cfg, client, "shop", "do-afk-1622", { fenced: true, resolver: true });
  const egress = policyOf(m)!.spec.egress as Record<string, any>[];

  it("names no kube-dns and reaches the cell's resolver on the environments' port alone", () => {
    const text = JSON.stringify(egress);
    expect(text).not.toContain("kube-dns");
    expect(text).not.toContain("kube-system");
    expect(egress).toContainEqual({
      to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "afk-cell-fixture" } }, podSelector: { matchLabels: { app: "afk-dns" } } }],
      ports: [{ port: ENV_RESOLVER.port, protocol: "UDP" }, { port: ENV_RESOLVER.port, protocol: "TCP" }],
    });
  });

  it("can't reach any DNS server but the resolver and its own namespace's pods, so one it names itself answers nothing", () => {
    // A pod that names 8.8.8.8, or kube-dns's address, reaches neither: no rule names an address, every rule names its peers.
    expect(JSON.stringify(egress)).not.toContain("ipBlock");
    for (const rule of egress) expect(rule.to?.length).toBeGreaterThan(0);
    // Outside its namespace no rule opens port 53, and the one with every port is the cell's ingress pods (Envoy, its own URL), which serve no DNS.
    const outside = egress.filter((r) => r.to.some((p: any) => p.namespaceSelector));
    for (const r of outside) expect(JSON.stringify(r.ports ?? [])).not.toMatch(/"port":53\b/);
    expect(outside.filter((r) => !r.ports).map((r) => r.to)).toEqual([[{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "envoy-gateway-system" } }, podSelector: { matchLabels: { "gateway.envoyproxy.io/owning-gateway-name": "environments" } } }]]);
  });

  it("keeps the cluster's DNS while the fence doesn't hold its pods' DNS, so a cell ahead of its fence leaves none without", () => {
    const before = policyOf(environmentManifests(cfg, client, "shop", "do-afk-1622", { fenced: true }))!;
    expect(JSON.stringify(before.spec.egress)).toContain("kube-dns");
    expect(JSON.stringify(before.spec.egress)).not.toContain('"afk-dns"');
  });

  it("leaves integration and demo on the cell's wide policy", () => {
    for (const e of ["integration", "demo"]) {
      expect(JSON.stringify(policyOf(environmentManifests(cfg, client, "shop", e, { fenced: false, resolver: true }))!.spec.egress)).toContain("0.0.0.0/0");
    }
  });
});

describe("a Do's own environment's pod's DNS, as the fence sets it (AFK-1622)", () => {
  const expectResolver = (pod: Record<string, any>) => {
    expect(pod.spec.dnsPolicy).toBe("None");
    expect(pod.spec.dnsConfig.nameservers).toEqual([RESOLVER_IP]);
    expect(pod.spec.dnsConfig.searches).toEqual([`${NS}.svc.cluster.local`, "svc.cluster.local", "cluster.local"]);
    expect(pod.spec.dnsConfig.options).toEqual(expect.arrayContaining([{ name: "ndots", value: "5" }, { name: "single-request" }]));
  };

  it("points a chart's pod at the resolver, searching its own namespace first", () => {
    expectResolver(patched({ spec: { dnsPolicy: "ClusterFirst" } }, environmentDnsPatch({ spec: { dnsPolicy: "ClusterFirst" } }, NS, RESOLVER_IP)));
  });

  it("overwrites a pod that names its own resolver, rather than filling in blanks", () => {
    const own = { spec: { dnsPolicy: "None", dnsConfig: { nameservers: ["8.8.8.8"], searches: ["example.com"], options: [{ name: "ndots", value: "1" }] } } };
    expectResolver(patched(own, environmentDnsPatch(own, NS, RESOLVER_IP)));
  });

  it("leaves a pod a virtual cluster synced pointing at that cluster's CoreDNS, and points that CoreDNS at the resolver", () => {
    const synced = { metadata: { labels: { "vcluster.loft.sh/managed-by": "vcluster" } }, spec: { dnsPolicy: "None", dnsConfig: { nameservers: ["10.0.0.10"] } } };
    expect(environmentDnsPatch(synced, NS, RESOLVER_IP)).toEqual([]);
    // vcluster's own CoreDNS keeps `dnsPolicy: Default` (its manifest), so its `forward . /etc/resolv.conf` is the resolver.
    const coredns = { metadata: { labels: { "vcluster.loft.sh/managed-by": "vcluster", "k8s-app": "kube-dns" } }, spec: { dnsPolicy: "Default" } };
    expectResolver(patched(coredns, environmentDnsPatch(coredns, NS, RESOLVER_IP)));
  });

  it("lets a pod that forges the synced label keep its own resolver, which its policy gives it no way to reach", () => {
    const forged = { metadata: { labels: { "vcluster.loft.sh/managed-by": "x" } }, spec: { dnsPolicy: "None", dnsConfig: { nameservers: ["8.8.8.8"] } } };
    expect(environmentDnsPatch(forged, NS, RESOLVER_IP)).toEqual([]);
    // Not virtual, fenced: nothing in its egress reaches 8.8.8.8, or port 53 anywhere outside its namespace.
    const egress = policyOf(environmentManifests(cfg, client, "shop", "do-afk-1622", { fenced: true, resolver: true }))!.spec.egress as Record<string, any>[];
    expect(JSON.stringify(egress)).not.toMatch(/ipBlock|8\.8\.8\.8|"port":53\b|kube-dns/);
  });
});

describe("the fence's webhook, where the cluster serves no admission policy (AFK-1622)", () => {
  const review = (ns: string, spec: Record<string, any> = { dnsPolicy: "ClusterFirst", containers: [] }) => ({
    apiVersion: "admission.k8s.io/v1",
    kind: "AdmissionReview",
    request: { uid: "u-1", kind: { group: "", version: "v1", kind: "Pod" }, operation: "CREATE", namespace: ns, object: { spec } },
  });
  const ops = (r: Record<string, any>) => JSON.parse(Buffer.from(r.response.patch ?? "W10=", "base64").toString()) as Record<string, any>[];

  it("sets the resolver on a Do's environment's pod", () => {
    const r = placementReview(cfg, review(NS), fencedLabels, { envResolver: RESOLVER_IP }) as Record<string, any>;
    expect(r.response.allowed).toBe(true);
    expect(ops(r)).toContainEqual({ op: "add", path: "/spec/dnsPolicy", value: "None" });
    expect(ops(r).find((o) => o.path === "/spec/dnsConfig")!.value.nameservers).toEqual([RESOLVER_IP]);
  });

  it("refuses one while it has no address for the resolver, rather than letting it fall back", () => {
    const r = placementReview(cfg, review(NS), fencedLabels, { envResolver: null }) as Record<string, any>;
    expect(r.response.allowed).toBe(false);
  });

  it("leaves any other namespace's pods' DNS alone", () => {
    for (const labels of [{ ...fencedLabels, [EGRESS_LABEL]: "" }, { ...fencedLabels, [CELL_LABEL]: "another" }]) {
      const r = placementReview(cfg, review("fixture-shop-integration"), labels, { envResolver: RESOLVER_IP }) as Record<string, any>;
      expect(r.response.allowed).toBe(true);
      expect(ops(r).some((o) => String(o.path).startsWith("/spec/dns"))).toBe(false);
    }
  });
});

describe("the agent's side of a Do's environment's DNS (AFK-1622)", () => {
  const pods = [
    { metadata: { name: "web-1", ownerReferences: [{ kind: "ReplicaSet" }] }, spec: { dnsPolicy: "ClusterFirst" } },
    { metadata: { name: "web-2", ownerReferences: [{ kind: "ReplicaSet" }] }, spec: { dnsPolicy: "None", dnsConfig: { nameservers: [RESOLVER_IP] } } },
    { metadata: { name: "bare" }, spec: { dnsPolicy: "ClusterFirst" } },
    { metadata: { name: "synced", labels: { "vcluster.loft.sh/managed-by": "vcluster" }, ownerReferences: [{ kind: "StatefulSet" }] }, spec: { dnsPolicy: "None", dnsConfig: { nameservers: ["10.0.0.10"] } } },
  ];
  const kube = (calls: string[], marker: boolean) =>
    ({
      get: async (p: string) => {
        calls.push(`get ${p}`);
        if (p.endsWith("/services/afk-gateway")) return { spec: { clusterIP: "10.0.0.40" } };
        if (p.endsWith(`/services/${ENV_RESOLVER.service}`)) return { spec: { clusterIP: RESOLVER_IP } };
        if (p.endsWith(`/configmaps/${ENV_DNS_MARKER}`)) return marker ? { data: { by: "policy" } } : null;
        return null;
      },
      list: async () => pods,
      apply: async (p: string, b: any) => void calls.push(`apply ${p}${b?.kind === "NetworkPolicy" ? ` ${JSON.stringify(b.spec.egress)}` : ""}`),
      remove: async (p: string) => void calls.push(`remove ${p}`),
    }) as unknown as Kube;
  const agentOf = (calls: string[], marker: boolean) => {
    const a = new Agent(cfg, kube(calls, marker));
    a.served.set(client.id, client);
    a.call = (async () => ({ jwt: "jwt" })) as never;
    return a;
  };
  const policyCall = (calls: string[]) => calls.find((c) => c.startsWith(`apply /apis/networking.k8s.io/v1/namespaces/${NS}/networkpolicies/afk-cell `))!;

  it("drops the cluster's DNS once the fence says it holds the pods' DNS, and remakes pods made before it", async () => {
    const calls: string[] = [];
    await agentOf(calls, true).ensureEnvironment(client, "shop", "do-afk-1622", wayOut(cfg, "env-install", { env: "do-afk-1622", gateway: gw } as never, client));
    expect(policyCall(calls)).not.toContain("kube-dns");
    expect(policyCall(calls)).toContain('"afk-dns"');
    expect(calls.filter((c) => c.startsWith("remove ") && c.includes("/pods/"))).toEqual([`remove /api/v1/namespaces/${NS}/pods/web-1`]);
  });

  it("keeps it, and remakes nothing, while the fence doesn't", async () => {
    const calls: string[] = [];
    await agentOf(calls, false).ensureEnvironment(client, "shop", "do-afk-1622", wayOut(cfg, "env-install", { env: "do-afk-1622", gateway: gw } as never, client));
    expect(policyCall(calls)).toContain("kube-dns");
    expect(calls.some((c) => c.includes("/pods/"))).toBe(false);
  });

  it("remakes only a controller's pods still off the resolver", () => {
    expect(podsOffResolver(pods, NS, RESOLVER_IP)).toEqual(["web-1"]);
  });
});

// The chart, rendered, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!helm)("the cell chart's DNS for Dos' environments (AFK-1622)", () => {
  const render = (values: string, part: "cell" | "fence") => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-chart-"));
    try {
      cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
      stampStandIn(path.join(dir, "c"));
      writeFileSync(path.join(dir, "v.yaml"), values);
      const out = helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-fixture", "-f", path.join(dir, "v.yaml"), "--set", `part=${part}`]);
      return out.split(/\n---\n/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const base = `name: fixture
hub: { machines: https://m.example.test, join: https://j.example.test }
zot: { hostname: zot.fixture.example.test }
sessions: { memory: 12Gi }
pool: { toleration: { key: afk.dev-squad.com/cell, value: fixture } }
`;
  const withEnvs = `${base}environments: { domain: cell.afk.example.com }\n`;
  const of = (docs: string[], kind: string, name: string) => docs.find((d) => d.includes(`kind: ${kind}\n`) && d.includes(`\n  name: ${name}\n`)) ?? "";
  const MAP = "afk-cell-fixture-environment-dns";

  it("answers environments on a port of their own: cluster names and the environments' domain, and NXDOMAIN for every other name, forwarding none", () => {
    const corefile = of(render(withEnvs, "cell"), "ConfigMap", "afk-dns");
    const env = corefile.slice(corefile.indexOf("svc.cluster.local:5354"));
    expect(env).toMatch(/^svc\.cluster\.local:5354 cell\.afk\.example\.com:5354 \{\s+errors\s+log\s+forward \. \/etc\/resolv\.conf\s+cache 30\s+\}/);
    const catchAll = env.slice(env.indexOf(".:5354 {"));
    expect(catchAll).toMatch(/template ANY ANY \{\s+rcode NXDOMAIN\s+\}/);
    expect(catchAll).not.toContain("forward");
    // The sessions' port is as AFK-1065 left it: one forward, for the service zone.
    const sessions = corefile.slice(0, corefile.indexOf("svc.cluster.local:5354"));
    expect(sessions.match(/forward .*/g)).toEqual(["forward . /etc/resolv.conf"]);
    expect(sessions).not.toContain("cell.afk.example.com");
  });

  it("serves it as afk-dns-environments, which only a Do's environment's pods reach, on that port alone", () => {
    const docs = render(withEnvs, "cell");
    expect(of(docs, "Service", "afk-dns-environments")).toContain("targetPort: 5354");
    expect(of(docs, "Service", "afk-dns")).not.toContain("5354");
    const policy = of(docs, "NetworkPolicy", "afk-dns");
    const rule = policy.slice(policy.indexOf("afk.dev-squad.com/egress: gateway"));
    expect(rule).toMatch(/^afk\.dev-squad\.com\/egress: gateway \}\s+ports:\s+- \{ port: 5354, protocol: UDP \}\s+- \{ port: 5354, protocol: TCP \}\s+egress:/);
    expect(policy).toContain("matchLabels: { afk.dev-squad.com/cell: fixture, afk.dev-squad.com/egress: gateway }");
  });

  it("has no environments' port where the cell serves no environments", () => {
    const docs = render(base, "cell");
    expect(of(docs, "ConfigMap", "afk-dns")).not.toContain("5354");
    expect(of(docs, "Service", "afk-dns-environments")).toBe("");
  });

  it("has the fence overwrite every pod's DNS in a Do's environment with the resolver's address, or refuse the pod", () => {
    const docs = render(`${withEnvs}pool: { placeByPolicy: true, toleration: { key: afk.dev-squad.com/cell, value: fixture } }\n`, "fence");
    const policy = docs.find((d) => d.includes("kind: MutatingAdmissionPolicy\n") && d.includes(`name: ${MAP}\n`)) ?? "";
    expect(policy).toContain("afk.dev-squad.com/egress: gateway");
    expect(policy).toContain("paramKind: { apiVersion: v1, kind: Service }");
    expect(policy).toContain("failurePolicy: Fail");
    // Overwritten, not filled in: `add` replaces what the pod named.
    expect(policy).toContain('JSONPatch{op: "add", path: "/spec/dnsPolicy", value: "None"}');
    expect(policy).toContain('JSONPatch{op: "add", path: "/spec/dnsConfig"');
    expect(policy).toContain("nameservers: [params.spec.clusterIP]");
    expect(policy).toContain('searches: [request.namespace + ".svc.cluster.local", "svc.cluster.local", "cluster.local"]');
    // The one exception, written beside it: a synced pod naming its virtual cluster's CoreDNS.
    expect(policy).toMatch(/"vcluster\.loft\.sh\/managed-by" in object\.metadata\.labels &&\s+has\(object\.spec\.dnsPolicy\) && object\.spec\.dnsPolicy == "None"/);
    expect(policy).toContain("accepted by the Security lead");
    const binding = docs.find((d) => d.includes("kind: MutatingAdmissionPolicyBinding\n") && d.includes(`name: ${MAP}\n`)) ?? "";
    expect(binding).toMatch(/paramRef:\s+name: afk-dns-environments\s+namespace: afk-cell-fixture\s+parameterNotFoundAction: Deny/);
    expect(of(docs, "ConfigMap", ENV_DNS_MARKER)).toContain('by: "policy"');
  });

  it("has the agent's webhook do it where the cluster serves no admission policy, and says which", () => {
    const docs = render(`${withEnvs}pool: { placeByPolicy: false, toleration: { key: afk.dev-squad.com/cell, value: fixture } }\n`, "fence");
    expect(docs.some((d) => d.includes(`name: ${MAP}\n`))).toBe(false);
    expect(of(docs, "ConfigMap", ENV_DNS_MARKER)).toContain('by: "webhook"');
  });

  it("holds nothing where the cell serves no environments, or runs no gateway, so the agent keeps the cluster's DNS", () => {
    for (const v of [`${base}pool: { placeByPolicy: true, toleration: { key: afk.dev-squad.com/cell, value: fixture } }\n`, `${withEnvs}gateway: { enabled: false }\n`]) {
      const docs = render(v, "fence");
      expect(docs.some((d) => d.includes(`name: ${MAP}\n`))).toBe(false);
      expect(of(docs, "ConfigMap", ENV_DNS_MARKER)).toBe("");
    }
  });
});
