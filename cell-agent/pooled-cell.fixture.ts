import { Agent, readConfig, sessionSandbox, type Kube, type SandboxArgs } from "./agent.mts";

/**
 * A cell agent configured with everything its session report can carry
 * (AFK-2014): client pools sized by node (AFK-1292), a sandboxed runtime
 * (AFK-1135), an egress gateway that has applied its orders (AFK-1710) and
 * says what its replica serves (AFK-2972) and its memory (AFK-6687), a warm
 * pool (AFK-966), a fence refusal (AFK-1070), an OOM kill not yet taken
 * (AFK-1291), a queue depth (AFK-2627) and a sessions pod limit
 * (AFK-7831), its quota counting three pods. Its kube is a fake holding a Do on
 * the burst pool, Pending with no scale-up event so waiting for room, a
 * conversation on the steady pool's node, and a Do whose pod the namespace's
 * quota refused (AFK-4374), with no pod and the controller's Warning on it.
 */
export const CLIENT = { id: "c1", slug: "personal", name: "Personal" };
export const DO_SESSION = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
export const TALK_SESSION = "5a1d3c8e-2b47-4f09-9e61-7c0d4b8a2f13";
export const REFUSED_SESSION = "9c2e4f6a-1b3d-4e5f-8a7b-6c5d4e3f2a10";
/** The controller's refusal of REFUSED_SESSION's pod, as Dev Squad's cell logged one on 2 Nov 2026 (AFK-4339). */
export const QUOTA_REFUSAL = 'pods "s-9c2e4f6a" is forbidden: exceeded quota: afk-cell, requested: limits.memory=4608Mi, used: limits.memory=58Gi, limited: limits.memory=60Gi';

export function pooledEnv(pool: { memory: string; most: number } = { memory: "11Gi", most: 2 }): Record<string, string> {
  return {
    CELL_NAME: "fixture",
    CELL_NAMESPACE: "afk-cell-fixture",
    HUB_MACHINES: "https://machines.example.test",
    HUB_JOIN: "https://join.example.test",
    CELL_ZOT_HOST: "zot.fixture.example.test",
    CELL_CLIENT_ROLE: "afk-cell-fixture-client",
    CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/cell": "fixture" }),
    CELL_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/cell", value: "fixture" }),
    CELL_STEADY_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/steady": "fixture" }),
    CELL_STEADY_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/steady", value: "fixture" }),
    CELL_SESSIONS: JSON.stringify({ memory: "", reserve: "3Gi", storageClass: "managed-csi", disk: "16Gi", queueDepth: 3, pods: 7 }),
    CELL_POOL_NODE: JSON.stringify(pool),
    CELL_STEADY_NODE: JSON.stringify({ memory: "12Gi", most: 1 }),
    CELL_SANDBOX_RUNTIME_CLASS: "kata-vm-isolation",
    CELL_EVALS_RUNTIME_CLASS: "kata-vm-isolation",
    CELL_EVALS_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/evals": "fixture" }),
    CELL_EVALS_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/evals", value: "fixture" }),
    CELL_GATEWAY: "1",
  };
}

const RESOLVER = "10.0.0.53";

const args: SandboxArgs = {
  clientId: CLIENT.id,
  session: DO_SESSION,
  name: `s-${DO_SESSION}`.slice(0, 42),
  job: "do",
  product: "afk",
  runnerImage: "afk/runner:689cdc740d75",
  toolchain: { image: "afk/default:689cdc740d75", uid: 1000, gid: 1000, path: "/usr/local/bin:/usr/bin:/bin" },
  resources: { requests: { cpu: "250m", memory: "4608Mi" }, limits: { cpu: "2000m", memory: "4608Mi" } },
  memoryBytes: 4608 * 1024 ** 2,
  ticket: "afkboot.abcdefghijklmnopqrstuvwxyz012345",
  mise: true,
};

export function pooledAgent(env = pooledEnv()): Agent {
  const cfg = readConfig(env);
  const talkName = `s-${TALK_SESSION}`.slice(0, 42);
  const refusedName = `s-${REFUSED_SESSION}`.slice(0, 42);
  const refused = sessionSandbox(cfg, CLIENT, { ...args, session: REFUSED_SESSION, name: refusedName, pool: "burst" }, null, RESOLVER);
  refused.metadata = { ...refused.metadata, creationTimestamp: "2026-11-02T09:00:00Z" };
  refused.status = { conditions: [{ type: "Ready", status: "False" }] };
  const sandboxes = [
    sessionSandbox(cfg, CLIENT, { ...args, pool: "burst" }, null, RESOLVER),
    sessionSandbox(cfg, CLIENT, { ...args, session: TALK_SESSION, name: talkName, job: "explore", memoryBytes: 1536 * 1024 ** 2, pool: "steady" }, null, RESOLVER),
    refused,
    // An unclaimed pod of a warm pool, ready.
    {
      metadata: { name: "warm-conversation-x1", ownerReferences: [{ controller: true, kind: "SandboxWarmPool", name: "warm-conversation" }] },
      status: { conditions: [{ type: "Ready", status: "True" }] },
    },
  ];
  const kube: Kube = {
    async get(p) {
      if (p.endsWith("/resourcequotas/afk-cell")) return { spec: { hard: { pods: "7" } }, status: { hard: { pods: "7" }, used: { pods: "3" } } };
      return p.includes("/runtimeclasses/") ? { overhead: { podFixed: { memory: "600Mi", cpu: "250m" } } } : null;
    },
    async apply(_p, b) {
      return b;
    },
    async create(_p, b) {
      return b;
    },
    async patch(_p, b) {
      return b;
    },
    async remove() {},
    async text() {
      return "";
    },
    async list(p) {
      if (p.startsWith("/api/v1/nodes")) return p.includes("steady") ? [{ metadata: { name: "steady-1" } }] : [{ metadata: { name: "aks-1" } }];
      // Its gateway replica's working set (AFK-6687), as the metrics API reads it.
      if (p.startsWith("/apis/metrics.k8s.io/")) return [{ metadata: { name: "afk-gateway-1" }, containers: [{ name: "envoy", usage: { cpu: "9m", memory: "214Mi" } }] }];
      if (p.includes(encodeURIComponent("app=afk-gateway"))) {
        return [
          {
            metadata: { name: "afk-gateway-1" },
            spec: { containers: [{ name: "envoy", resources: { limits: { memory: "512Mi" } } }] },
            status: {
              phase: "Running",
              podIP: "10.0.0.9",
              conditions: [{ type: "Ready", status: "True" }],
              containerStatuses: [{ name: "envoy", lastState: { terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: "2026-11-11T11:07:32Z" } } }],
            },
          },
        ];
      }
      if (p.includes("/pods?")) {
        return [
          { metadata: { name: args.name }, spec: {}, status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable" }] } },
          { metadata: { name: talkName }, spec: { nodeName: "steady-1" }, status: { phase: "Running" } },
        ];
      }
      if (p.includes("/events?") && p.includes("SandboxPodCreateFailed")) {
        return [{ type: "Warning", reason: "SandboxPodCreateFailed", involvedObject: { kind: "Sandbox", name: refusedName }, lastTimestamp: "2026-11-02T09:00:30Z", message: QUOTA_REFUSAL }];
      }
      return p.includes("/sandboxes") ? sandboxes : [];
    },
  };
  const agent = new Agent(cfg, kube);
  agent.served.set(CLIENT.id, CLIENT);
  // Any grant a fence older than the chart lacks: the report names it.
  agent.fenceShort.set("a newer fence's grant", Date.now());
  agent.gatewayAt = { digest: "a".repeat(64), at: Date.now() };
  agent.gatewayError = "listener inspect: bind failed";
  // Its one replica serves the config it last rendered, which waits on a certificate and a slot (AFK-2972).
  agent.gatewayWrites = [
    {
      generation: "b".repeat(64),
      digest: "a".repeat(64),
      pending: [
        { host: "bedrock-runtime.eu-west-2.amazonaws.com", product: "p1", job: "" },
        { credential: "c1-claude-acct-1", client: CLIENT.id, account: "acct-1" },
      ],
    },
  ];
  agent.askReplica = async () => JSON.stringify({ generation: "b".repeat(64), missing: 0 });
  agent.oomPending.set("uid/svc-db/2026-10-18T20:05:00.000Z", { session: DO_SESSION, container: "svc-db", at: "2026-10-18T20:05:00.000Z", limitBytes: 805306368, exitCode: 137 });
  // A resize its hub asked that its fence refused (AFK-2628).
  agent.resized(DO_SESSION, 3221225472, "failed", "its fence doesn't yet let it resize a session's pod");
  return agent;
}
