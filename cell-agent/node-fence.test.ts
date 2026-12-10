import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { Agent, readConfig, type Kube } from "./agent.mts";
import { NODE_FENCE_SET, nodeFenceNets } from "./templates.mts";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

// The node fence (AFK-6291): where the nodes' public addresses change as a
// pool scales, as OVH's do, the fence release's Calico policy refuses every
// pod of the cell's namespaces the addresses in a NetworkSet the agent keeps.

const env = {
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
};
const SET = `/apis/crd.projectcalico.org/v1/namespaces/afk-cell-fixture/networksets/${NODE_FENCE_SET}`;

const node = (name: string, addresses: [string, string][], podCIDR?: string) => ({
  metadata: { name },
  spec: podCIDR ? { podCIDR } : {},
  status: { addresses: addresses.map(([type, address]) => ({ type, address })) },
});

function fake(nodes: Record<string, any>[], set: Record<string, any> | null) {
  const patched: [string, any][] = [];
  const calls: string[] = [];
  let failing = false;
  const kube = {
    async get(p: string) {
      calls.push(`get ${p}`);
      if (failing) throw new Error(`GET ${p}: 403 forbidden`);
      return p === SET ? set : null;
    },
    async list(p: string) {
      calls.push(`list ${p}`);
      return p === "/api/v1/nodes" ? nodes : [];
    },
    async patch(p: string, body: Record<string, any>) {
      patched.push([p, body]);
      if (set) set = { ...set, spec: { ...set.spec, ...body.spec } };
      return body;
    },
  } as unknown as Kube;
  return { kube, patched, calls, fail: () => (failing = true) };
}

describe("the node fence's set (AFK-6291)", () => {
  it("holds each node's own addresses and its tunnel's, each a single address, sorted", () => {
    expect(
      nodeFenceNets([
        node("b", [["InternalIP", "203.0.113.25"], ["Hostname", "b"]], "10.2.0.0/24"),
        node("a", [["InternalIP", "203.0.113.4"], ["ExternalIP", "2001:db8::4"]], "10.2.2.0/24"),
        { metadata: { name: "c" }, spec: { podCIDRs: ["10.2.3.0/24", "fd00:2::/64"] }, status: { addresses: [{ type: "InternalIP", address: "203.0.113.56" }] } },
      ]),
    ).toEqual(["10.2.0.0/32", "10.2.2.0/32", "10.2.3.0/32", "2001:db8::4/128", "203.0.113.25/32", "203.0.113.4/32", "203.0.113.56/32", "fd00:2::/128"]);
    expect(nodeFenceNets([])).toEqual([]);
  });

  it("is off unless the chart says calico", () => {
    expect(readConfig(env).nodeFence).toBe(false);
    expect(readConfig({ ...env, CELL_NODE_FENCE: "calico" }).nodeFence).toBe(true);
  });

  it("writes the nodes' addresses into the release's set, and only where they changed", async () => {
    const nodes = [node("a", [["InternalIP", "203.0.113.4"]], "10.2.2.0/24")];
    const f = fake(nodes, { metadata: { name: NODE_FENCE_SET }, spec: {} });
    const agent = new Agent(readConfig({ ...env, CELL_NODE_FENCE: "calico" }), f.kube);
    await agent.keepNodeFence();
    expect(f.patched).toEqual([[SET, { spec: { nets: ["10.2.2.0/32", "203.0.113.4/32"] } }]]);
    await agent.keepNodeFence();
    expect(f.patched).toHaveLength(1);
    // A node the pool adds is in it at the next read.
    nodes.push(node("b", [["InternalIP", "198.51.100.9"]], "10.2.4.0/24"));
    await agent.keepNodeFence();
    expect(f.patched.at(-1)).toEqual([SET, { spec: { nets: ["10.2.2.0/32", "10.2.4.0/32", "198.51.100.9/32", "203.0.113.4/32"] } }]);
    expect(agent.nodeFenceSaid).toBe("the node fence holds 4 node addresses: 10.2.2.0/32, 10.2.4.0/32, 198.51.100.9/32, 203.0.113.4/32");
  });

  it("makes no set where the release hasn't, writes none from no nodes, and never throws where the cluster refuses it", async () => {
    const none = fake([node("a", [["InternalIP", "203.0.113.4"]])], null);
    const agent = new Agent(readConfig({ ...env, CELL_NODE_FENCE: "calico" }), none.kube);
    await agent.keepNodeFence();
    expect(none.patched).toEqual([]);
    expect(agent.nodeFenceSaid).toBe("the node fence's set afk-cell-nodes isn't in afk-cell-fixture: the fence release makes it");

    const empty = fake([], { spec: { nets: ["203.0.113.4/32"] } });
    const kept = new Agent(readConfig({ ...env, CELL_NODE_FENCE: "calico" }), empty.kube);
    await kept.keepNodeFence();
    expect(empty.patched).toEqual([]);
    expect(kept.nodeFenceSaid).toBe("no node has an address yet: the node fence's set is left as it is");

    const refused = fake([node("a", [["InternalIP", "203.0.113.4"]])], { spec: {} });
    refused.fail();
    const held = new Agent(readConfig({ ...env, CELL_NODE_FENCE: "calico" }), refused.kube);
    await expect(held.keepNodeFence()).resolves.toBeUndefined();
    expect(held.nodeFenceSaid).toBe(`the node fence's set wasn't kept: GET ${SET}: 403 forbidden`);
    expect(held.nodeFenceBusy).toBe(false);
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

describe.skipIf(!helm)("the cell chart's node fence (AFK-6291)", () => {
  const ROOT = path.join(__dirname, "..");
  const render = (part: "fence" | "cell", ...set: string[]) => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-chart-"));
    try {
      cpSync(path.join(ROOT, "deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
      stampStandIn(path.join(dir, "c"));
      const out = helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-local", "-f", path.join(ROOT, "deploy/local/cells/local/values.yaml"), "--set", `part=${part}`, ...set.flatMap((s) => ["--set", s])]);
      return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const on = ["network.nodeFence.calico=true", "network.nodeFence.apiServer.cidr=10.96.0.1/32", "network.nodeFence.apiServer.port=6443"];
  const calico = (docs: any[]) => docs.filter((d) => String(d.apiVersion).startsWith("crd.projectcalico.org/"));
  const agentEnv = (docs: any[]) => docs.find((d) => d.kind === "Deployment" && d.metadata.name === "afk-cell-agent")!.spec.template.spec.containers[0].env.map((e: any) => e.name);
  const rules = (docs: any[]) => docs.find((d) => d.kind === "Role" && d.metadata.name === "afk-cell-agent")!.rules;

  it("renders nothing of Calico's, no rule and no switch for the agent, unless the cell turns it on", () => {
    expect(calico([...render("fence"), ...render("cell")])).toEqual([]);
    expect(agentEnv(render("cell"))).not.toContain("CELL_NODE_FENCE");
    expect(rules(render("cell")).some((r: any) => r.apiGroups.includes("crd.projectcalico.org"))).toBe(false);
  });

  it("puts a tier ahead of the NetworkPolicies, refusing every pod of the cell's namespaces the set and the API's other ports, then passing", () => {
    const docs = calico(render("fence", ...on));
    expect(docs.map((d) => `${d.kind} ${d.metadata.name}`).sort()).toEqual(["GlobalNetworkPolicy afk-cell-local.nodes", "NetworkSet afk-cell-nodes", "Tier afk-cell-local"]);
    const [tier, policy, set] = ["Tier", "GlobalNetworkPolicy", "NetworkSet"].map((kind) => docs.find((d) => d.kind === kind)!);
    expect(tier.spec).toEqual({ order: 100 });
    expect(policy.spec).toEqual({
      tier: "afk-cell-local",
      order: 10,
      namespaceSelector: "afk.dev-squad.com/cell == 'local'",
      selector: "all()",
      types: ["Egress"],
      egress: [
        { action: "Deny", destination: { namespaceSelector: "kubernetes.io/metadata.name == 'afk-cell-local'", selector: "afk.dev-squad.com/node-fence == 'local'" } },
        { action: "Deny", protocol: "TCP", destination: { nets: ["10.96.0.1/32"], notPorts: [6443] } },
        { action: "Deny", protocol: "UDP", destination: { nets: ["10.96.0.1/32"] } },
        { action: "Pass" },
      ],
    });
    // Made empty, so a release never names the nets the agent writes.
    expect(set.metadata.labels["afk.dev-squad.com/node-fence"]).toBe("local");
    expect(set.spec).toEqual({});
    // The cell's own release makes none of it, and gives the agent its switch and that one set alone.
    expect(calico(render("cell", ...on))).toEqual([]);
    expect(agentEnv(render("cell", ...on))).toContain("CELL_NODE_FENCE");
    expect(rules(render("cell", ...on)).filter((r: any) => r.apiGroups.includes("crd.projectcalico.org"))).toEqual([
      { apiGroups: ["crd.projectcalico.org"], resources: ["networksets"], resourceNames: [NODE_FENCE_SET], verbs: ["get", "update", "patch"] },
    ]);
  });

  it("leaves the API server's rules out where none is named, and all of it out at the take-down", () => {
    const docs = calico(render("fence", "network.nodeFence.calico=true"));
    expect(docs.find((d) => d.kind === "GlobalNetworkPolicy")!.spec.egress.map((r: any) => r.action)).toEqual(["Deny", "Pass"]);
    expect(calico(render("fence", "network.nodeFence.calico=true", "down=1"))).toEqual([]);
  });
});
