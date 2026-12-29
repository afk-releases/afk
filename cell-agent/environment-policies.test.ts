import { describe, expect, it } from "vitest";
import { Agent, EGRESS_LABEL, ENV_RESOLVER, environmentManifests, environmentNamespace, FROM_CNPG_OPERATOR, readConfig, VCLUSTER_API_BINDING, VCLUSTER_API_POLICY, ZOT_PULL_SECRET, type Kube } from "./agent.mts";

// An environment's NetworkPolicies were written only at its install, so an
// agent upgrade that added a rule (AFK-1735's CNPG ingress) left every
// environment installed before it on the old policy until its next deploy
// (AFK-2489). Each time the agent starts, it writes them again.

const cfg = readConfig({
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
  CELL_GATEWAY: "1",
});
const client = { id: "c1", slug: "acme", name: "Acme" };
const policies = (ns: string) => `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies`;
type Way = { fenced: boolean; virtual?: boolean; resolver?: boolean };

/** A cluster holding what an older agent wrote: each environment's policy without the CNPG operator's rule. */
function olderCluster() {
  const objects = new Map<string, Record<string, any>>();
  const put = (env: string, way: Way) => {
    for (const m of environmentManifests(cfg, client, "shop", env, way)) {
      const body = structuredClone(m.body);
      if (body.kind === "NetworkPolicy" && body.metadata.name === "afk-cell") body.spec.ingress = body.spec.ingress.filter((r: unknown) => JSON.stringify(r) !== JSON.stringify(FROM_CNPG_OPERATOR));
      objects.set(m.path, body);
    }
    return environmentNamespace(cfg, "shop", env);
  };
  const applied: string[] = [];
  // A write the test holds: the first apply matching it waits until the test releases it.
  const holds: { match: (p: string) => boolean; reached: () => void; release: Promise<void> }[] = [];
  const hold = (match: (p: string) => boolean) => {
    let reached!: () => void;
    let release!: () => void;
    const at = new Promise<void>((r) => (reached = r));
    const h = { match, reached: () => reached(), release: new Promise<void>((r) => (release = r)) };
    holds.push(h);
    return { at, release: () => release(), drop: () => {
        const i = holds.indexOf(h);
        if (i >= 0) holds.splice(i, 1);
      },
    };
  };
  const kube = {
    get: async (p: string) => objects.get(p) ?? null,
    apply: async (p: string, b: Record<string, any>) => {
      const h = holds.findIndex((x) => x.match(p));
      if (h >= 0) {
        const [x] = holds.splice(h, 1);
        x.reached();
        await x.release;
      }
      return (applied.push(p), objects.set(p, b), b);
    },
    create: async (_p: string, b: unknown) => b,
    patch: async (_p: string, b: unknown) => b,
    remove: async (p: string) => void objects.delete(p),
    text: async () => "",
    list: async (p: string) => {
      if (!p.startsWith("/api/v1/namespaces?")) return [];
      const environments = decodeURIComponent(p).includes("=environment");
      return [...objects.values()]
        .filter((b) => b.kind === "Namespace" && (!environments || b.metadata.labels?.["afk.dev-squad.com/purpose"] === "environment"))
        .map((b) => ({ metadata: b.metadata, status: { phase: "Active" } }));
    },
  } as unknown as Kube;
  return { kube, objects, applied, put, hold };
}

const rendered = (env: string, way: Way) => environmentManifests(cfg, client, "shop", env, way).filter((m) => m.body.kind === "NetworkPolicy");

describe("an environment's NetworkPolicies after the agent upgrades (AFK-2489)", () => {
  it("are written as the agent renders them now, keeping the environment's fence, virtual cluster and resolver", async () => {
    const { kube, objects, put } = olderCluster();
    const integration = put("integration", { fenced: false });
    const own = put("do-afk-2489", { fenced: true, virtual: true, resolver: true });
    expect(JSON.stringify(objects.get(`${policies(integration)}/afk-cell`)!.spec.ingress)).not.toContain("cnpg-system");
    const agent = new Agent(cfg, kube);
    agent.call = (async () => ({ jwt: "jwt" })) as never;
    await agent.reconcile([client]);

    for (const m of [...rendered("integration", { fenced: false }), ...rendered("do-afk-2489", { fenced: true, virtual: true, resolver: true })]) {
      expect(objects.get(m.path)).toEqual(m.body);
    }
    expect(objects.get(`${policies(integration)}/afk-cell`)!.spec.ingress).toContainEqual(FROM_CNPG_OPERATOR);
    expect(objects.get(`${policies(own)}/afk-cell`)!.spec.ingress).toContainEqual(FROM_CNPG_OPERATOR);
    // The fenced one stays fenced, on the cell's resolver, with its virtual cluster's way to the API.
    expect(objects.get(`/api/v1/namespaces/${own}`)!.metadata.labels[EGRESS_LABEL]).toBe("gateway");
    const egress = JSON.stringify(objects.get(`${policies(own)}/afk-cell`)!.spec.egress);
    expect(egress).toContain(ENV_RESOLVER.app);
    expect(egress).not.toContain("0.0.0.0/0");
    expect(objects.has(`${policies(own)}/${VCLUSTER_API_POLICY}`)).toBe(true);
  });

  it("keeps a fenced environment on the cluster's DNS where its policy is, and writes only policies", async () => {
    const { kube, objects, applied, put } = olderCluster();
    const ns = put("do-afk-1", { fenced: true });
    await new Agent(cfg, kube).policiesInEnvironmentsOf(client);
    for (const m of rendered("do-afk-1", { fenced: true })) expect(objects.get(m.path)).toEqual(m.body);
    expect(JSON.stringify(objects.get(`${policies(ns)}/afk-cell`)!.spec.egress)).toContain("kube-dns");
    expect(objects.has(`${policies(ns)}/${VCLUSTER_API_POLICY}`)).toBe(false);
    expect(applied.length).toBeGreaterThan(0);
    expect(applied.every((p) => p.includes("/networkpolicies/"))).toBe(true);
  });

  it("binds the fence's environment API role and writes its Cilium policy in a virtual environment installed before them, once the fence renders the role (AFK-15220)", async () => {
    const { kube, objects, applied, put } = olderCluster();
    const virtual = put("do-afk-15220", { fenced: true, virtual: true });
    const plain = put("do-afk-1", { fenced: true });
    const cnp = (ns: string) => `/apis/cilium.io/v2/namespaces/${ns}/ciliumnetworkpolicies/${VCLUSTER_API_POLICY}`;
    const binding = (ns: string) => `/apis/rbac.authorization.k8s.io/v1/namespaces/${ns}/rolebindings/${VCLUSTER_API_BINDING}`;
    // A fence that predates the role: nothing of Cilium's.
    await new Agent(cfg, kube).policiesInEnvironmentsOf(client);
    expect(applied.filter((p) => p.includes("cilium.io") || p.includes(VCLUSTER_API_BINDING))).toEqual([]);
    objects.set("/apis/rbac.authorization.k8s.io/v1/clusterroles/afk-cell-fixture-environment-api", { kind: "ClusterRole" });
    applied.length = 0;
    await new Agent(cfg, kube).policiesInEnvironmentsOf(client);
    expect(applied.filter((p) => p.includes("cilium.io") || p.includes(VCLUSTER_API_BINDING))).toEqual([binding(virtual), cnp(virtual)]);
    for (const m of environmentManifests(cfg, client, "shop", "do-afk-15220", { fenced: true, virtual: true, apiEntity: true }).filter((m) => m.path === cnp(virtual) || m.path === binding(virtual))) {
      expect(objects.get(m.path)).toEqual(m.body);
    }
    expect(objects.has(cnp(plain))).toBe(false);
  });

  it("writes them once each time the agent starts, not at every reconcile", async () => {
    const { kube, applied, put } = olderCluster();
    put("integration", { fenced: false });
    const agent = new Agent(cfg, kube);
    agent.call = (async () => ({ jwt: "jwt" })) as never;
    const written = () => applied.filter((p) => p.includes("-shop-integration/networkpolicies/")).length;
    await agent.reconcile([client]);
    expect(written()).toBeGreaterThan(0);
    const first = written();
    await agent.reconcile([client]);
    expect(written()).toBe(first);
  });
});

// The start-up pass and an env-install both write an environment's policies
// (AFK-8165): the pass, from what it read, could write the cluster's-DNS form
// back over an install that had just moved a fenced environment to the cell's
// resolver. Each order below is held on the fake's writes, never on time.
describe("the start-up pass meeting an install of the same environment (AFK-8165)", () => {
  const gw = { token: "afkgw1.env-1.c1.p1.environment.1700000000.1700003600.abcdef", id: "env-1" };
  const fencedEgress = (objects: Map<string, Record<string, any>>, ns: string) => JSON.stringify(objects.get(`${policies(ns)}/afk-cell`)!.spec.egress);
  /** An agent whose install stops once its namespace is made, the cell's fence holding Dos' DNS. */
  const agentOf = (kube: Kube) => {
    const agent = new Agent(cfg, kube);
    agent.served.set(client.id, client);
    agent.call = (async () => ({ jwt: "jwt" })) as never;
    agent.environmentDnsByFence = async () => true;
    agent.environmentResolver = async () => null;
    agent.environmentTarget = async () => "kubeconfig";
    return agent;
  };
  const install = (agent: Agent, env: string) => agent.envInstall({ clientId: client.id, product: "shop", env, gateway: gw, tree: "t".repeat(32) } as never).catch(() => {});

  it("leaves an environment with an install under way to it, and writes it at a later reconcile", async () => {
    const { kube, objects, applied, put, hold } = olderCluster();
    const ns = put("do-afk-1", { fenced: true });
    const agent = agentOf(kube);
    const atInstall = hold((p) => p === `/api/v1/namespaces/${ns}`);
    const atPass = hold((p) => p === `${policies(ns)}/afk-cell`);
    const installing = install(agent, "do-afk-1");
    await atInstall.at;
    const pass = agent.policiesInEnvironmentsOf(client);
    // Where the pass left it alone, the install's own write isn't held.
    if (await Promise.race([pass.then(() => true), atPass.at.then(() => false)])) atPass.drop();
    atInstall.release();
    await installing;
    atPass.release();
    await pass;
    expect(fencedEgress(objects, ns)).toContain(ENV_RESOLVER.app);
    expect(fencedEgress(objects, ns)).not.toContain("kube-dns");
    expect(agent.policiesInEnvironments.has(client.id)).toBe(false);

    const before = applied.length;
    await agent.policiesInEnvironmentsOf(client);
    expect(applied.length).toBeGreaterThan(before);
    expect(fencedEgress(objects, ns)).toContain(ENV_RESOLVER.app);
    expect(objects.get(`${policies(ns)}/afk-cell`)!.spec.ingress).toContainEqual(FROM_CNPG_OPERATOR);
    expect(agent.policiesInEnvironments.has(client.id)).toBe(true);
  });

  it("has an install that starts while the pass writes its environment wait for the pass", async () => {
    const { kube, objects, put, hold } = olderCluster();
    const ns = put("do-afk-1", { fenced: true });
    const agent = agentOf(kube);
    const atPass = hold((p) => p === `${policies(ns)}/afk-cell`);
    const pass = agent.policiesInEnvironmentsOf(client);
    await atPass.at;
    const installing = install(agent, "do-afk-1");
    // Every write here settles without a timer, so a macrotask lets an unguarded install run to its end.
    await Promise.race([installing, new Promise((r) => setImmediate(r))]);
    atPass.release();
    await Promise.all([pass, installing]);
    expect(fencedEgress(objects, ns)).toContain(ENV_RESOLVER.app);
    expect(fencedEgress(objects, ns)).not.toContain("kube-dns");
    expect(agent.policiesInEnvironments.has(client.id)).toBe(true);
  });

  it("renders an environment as it is at its turn, not as the pass listed it", async () => {
    const { kube, objects, put, hold } = olderCluster();
    const first = put("do-afk-0", { fenced: false });
    const ns = put("do-afk-1", { fenced: false });
    const agent = agentOf(kube);
    const atFirst = hold((p) => p === `${policies(first)}/afk-cell`);
    const pass = agent.policiesInEnvironmentsOf(client);
    await atFirst.at;
    // Fenced by an install that runs and ends while the pass is on the namespace before it.
    await install(agent, "do-afk-1");
    expect(objects.get(`/api/v1/namespaces/${ns}`)!.metadata.labels[EGRESS_LABEL]).toBe("gateway");
    atFirst.release();
    await pass;
    expect(fencedEgress(objects, ns)).toContain(ENV_RESOLVER.app);
    expect(fencedEgress(objects, ns)).not.toContain("0.0.0.0/0");
  });

  it("leaves an environment's pull secret to an install under way too", async () => {
    const { kube, applied, put, hold } = olderCluster();
    const ns = put("do-afk-1", { fenced: true });
    const agent = agentOf(kube);
    const pull = { user: "acme", password: "pw" } as never;
    const atInstall = hold((p) => p === `/api/v1/namespaces/${ns}`);
    const installing = install(agent, "do-afk-1");
    await atInstall.at;
    const before = applied.length;
    await agent.pullInEnvironments(client, pull);
    expect(applied.slice(before).filter((p) => p.includes(`/namespaces/${ns}/`))).toEqual([]);
    expect(agent.pullsInEnvironments.has(client.id)).toBe(false);
    atInstall.release();
    await installing;
    await agent.pullInEnvironments(client, pull);
    expect(applied).toContain(`/api/v1/namespaces/${ns}/secrets/${ZOT_PULL_SECRET}`);
    expect(agent.pullsInEnvironments.has(client.id)).toBe(true);
  });
});
