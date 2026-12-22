import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CheckArgs, CheckWarm } from "../src/lib/cells/types.ts";

/**
 * What a landing's check starts from warm (AFK-13247): the pod's two
 * containers, their scripts run for real against the agent's own store,
 * the key that keeps clients, products, repos and checks apart, and the
 * store's tokens, stages and settling, where the last landed landing's copy
 * takes the place of the one before and nothing else is ever kept. The
 * agent's check task runs over a fake kube, as outputs-check.test.ts has it.
 */

// Read at import, so set first: quick polls, and a short wait for a warm-out that never ends.
vi.stubEnv("CELL_CHECK_POLL_MS", "20");
vi.stubEnv("CELL_KEEP_OUT_WAIT_MS", "300");
const { Agent, Keeps, checkPod, keepFetchScript, readConfig, KEEP_STAGE_TTL_MS } = await import("./agent.mts");
const { warmKey, warmRefusal, WARM_OUT_SCRIPT, WARM_RESTORED, WARM_SENT } = await import("./templates.mts");
type Kube = import("./agent.mts").Kube;
const sh = promisify(execFile);

const ENV = { CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" };
const cfg = readConfig(ENV);
const client = { id: "c1", slug: "acme", name: "Acme" };
const warm: CheckWarm = { product: "shop", repo: "app", check: "pod quick", paths: ["node_modules/.cache/tsc"], inputs: "a".repeat(64), landing: "landing-1" };
const keep = { product: "shop", repo: "app", paths: ["node_modules"], inputs: "k".repeat(64), landing: "landing-1" };
const args: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "node scripts/typecheck.mjs app",
  setup: "set -e\npnpm install --frozen-lockfile",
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
  warm,
};
const READ = "r".repeat(32);
const STAGE = "s".repeat(32);
const KEEP_STAGE = "k".repeat(32);
const names = (list: Record<string, any>[]) => list.map((c) => c.name);

describe("a check pod that starts warm (AFK-13247)", () => {
  it("restores the warm copy after setup's own copy is sent, and sends the paths back from beside the check", () => {
    const pod = checkPod(cfg, client, { ...args, keep }, { keep: { read: null, stage: KEEP_STAGE }, warm: { read: READ, stage: STAGE } });
    // keep-stage archives setup's work before warm-in unpacks into node_modules, so setup's copy never carries it.
    expect(names(pod.spec.initContainers)).toEqual(["tree", "setup", "keep-stage", "warm-in"]);
    const into = pod.spec.initContainers[3];
    expect(into.command[2]).toContain(`http://afk-cell-agent.afk-cell-fixture.svc:8082/keeps/${READ}`);
    expect(into.command[2]).toContain(WARM_RESTORED);
    // Into the pod's own volumes, which the check writes over.
    expect(into.volumeMounts.map((m: any) => [m.mountPath, m.readOnly ?? false])).toEqual([["/work", false], ["/cache", false], ["/scratch", false]]);
    expect(names(pod.spec.containers)).toEqual(["check", "warm-out"]);
    const out = pod.spec.containers[1];
    expect(out.command).toEqual(["node", "-e", WARM_OUT_SCRIPT]);
    expect(out.env).toEqual([
      { name: "KEEP_CODE", value: "/afk-hand-back/code" },
      { name: "KEEP_PATHS", value: JSON.stringify(["work/node_modules/.cache/tsc"]) },
      { name: "KEEP_FILE", value: "/scratch/warm.tar" },
      { name: "KEEP_URL", value: `http://afk-cell-agent.afk-cell-fixture.svc:8082/keeps/${STAGE}` },
    ]);
    // The check says how it ended, for warm-out to read; it never holds a token.
    const check = pod.spec.containers[0];
    expect(check.volumeMounts.map((m: any) => m.name)).toContain("hand-back-state");
    expect(JSON.stringify(check)).not.toContain(READ);
    expect(JSON.stringify(check)).not.toContain(STAGE);
  });

  it("starts cold with nothing kept yet, and still sends back", () => {
    const pod = checkPod(cfg, client, args, { warm: { read: null, stage: STAGE } });
    expect(names(pod.spec.initContainers)).toEqual(["tree", "setup"]);
    expect(names(pod.spec.containers)).toEqual(["check", "warm-out"]);
  });

  it("is today's pod where the agent gave it no tokens, or the hub asked none", () => {
    const today = checkPod(cfg, client, { ...args, warm: undefined });
    expect(checkPod(cfg, client, args)).toEqual(today);
    expect(checkPod(cfg, client, args, { warm: { read: null, stage: null } })).toEqual(today);
    expect(names(today.spec.containers)).toEqual(["check"]);
  });

  it("refuses a token that isn't one, and a path outside the checkout and /cache", () => {
    expect(() => checkPod(cfg, client, args, { warm: { read: "../x", stage: null } })).toThrow("a warm copy's token is not a token");
    expect(() => checkPod(cfg, client, { ...args, warm: { ...warm, paths: ["../etc"] } }, { warm: { read: READ, stage: null } })).toThrow("is not a path a check keeps");
  });
});

describe("a warm copy's key (AFK-13247)", () => {
  it("differs for another client, product, repo, check, paths or inputs, and not for another landing", () => {
    const base = warmKey("c1", warm);
    const others = [
      warmKey("c2", warm),
      warmKey("c1", { ...warm, product: "shop2" }),
      warmKey("c1", { ...warm, repo: "api" }),
      warmKey("c1", { ...warm, check: "types" }),
      warmKey("c1", { ...warm, paths: ["x"] }),
      warmKey("c1", { ...warm, inputs: "b".repeat(64) }),
    ];
    expect(new Set([base, ...others]).size).toBe(7);
    const later: CheckWarm = { ...warm, landing: "landing-2" };
    expect(warmKey("c1", later)).toBe(base);
  });

  it("is refused where the hub couldn't have made it", () => {
    const refused = [warm, { ...warm, landing: "a/b" }, { ...warm, inputs: "x" }, { ...warm, check: "" }, { ...warm, paths: [] }, { ...warm, paths: ["/etc"] }].map(warmRefusal);
    expect(refused).toEqual([
      null,
      "a warm copy's landing is not one the hub names",
      "a warm copy's inputs are not ones the hub reads",
      "a warm copy's check is not one a checks file names",
      "a warm copy names no paths",
      "a warm path is not a path in the checkout or under /cache",
    ]);
  });
});

describe("the agent's warm copies (AFK-13247)", () => {
  let dir: string;
  let keeps: InstanceType<typeof Keeps>;
  let server: Server;
  let port: number;
  const key = warmKey("c1", warm);

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-warm-"));
    keeps = new Keeps(path.join(dir, "store"), 10 * 1024 ** 2);
    server = createServer((req, res) => {
      const m = /^\/keeps\/(.+)$/.exec(req.url ?? "");
      if (m && req.method === "GET") keeps.serve(m[1], res);
      else if (m && req.method === "POST") keeps.receive(m[1], req, res);
      else res.writeHead(403).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A pod's root: /work, /cache and /scratch, as its volumes are, with build info the check wrote and the code it ended with. */
  const pod = (name: string, info: string | null, code = "0") => {
    const root = path.join(dir, name) + "/";
    for (const d of ["work", "cache", "scratch", "state"]) mkdirSync(root + d, { recursive: true });
    if (info !== null) {
      mkdirSync(`${root}work/node_modules/.cache/tsc`, { recursive: true });
      writeFileSync(`${root}work/node_modules/.cache/tsc/lib.tsbuildinfo`, info);
    }
    writeFileSync(`${root}state/code`, code);
    return root;
  };
  /** warm-out, run for real from a pod's root. */
  const send = async (root: string, stage: string) =>
    (
      await sh("node", ["-e", WARM_OUT_SCRIPT], {
        cwd: root,
        env: { ...process.env, KEEP_CODE: `${root}state/code`, KEEP_PATHS: JSON.stringify(["work/node_modules/.cache/tsc"]), KEEP_FILE: `${root}scratch/warm.tar`, KEEP_URL: `http://127.0.0.1:${port}/keeps/${stage}`, KEEP_ROOT: root },
        timeout: 10_000,
      })
    ).stdout;
  /** warm-in, run for real into a pod's root. */
  const restore = async (root: string, read: string) => (await sh("sh", ["-c", keepFetchScript(`http://127.0.0.1:${port}/keeps/${read}`, ["work/node_modules/.cache/tsc"], root, { restored: WARM_RESTORED, short: "short" })], { cwd: root })).stdout;

  it("keeps a landing's copy only once it lands, and each later landed one in its place", async () => {
    // Nothing kept: no read, and a stage under the landing.
    const first = keeps.mintWarm("c1", "landing-1", key);
    expect(first.read).toBeNull();
    expect(first.stage).toBeTruthy();
    // One pod of a landing stages a key at a time.
    expect(keeps.mintWarm("c1", "landing-1", key).stage).toBeNull();
    expect(await send(pod("p1", "one"), first.stage!)).toContain(WARM_SENT);
    keeps.forget(first.stage);
    expect(existsSync(keeps.kept(key))).toBe(false);
    expect(keeps.settle("c1", "landing-1", true)).toEqual({ published: 1, discarded: 0 });

    // The next landing starts from it, and its own copy, once landed, takes its place.
    const second = keeps.mintWarm("c1", "landing-2", key);
    expect(second.read).toBeTruthy();
    expect(second.stage).toBeTruthy();
    const p2 = pod("p2", null);
    expect(await restore(p2, second.read!)).toContain(WARM_RESTORED);
    expect(readFileSync(`${p2}work/node_modules/.cache/tsc/lib.tsbuildinfo`, "utf8")).toBe("one");
    // The check may write over it.
    writeFileSync(`${p2}work/node_modules/.cache/tsc/lib.tsbuildinfo`, "two");
    expect(await send(p2, second.stage!)).toContain(WARM_SENT);
    keeps.forget(second.read, second.stage);
    expect(keeps.settle("c1", "landing-2", true)).toEqual({ published: 1, discarded: 0 });
    const p3 = pod("p3", null);
    const third = keeps.mintWarm("c1", "landing-3", key);
    await restore(p3, third.read!);
    expect(readFileSync(`${p3}work/node_modules/.cache/tsc/lib.tsbuildinfo`, "utf8")).toBe("two");
    keeps.forget(third.read, third.stage);
  });

  it("keeps nothing a landing sent that didn't land, nor what a failed check made", async () => {
    const before = readFileSync(keeps.kept(key), "utf8");
    // Its check passed, and its landing failed, was dropped or stopped.
    const dropped = keeps.mintWarm("c1", "landing-4", key);
    expect(await send(pod("p4", "four"), dropped.stage!)).toContain(WARM_SENT);
    keeps.forget(dropped.read, dropped.stage);
    expect(keeps.settle("c1", "landing-4", false)).toEqual({ published: 0, discarded: 1 });
    // Its check failed: nothing is sent, so nothing is kept even where its landing is settled as landed.
    const failed = keeps.mintWarm("c1", "landing-5", key);
    expect(await send(pod("p5", "five", "2"), failed.stage!)).toBe("[afk] the check failed, so nothing is sent to start from warm\n");
    keeps.forget(failed.read, failed.stage);
    expect(keeps.settle("c1", "landing-5", true)).toEqual({ published: 0, discarded: 0 });
    // Another client settling the same landing's name publishes nothing of this one.
    const other = keeps.mintWarm("c1", "landing-6", key);
    await send(pod("p6", "six"), other.stage!);
    keeps.forget(other.read, other.stage);
    expect(keeps.settle("c2", "landing-6", true)).toEqual({ published: 0, discarded: 0 });
    expect(readFileSync(keeps.kept(key), "utf8")).toBe(before);
  });

  it("lets go of a stage nobody settled, as after the hub restarted and forgot it", () => {
    const staged = path.join(dir, "store", "staged").concat("/");
    const left = keeps.mintWarm("c1", "landing-7", key);
    writeFileSync(`${staged}x-${key}.tar`, "x");
    keeps.forget(left.read, left.stage);
    // The instant comes from the file's own time, which the real clock stamps and a moved Date never reaches (AFK-10861).
    keeps.sweep(statSync(`${staged}x-${key}.tar`).mtimeMs + KEEP_STAGE_TTL_MS + 60_000);
    expect(existsSync(`${staged}x-${key}.tar`)).toBe(false);
    // Unsettled, the landing-6 stage above went too, and the kept copy stands.
    expect(existsSync(keeps.kept(key))).toBe(true);
  });

  it("restores nothing half-sent: a fetch cut short leaves the check cold", async () => {
    const root = pod("p8", null);
    expect(await restore(root, "z".repeat(32))).toContain("short");
    expect(existsSync(`${root}work/node_modules/.cache/tsc`)).toBe(false);
  });
});

describe("the agent's warm tokens (AFK-13247)", () => {
  const agentWith = (dir: string | null) => new Agent({ ...cfg, keepDir: dir ?? "" }, {} as never);

  it("reads only a copy kept for its client and key, and stages under its landing", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-warmfor-"));
    try {
      const a = agentWith(dir);
      expect(a.warmFor(client, { ...args, warm: undefined })).toEqual({ tokens: null, note: null });
      const cold = a.warmFor(client, args);
      expect(cold.tokens?.read).toBeNull();
      expect(cold.tokens?.stage).toBeTruthy();
      expect(cold.note).toBe("[afk] the check starts cold: no landed landing's run of it has left a warm copy for its inputs yet");
      writeFileSync(a.keeps!.kept(warmKey("c1", warm)), "kept");
      const later = a.warmFor(client, { ...args, warm: { ...warm, landing: "landing-2" } });
      expect(later.tokens?.read).toBeTruthy();
      expect(later.note).toBeNull();
      // Another client's check of the same product, repo and inputs reads none of it.
      expect(a.warmFor({ ...client, id: "c2" }, { ...args, clientId: "c2" }).tokens?.read).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts cold, saying why, with no disk or a warm copy the hub couldn't have asked", () => {
    expect(agentWith(null).warmFor(client, args)).toEqual({ tokens: null, note: "[afk] the check starts cold: this cell's agent has no disk to keep its warm copy on" });
    const dir = mkdtempSync(path.join(tmpdir(), "afk-warmfor-"));
    try {
      expect(agentWith(dir).warmFor(client, { ...args, warm: { ...warm, paths: ["/etc"] } })).toEqual({ tokens: null, note: "[afk] the check starts cold: a warm path is not a path in the checkout or under /cache" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the agent's check task that starts warm (AFK-13247)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-warm-check-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const task: CheckArgs = { ...args, setup: null };

  const status = (check: number | null, warmOut: "running" | "done" | null, phase = "Running") => ({
    status: {
      phase,
      containerStatuses: [
        ...(check === null ? [] : [{ name: "check", state: { terminated: { exitCode: check, reason: check === 0 ? "Completed" : "Error" } } }]),
        ...(warmOut ? [{ name: "warm-out", state: warmOut === "running" ? { running: {} } : { terminated: { exitCode: 0 } } }] : []),
      ],
    },
  });
  const post = (port: number, route: string, body: Buffer) =>
    new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: route, method: "POST", headers: { "content-length": body.length } }, (res: IncomingMessage) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      req.end(body);
    });

  async function agentWith(pod: (looks: number) => Record<string, any>, created: (pod: Record<string, any>, port: number) => void, logs: Record<string, string>) {
    let looks = 0;
    let port = 0;
    const kube = {
      create: async (_p: string, body: Record<string, any>) => {
        if (body.kind === "Pod") created(body, port);
        return body;
      },
      get: async (p: string) => (p.endsWith("/pods/afk-check-0a1b2c3d") ? pod(++looks) : null),
      text: async (p: string) => logs[/container=([a-z-]+)/.exec(p)?.[1] ?? ""] ?? "",
      remove: async () => {},
      list: async () => [],
    } as unknown as Kube;
    const agent = new Agent({ ...cfg, keepDir: dir }, kube);
    agent.served.set(client.id, client);
    const server = agent.treeForwarder(0);
    await new Promise<void>((r) => (server.listening ? r() : server.once("listening", () => r())));
    port = (server.address() as AddressInfo).port;
    return { agent, server };
  }

  it("runs the pod on past its check until warm-out has sent, says so, and keeps it once the landing is published", async () => {
    let sent: Promise<number> | null = null;
    let arrived = false;
    const { agent, server } = await agentWith(
      (looks) => (looks < 4 || !arrived ? status(arrived ? 0 : null, "running") : status(0, "done", "Succeeded")),
      (pod, port) => {
        const url = String(pod.spec.containers.find((c: any) => c.name === "warm-out").env.find((e: any) => e.name === "KEEP_URL").value);
        sent = post(port, `/keeps/${url.split("/").at(-1)}`, Buffer.from("a tar")).finally(() => (arrived = true));
      },
      { check: "typecheck: tsconfig.lib.json passed\n", "warm-out": `${WARM_SENT}\n` },
    );
    try {
      const r = await agent.check(task);
      expect(await sent).toBe(200);
      expect(r.check?.code).toBe(0);
      // Why it started cold before the check's own words, and what warm-out said after them.
      expect(r.check?.output.split("\n").filter(Boolean)).toEqual(["[afk] the check starts cold: no landed landing's run of it has left a warm copy for its inputs yet", "typecheck: tsconfig.lib.json passed", WARM_SENT]);
      // Its tokens are spent once the task ends, and what it sent waits for its landing.
      expect(agent.keeps!.stages.size).toBe(0);
      expect(existsSync(agent.keeps!.kept(warmKey("c1", warm)))).toBe(false);
      expect(await agent.checkKeep({ clientId: "c1", landing: "landing-1", publish: true })).toMatchObject({ published: 1 });
      expect(readFileSync(agent.keeps!.kept(warmKey("c1", warm)), "utf8")).toBe("a tar");
    } finally {
      server.close();
    }
  });

  it("starts the next landing's check from that copy, and says so before the check's own words", async () => {
    const made: Record<string, any>[] = [];
    const { agent, server } = await agentWith(
      () => status(0, "done", "Succeeded"),
      (pod) => made.push(pod),
      { "warm-in": `${WARM_RESTORED}\n`, check: "typecheck: tsconfig.lib.json passed\n", "warm-out": `${WARM_SENT}\n` },
    );
    try {
      const r = await agent.check({ ...task, warm: { ...warm, landing: "landing-2" } });
      expect(names(made[0].spec.initContainers)).toContain("warm-in");
      expect(r.check?.output.split("\n").filter(Boolean)).toEqual([WARM_RESTORED, "typecheck: tsconfig.lib.json passed", WARM_SENT]);
      expect(agent.keeps!.reads.size).toBe(0);
    } finally {
      server.close();
    }
  });

  it("waits on warm-out after a check that passed, until it has ended", async () => {
    let looks = 0;
    const { agent, server } = await agentWith(
      (n) => ((looks = n) < 6 ? status(0, "running") : status(0, "done", "Succeeded")),
      () => {},
      {},
    );
    try {
      const r = await agent.check({ ...task, warm: { ...warm, landing: "landing-8" } });
      expect(r.check?.code).toBe(0);
      expect(looks).toBeGreaterThanOrEqual(6);
    } finally {
      server.close();
    }
  });

  it("doesn't wait on warm-out once the check ended other than 0", async () => {
    const { agent, server } = await agentWith(
      () => status(1, "running"),
      () => {},
      {},
    );
    try {
      const started = Date.now();
      const r = await agent.check({ ...task, warm: { ...warm, landing: "landing-9" } });
      expect(Date.now() - started).toBeLessThan(250);
      expect(r.check?.code).toBe(1);
    } finally {
      server.close();
    }
  });
});
