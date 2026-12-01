import { mkdtempSync, rmSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { CheckArgs, CheckOutputs } from "../src/lib/cells/types.ts";

/**
 * The agent's check task with outputs (AFK-4127), over a fake kube: the pod
 * runs on past its check until `keep-out` has sent what it keeps, the
 * answer says whether it arrived, and a needing check's pod is made only
 * where its need's paths are kept, ending before its check where they
 * don't reach it.
 */

// Read at import, so set first: quick polls, and a short wait for a keep-out that never ends.
vi.stubEnv("CELL_CHECK_POLL_MS", "20");
vi.stubEnv("CELL_KEEP_OUT_WAIT_MS", "300");
const { Agent, readConfig } = await import("./agent.mts");
type Kube = import("./agent.mts").Kube;

const dir = mkdtempSync(path.join(tmpdir(), "afk-outputs-check-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const cfg = { ...readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" }), keepDir: dir };
const client = { id: "c1", slug: "acme", name: "Acme" };
const GROUP = "a".repeat(24);
const build: CheckOutputs = { product: "shop", repo: "app", group: GROUP, check: "build", keep: [".next/standalone"], needs: [] };
const test: CheckOutputs = { ...build, check: "test", keep: [], needs: [{ check: "build", paths: [".next/standalone"] }] };
const args = (outputs: CheckOutputs): CheckArgs => ({
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "pnpm build",
  setup: null,
  setupImage: "node:24",
  env: {},
  memoryBytes: 512 * 1024 ** 2,
  cpuMillis: null,
  setupMemoryBytes: 512 * 1024 ** 2,
  setupCpuMillis: null,
  timeoutMs: 60_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
  outputs,
});

function post(port: number, route: string, body: Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: route, method: "POST", headers: { "content-length": body.length } }, (res: IncomingMessage) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end(body);
  });
}

const status = (check: number | null, keepOut: "running" | "done" | null, phase = "Running", keepIn?: number) => ({
  status: {
    phase,
    ...(keepIn !== undefined ? { initContainerStatuses: [{ name: "keep-in", state: { terminated: { exitCode: keepIn } } }] } : {}),
    containerStatuses: [
      ...(check === null ? [] : [{ name: "check", state: { terminated: { exitCode: check, reason: check === 0 ? "Completed" : "Error" } } }]),
      ...(keepOut ? [{ name: "keep-out", state: keepOut === "running" ? { running: {} } : { terminated: { exitCode: 0 } } }] : []),
    ],
  },
});

async function agentWith(pod: (looks: number) => Record<string, any> | null, created?: (pod: Record<string, any>, port: number) => void, logs: Record<string, string> = {}) {
  let looks = 0;
  let port = 0;
  const made: Record<string, any>[] = [];
  const kube = {
    create: async (_p: string, body: Record<string, any>) => {
      if (body.kind === "Pod") {
        made.push(body);
        created?.(body, port);
      }
      return body;
    },
    get: async (p: string) => (p.endsWith("/pods/afk-check-0a1b2c3d") ? pod(++looks) : null),
    text: async (p: string) => logs[/container=([a-z-]+)/.exec(p)?.[1] ?? ""] ?? "",
    remove: async () => {},
    list: async () => [],
  } as unknown as Kube;
  const agent = new Agent(cfg, kube);
  agent.served.set(client.id, client);
  const server = agent.treeForwarder(0);
  await new Promise<void>((r) => (server.listening ? r() : server.once("listening", () => r())));
  port = (server.address() as AddressInfo).port;
  return { agent, server, made };
}

const urlOf = (pod: Record<string, any>, name: string, env: string) => String(pod.spec.containers.find((c: any) => c.name === name).env.find((e: any) => e.name === env).value);

describe("the agent's check task with outputs (AFK-4127)", () => {
  it("runs the pod on past its check until keep-out has sent what it keeps, and says it arrived", async () => {
    let sent: Promise<number> | null = null;
    let arrived = false;
    // The check and keep-out end only once the send was answered, so the agent's wait on keep-out starts after it, however slow the send is under load.
    const { agent, server } = await agentWith(
      (looks) => (looks < 4 || !arrived ? status(arrived ? 0 : null, "running") : status(0, "done", "Succeeded")),
      (pod, port) => void (sent = post(port, `/keeps/${urlOf(pod, "keep-out", "KEEP_URL").split("/").at(-1)}`, Buffer.from("a tar")).finally(() => (arrived = true))),
      { "keep-out": "[afk] sent what the check keeps, for the checks that need it\n" },
    );
    try {
      const r = await agent.check(args(build));
      expect(r.outputs).toEqual({ sent: true, note: null });
      expect(await sent).toBe(200);
      expect(r.check?.code).toBe(0);
      // Its stage token is spent once the task ends.
      expect(agent.keeps!.stages.size).toBe(0);
    } finally {
      server.close();
    }
  });

  it("makes the needing check's pod with its need's read token, and ends it before the check where keep-in failed", async () => {
    const { agent, server, made } = await agentWith(() => status(null, null, "Failed", 1), undefined, { "keep-in": "[afk] what build keeps didn't arrive whole, so the check doesn't run\n" });
    try {
      const r = await agent.check(args(test));
      expect(made[0].spec.initContainers.map((c: any) => c.name)).toContain("keep-in");
      expect(r.error).toBe("what its needs keep didn't reach the pod, so the check never ran: [afk] what build keeps didn't arrive whole, so the check doesn't run\n");
      expect(agent.keeps!.reads.size).toBe(0);
    } finally {
      server.close();
    }
  });

  it("names a tree fetch that failed where the pod is read Failed first, with the tree's log (AFK-5846)", async () => {
    const failedTree = { status: { phase: "Failed", initContainerStatuses: [{ name: "tree", state: { terminated: { exitCode: 1, reason: "Error" } } }], containerStatuses: [] } };
    const { agent, server } = await agentWith(() => failedTree, undefined, { tree: "wget: bad address 'afk-cell-agent.afk-cell-fixture.svc:8082'\n" });
    try {
      const r = await agent.check(args(build));
      expect(r.check).toBeNull();
      expect(r.error).toBe("the candidate's tree did not reach the pod: wget: bad address 'afk-cell-agent.afk-cell-fixture.svc:8082'\n");
    } finally {
      server.close();
    }
  });

  it("leaves a pod past its deadline, whose tree fetch it killed, as past its deadline (AFK-5846)", async () => {
    const killedTree = { status: { phase: "Failed", reason: "DeadlineExceeded", initContainerStatuses: [{ name: "tree", state: { terminated: { exitCode: 137, reason: "Error" } } }], containerStatuses: [] } };
    const { agent, server } = await agentWith(() => killedTree);
    try {
      const r = await agent.check(args(build));
      expect(r.error).toBe("the check's pod passed its deadline");
    } finally {
      server.close();
    }
  });

  it("makes no pod for a needing check of another run, and says why", async () => {
    const { agent, server, made } = await agentWith(() => status(0, null, "Succeeded"));
    try {
      const r = await agent.check(args({ ...test, group: "b".repeat(24) }));
      expect(made).toEqual([]);
      expect(r).toEqual({ setup: null, check: null, error: "what build keeps (.next/standalone) isn't in its cell for this run of the checks, so the check can't run" });
    } finally {
      server.close();
    }
  });

  it("doesn't wait on keep-out once the check ended other than 0, as an OOM-killed check writes no code", async () => {
    const { agent, server } = await agentWith(() => status(137, "running"));
    try {
      const started = Date.now();
      const r = await agent.check(args({ ...build, group: "d".repeat(24) }));
      expect(Date.now() - started).toBeLessThan(250);
      expect(r.check?.code).toBe(137);
      expect(r.outputs?.sent).toBe(false);
    } finally {
      server.close();
    }
  });

  it("says what keep-out said where nothing arrived, and stops waiting on a keep-out that never ends", async () => {
    const { agent, server } = await agentWith(() => status(0, "running"), undefined, { "keep-out": "[afk] the check made none of the paths its keep: names, so nothing is sent\n" });
    try {
      const r = await agent.check(args({ ...build, group: "c".repeat(24) }));
      expect(r.outputs).toEqual({ sent: false, note: "the check made none of the paths its keep: names, so nothing is sent" });
    } finally {
      server.close();
    }
  });
});
