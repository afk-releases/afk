import { execFile, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CheckArgs } from "../src/lib/cells/types.ts";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

/**
 * What a cell keeps of a check's setup (AFK-4099): the pod's two
 * containers, their scripts run for real against the agent's own store,
 * the key that keeps clients, products and repos apart, and the store's
 * tokens, stages and settling.
 */

const { Agent, Keeps, checkPod, keepBack, keepFetchScript, keepKey, keepMostOf, keepStageScript, ranFor, readConfig, KEEP_RESTORED } = await import("./agent.mts");
const { KEEP_MAX_BYTES } = await import("./templates.mts");
const sh = promisify(execFile);

const ENV = { CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" };
const cfg = readConfig(ENV);
const client = { id: "c1", slug: "acme", name: "Acme" };
const keep = { product: "shop", repo: "app", paths: ["node_modules", "/cache/tool"], inputs: "i".repeat(64), landing: "landing-1" };
const args: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "pnpm test",
  setup: "set -e\npnpm install --frozen-lockfile",
  setupImage: "node:24",
  env: { CI: "1" },
  memoryBytes: 512 * 1024 ** 2,
  cpuMillis: null,
  setupMemoryBytes: 512 * 1024 ** 2,
  setupCpuMillis: null,
  timeoutMs: 60_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
  keep,
};
const READ = "r".repeat(32);
const STAGE = "s".repeat(32);
const DIGEST = `sha256:${"d".repeat(64)}`;

describe("a check pod that keeps setup's work (AFK-4099)", () => {
  const names = (pod: Record<string, any>) => pod.spec.initContainers.map((c: any) => c.name);

  it("restores a kept copy before setup, on its read token, into the pod's own volumes", () => {
    const pod = checkPod(cfg, client, args, { net: null, gatewayCa: null, handBack: null, keep: { read: READ, stage: null } });
    expect(names(pod)).toEqual(["tree", "keep-fetch", "setup"]);
    const fetch = pod.spec.initContainers[1];
    expect(fetch.command[2]).toContain(`http://afk-cell-agent.afk-cell-fixture.svc:8082/keeps/${READ}`);
    expect(fetch.volumeMounts.map((m: any) => m.mountPath)).toEqual(["/work", "/cache", "/scratch"]);
    expect(fetch.securityContext).toEqual({ allowPrivilegeEscalation: false });
    // Nothing is shared between pods: /work and /cache are the pod's own, filled from the copy.
    for (const v of ["work", "cache"]) expect(pod.spec.volumes.find((x: any) => x.name === v)).toEqual({ name: v, emptyDir: {} });
    expect(pod.spec.volumes.some((v: any) => v.persistentVolumeClaim || v.hostPath)).toBe(false);
    // The check never holds a keep's token.
    expect(JSON.stringify(pod.spec.containers)).not.toContain(READ);
  });

  it("stages what setup made straight after setup, before the check, on its stage token", () => {
    const pod = checkPod(cfg, client, args, { net: null, gatewayCa: null, handBack: null, keep: { read: null, stage: STAGE } });
    expect(names(pod)).toEqual(["tree", "setup", "keep-stage"]);
    expect(pod.spec.initContainers[2].command[2]).toContain(`/keeps/${STAGE}`);
    expect(JSON.stringify(pod.spec.containers)).not.toContain(STAGE);
  });

  it("is today's pod with no keep, or no setup", () => {
    expect(names(checkPod(cfg, client, args))).toEqual(["tree", "setup"]);
    expect(names(checkPod(cfg, client, { ...args, setup: null }, { net: null, gatewayCa: null, handBack: null, keep: { read: READ, stage: null } }))).toEqual(["tree"]);
  });

  it("refuses a token that isn't one, and a path outside the checkout and /cache", () => {
    expect(() => checkPod(cfg, client, args, { net: null, gatewayCa: null, handBack: null, keep: { read: "../x", stage: null } })).toThrow("a keep's token is not a token");
    expect(() => checkPod(cfg, client, args, { net: null, gatewayCa: null, handBack: null, keep: { read: undefined as unknown as string, stage: null } })).toThrow("a keep's token is not a token");
    for (const p of ["../etc", "/etc/passwd", "a/../../b", "/cache/../x", "a b"]) {
      expect(() => checkPod(cfg, client, { ...args, keep: { ...keep, paths: [p] } }, { net: null, gatewayCa: null, handBack: null, keep: { read: READ, stage: null } })).toThrow("is not a path a check keeps");
    }
  });
});

describe("a keep's key (AFK-4099)", () => {
  const base = keepKey("c1", keep, DIGEST);

  it("differs for another client, product, repo, lockfile reading, image or paths", () => {
    const others = [
      keepKey("c2", keep, DIGEST),
      keepKey("c1", { ...keep, product: "shop2" }, DIGEST),
      keepKey("c1", { ...keep, repo: "api" }, DIGEST),
      keepKey("c1", { ...keep, inputs: "j".repeat(64) }, DIGEST),
      keepKey("c1", keep, `sha256:${"e".repeat(64)}`),
      keepKey("c1", { ...keep, paths: ["node_modules"] }, DIGEST),
    ];
    expect(new Set([base, ...others]).size).toBe(7);
    // A product and repo can't be run together to read as another's.
    expect(keepKey("c1", { ...keep, product: "a", repo: "b-c" }, DIGEST)).not.toBe(keepKey("c1", { ...keep, product: "a-b", repo: "c" }, DIGEST));
    expect(keepKey("c1", { ...keep, product: "a", repo: 'b","c' }, DIGEST)).not.toBe(keepKey("c1", { ...keep, product: 'a","b', repo: "c" }, DIGEST));
  });

  it("is the same for the same inputs", () => {
    expect(keepKey("c1", { ...keep, landing: "another" } as typeof keep, DIGEST)).toBe(base);
  });
});

describe("the agent's keeps (AFK-4099)", () => {
  let dir: string;
  let keeps: InstanceType<typeof Keeps>;
  let server: Server;
  let port: number;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-keeps-"));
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

  const get = (token: string) =>
    new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
      request({ host: "127.0.0.1", port, path: `/keeps/${token}` }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks) }));
      })
        .on("error", reject)
        .end();
    });
  const post = (token: string, body: Buffer, length = body.length) =>
    new Promise<number>((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port, path: `/keeps/${token}`, method: "POST", headers: { "content-length": length } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode!));
      });
      r.on("error", () => resolve(0));
      // One that says more than it sends is cut short, as a pod that dies mid-send.
      if (length > body.length) r.write(body, () => setTimeout(() => r.destroy(), 50));
      else r.end(body);
    });
  /** A pod's root: /work, /cache and /scratch, as its volumes are. */
  const pod = (name: string) => {
    const root = path.join(dir, name) + "/";
    for (const d of ["work", "cache", "scratch"]) mkdirSync(root + d, { recursive: true });
    return root;
  };

  it("stages what setup made, publishes it once its landing lands, and a later pod restores it whole", async () => {
    const key = keepKey("c1", keep, DIGEST);
    const stage = keeps.mintStage("c1", "landing-1", key)!;
    expect(stage).toBeTruthy();
    // Only one pod stages a key at a time.
    expect(keeps.mintStage("c1", "landing-1", key)).toBeNull();
    const first = pod("first");
    mkdirSync(`${first}work/node_modules/.pnpm/pkg`, { recursive: true });
    writeFileSync(`${first}work/node_modules/.pnpm/pkg/index.js`, "module.exports = 1;\n");
    mkdirSync(`${first}cache/tool`, { recursive: true });
    writeFileSync(`${first}cache/tool/bin`, "tool\n");
    const sent = await sh("sh", ["-c", keepStageScript(`http://127.0.0.1:${port}/keeps/${stage}`, ["work/node_modules", "cache/tool"], first)]);
    expect(sent.stdout).toContain("sent what setup made, to be kept once this landing lands");
    expect(keepBack({ tokens: { read: null, stage }, note: null }, null, "", keeps)).toEqual({ restored: false, staged: true, note: null });
    keeps.forget(stage);
    // Staged, it is nobody's to read yet.
    expect(keeps.has(key)).toEqual({ kept: false, staged: true });
    expect(keeps.settle("c2", "landing-1", true)).toEqual({ published: 0, discarded: 0 });
    expect(keeps.settle("c1", "landing-1", true)).toEqual({ published: 1, discarded: 0 });
    expect(keeps.has(key)).toEqual({ kept: true, staged: false });

    // Two pods of one landing restore it at once.
    const [a, b] = [pod("a"), pod("b")];
    const [ra, rb] = [keeps.mintRead(key), keeps.mintRead(key)];
    const out = await Promise.all([a, b].map((root, i) => sh("sh", ["-c", keepFetchScript(`http://127.0.0.1:${port}/keeps/${[ra, rb][i]}`, ["work/node_modules", "cache/tool"], root)])));
    for (const [i, root] of [a, b].entries()) {
      expect(out[i].stdout).toContain(KEEP_RESTORED);
      expect(readFileSync(`${root}work/node_modules/.pnpm/pkg/index.js`, "utf8")).toBe("module.exports = 1;\n");
      expect(readFileSync(`${root}cache/tool/bin`, "utf8")).toBe("tool\n");
    }
  });

  it("reads only on a read token, and stages only on a stage token", async () => {
    const key = keepKey("c1", keep, DIGEST);
    const read = keeps.mintRead(key);
    expect(await post(read, Buffer.from("x"))).toBe(404);
    const other = keepKey("c1", { ...keep, repo: "api" }, DIGEST);
    const stage = keeps.mintStage("c1", "landing-2", other)!;
    expect((await get(stage)).status).toBe(404);
    expect((await get("n".repeat(32))).status).toBe(404);
    // Another repo's key is nothing this key's token reads.
    expect(keeps.has(other).kept).toBe(false);
    keeps.forget(read, stage);
    expect((await get(read)).status).toBe(404);
  });

  it("keeps nothing cut short or past the length it said, and discards a landing that didn't land", async () => {
    const key = keepKey("c1", { ...keep, inputs: "k".repeat(64) }, DIGEST);
    const short = keeps.mintStage("c1", "landing-3", key)!;
    expect(await post(short, Buffer.from("abc"), 10)).not.toBe(200);
    expect(keeps.stages.get(short)!.done).toBe(false);
    keeps.forget(short);
    const whole = keeps.mintStage("c1", "landing-3", key)!;
    expect(await post(whole, Buffer.from("abc"))).toBe(200);
    keeps.forget(whole);
    expect(keeps.settle("c1", "landing-3", false)).toEqual({ published: 0, discarded: 1 });
    expect(keeps.has(key)).toEqual({ kept: false, staged: false });
    // The client gives up without waiting for the answer, so the agent may still be closing the `.part`.
    await vi.waitFor(() => expect(parts()).toEqual([]));
  });

  /** A pod's upload driven by hand, so a test can cut it at a point a socket can't hit for sure, and the answers it was given. */
  const upload = (token: string, length: number) => {
    const req = Object.assign(new PassThrough(), { headers: { "content-length": String(length) } });
    const answers: number[] = [];
    let ended: () => void = () => {};
    const done = new Promise<void>((r) => (ended = r));
    // headersSent stays false, so every answer the agent tries is counted.
    const res = { headersSent: false, writeHead: (code: number) => answers.push(code), end: () => ended() };
    keeps.receive(token, req as never, res as never);
    return { req, answers, done };
  };
  const parts = () => readdirSync(path.join(dir, "store", "staged")).filter((f) => f.endsWith(".part"));

  it("leaves no .part from an upload cut before its file has opened (AFK-6884)", async () => {
    const key = keepKey("c1", { ...keep, inputs: "q".repeat(64) }, DIGEST);
    const token = keeps.mintStage("c1", "landing-8", key)!;
    const { req, answers, done } = upload(token, 10);
    // Synchronously after receive: the write stream's open hasn't completed.
    req.emit("aborted");
    await done;
    expect(answers).toEqual([400]);
    // Long enough for an open still in flight to have created its file.
    await new Promise((r) => setTimeout(r, 50));
    expect(parts()).toEqual([]);
    keeps.forget(token);
  });

  it("answers an over-long upload once, however many chunks and events follow (AFK-6884)", async () => {
    const key = keepKey("c1", { ...keep, inputs: "r".repeat(64) }, DIGEST);
    const token = keeps.mintStage("c1", "landing-9", key)!;
    const { req, answers, done } = upload(token, 2);
    req.emit("data", Buffer.from("abc"));
    req.emit("data", Buffer.from("def"));
    req.emit("aborted");
    await done;
    await new Promise((r) => setTimeout(r, 50));
    expect(answers).toEqual([400]);
    expect(keeps.stages.get(token)!.done).toBe(false);
    expect(parts()).toEqual([]);
    keeps.forget(token);
  });

  it("frees a key once its staging pod has gone, whether or not its landing settled what it staged (AFK-4586)", async () => {
    const key = keepKey("c1", { ...keep, inputs: "l".repeat(64) }, DIGEST);
    // A pod stages the whole copy, then is lost or stopped: its landing never settles it.
    const lost = keeps.mintStage("c1", "landing-4", key)!;
    expect(await post(lost, Buffer.from("abc"))).toBe(200);
    expect(keeps.mintStage("c1", "landing-5", key)).toBeNull();
    keeps.forget(lost);
    expect(keeps.has(key)).toEqual({ kept: false, staged: true });
    // The next landing's check stages the key at once, and its own copy is the one its landing settles.
    const next = keeps.mintStage("c1", "landing-5", key)!;
    expect(next).toBeTruthy();
    expect(await post(next, Buffer.from("abcd"))).toBe(200);
    keeps.forget(next);
    expect(keeps.settle("c1", "landing-5", true)).toEqual({ published: 1, discarded: 0 });
    expect(readFileSync(keeps.kept(key), "utf8")).toBe("abcd");
    expect(keeps.settle("c1", "landing-4", false)).toEqual({ published: 0, discarded: 1 });
  });

  it("frees a key an agent that restarted finds staged and unsettled (AFK-4586)", async () => {
    const key = keepKey("c1", { ...keep, inputs: "m".repeat(64) }, DIGEST);
    const before = keeps.mintStage("c1", "landing-6", key)!;
    expect(await post(before, Buffer.from("abc"))).toBe(200);
    // A new life over the same disk: the copy is still staged under its landing, and no pod is staging the key.
    const after = new Keeps(path.join(dir, "store"), 10 * 1024 ** 2);
    expect(after.has(key)).toEqual({ kept: false, staged: true });
    expect(after.mintStage("c1", "landing-7", key)).toBeTruthy();
    expect(after.settle("c1", "landing-6", false)).toEqual({ published: 0, discarded: 1 });
    keeps.forget(before);
  });

  it("a fetch that doesn't arrive whole leaves nothing half-restored", async () => {
    const root = pod("broken");
    mkdirSync(`${root}work/node_modules`, { recursive: true });
    const r = await sh("sh", ["-c", keepFetchScript(`http://127.0.0.1:${port}/keeps/${"z".repeat(32)}`, ["work/node_modules"], root)]);
    expect(r.stdout).toContain("didn't arrive whole");
    expect(existsSync(`${root}work/node_modules`)).toBe(false);
  });

  it("lets go of stages nobody settled, and trims the least lately read past its share", () => {
    const k1 = keepKey("c9", keep, DIGEST);
    const staged = path.join(dir, "store", "staged", `x-${k1}.tar`);
    writeFileSync(staged, "x");
    // Both instants come from the files' own times, which the real clock
    // stamps and a moved Date never reaches (AFK-10861).
    keeps.sweep(statSync(staged).mtimeMs + 7 * 3_600_000);
    expect(keeps.has(k1).staged).toBe(false);
    const small = new Keeps(path.join(dir, "small"), 5);
    writeFileSync(small.kept("old"), "aaa");
    writeFileSync(small.kept("new"), "bbb");
    const past = new Date(statSync(small.kept("new")).atimeMs - 60_000);
    utimesSync(small.kept("old"), past, past);
    small.trim();
    expect(existsSync(small.kept("new"))).toBe(true);
    expect(existsSync(small.kept("old"))).toBe(false);
  });

  it("holds one kept copy to `keeps.most`, and never past the share of the disk the copies hold (AFK-8992)", async () => {
    expect(keepMostOf(8 * 1024 ** 3, 22 * 1024 ** 3)).toBe(8 * 1024 ** 3);
    expect(keepMostOf(8 * 1024 ** 3, 5 * 1024 ** 3)).toBe(5 * 1024 ** 3);
    // Unset, the default; past the share it was given, the share.
    expect(new Keeps(path.join(dir, "most-default")).mostBytes).toBe(Math.min(KEEP_MAX_BYTES, new Keeps(path.join(dir, "most-default")).shareBytes()));
    expect(new Keeps(path.join(dir, "most-capped"), 1024, 4096).mostBytes).toBe(1024);
    expect(new Keeps(path.join(dir, "most-under"), 4096, 1024).mostBytes).toBe(1024);
    // The suite's own keeps hold 10 MiB, so a stage that says more is refused before it sends.
    const key = keepKey("c1", { ...keep, inputs: "m".repeat(64) }, DIGEST);
    const stage = keeps.mintStage("c1", "landing-most", key)!;
    const { answers, done } = upload(stage, keeps.mostBytes + 1);
    await done;
    expect(answers).toEqual([413]);
    keeps.forget(stage);
  });
});

describe("the agent's check keep (AFK-4099)", () => {
  const agentWith = (dir: string | null, digest: string | null) => {
    const a = new Agent({ ...cfg, keepDir: dir ?? "" }, {} as never);
    a.zotDigest = async () => digest;
    return a;
  };

  it("pins setup to the digest it keys by, reads where a copy is kept, and stages only for a landing", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-keepfor-"));
    try {
      const a = agentWith(dir, DIGEST);
      const first = await a.keepFor(client, args);
      expect(first.args.setupImage).toBe(`zot.fixture.test/mirror/docker.io/library/node@${DIGEST}`);
      expect(first.tokens?.read).toBeNull();
      expect(first.tokens?.stage).toBeTruthy();
      // A scheduled check, or a record run, stages nothing.
      const { landing: _, ...noLanding } = keep;
      expect((await a.keepFor(client, { ...args, keep: noLanding })).tokens).toEqual({ read: null, stage: null });
      writeFileSync(a.keeps!.kept(keepKey("c1", keep, DIGEST)), "kept");
      const later = await a.keepFor(client, args);
      expect(later.tokens?.read).toBeTruthy();
      expect(later.tokens?.stage).toBeNull();
      // Another client's check with the same product and repo reads none of it.
      expect((await a.keepFor({ ...client, id: "c2" }, { ...args, clientId: "c2" })).tokens?.read).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps nothing with no disk, or no digest", async () => {
    expect((await agentWith(null, DIGEST).keepFor(client, args)).note).toBe("this cell's agent has no disk to keep it on");
    const dir = mkdtempSync(path.join(tmpdir(), "afk-keepfor-"));
    try {
      const none = await agentWith(dir, null).keepFor(client, args);
      expect(none.tokens).toBeNull();
      expect(none.args.setupImage).toBe("node:24");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads how long setup ran", () => {
    const pod = { status: { initContainerStatuses: [{ name: "setup", state: { terminated: { startedAt: "2026-10-31T10:00:00Z", finishedAt: "2026-10-31T10:00:41Z", exitCode: 0 } } }] } };
    expect(ranFor(pod, "setup")).toBe(41_000);
    expect(ranFor(pod, "check")).toBeNull();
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

describe.skipIf(!helm)("the cell chart's disk for keeps (AFK-4099)", () => {
  const render = (values: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-keeps-chart-"));
    try {
      cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
      stampStandIn(path.join(dir, "c"));
      writeFileSync(path.join(dir, "v.yaml"), values);
      return helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-fixture", "-f", path.join(dir, "v.yaml"), "--set", "part=cell"]).split(/\n---\n/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const base = "name: fixture\nhub: { machines: https://m.example.test, join: https://j.example.test }\nzot: { hostname: zot.fixture.example.test }\n";

  it("gives the agent alone a disk, and names it to the agent", () => {
    const docs = render(base);
    const claim = docs.find((d) => d.includes("kind: PersistentVolumeClaim\n") && d.includes("name: afk-cell-keeps"))!;
    expect(claim).toContain("storage: 32Gi");
    expect(claim).toContain("storageClassName: managed-csi");
    const agent = docs.find((d) => d.includes("kind: Deployment\n") && d.includes("\n  name: afk-cell-agent\n"))!;
    expect(agent).toContain("CELL_KEEP_DIR, value: /keeps");
    expect(agent).toContain("claimName: afk-cell-keeps");
    // No other workload mounts it.
    expect(docs.filter((d) => d.includes("claimName: afk-cell-keeps"))).toHaveLength(1);
  });

  it("names one kept copy's most to the agent, as `keeps.most` gives it (AFK-8992)", () => {
    const agent = (docs: string[]) => docs.find((d) => d.includes("kind: Deployment\n") && d.includes("\n  name: afk-cell-agent\n"))!;
    expect(agent(render(base))).toContain('CELL_KEEP_MOST, value: "8Gi"');
    expect(agent(render(`${base}keeps: { storage: 32Gi, most: 2Gi }\n`))).toContain('CELL_KEEP_MOST, value: "2Gi"');
    // A self-upgrade's old values name none: the agent takes its own default.
    expect(agent(render(`${base}keeps: { storage: 32Gi, most: null }\n`))).not.toContain("CELL_KEEP_MOST");
    expect(readConfig({ ...ENV, CELL_KEEP_MOST: "2Gi" }).keepMost).toBe(2 * 1024 ** 3);
    expect(readConfig(ENV).keepMost).toBe(KEEP_MAX_BYTES);
  });

  it("gives none, and the agent keeps nothing, where storage is empty", () => {
    const docs = render(`${base}keeps: { storage: "" }\n`);
    // The agent's own source, in its ConfigMap, names both; nothing the chart makes does.
    const made = docs.filter((d) => !d.includes("kind: ConfigMap\n"));
    expect(made.some((d) => d.includes("afk-cell-keeps"))).toBe(false);
    expect(made.some((d) => d.includes("CELL_KEEP_DIR"))).toBe(false);
  });
});
