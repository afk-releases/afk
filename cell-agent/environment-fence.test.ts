import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  FROM_CNPG_OPERATOR,
  Agent,
  EGRESS_LABEL,
  EGRESS_SECRET,
  egressSecret,
  FENCES,
  environmentManifests,
  PROXY_VARS,
  readConfig,
  VCLUSTER_API_BINDING,
  VCLUSTER_API_POLICY,
  vclusterValues,
  wayOut,
  type Kube,
} from "./agent.mts";
import { PROXY_ROUTES, renderGateway, tokenLua, type GatewayOrders } from "./gateway.mts";

// A Do's own environment runs its unlanded branch (AFK-1562): its images
// build on its client's fenced BuildKit, and its pods leave only through the
// cell's gateway, as a check's do (AFK-1457). Integration and demo run main.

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
const open = readConfig({ ...env, CELL_GATEWAY: "0", CELL_BUILDKIT_FENCED: "" });
const client = { id: "c1", slug: "acme", name: "Acme" };
const gw = { token: "afkgw1.env-1.c1.p1.environment.1700000000.1700003600.abcdef", id: "env-1" };
const policyOf = (m: { body: Record<string, any> }[], name = "afk-cell") => m.find((x) => x.body.kind === "NetworkPolicy" && x.body.metadata.name === name)?.body;

describe("an environment's namespace quota (AFK-8992)", () => {
  const quotaOf = (c: typeof cfg) => environmentManifests(c, client, "shop", "integration", { fenced: true }).find((m) => m.body.kind === "ResourceQuota")?.body.spec.hard;

  it("is the cell's clientQuota where it names none for environments, with each key it names for them in place", () => {
    const quota = { ...env, CELL_CLIENT_QUOTA: JSON.stringify({ pods: "30", "requests.memory": "10Gi" }) };
    expect(quotaOf(readConfig({ ...quota, CELL_CLIENT_QUOTAS: JSON.stringify({ environments: {} }) }))).toEqual({ pods: "30", "requests.memory": "10Gi" });
    expect(quotaOf(readConfig({ ...quota, CELL_CLIENT_QUOTAS: JSON.stringify({ workloads: { pods: "5" }, environments: { "requests.memory": "20Gi" } }) }))).toEqual({ pods: "30", "requests.memory": "20Gi" });
  });
});

describe("a Do's own environment's namespace behind the gateway (AFK-1562)", () => {
  it("reaches only its own namespace, the cluster's DNS, the gateway's proxy and the environments' ingress", () => {
    const m = environmentManifests(cfg, client, "shop", "do-afk-1562", { fenced: true });
    const ns = m.find((x) => x.body.kind === "Namespace")!.body;
    expect(ns.metadata.labels[EGRESS_LABEL]).toBe("gateway");
    const p = policyOf(m)!;
    const egress = JSON.stringify(p.spec.egress);
    expect(egress).not.toContain("0.0.0.0/0");
    expect(egress).not.toContain("8080");
    expect(p.spec.egress).toEqual([
      { to: [{ podSelector: {} }] },
      expect.objectContaining({ to: [expect.objectContaining({ podSelector: { matchLabels: { "k8s-app": "kube-dns" } } })] }),
      { to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "afk-cell-fixture" } }, podSelector: { matchLabels: { app: "afk-gateway" } } }], ports: [{ port: 3128, protocol: "TCP" }] },
      { to: [expect.objectContaining({ podSelector: { matchLabels: { "gateway.envoyproxy.io/owning-gateway-name": "environments" } } })] },
    ]);
    // Traffic still reaches it as any environment's does.
    expect(JSON.stringify(p.spec.ingress)).toContain("envoy-gateway-system");
    // So does the CNPG operator's poll of its Postgres (AFK-1735).
    expect(p.spec.ingress.at(-1)).toEqual(FROM_CNPG_OPERATOR);
    expect(policyOf(environmentManifests(cfg, client, "shop", "integration", { fenced: false }))!.spec.ingress).toContainEqual(FROM_CNPG_OPERATOR);
    expect(policyOf(m, VCLUSTER_API_POLICY)).toBeUndefined();
  });

  it("lets only a virtual cluster's own control plane reach the cluster's API", () => {
    const p = policyOf(environmentManifests(cfg, client, "shop", "do-afk-1562", { fenced: true, virtual: true }), VCLUSTER_API_POLICY)!;
    expect(p.spec.podSelector).toEqual({ matchLabels: { app: "vcluster" }, matchExpressions: [{ key: "vcluster.loft.sh/managed-by", operator: "DoesNotExist" }] });
    expect(p.spec.egress[0].ports.map((x: any) => x.port)).toEqual([443, 6443]);
    expect(p.spec.egress[0].to[0].ipBlock.except).toEqual(["10.244.0.0/16"]);
    expect(p.spec.egress[0].to).toHaveLength(1);
  });

  it("lets a virtual cluster's control plane reach an API server on its node by Cilium's kube-apiserver entity alone (AFK-15220)", () => {
    const m = environmentManifests(cfg, client, "shop", "do-afk-1562", { fenced: true, virtual: true, apiEntity: true });
    const ns = "fixture-shop-do-afk-1562";
    const at = (kind: string) => m.findIndex((x) => x.body.kind === kind && x.body.metadata.name === (kind === "RoleBinding" ? VCLUSTER_API_BINDING : VCLUSTER_API_POLICY));
    // The agent's binding of the fence's role, in this namespace alone, comes before the policy it grants.
    expect(m[at("RoleBinding")]).toEqual({
      path: `/apis/rbac.authorization.k8s.io/v1/namespaces/${ns}/rolebindings/${VCLUSTER_API_BINDING}`,
      body: expect.objectContaining({
        metadata: expect.objectContaining({ name: VCLUSTER_API_BINDING, namespace: ns }),
        roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "afk-cell-fixture-environment-api" },
        subjects: [{ kind: "ServiceAccount", name: "afk-cell-agent", namespace: "afk-cell-fixture" }],
      }),
    });
    expect(at("RoleBinding")).toBeLessThan(at("CiliumNetworkPolicy"));
    const cnp = m[at("CiliumNetworkPolicy")];
    expect(cnp.path).toBe(`/apis/cilium.io/v2/namespaces/${ns}/ciliumnetworkpolicies/${VCLUSTER_API_POLICY}`);
    expect(cnp.body.spec).toEqual({
      endpointSelector: { matchLabels: { app: "vcluster" }, matchExpressions: [{ key: "vcluster.loft.sh/managed-by", operator: "DoesNotExist" }] },
      egress: [{ toEntities: ["kube-apiserver"], toPorts: [{ ports: [{ port: "6443", protocol: "TCP" }] }] }],
    });
    // No pod of the environment gains the node as a whole, nor anything beside the API server.
    expect(m.filter((x) => JSON.stringify(x.body).includes('"host"'))).toEqual([]);
    expect(m.filter((x) => x.body.kind === "CiliumNetworkPolicy")).toHaveLength(1);
  });

  it("writes exactly main's manifests where the fence renders no environment API role, or the environment has no virtual cluster (AFK-15220)", () => {
    const main = environmentManifests(cfg, client, "shop", "do-afk-1562", { fenced: true, virtual: true });
    const added = environmentManifests(cfg, client, "shop", "do-afk-1562", { fenced: true, virtual: true, apiEntity: true });
    expect(main.some((x) => x.body.kind === "CiliumNetworkPolicy" || x.body.metadata.name === VCLUSTER_API_BINDING)).toBe(false);
    expect(added.filter((x) => x.body.kind !== "CiliumNetworkPolicy" && x.body.metadata.name !== VCLUSTER_API_BINDING)).toEqual(main);
    for (const way of [{ fenced: true }, { fenced: false, virtual: true }] as const) {
      expect(environmentManifests(cfg, client, "shop", "do-afk-1562", { ...way, apiEntity: true })).toEqual(environmentManifests(cfg, client, "shop", "do-afk-1562", way));
    }
  });

  it("lets a virtual cluster's control plane reach the API server where denyCidrs holds it (AFK-13741)", () => {
    const priv = readConfig({ ...env, CELL_DENY_CIDRS: JSON.stringify(["192.0.2.0/24"]), CELL_API_SERVER_CIDRS: JSON.stringify(["192.0.2.20/32", "10.0.0.1/32"]) });
    const p = policyOf(environmentManifests(priv, client, "shop", "do-afk-1562", { fenced: true, virtual: true }), VCLUSTER_API_POLICY)!;
    expect(p.spec.egress).toEqual([
      {
        to: [{ ipBlock: { cidr: "0.0.0.0/0", except: ["192.0.2.0/24"] } }, { ipBlock: { cidr: "192.0.2.20/32" } }, { ipBlock: { cidr: "10.0.0.1/32" } }],
        ports: [{ port: 443, protocol: "TCP" }, { port: 6443, protocol: "TCP" }],
      },
    ]);
  });

  it("lets a virtual cluster's control plane reach none of a range the agent's apiServerCidrs name, such as a VPC (AFK-13741)", () => {
    const eks = readConfig({ ...env, CELL_API_SERVER_CIDRS: JSON.stringify(["10.41.0.0/16", "172.20.0.1/32", "fd00::/64", "fd00::1/128"]) });
    const p = policyOf(environmentManifests(eks, client, "shop", "do-afk-1562", { fenced: true, virtual: true }), VCLUSTER_API_POLICY)!;
    expect(p.spec.egress[0].to.slice(1)).toEqual([{ ipBlock: { cidr: "172.20.0.1/32" } }, { ipBlock: { cidr: "fd00::1/128" } }]);
  });

  it("leaves the pods the fence labels to their own policies and afk-cell-fenced, as any environment does (AFK-1570)", () => {
    const m = environmentManifests(cfg, client, "shop", "do-afk-1562", { fenced: true, ownPolicies: true });
    expect(policyOf(m)!.spec.podSelector).toEqual({ matchExpressions: [{ key: "afk.dev-squad.com/fence", operator: "DoesNotExist" }] });
    expect(JSON.stringify(policyOf(m)!.spec.egress)).not.toContain("0.0.0.0/0");
    expect(policyOf(m, "afk-cell-fenced")!.spec).toEqual({ podSelector: { matchExpressions: [{ key: "afk.dev-squad.com/fence", operator: "Exists" }] }, policyTypes: ["Ingress", "Egress"] });
  });

  it("leaves integration, demo and a cell with no gateway as they were", () => {
    for (const [c, e] of [[cfg, "integration"], [cfg, "demo"], [open, "do-afk-1562"]] as const) {
      const m = environmentManifests(c, client, "shop", e, { fenced: wayOut(c, "env-install", { env: e, gateway: gw } as never, client).fenced });
      expect(JSON.stringify(policyOf(m)!.spec.egress)).toContain("0.0.0.0/0");
      expect(m.find((x) => x.body.kind === "Namespace")!.body.metadata.labels[EGRESS_LABEL]).toBeUndefined();
    }
  });

  it("holds its way out in afk-egress: the proxy with its own token, its own URL off the proxy, and the gateway's CA", () => {
    const s = egressSecret(cfg, "fixture-shop-do-afk-1562", {}, gw, "do-afk-1562-shop.cell.afk.example.com", "CA PEM", "10.0.0.40");
    expect(s.path).toBe(`/api/v1/namespaces/fixture-shop-do-afk-1562/secrets/${EGRESS_SECRET}`);
    const d = s.body.stringData;
    for (const k of PROXY_VARS) expect(d[k]).toBe(`http://env-1:${gw.token}@10.0.0.40:3128`);
    expect(d.NO_PROXY.split(",")).toEqual(expect.arrayContaining(["localhost", ".svc", ".cluster.local", "do-afk-1562-shop.cell.afk.example.com"]));
    expect(d.AFK_GATEWAY_CA).toBe("CA PEM");
    expect(d.AFK_EGRESS_PROXY).toBe("10.0.0.40:3128");
    expect(Buffer.from(d.AFK_EGRESS_AUTH, "base64").toString()).toBe(`env-1:${gw.token}`);
    // Without the Service's address, the gateway's own name.
    expect(egressSecret(cfg, "n", {}, gw, "h", null).body.stringData.AFK_EGRESS_PROXY).toBe("afk-gateway.afk-cell-fixture.svc.cluster.local:3128");
  });

  it("syncs afk-egress into its virtual cluster, beside environment-secrets", () => {
    const ns = "fixture-shop-do-afk-1562";
    expect(vclusterValues(cfg, ns, { egress: true }).sync.fromHost.secrets.mappings.byName).toEqual({
      [`${ns}/environment-secrets`]: `${ns}/environment-secrets`,
      [`${ns}/afk-egress`]: `${ns}/afk-egress`,
    });
    expect(vclusterValues(cfg, ns).sync.fromHost.secrets.mappings.byName).toEqual({ [`${ns}/environment-secrets`]: `${ns}/environment-secrets` });
  });
});

describe("the agent's side of a Do's environment (AFK-1562)", () => {
  const kube = (calls: string[]) =>
    ({
      get: async (p: string) => (calls.push(`get ${p}`), p.endsWith("/services/afk-gateway") ? { spec: { clusterIP: "10.0.0.40" } } : null),
      apply: async (p: string, b: any) => void calls.push(`apply ${p}${b?.stringData?.HTTPS_PROXY ? ` ${b.stringData.HTTPS_PROXY}` : ""}`),
      remove: async (p: string) => void calls.push(`remove ${p}`),
    }) as unknown as Kube;
  const installWay = (c: typeof cfg, e: string, gateway?: typeof gw) => wayOut(c, "env-install", { env: e, gateway } as never, client);
  const agentOf = (c: typeof cfg, calls: string[]) => {
    const a = new Agent(c, kube(calls));
    a.served.set(client.id, client);
    a.call = (async () => ({ jwt: "jwt" })) as never;
    return a;
  };

  it("asks the hub for an eso identity naming the environment, and keeps its store there (AFK-2529)", async () => {
    const calls: string[] = [];
    const a = new Agent(cfg, kube(calls));
    a.served.set(client.id, client);
    const asked: unknown[] = [];
    a.call = (async (_o: string, _route: string, body: unknown) => (asked.push(body), { jwt: "jwt" })) as never;
    await a.ensureEnvironment(client, "shop", "do-afk-2529", installWay(cfg, "do-afk-2529", gw));
    expect(asked).toEqual([{ clientId: "c1", purpose: "eso", product: "shop", environment: "do-afk-2529" }]);
    expect(calls.some((c) => c.startsWith("apply /apis/external-secrets.io/v1/namespaces/fixture-shop-do-afk-2529/secretstores/openbao"))).toBe(true);
  });

  it("writes afk-egress with the hub's token, and refuses a Do's environment it sent none for", async () => {
    const calls: string[] = [];
    const a = agentOf(cfg, calls);
    await a.ensureEnvironment(client, "shop", "do-afk-1562", installWay(cfg, "do-afk-1562", gw));
    expect(calls).toContain(`apply /api/v1/namespaces/fixture-shop-do-afk-1562/secrets/afk-egress http://env-1:${gw.token}@10.0.0.40:3128`);
    expect(calls).toContain(`remove /apis/networking.k8s.io/v1/namespaces/fixture-shop-do-afk-1562/networkpolicies/${VCLUSTER_API_POLICY}`);
    // A fence with no environment API role: no Cilium policy, and no binding, made or removed (AFK-15220).
    expect(calls.filter((c) => !c.startsWith("get ") && (c.includes("cilium.io") || c.includes(VCLUSTER_API_BINDING)))).toEqual([]);
    // Refused before anything is applied (AFK-2043).
    calls.length = 0;
    await expect(a.envInstall({ clientId: "c1", product: "shop", env: "do-afk-1562", tree: "t".repeat(32) } as never)).rejects.toThrow(/no gateway token/);
    expect(calls.filter((c) => !c.startsWith("get "))).toEqual([]);
    // Integration, and any environment in a cell with no gateway, has none.
    await a.ensureEnvironment(client, "shop", "integration", installWay(cfg, "integration"));
    await agentOf(open, calls).ensureEnvironment(client, "shop", "do-afk-1562", installWay(open, "do-afk-1562"));
    expect(calls.some((x) => x.includes("afk-egress"))).toBe(false);
  });

  it("binds the fence's environment API role and writes its Cilium policy only once the fence renders the role, and removes both with the virtual cluster (AFK-15220)", async () => {
    const ns = "fixture-shop-do-afk-15220";
    const role = "/apis/rbac.authorization.k8s.io/v1/clusterroles/afk-cell-fixture-environment-api";
    const calls: string[] = [];
    const fenced = (fence: boolean) => {
      const k = kube(calls);
      const get = k.get;
      return { ...k, get: async (p: string) => (p === role && fence ? { metadata: { name: "afk-cell-fixture-environment-api" } } : get(p)) } as unknown as Kube;
    };
    const binding = `/apis/rbac.authorization.k8s.io/v1/namespaces/${ns}/rolebindings/${VCLUSTER_API_BINDING}`;
    const cnp = `/apis/cilium.io/v2/namespaces/${ns}/ciliumnetworkpolicies/${VCLUSTER_API_POLICY}`;
    const writes = () => calls.filter((c) => !c.startsWith("get ") && (c.includes("cilium.io") || c.includes(VCLUSTER_API_BINDING)));
    const agent = (fence: boolean) => {
      const a = new Agent(cfg, fenced(fence));
      a.served.set(client.id, client);
      a.call = (async () => ({ jwt: "jwt" })) as never;
      return a;
    };
    await agent(true).ensureEnvironment(client, "shop", "do-afk-15220", installWay(cfg, "do-afk-15220", gw), { virtual: true });
    expect(writes()).toEqual([`apply ${binding}`, `apply ${cnp}`]);
    // Without a virtual cluster, the policy goes while the binding that grants it stands, then the binding.
    calls.length = 0;
    await agent(true).ensureEnvironment(client, "shop", "do-afk-15220", installWay(cfg, "do-afk-15220", gw));
    expect(writes()).toEqual([`remove ${cnp}`, `remove ${binding}`]);
    // A fence that predates the role: what main wrote, nothing Cilium's.
    calls.length = 0;
    await agent(false).ensureEnvironment(client, "shop", "do-afk-15220", installWay(cfg, "do-afk-15220", gw), { virtual: true });
    expect(calls).toContain(`get ${role}`);
    expect(writes()).toEqual([]);
  });

  it("retries its Cilium policy's 403 from its binding of the environment API role, as from its own (AFK-15220)", async () => {
    const ns = "fixture-shop-do-afk-15221";
    const calls: string[] = [];
    let refused = 0;
    const k = kube(calls);
    const fence = {
      ...k,
      get: async (p: string) => (p.endsWith("/clusterroles/afk-cell-fixture-environment-api") ? { kind: "ClusterRole" } : k.get(p)),
      apply: async (p: string, b: any) => {
        // The binding lands well past the bound of the agent's own; the policy it grants is refused once, as RBAC lags.
        if (p.endsWith(`/rolebindings/${VCLUSTER_API_BINDING}`)) await new Promise((r) => setTimeout(r, 120));
        if (p.includes("/ciliumnetworkpolicies/") && refused++ === 0) throw new Error(`apply ${p}: 403 forbidden`);
        return k.apply(p, b);
      },
    } as unknown as Kube;
    const a = new Agent(cfg, fence);
    a.served.set(client.id, client);
    a.call = (async () => ({ jwt: "jwt" })) as never;
    a.bindingWaitMs = 60;
    a.bindingPollMs = 5;
    await a.ensureEnvironment(client, "shop", "do-afk-15221", installWay(cfg, "do-afk-15221", gw), { virtual: true });
    expect(calls).toContain(`apply /apis/cilium.io/v2/namespaces/${ns}/ciliumnetworkpolicies/${VCLUSTER_API_POLICY}`);
    expect(refused).toBe(2);
  });

  it("fences the namespace as env-install's row in FENCES says, and nowhere else decides it (AFK-2548)", async () => {
    const row = FENCES["env-install"];
    const unreviewed = row.unreviewed;
    const applied = async (e: string) => {
      const bodies: Record<string, any>[] = [];
      const a = agentOf(cfg, []);
      a.kube = { ...kube([]), apply: async (_p: string, b: any) => void bodies.push(b) } as unknown as Kube;
      await a.ensureEnvironment(client, "shop", e, installWay(cfg, e, gw));
      const policy = bodies.find((b) => b.kind === "NetworkPolicy" && b.metadata.name === "afk-cell")!;
      return { label: bodies.find((b) => b.kind === "Namespace")!.metadata.labels[EGRESS_LABEL], egress: JSON.stringify(policy.spec.egress), egressSecret: bodies.some((b) => b.metadata?.name === EGRESS_SECRET) };
    };
    try {
      // A Do's environment the row calls reviewed keeps the cell's wide policy, and gets no afk-egress.
      row.unreviewed = () => false;
      expect(await applied("do-afk-2548")).toEqual({ label: undefined, egress: expect.stringContaining("0.0.0.0/0"), egressSecret: false });
      // Integration the row calls unreviewed is fenced behind the gateway, its policy and its afk-egress together.
      row.unreviewed = () => true;
      const fenced = await applied("integration");
      expect(fenced).toMatchObject({ label: "gateway", egressSecret: true });
      expect(fenced.egress).not.toContain("0.0.0.0/0");
      expect(fenced.egress).toContain("afk-gateway");
    } finally {
      row.unreviewed = unreviewed;
    }
  });

  it("builds a Do's environment's images on the client's fenced BuildKit, through the gateway with the build's token", async () => {
    const seen: { which: any; opts: any }[] = [];
    const a = agentOf(cfg, []);
    a.unpackTree = async () => {};
    a.withBuildKit = (async (which: unknown, fn: () => Promise<unknown>) => ((seen[seen.length] = { which, opts: null }), fn())) as never;
    a.buildctl = (async (_d: string, _i: unknown, _r: string, way: any) => ((seen[seen.length - 1].opts = way), { digest: `sha256:${"0".repeat(64)}`, output: "" })) as never;
    const image = { name: "web", dockerfile: "Dockerfile", context: ".", target: null, args: {} };
    const build = { action: "x", clientId: "c1", product: "shop", sha: "a".repeat(40), tree: "t".repeat(32), images: [image] };
    await a.envBuild({ ...build, env: "do-afk-1562", gateway: { ...gw, token: gw.token.replace("environment", "build") } });
    // withBuildKit scales, and buildctl addresses, the one BuildKit its way out names.
    expect(seen[0].which.buildkit.client).toEqual(client);
    expect(seen[0].opts).toBe(seen[0].which);
    expect(seen[0].opts.buildkit.addr).toBe("tcp://buildkit-fenced-acme.afk-cell-fixture.svc:1234");
    expect(seen[0].opts.proxy.HTTPS_PROXY).toContain("env-1:afkgw1.env-1.c1.p1.build.");
    await expect(a.envBuild({ ...build, env: "do-afk-1562" })).rejects.toThrow(/no gateway token/);
    // Integration builds main on the open BuildKit.
    await a.envBuild({ ...build, env: "integration" });
    expect(seen[1].which.buildkit).toEqual({ addr: cfg.buildkit, client: null });
    expect(seen[1].opts.proxy).toEqual({});
  });
});

describe("the gateway's refusals for a Do's environment (AFK-1562)", () => {
  it("treats job environment as unreviewed: no model, and its private hosts marked for refusal", () => {
    const orders: GatewayOrders = {
      publicKey: generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString(),
      revoked: {},
      base: [],
      clients: [],
      credentials: [],
    };
    expect(tokenLua(orders, false)).toMatch(/local UNREVIEWED = \{[^}]*\["environment"\]=true/);
  });
});

describe("a gateway chained through its cell's (AFK-1562)", () => {
  const orders: GatewayOrders = {
    publicKey: generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString(),
    revoked: {},
    base: [],
    clients: [{ id: "c2", model: { header: "x-api-key", credential: "claude" }, products: [{ id: "p2", open: true, entries: [] }] }],
    credentials: [],
  };
  const parsed = (files: Record<string, string>, f: string) => JSON.parse(files[f]).resources as any[];

  it("forwards its tunnels' CONNECTs to the outer gateway with the environment's token, from Envoy's environment", () => {
    const { files } = renderGateway(orders, new Set(), new Set(["claude"]), [], "10.0.0.40:3128");
    // The proxy's routes, which its listener reads by RDS (AFK-8921).
    const routes = JSON.stringify(parsed(files, PROXY_ROUTES)[0]);
    expect(routes).not.toContain('"cluster":"dfp"');
    expect(routes).toContain('"cluster":"outer","upgrade_configs":[{"upgrade_type":"CONNECT"}]');
    expect(routes).toContain('"value":"Basic %ENVIRONMENT(AFK_EGRESS_AUTH)%"');
    const outer = parsed(files, "cds.yaml").find((c) => c.name === "outer");
    expect(outer.type).toBe("STATIC");
    expect(outer.load_assignment.endpoints[0].lb_endpoints[0].endpoint.address.socket_address).toEqual({ address: "10.0.0.40", port_value: 3128 });
    // The token is never in the config itself.
    expect(Object.values(files).join("")).not.toMatch(/afkgw1\.[A-Za-z0-9-]+\.c\d/);
  });

  it("tunnels its model's TLS through the outer gateway, trusting the system's roots and the outer CA", () => {
    const { files } = renderGateway(orders, new Set(), new Set(["claude"]), [], "10.0.0.40:3128");
    const up = parsed(files, "cds.yaml").find((c) => c.name === "up-model-anthropic");
    expect(up.load_assignment.endpoints[0].lb_endpoints[0].endpoint.address).toEqual({ envoy_internal_address: { server_listener_name: "tunnel-up-model-anthropic" } });
    // The model route's auto_host_rewrite takes the endpoint's hostname: without it Anthropic gets the gateway's own Host, and 403s (AFK-2368).
    expect(up.load_assignment.endpoints[0].lb_endpoints[0].endpoint.hostname).toBe("api.anthropic.com");
    const model = parsed(files, "lds.yaml").find((l) => l.name === "model-c2");
    expect(JSON.stringify(model)).toContain('"cluster":"up-model-anthropic","timeout":"0s","auto_host_rewrite":true');
    expect(JSON.stringify(up.transport_socket)).toContain('"filename":"/etc/afk/upstream/bundle.crt"');
    const tunnel = parsed(files, "lds.yaml").find((l) => l.name === "tunnel-up-model-anthropic");
    const tcp = tunnel.filter_chains[0].filters[0].typed_config;
    expect(tcp.cluster).toBe("outer");
    expect(tcp.tunneling_config.hostname).toBe("api.anthropic.com:443");
    expect(tcp.tunneling_config.headers_to_add[0].header).toEqual({ key: "proxy-authorization", value: "Basic %ENVIRONMENT(AFK_EGRESS_AUTH)%" });
  });

  it("goes straight out, as before, where it chains through nothing", () => {
    const { files } = renderGateway(orders, new Set(), new Set(["claude"]), []);
    expect(files["cds.yaml"]).not.toContain('"outer"');
    expect(files["lds.yaml"]).not.toContain("tunnel-");
    expect(files["lds.yaml"]).not.toContain("ENVIRONMENT(");
  });

  it("is read from the environment's afk-egress, and trusts the outer CA beside its own for its sessions", () => {
    const outer = readConfig({ ...env, CELL_GATEWAY_UPSTREAM: "10.0.0.40:3128", CELL_GATEWAY_UPSTREAM_CA: "OUTER CA" });
    expect(outer.gatewayUpstream).toEqual({ address: "10.0.0.40:3128", token: true, noProxy: [] });
    expect(outer.upstreamCa).toBe("OUTER CA");
    expect(readConfig({ ...env, CELL_GATEWAY_UPSTREAM: "" }).gatewayUpstream).toBeNull();
    // The installation's own proxy (AFK-2633): no token, and the hosts that go past it.
    expect(
      readConfig({ ...env, CELL_GATEWAY_UPSTREAM: "proxy.corp.example:8080", CELL_GATEWAY_UPSTREAM_TOKEN: "0", CELL_GATEWAY_UPSTREAM_NO_PROXY: "localhost, .svc,,git.corp.example" }).gatewayUpstream,
    ).toEqual({ address: "proxy.corp.example:8080", token: false, noProxy: ["localhost", ".svc", "git.corp.example"] });
    expect(readConfig(env).gatewayUpstream).toBeNull();
    expect(readConfig(env).upstreamCa).toBeNull();
    // A network that re-signs TLS with no proxy to name (AFK-3817): its CA alone.
    const transparent = readConfig({ ...env, CELL_GATEWAY_UPSTREAM_CA: "CORP CA" });
    expect(transparent.gatewayUpstream).toBeNull();
    expect(transparent.upstreamCa).toBe("CORP CA");
  });
});
