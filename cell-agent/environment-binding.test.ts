import { describe, expect, it } from "vitest";
import { Agent, readConfig, wayOut, type Kube } from "./agent.mts";

// In a namespace the agent has just made, it holds rights only through its own
// RoleBinding there, which each API server reads from a watch cache: the next
// write can arrive before the binding counts (AFK-4543).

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
  CELL_SESSIONS: JSON.stringify({ memory: "4Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
});
const client = { id: "c1", slug: "acme", name: "Acme" };
const env = "do-copy-2ec8a29-d167";
const forbidden = (p: string) => new Error(`apply ${p}: 403 resourcequotas "afk-cell" is forbidden: User "system:serviceaccount:afk-cell-fixture:afk-cell-agent" cannot patch resource`);

/** A kube that refuses `refusals` writes after the agent's own RoleBinding with a 403, then lets them through. */
const agentOf = (refusals: number) => {
  const applied: string[] = [];
  let bound = false;
  let left = refusals;
  const kube = {
    get: async () => null,
    remove: async () => {},
    apply: async (p: string) => {
      if (bound && left > 0) {
        left--;
        throw forbidden(p);
      }
      applied.push(p);
      if (p.endsWith("/rolebindings/afk-cell-agent")) bound = true;
    },
  } as unknown as Kube;
  const a = new Agent(cfg, kube);
  a.served.set(client.id, client);
  a.call = (async () => ({ jwt: "jwt" })) as never;
  a.bindingWaitMs = 1_000;
  a.bindingPollMs = 50;
  return { a, applied };
};
const way = () => wayOut(cfg, "env-install", { env } as never, client);

describe("an environment's writes wait on the agent's own RoleBinding (AFK-4543)", () => {
  it("retries a write refused with a 403 just after the binding, and completes", async () => {
    const { a, applied } = agentOf(2);
    const ns = await a.ensureEnvironment(client, "shop", env, way());
    const binding = applied.findIndex((p) => p.endsWith(`/namespaces/${ns}/rolebindings/afk-cell-agent`));
    expect(binding).toBeGreaterThan(0);
    // The write the API refused twice went through, and everything after it.
    expect(applied[binding + 1]).toContain(`/namespaces/${ns}/`);
    expect(applied.at(-1)).toBe(`/api/v1/namespaces/${ns}/secrets/openbao-jwt`);
  });

  it("fails naming the refused write when the 403 outlasts the bound", async () => {
    const { a } = agentOf(Infinity);
    await expect(a.ensureEnvironment(client, "shop", env, way())).rejects.toThrow(/apply \/api\/v1\/namespaces\/fixture-shop-do-copy-2ec8a29-d167\/\S+: 403 .*still refused 1 s after the agent's own RoleBinding/);
  });

  it("never retries a 403 before the binding: the agent has no right there to wait for", async () => {
    const calls: string[] = [];
    const kube = {
      get: async () => null,
      remove: async () => {},
      apply: async (p: string) => {
        calls.push(p);
        throw forbidden(p);
      },
    } as unknown as Kube;
    const a = new Agent(cfg, kube);
    await expect(a.ensureEnvironment(client, "shop", env, way())).rejects.toThrow(/: 403 /);
    expect(calls).toHaveLength(1);
  });
});
