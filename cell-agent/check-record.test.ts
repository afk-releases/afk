import { randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import type { CheckArgs } from "../src/lib/cells/types.ts";

/**
 * What a cell agent keeps of its checks, handed to the agent after it
 * (AFK-7730). At a chart-moving `hub` delivery the server and the agent
 * restart in one roll, and a check that ends while no hub listens has its
 * answer only in the agent's keep, which used to go with its life. Here one
 * agent hands over to a second through a fake cluster that keeps Secrets by
 * body; the `kube` project writes the same record to a real API server.
 */

vi.stubEnv("CELL_CHECK_POLL_MS", "10");
vi.stubEnv("CELL_CHECK_PROGRESS_MS", "0");
vi.stubEnv("CELL_REWATCH_CLAIM_MS", "300");
const { Agent, CHECK_PODS_RECORD, TOO_LARGE_TO_KEEP, answerRecordName, checkPod, readConfig } = await import("./agent.mts");
type Kube = import("./agent.mts").Kube;

const cfg = readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" });
const client = { id: "c1", slug: "personal", name: "Personal" };
const NS = "fixture-personal-checks";
const args: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "pnpm test",
  setup: "pnpm install",
  setupImage: "node:24",
  env: { CI: "1" },
  memoryBytes: 3.5 * 1024 ** 3,
  cpuMillis: null,
  setupMemoryBytes: 1.5 * 1024 ** 3,
  setupCpuMillis: null,
  timeoutMs: 60_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
  candidate: "f".repeat(40),
};
/** The new server's ask again: the same run and candidate, under a tree offer it minted itself. */
const newServer = { ...args, tree: "n".repeat(32) };
const since = () => new Date(Date.now() - 60_000).toISOString();

function running(name = args.name): Record<string, any> {
  const pod = checkPod(cfg, client, { ...args, name }, { net: null, gatewayCa: null, handBack: null });
  return {
    ...pod,
    metadata: { ...pod.metadata, creationTimestamp: new Date().toISOString() },
    status: {
      phase: "Running",
      initContainerStatuses: [
        { name: "tree", state: { terminated: { exitCode: 0, reason: "Completed" } } },
        { name: "setup", state: { terminated: { exitCode: 0, reason: "Completed" } } },
      ],
      containerStatuses: [{ name: "check", state: { running: { startedAt: new Date().toISOString() } } }],
    },
  };
}
const ended = (pod: Record<string, any>, code: number) => ({
  ...pod,
  status: { ...pod.status, phase: code === 0 ? "Succeeded" : "Failed", containerStatuses: [{ name: "check", state: { terminated: { exitCode: code, reason: code === 0 ? "Completed" : "Error" } } }] },
});

/** One cluster both agents' lives share: pods by name, and Secrets by name with their bodies. */
function cluster() {
  const pods = new Map<string, Record<string, any>>();
  const secrets = new Map<string, Record<string, any>>();
  let logs = "1240 passed";
  const name = (p: string) => /\/(pods|secrets)\/([^/?]+)$/.exec(p) ?? [];
  const kube = {
    create: async (_p: string, body: Record<string, any>) => {
      if (body.kind === "Pod") pods.set(body.metadata.name, running(body.metadata.name));
      return body;
    },
    apply: async (p: string, body: Record<string, any>) => {
      const [, kind, n] = name(p);
      if (kind === "secrets") secrets.set(n, structuredClone(body));
      return body;
    },
    get: async (p: string) => {
      const [, kind, n] = name(p);
      return (kind === "pods" ? pods.get(n) : secrets.get(n)) ?? null;
    },
    text: async () => logs,
    remove: async (p: string) => {
      const [, kind, n] = name(p);
      if (kind === "pods") pods.delete(n);
      else secrets.delete(n);
    },
    list: async (p: string) => {
      if (p.includes("/pods?")) return [...pods.values()];
      const label = decodeURIComponent(/labelSelector=([^&]+)/.exec(p)?.[1] ?? "");
      return [...secrets.values()].filter((s) => label === "" || label.split("=")[0] in (s.metadata?.labels ?? {}));
    },
  } as unknown as Kube;
  const life = async () => {
    const agent = new Agent(cfg, kube);
    agent.served.set(client.id, client);
    agent.call = async () => ({}) as never;
    await agent.recordChecks();
    return agent;
  };
  return { pods, secrets, life, said: (s: string) => (logs = s) };
}

describe("a cell agent's record of its checks, handed to the agent after it (AFK-7730)", () => {
  it("answers a new server's adopt from the answer its last life kept of a check that ended while no hub listened", async () => {
    const c = cluster();
    const first = await c.life();
    c.pods.set(args.name, running());
    await first.rewatchCheckPods();
    c.pods.set(args.name, ended(c.pods.get(args.name)!, 0));
    await vi.waitFor(() => expect(first.inflight.size).toBe(0));
    // Its pod gone with its watch, the answer is in the agent's keep alone, and in its record.
    await vi.waitFor(() => expect(c.pods.size).toBe(0));
    await first.checkRecord.flush();
    expect([...c.secrets.keys()].sort()).toEqual([CHECK_PODS_RECORD, answerRecordName(`${NS}/${args.name}`)].sort());

    const second = await c.life();
    expect(await second.check({ ...newServer, adopt: { since: since() } }, "cell/new-server")).toMatchObject({ check: { code: 0, output: "1240 passed" }, adopted: { how: "kept", pod: args.name } });
    // Another tree than the one it kept is lost as ever.
    expect((await second.check({ ...newServer, candidate: "e".repeat(40), adopt: { since: since() } }, "cell/other")).adopted).toMatchObject({ how: "lost", why: "it checked another tree than this run's" });
  });

  it("reads again, at an adopt, what its last life wrote after it started beside it", async () => {
    const c = cluster();
    const first = await c.life();
    c.pods.set(args.name, running());
    await first.rewatchCheckPods();
    // A deleted pod's replacement starts while the one going is in its grace, and reads the record first.
    const second = await c.life();
    c.pods.set(args.name, ended(c.pods.get(args.name)!, 1));
    await vi.waitFor(() => expect(first.inflight.size).toBe(0));
    await first.checkRecord.flush();
    expect(second.checkAnswers.get(`${NS}/${args.name}`)).toBeNull();
    expect(await second.check({ ...newServer, adopt: { since: since() } }, "cell/new-server")).toMatchObject({ check: { code: 1 }, adopted: { how: "kept", pod: args.name } });
  });

  it("tells a run whose pod its last life made from one never started, and names why one wasn't watched again", async () => {
    const c = cluster();
    const first = await c.life();
    first.checkAnswers.ran(`${NS}/afk-check-11111111`);
    first.checkAnswers.lose(`${NS}/afk-check-22222222`, "this agent didn't watch its pod again after its restart, as it runs services");
    await first.checkRecord.flush();
    const second = await c.life();
    const adopt = (name: string) => second.check({ ...args, name, adopt: { since: since() } }, `cell/${name}`);
    expect((await adopt("afk-check-11111111")).adopted).toEqual({ how: "lost", pod: "afk-check-11111111", why: "its pod ended while no hub was listening, and its answer is no longer kept" });
    expect((await adopt("afk-check-22222222")).adopted).toEqual({ how: "lost", pod: "afk-check-22222222", why: "this agent didn't watch its pod again after its restart, as it runs services" });
    expect((await adopt("afk-check-33333333")).adopted).toMatchObject({ how: "lost", why: expect.stringMatching(/started after the run did/) });
  });

  it("records an answer past a Secret's room as lost with why, while its own life still answers from it", async () => {
    const c = cluster();
    const first = await c.life();
    const key = `${NS}/${args.name}`;
    // A hand-back's files, incompressible, so its gzip is past the record's room.
    const files = [{ path: "plugin/afk/evals/big.json", content: randomBytes(1536 * 1024).toString("base64") }];
    first.checkAnswers.ran(key);
    first.checkAnswers.keep(key, args.candidate!, { setup: null, check: { code: 0, output: "ok", reason: null }, error: null, handBack: { files, removed: [], odd: [] } }, args.tree);
    await first.checkRecord.flush();
    expect([...c.secrets.keys()]).toEqual([CHECK_PODS_RECORD]);
    expect((await first.check({ ...newServer, adopt: { since: since() } }, "cell/same-life")).adopted).toEqual({ how: "kept", pod: args.name });
    const second = await c.life();
    expect((await second.check({ ...newServer, adopt: { since: since() } }, "cell/new-server")).adopted).toEqual({ how: "lost", pod: args.name, why: TOO_LARGE_TO_KEEP });
  });

  it("drops an answer's Secret once its answer goes, and reads none past its time", async () => {
    const c = cluster();
    const first = await c.life();
    const key = `${NS}/${args.name}`;
    first.checkAnswers.keep(key, args.candidate!, { setup: null, check: { code: 0, output: "ok", reason: null }, error: null }, args.tree);
    await first.checkRecord.flush();
    expect(c.secrets.has(answerRecordName(key))).toBe(true);
    first.checkAnswers.drop(key);
    await first.checkRecord.flush();
    expect(c.secrets.has(answerRecordName(key))).toBe(false);
    // Kept 31 minutes before the next life reads it, past the half hour an answer is kept: it reads it as gone, and removes it.
    first.checkAnswers.keep(key, args.candidate!, { setup: null, check: { code: 0, output: "ok", reason: null }, error: null }, args.tree);
    await first.checkRecord.flush();
    const held = c.secrets.get(answerRecordName(key))!;
    const record = JSON.parse(gunzipSync(Buffer.from(held.data.record, "base64")).toString("utf8"));
    held.data.record = gzipSync(JSON.stringify({ ...record, at: Date.now() - 31 * 60_000 })).toString("base64");
    const second = await c.life();
    expect(second.checkAnswers.get(key)).toBeNull();
    expect(c.secrets.has(answerRecordName(key))).toBe(false);
  });

  it("reads a record version 1 wrote, as it was written, and sets aside one of a version it doesn't read", async () => {
    const c = cluster();
    const at = Date.now() - 5 * 60_000;
    const secret = (name: string, record: unknown) => ({
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name, namespace: cfg.namespace, labels: { "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/check-record": "1" } },
      type: "Opaque",
      data: { record: gzipSync(JSON.stringify(record)).toString("base64") },
    });
    // As version 1 wrote them: these literals stand for records already in cells, so they change only with the version.
    const key = "fixture-personal-checks/afk-check-0a1b2c3d";
    c.secrets.set("afk-cell-check-pods-v1", secret("afk-cell-check-pods-v1", { v: 1, made: [[key, at], ["fixture-personal-checks/afk-check-44444444", at]], lost: [["fixture-personal-checks/afk-check-55555555", "this agent didn't watch its pod again after its restart, as it is going", at]] }));
    c.secrets.set(
      "afk-cell-check-answer-v1-e924be6112a178592d824feb",
      secret("afk-cell-check-answer-v1-e924be6112a178592d824feb", { v: 1, key, candidate: "f".repeat(40), tree: "t".repeat(32), at, result: { setup: null, check: { code: 0, output: "1240 passed", reason: null }, error: null } }),
    );
    expect(answerRecordName(key)).toBe("afk-cell-check-answer-v1-e924be6112a178592d824feb");
    const agent = await c.life();
    expect(await agent.check({ ...newServer, adopt: { since: since() } }, "cell/new-server")).toMatchObject({ check: { code: 0, output: "1240 passed" }, adopted: { how: "kept", pod: args.name } });
    expect((await agent.check({ ...args, name: "afk-check-44444444", adopt: { since: since() } }, "cell/b")).adopted).toMatchObject({ how: "lost", why: expect.stringMatching(/no longer kept/) });
    expect((await agent.check({ ...args, name: "afk-check-55555555", adopt: { since: since() } }, "cell/c")).adopted).toMatchObject({ how: "lost", why: expect.stringMatching(/as it is going/) });

    // A version it doesn't read is no record of its own.
    const other = cluster();
    other.secrets.set("afk-cell-check-pods-v1", secret("afk-cell-check-pods-v1", { v: 2, made: [[key, at]], lost: [] }));
    const next = await other.life();
    expect(next.checkAnswers.hasRun(key)).toBe(false);
  });
});
