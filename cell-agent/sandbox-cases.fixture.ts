import { Agent, readConfig, sessionSandbox, type Kube, type SessionArgs } from "./agent.mts";
import { SANDBOX_SPEC_DEFAULTS } from "./sandbox-kube.fixture.ts";
import { SANDBOX_API, EXTENSIONS_API } from "./templates.mts";

/**
 * One table of the cell agent's writes to a Sandbox (AFK-7448), each run
 * through the agent's own code against a client, and the Sandbox as it must
 * read after. sandbox.kube.test.ts runs it against a real kube-apiserver with
 * agent-sandbox's CRDs, and sandbox-store.test.ts against the suite's store
 * (sandbox-kube.fixture.ts), so the store answers as the API server does or
 * fails. A case covers one call the agent makes that writes a Sandbox:
 * `startSession`'s create, its suspend and its resume (of a Sandbox made for
 * the session, across a switch of pools either way, and of one adopted from
 * a warm pool), `claimWarm`'s labels, `raiseSandbox`, and `applyVerdicts`'
 * suspend and delete.
 *
 * Each case starts its own session, so the cases share one namespace and one
 * API server. Nothing runs agent-sandbox's controller: a case that needs a
 * claim bound binds it itself, as the controller would.
 */

export const NAMESPACE = "fixture-personal-sessions";

const env = {
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
};
/** The cell's own pool, which its sessions ask for by a node selector alone. */
const arm = readConfig({
  ...env,
  CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/cell": "fixture" }),
  CELL_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/cell", value: "fixture" }),
  CELL_SESSIONS: JSON.stringify({ memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
});
/** The workshop pool sessions share with checks (AFK-5535's step B), with an affinity. */
const workshop = readConfig({
  ...env,
  CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/checks": "fixture" }),
  CELL_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/checks", value: "fixture" }),
  CELL_CHECKS_POOL: JSON.stringify({ key: "afk.dev-squad.com/checks", value: "fixture", arch: "amd64" }),
  CELL_SESSIONS: JSON.stringify({ memory: "9Gi", reserve: "1536Mi", storageClass: "managed-csi", disk: "16Gi" }),
});
const client = { id: "c1", slug: "personal", name: "Personal" };

function argsFor(session: string, ticket = "afkboot.abcdefghijklmnopqrstuvwxyz012345"): SessionArgs {
  return {
    clientId: "c1",
    session,
    name: `s-${session}`.slice(0, 42),
    job: "do",
    product: "afk",
    runnerImage: "afk/runner:689cdc740d75",
    toolchain: { image: "afk/default:689cdc740d75", uid: 1000, gid: 1000, path: "/usr/local/bin:/usr/bin:/bin" },
    resources: { requests: { cpu: "250m", memory: "4608Mi" }, limits: { cpu: "2000m", memory: "4608Mi" } },
    memoryBytes: 4608 * 1024 ** 2,
    ticket,
  };
}
const NEXT_TICKET = "afkboot.zyxwvutsrqponmlkjihgfedcba543210";

function agentOn(cfg: typeof arm, kube: Kube): Agent {
  const agent = new Agent(cfg, kube);
  agent.served.set("c1", client);
  return agent;
}

const sandboxAt = (name: string) => `${SANDBOX_API}/namespaces/${NAMESPACE}/sandboxes/${name}`;

/** What a case reads back of a Sandbox: its labels, annotations and spec. */
export interface SandboxRead {
  labels: Record<string, string>;
  annotations: Record<string, string>;
  spec: Record<string, any>;
}

export function readOf(sb: Record<string, any> | null): SandboxRead | null {
  if (!sb) return null;
  return { labels: sb.metadata?.labels ?? {}, annotations: sb.metadata?.annotations ?? {}, spec: sb.spec ?? {} };
}

/** A Sandbox as made, and so as the API server reads it back: only what reaches the wire, and the CRD's defaults. */
function made(sb: Record<string, any>, spec: Record<string, any> = {}): SandboxRead {
  const body = JSON.parse(JSON.stringify(sb));
  return { labels: body.metadata.labels ?? {}, annotations: body.metadata.annotations ?? {}, spec: { ...SANDBOX_SPEC_DEFAULTS, ...body.spec, ...spec } };
}

export interface SandboxCase {
  title: string;
  /** The agent's calls, against `kube`; the name of the Sandbox to read after. */
  run(kube: Kube): Promise<string>;
  /** That Sandbox as it must read after, or null where it must be gone. */
  expected: SandboxRead | null;
}

const session = (n: number) => `0b9183c8-a8e0-4fcf-9f8e-f561d5eeb${String(n).padStart(3, "0")}`;

/** Made on `from`'s pool and suspended, then resumed by an agent on `to`'s, with a new ticket. */
function poolSwitch(n: number, from: typeof arm, to: typeof arm, title: string): SandboxCase {
  const args = argsFor(session(n));
  return {
    title,
    async run(kube) {
      await agentOn(from, kube).startSession(args);
      await agentOn(from, kube).applyVerdicts([{ session: args.session, mode: "Suspended" }]);
      await agentOn(to, kube).startSession({ ...args, ticket: NEXT_TICKET });
      return args.name;
    },
    expected: made(sessionSandbox(to, client, { ...args, ticket: NEXT_TICKET })),
  };
}

const warmName = (n: number) => `warm-conversation-${String(n).padStart(5, "0")}`;

/**
 * A warm Sandbox, as agent-sandbox's pool makes it, and a stand-in for its
 * controller: once the agent's claim is there, the Sandbox is adopted by it
 * and the claim's status names it, through the status subresource.
 */
async function warmAndBind(kube: Kube, n: number, claim: string, stop: { done: boolean }): Promise<void> {
  const warm = warmName(n);
  const pod = sessionSandbox(arm, client, argsFor(session(n))).spec.podTemplate;
  await kube.create(`${SANDBOX_API}/namespaces/${NAMESPACE}/sandboxes`, {
    apiVersion: "agents.x-k8s.io/v1beta1",
    kind: "Sandbox",
    metadata: { name: warm, labels: { "agents.x-k8s.io/launch-type": "warm" } },
    spec: { podTemplate: pod, operatingMode: "Running" },
  });
  const at = `${EXTENSIONS_API}/namespaces/${NAMESPACE}/sandboxclaims/${claim}`;
  for (let i = 0; i < 200 && !stop.done; i++) {
    const c = await kube.get(at);
    if (c) {
      await kube.patch(sandboxAt(warm), {
        metadata: { ownerReferences: [{ apiVersion: "extensions.agents.x-k8s.io/v1beta1", kind: "SandboxClaim", name: claim, uid: c.metadata?.uid ?? "0b9183c8-0000-4000-8000-000000000000", controller: true }] },
      });
      await kube.patch(`${at}/status`, { status: { sandbox: { name: warm } } });
      return;
    }
    await new Promise((done) => setTimeout(done, 50));
  }
}

async function claimed(kube: Kube, n: number): Promise<{ args: SessionArgs; warm: string }> {
  const args = { ...argsFor(session(n)), job: "conversation" as const, warm: "warm-conversation" };
  const stop = { done: false };
  const binding = warmAndBind(kube, n, args.name, stop);
  const agent = agentOn(arm, kube);
  agent.claimWaitMs = 20_000;
  try {
    await agent.startSession(args);
  } finally {
    stop.done = true;
    await binding;
  }
  return { args, warm: warmName(n) };
}

export const SANDBOX_CASES: SandboxCase[] = [
  (() => {
    const args = argsFor(session(1));
    return {
      title: "a session's first start makes its Sandbox",
      async run(kube: Kube) {
        await agentOn(arm, kube).startSession(args);
        return args.name;
      },
      expected: made(sessionSandbox(arm, client, args)),
    };
  })(),
  (() => {
    const args = argsFor(session(2));
    return {
      title: "a running Sandbox is suspended, then resumed with its new ticket",
      async run(kube: Kube) {
        await agentOn(arm, kube).startSession(args);
        await agentOn(arm, kube).startSession({ ...args, ticket: NEXT_TICKET });
        return args.name;
      },
      expected: made(sessionSandbox(arm, client, { ...args, ticket: NEXT_TICKET })),
    };
  })(),
  poolSwitch(3, arm, workshop, "a Sandbox made on the Arm pool resumes with exactly the workshop pool's pod spec (AFK-7367)"),
  poolSwitch(4, workshop, arm, "a Sandbox made on the workshop pool resumes with exactly the Arm pool's pod spec (AFK-7367)"),
  (() => {
    const args = argsFor(session(5));
    return {
      title: "a verdict suspends a running Sandbox",
      async run(kube: Kube) {
        await agentOn(arm, kube).startSession(args);
        await agentOn(arm, kube).applyVerdicts([{ session: args.session, mode: "Suspended" }]);
        return args.name;
      },
      expected: made(sessionSandbox(arm, client, args), { operatingMode: "Suspended" }),
    };
  })(),
  (() => {
    const args = argsFor(session(6));
    return {
      title: "a verdict deletes a Sandbox",
      async run(kube: Kube) {
        await agentOn(arm, kube).startSession(args);
        await agentOn(arm, kube).applyVerdicts([{ session: args.session, mode: "Delete" }]);
        return args.name;
      },
      expected: null,
    };
  })(),
  (() => {
    const args = argsFor(session(7));
    const sb = made(sessionSandbox(arm, client, args));
    const bytes = 3 * 1024 ** 3;
    const containers = sb.spec.podTemplate.spec.containers.map((c: any) =>
      c.name === "session" ? { ...c, resources: { ...c.resources, requests: { ...c.resources.requests, memory: "3072Mi" } } } : c,
    );
    return {
      title: "a lowered request gives the session container its new memory request, and says so",
      async run(kube: Kube) {
        const agent = agentOn(arm, kube);
        await agent.startSession(args);
        await agent.raiseSandbox(NAMESPACE, args.name, bytes);
        return args.name;
      },
      expected: {
        ...sb,
        annotations: { ...sb.annotations, "afk.dev-squad.com/memory": String(bytes) },
        spec: { ...sb.spec, podTemplate: { ...sb.spec.podTemplate, spec: { ...sb.spec.podTemplate.spec, containers } } },
      },
    };
  })(),
  (() => {
    const args = { ...argsFor(session(8)), job: "conversation" as const, warm: "warm-conversation" };
    const own = made(sessionSandbox(arm, client, args));
    const warm = made({ metadata: { labels: { "agents.x-k8s.io/launch-type": "warm" } }, spec: { podTemplate: sessionSandbox(arm, client, argsFor(session(8))).spec.podTemplate, operatingMode: "Running" } });
    return {
      title: "a claimed warm Sandbox is labelled as the session's",
      async run(kube: Kube) {
        return (await claimed(kube, 8)).warm;
      },
      expected: { ...warm, labels: { ...warm.labels, ...own.labels }, annotations: { ...warm.annotations, ...own.annotations } },
    };
  })(),
  (() => {
    const args = { ...argsFor(session(9)), job: "conversation" as const, warm: "warm-conversation" };
    const own = made(sessionSandbox(arm, client, args));
    const warm = made({ metadata: { labels: { "agents.x-k8s.io/launch-type": "warm" } }, spec: {} });
    const resumed = made(sessionSandbox(workshop, client, { ...args, ticket: NEXT_TICKET }));
    return {
      title: "an adopted Sandbox resumes on another pool with only the new pod spec, keeping its claim's metadata",
      async run(kube: Kube) {
        const { warm } = await claimed(kube, 9);
        await agentOn(arm, kube).applyVerdicts([{ session: args.session, mode: "Suspended" }]);
        await agentOn(workshop, kube).startSession({ ...args, ticket: NEXT_TICKET });
        return warm;
      },
      expected: {
        labels: { ...warm.labels, ...own.labels },
        annotations: { ...warm.annotations, ...own.annotations },
        spec: { ...SANDBOX_SPEC_DEFAULTS, podTemplate: { ...sessionSandbox(arm, client, argsFor(session(9))).spec.podTemplate, spec: resumed.spec.podTemplate.spec }, operatingMode: "Running" },
      },
    };
  })(),
  (() => {
    const args = { ...argsFor(session(10)), job: "conversation" as const, warm: "warm-conversation" };
    return {
      title: "a verdict deletes an adopted Sandbox with its claim",
      async run(kube: Kube) {
        const { warm } = await claimed(kube, 10);
        await agentOn(arm, kube).applyVerdicts([{ session: args.session, mode: "Delete" }]);
        return warm;
      },
      expected: null,
    };
  })(),
];

export const sandboxPath = sandboxAt;
