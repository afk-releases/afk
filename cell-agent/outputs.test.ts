import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CheckArgs, CheckOutputs } from "../src/lib/cells/types.ts";

/**
 * What a run's checks keep for each other in a cell (AFK-4127): the pod's
 * `keep-out` beside the check and `keep-in` after setup, their scripts run
 * for real against the agent's own store, the check never holding a token
 * that writes, the key that keeps clients, products, repos and runs apart,
 * and a run's outputs discarded as the hub settles it, whatever its end.
 */

const { Agent, Keeps, checkPod, outputsBack, readConfig } = await import("./agent.mts");
const { KEEP_OUT_SCRIPT, OUTPUT_SENT, outputKey, outputsInScript } = await import("./templates.mts");
const sh = promisify(execFile);

const cfg = readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" });
const client = { id: "c1", slug: "acme", name: "Acme" };
const GROUP = "a".repeat(24);
const build: CheckOutputs = { product: "shop", repo: "app", group: GROUP, check: "build", keep: [".next/standalone", "/cache/pool"], needs: [] };
const test: CheckOutputs = { product: "shop", repo: "app", group: GROUP, check: "test", keep: [], needs: [{ check: "build", paths: [".next/standalone", "/cache/pool"] }] };
const args = (outputs: CheckOutputs): CheckArgs => ({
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
  services: [{ name: "db", image: "postgres:16", command: null, env: {}, files: [], aliases: [], ports: [5432], health: null, memoryBytes: 1, cpuMillis: null }],
  tree: "t".repeat(32),
  repos: [],
  outputs,
});
const STAGE = "s".repeat(32);
const READ = "r".repeat(32);

describe("a check pod that keeps paths for the checks that need it (AFK-4127)", () => {
  const pod = checkPod(cfg, client, args(build), { net: null, gatewayCa: null, handBack: null, keep: null, outputs: { stage: STAGE, reads: [] } });
  const check = pod.spec.containers.find((c: any) => c.name === "check");
  const out = pod.spec.containers.find((c: any) => c.name === "keep-out");

  it("sends them from a container beside the check, which alone holds the stage token", () => {
    expect(pod.spec.containers.map((c: any) => c.name)).toEqual(["check", "keep-out"]);
    expect(out.env).toContainEqual({ name: "KEEP_URL", value: `http://afk-cell-agent.afk-cell-fixture.svc:8082/keeps/${STAGE}` });
    expect(out.env).toContainEqual({ name: "KEEP_PATHS", value: JSON.stringify(["work/.next/standalone", "cache/pool"]) });
    // The check's own container holds no token or credential that writes a keep.
    expect(JSON.stringify(check)).not.toContain(STAGE);
    expect(JSON.stringify(pod.spec.initContainers)).not.toContain(STAGE);
    expect(check.env.some((e: any) => /KEEP|TOKEN/.test(e.name) || e.valueFrom)).toBe(false);
    expect(pod.spec.automountServiceAccountToken).toBe(false);
  });

  it("has the check say how it ended, and reads what it made read-only", () => {
    expect(check.command[2]).toContain("/afk-hand-back/code");
    expect(out.volumeMounts).toEqual([
      { name: "work", mountPath: "/work", readOnly: true },
      { name: "cache", mountPath: "/cache", readOnly: true },
      { name: "scratch", mountPath: "/scratch" },
      { name: "hand-back-state", mountPath: "/afk-hand-back", readOnly: true },
    ]);
    // No hand-back is made for it: nothing of the check's goes back to land.
    expect(pod.spec.volumes.some((v: any) => v.name === "hand-back")).toBe(false);
  });

  it("unpacks what its needs kept after setup and before the services and the check, on read tokens the check never holds", () => {
    const needer = checkPod(cfg, client, args(test), { net: null, gatewayCa: null, handBack: null, keep: null, outputs: { stage: null, reads: [{ check: "build", token: READ, paths: test.needs[0].paths }] } });
    expect(needer.spec.initContainers.map((c: any) => c.name)).toEqual(["tree", "setup", "keep-in", "svc-db"]);
    expect(needer.spec.initContainers[2].command[2]).toContain(`/keeps/${READ}`);
    expect(JSON.stringify(needer.spec.containers)).not.toContain(READ);
    expect(needer.spec.containers.map((c: any) => c.name)).toEqual(["check"]);
  });

  it("is today's pod without outputs, and refuses a token or a path it can't take", () => {
    const plain = checkPod(cfg, client, { ...args(build), outputs: undefined });
    expect(plain.spec.containers.map((c: any) => c.name)).toEqual(["check"]);
    expect(plain.spec.containers[0].command.slice(3)).toEqual(["check", "pnpm test"]);
    expect(() => checkPod(cfg, client, args(build), { net: null, gatewayCa: null, handBack: null, keep: null, outputs: { stage: "../x", reads: [] } })).toThrow("a kept output's token is not a token");
    expect(() => checkPod(cfg, client, args(build), { net: null, gatewayCa: null, handBack: null, keep: null, outputs: { stage: undefined as unknown as string, reads: [] } })).toThrow("a kept output's token is not a token");
    expect(() => checkPod(cfg, client, args({ ...build, keep: ["../etc"] }), { net: null, gatewayCa: null, handBack: null, keep: null, outputs: { stage: STAGE, reads: [] } })).toThrow("is not a path a check keeps");
  });
});

describe("what a check keeps is filed for its run alone (AFK-4127)", () => {
  it("differs for another client, product, repo, run or check", () => {
    const base = outputKey("c1", build, "build");
    const others = [
      outputKey("c2", build, "build"),
      outputKey("c1", { ...build, product: "shop2" }, "build"),
      outputKey("c1", { ...build, repo: "api" }, "build"),
      outputKey("c1", { ...build, group: "b".repeat(24) }, "build"),
      outputKey("c1", build, "pool"),
    ];
    expect(new Set([base, ...others]).size).toBe(6);
  });

  const agentWith = (dir: string) => new Agent({ ...cfg, keepDir: dir }, {} as never);

  it("gives a needing pod read tokens only where its own client, product, repo and run kept it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-outputs-"));
    try {
      const a = agentWith(dir);
      // Nothing kept yet: the check can't run, and its pod is never made.
      expect((await a.outputsFor(client, args(test))).error).toContain("what build keeps (.next/standalone, /cache/pool) isn't in its cell for this run of the checks");
      const made = (await a.outputsFor(client, args(build)));
      expect(made.tokens!.stage).toBeTruthy();
      writeFileSync(made.file!, "kept");
      expect((await a.outputsFor(client, args(test))).tokens!.reads.map((r) => r.check)).toEqual(["build"]);
      // Another client, another product of the client, another repo of the product, another run: none reads it.
      expect((await a.outputsFor({ ...client, id: "c2" }, { ...args(test), clientId: "c2" })).error).toContain("isn't in its cell");
      expect((await a.outputsFor(client, args({ ...test, product: "shop2" }))).error).toContain("isn't in its cell");
      expect((await a.outputsFor(client, args({ ...test, repo: "api" }))).error).toContain("isn't in its cell");
      expect((await a.outputsFor(client, args({ ...test, group: "b".repeat(24) }))).error).toContain("isn't in its cell");
      // A retry's pod finds it sent, and sends nothing again.
      expect((await a.outputsFor(client, args(build))).tokens!.stage).toBeNull();
      expect(outputsBack(made.file!, "")).toEqual({ sent: true, note: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses with no disk, or a group or name the hub never mints", async () => {
    expect((await new Agent({ ...cfg, keepDir: "" }, {} as never).outputsFor(client, args(build))).error).toContain("no disk to keep a check's paths on");
    const dir = mkdtempSync(path.join(tmpdir(), "afk-outputs-"));
    try {
      expect((await agentWith(dir).outputsFor(client, args({ ...build, group: "../x" }))).error).toBe("a run's group is not one the hub mints");
      expect((await agentWith(dir).outputsFor(client, args({ ...build, check: "a b" }))).error).toBe("a check's name is not one a checks file takes");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("keep-out and keep-in, run for real against the agent's store (AFK-4127)", () => {
  let dir: string;
  let keeps: InstanceType<typeof Keeps>;
  let server: Server;
  let port: number;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-outputs-run-"));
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

  const podRoot = (name: string) => {
    const root = path.join(dir, name) + "/";
    for (const d of ["work", "cache", "scratch", "state"]) mkdirSync(root + d, { recursive: true });
    return root;
  };
  const keepOut = (root: string, token: string, archived: string[]) =>
    sh("node", ["-e", KEEP_OUT_SCRIPT], { cwd: root, env: { ...process.env, KEEP_CODE: `${root}state/code`, KEEP_PATHS: JSON.stringify(archived), KEEP_FILE: `${root}scratch/out.tar`, KEEP_URL: `http://127.0.0.1:${port}/keeps/${token}`, KEEP_ROOT: root } });
  const ARCHIVED = ["work/.next/standalone", "cache/pool"];

  it("sends what a passed check made, and a needing pod finds it at the same paths", async () => {
    const file = keeps.output("c1", GROUP, outputKey("c1", build, "build"));
    const stage = keeps.mintOutputStage(file)!;
    const producer = podRoot("producer");
    mkdirSync(`${producer}work/.next/standalone`, { recursive: true });
    writeFileSync(`${producer}work/.next/standalone/server.js`, "serve()\n");
    mkdirSync(`${producer}cache/pool`, { recursive: true });
    writeFileSync(`${producer}cache/pool/data`, "migrated\n");
    writeFileSync(`${producer}state/code`, "0\n");
    const sent = await keepOut(producer, stage, ARCHIVED);
    expect(sent.stdout).toContain(OUTPUT_SENT);
    keeps.forget(stage);
    expect(existsSync(file)).toBe(true);

    const needer = podRoot("needer");
    const read = keeps.mintOutputRead(file)!;
    const got = await sh("sh", ["-c", outputsInScript([{ check: "build", url: `http://127.0.0.1:${port}/keeps/${read}`, archived: ARCHIVED }], needer)], { cwd: needer });
    expect(got.stdout).toContain("[afk] unpacked what build keeps");
    expect(readFileSync(`${needer}work/.next/standalone/server.js`, "utf8")).toBe("serve()\n");
    expect(readFileSync(`${needer}cache/pool/data`, "utf8")).toBe("migrated\n");
  });

  it("sends nothing for a check that failed", async () => {
    const file = keeps.output("c1", "f".repeat(24), outputKey("c1", { ...build, group: "f".repeat(24) }, "build"));
    const stage = keeps.mintOutputStage(file)!;
    const root = podRoot("failed");
    mkdirSync(`${root}work/.next/standalone`, { recursive: true });
    writeFileSync(`${root}state/code`, "1\n");
    expect((await keepOut(root, stage, ARCHIVED)).stdout).toContain("the check failed, so nothing it keeps is sent");
    expect(existsSync(file)).toBe(false);
    expect(outputsBack(file, "[afk] the check failed, so nothing it keeps is sent\n")).toEqual({ sent: false, note: "the check failed, so nothing it keeps is sent" });
  });

  it("ends the needing pod before its check where a need's paths don't arrive whole", async () => {
    const root = podRoot("missing");
    const r = await sh("sh", ["-c", outputsInScript([{ check: "build", url: `http://127.0.0.1:${port}/keeps/${"z".repeat(32)}`, archived: ARCHIVED }], root)], { cwd: root }).catch((e) => e);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("what build keeps didn't arrive whole, so the check doesn't run");
  });

  it("discards a run's outputs as the hub settles it, landed or not, and never another client's or run's", () => {
    const mine = keeps.output("c1", "c".repeat(24), outputKey("c1", { ...build, group: "c".repeat(24) }, "build"));
    const otherRun = keeps.output("c1", "d".repeat(24), outputKey("c1", { ...build, group: "d".repeat(24) }, "build"));
    const otherClient = keeps.output("c2", "c".repeat(24), outputKey("c2", { ...build, group: "c".repeat(24) }, "build"));
    for (const f of [mine, otherRun, otherClient]) writeFileSync(f, "x");
    expect(keeps.settle("c1", "c".repeat(24), true)).toEqual({ published: 0, discarded: 1 });
    expect([mine, otherRun, otherClient].map((f) => existsSync(f))).toEqual([false, true, true]);
    expect(keeps.settle("c1", "d".repeat(24), false)).toEqual({ published: 0, discarded: 1 });
    // Once discarded, a read token is never minted for it.
    expect(keeps.mintOutputRead(mine)).toBeNull();
  });

  it("lets go of a run's outputs nobody settled", () => {
    const left = keeps.output("c9", "e".repeat(24), "k");
    writeFileSync(left, "x");
    keeps.sweep(Date.now() + 7 * 3_600_000);
    expect(existsSync(left)).toBe(false);
    expect(readdirSync(path.join(dir, "store", "outputs"))).not.toContain(path.basename(left));
  });
});
