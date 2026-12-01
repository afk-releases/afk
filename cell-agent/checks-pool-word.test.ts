import { describe, expect, it, vi } from "vitest";
import type { CheckArgs } from "../src/lib/cells/types.ts";

/**
 * A check pod's fall-back to the cell's pool on the autoscaler's word
 * (AFK-5380): where its newest word says the checks pool can't grow now,
 * the head's pod runs on the cell's pool at once rather than after the
 * pool's wait, and any other word, or none, still waits. The wait here is
 * a minute, so a pod that falls back within a second fell back on the word.
 */

// Read at import, so set first: quick polls, and a wait for the pool far longer than any case here.
vi.stubEnv("CELL_CHECK_POLL_MS", "10");
vi.stubEnv("CELL_CHECKS_POOL_WAIT_MS", "60000");
vi.stubEnv("CELL_CHECK_ROOM_GRACE_MS", "0");
const { Agent, poolCantGrow, readConfig } = await import("./agent.mts");
const { checkArgs, checkResultOf } = await import("../src/lib/cells/checks.ts");
type Kube = import("./agent.mts").Kube;

const POOL = { key: "afk.dev-squad.com/checks", value: "sp", arch: "amd64" };
const pooled = readConfig({
  CELL_NAME: "sp",
  CELL_NAMESPACE: "afk-cell-sp",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.sp.example.test",
  CELL_CLIENT_ROLE: "afk-cell-sp-client",
  CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/cell": "sp" }),
  CELL_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/cell", value: "sp" }),
  CELL_CHECKS_POOL: JSON.stringify(POOL),
});
const client = { id: "c1", slug: "acme", name: "A client" };
const args: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "pnpm test",
  setup: null,
  setupImage: "node:24",
  env: { CI: "1" },
  memoryBytes: 512 * 1024 ** 2,
  cpuMillis: 2000,
  setupMemoryBytes: 512 * 1024 ** 2,
  setupCpuMillis: null,
  timeoutMs: 60_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
};
const CELL = { "afk.dev-squad.com/cell": "sp" };
const MADE = "2026-11-05T18:21:30Z";
const PENDING = {
  metadata: { creationTimestamp: MADE },
  status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/9 nodes are available" }] },
};
const ENDED = {
  metadata: { creationTimestamp: MADE },
  spec: { nodeName: "node-1" },
  status: {
    phase: "Succeeded",
    containerStatuses: [{ name: "check", state: { terminated: { exitCode: 0, reason: "Completed", startedAt: "2026-11-05T18:22:00Z", finishedAt: "2026-11-05T18:23:00Z" } } }],
  },
};
const word = (reason: string, message: string, at = "2026-11-05T18:21:40Z") => ({ reason, message, lastTimestamp: at });
const REFUSED = word("FailedScaleUp", "Node scale up in groups [aks-chkacme-vmss 0->1 (max: 7)] failed: NetworkingInternalOperationError");
// The autoscaler joins one count per node group, so the back-off is one part of the message.
const BACKOFF = word("NotTriggerScaleUp", "pod didn't trigger scale-up: 1 in backoff after failed scale-up, 2 node(s) didn't match Pod's node affinity/selector");
const FULL = word("NotTriggerScaleUp", "pod didn't trigger scale-up: 1 max node group size reached, 2 node(s) didn't match Pod's node affinity/selector");
const COMING = word("TriggeredScaleUp", "pod triggered scale-up: [{aks-chkacme-vmss 0->1 (max: 7)}]");

/**
 * An agent whose first pod no node takes until it is removed, or until
 * `place` is called, when a node of the pool takes it; a second pod, on the
 * cell's pool, ends at once.
 */
function agentWith(events: Record<string, any>[]) {
  const made: Record<string, any>[] = [];
  let gone = false;
  let placed = false;
  const kube = {
    create: async (_p: string, body: Record<string, any>) => {
      if (body.kind === "Pod") made.push(body);
      return body;
    },
    get: async (p: string) => (!p.endsWith(`/pods/${args.name}`) ? null : made.length > 1 || placed ? ENDED : gone ? null : PENDING),
    text: async () => "",
    remove: async () => {
      gone = true;
    },
    list: async (p: string) => (p.includes("/events?") ? events : []),
  } as unknown as Kube;
  const agent = new Agent(pooled, kube);
  agent.served.set(client.id, client);
  return { agent, made, place: () => (placed = true) };
}

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a check pod falls back on the autoscaler's word that the checks pool can't grow (AFK-5380)", () => {
  it("reads a refused scale-up, and a back-off after one among other groups' counts, as the pool can't grow; any other word, or none, as not", () => {
    const of = (e: { reason: string; message: string; lastTimestamp: string }) => ({ reason: e.reason as never, message: e.message, at: e.lastTimestamp });
    expect(poolCantGrow(of(REFUSED))).toBe(true);
    expect(poolCantGrow(of(BACKOFF))).toBe(true);
    expect(poolCantGrow(of(FULL))).toBe(false);
    expect(poolCantGrow(of(COMING))).toBe(false);
    expect(poolCantGrow(of(word("Nominated", "pod nominated to node template-node")))).toBe(false);
    expect(poolCantGrow(null)).toBe(false);
  });

  for (const [what, events] of [
    ["a FailedScaleUp", [COMING, REFUSED]],
    ["a NotTriggerScaleUp in back-off", [BACKOFF]],
  ] as const) {
    it(`runs the head's pod on the cell's pool at once on ${what}, well inside the pool's wait, and records that the word ended it`, async () => {
      const { agent, made } = agentWith([...events]);
      const started = Date.now();
      const r = await agent.check(args);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(made).toHaveLength(2);
      expect(made[1].spec.nodeSelector).toEqual(CELL);
      expect(r.error).toBeNull();
      expect(r.times).toMatchObject({ pool: "cell", fellBackOn: "word", autoscaler: { reason: events[events.length - 1].reason } });
      // The hub keeps what ended the wait, through JSON.
      expect(checkResultOf(JSON.parse(JSON.stringify(r))).times?.fellBackOn).toBe("word");
    });
  }

  for (const [what, events] of [
    ["a pool at its maximum", [FULL]],
    ["a node coming", [REFUSED, word(COMING.reason, COMING.message, "2026-11-05T18:22:30Z")]],
    ["no word at all", []],
  ] as const) {
    it(`keeps the head's pod waiting for the pool on ${what}`, async () => {
      const { agent, made, place } = agentWith([...events]);
      const ran = agent.check(args);
      await settle(400);
      expect(made).toHaveLength(1);
      place();
      const r = await ran;
      expect(made).toHaveLength(1);
      expect(r.times).toMatchObject({ pool: "checks" });
      expect(r.times?.fellBackAt).toBeUndefined();
    });
  }

  it("never falls back on the word while a landing is ahead of its own, and falls back at the first poll after its landing becomes the head", async () => {
    const { agent, made } = agentWith([REFUSED]);
    const ran = agent.check({ ...args, fallBackFrom: null });
    await settle(400);
    expect(made).toHaveLength(1);
    const at = Date.now();
    expect(await agent.checkHead({ clientId: "c1", name: args.name, at })).toEqual({ told: true });
    const r = await ran;
    expect(made).toHaveLength(2);
    expect(Date.parse(r.times!.fellBackAt!) - at).toBeLessThan(5_000);
    expect(r.times?.fellBackOn).toBe("word");
  });
});

describe("the lander's secrets scan runs on the cell's own pool (AFK-5380)", () => {
  it("places a check its hub marks for the cell's pool there at once, and one from a hub that marks none on the checks pool, as before", async () => {
    const marked = agentWith([]);
    marked.place();
    await marked.agent.check({ ...args, cellPool: true });
    expect(marked.made).toHaveLength(1);
    expect(marked.made[0].spec.nodeSelector).toEqual(CELL);
    const unmarked = agentWith([]);
    unmarked.place();
    await unmarked.agent.check(args);
    expect(unmarked.made[0].spec.nodeSelector).toEqual({ "afk.dev-squad.com/checks": "sp", "kubernetes.io/arch": "amd64" });
  });

  it("carries the mark from a check to its task, and sends nothing where a check has none", () => {
    const check = { name: "secrets", run: "gitleaks", image: "gitleaks", build: null, repos: [], where: "image", on: "land", lane: null, needs: [], keep: [], key: null, shards: null, paths: null, handsBack: null, report: null, everyMs: null, timeoutMs: 60_000, memoryBytes: 64 * 1024 ** 2, cpuMillis: null, env: {}, services: [], mac: null } as const;
    const file = { image: "gitleaks", env: {}, memoryBytes: 64 * 1024 ** 2, cpuMillis: null, setup: [], shared: [], keep: [], checks: [] };
    const task = (c: Record<string, unknown>) => checkArgs({ clientId: "c1", runId: "0a1b2c3d4e", file: file as never, check: c as never, env: {}, tree: "t", repos: [] });
    expect(task({ ...check, cellPool: true }).cellPool).toBe(true);
    expect("cellPool" in task(check)).toBe(false);
  });
});
