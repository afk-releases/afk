import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkResultOf } from "../src/lib/cells/checks.ts";
import type { CheckArgs, CheckOutputs } from "../src/lib/cells/types.ts";

/**
 * A keyed check's reuse in a cell (AFK-4128): what keep-out sends is staged
 * under the landing for the check's key, published only once the landing
 * lands, and a later run whose key matches is filed that copy with no pod
 * made. The key keeps clients, products, repos and images apart. The pod
 * itself is AFK-4127's, and its scripts are run in outputs.test.ts.
 */

const { Agent, outputsBack, readConfig } = await import("./agent.mts");
const { outputKey, reuseKey } = await import("./templates.mts");

const cfg = readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" });
const client = { id: "c1", slug: "acme", name: "Acme" };
const DIGEST = `sha256:${"d".repeat(64)}`;
const FROM = "3f2a91c".padEnd(40, "0");
const INPUTS = "i".repeat(64).replace(/i/g, "a");
const build = (group: string, landing?: string): CheckOutputs => ({
  product: "shop",
  repo: "app",
  group,
  check: "build",
  keep: [".next/standalone"],
  needs: [],
  reuse: { inputs: INPUTS, from: FROM, ...(landing ? { landing } : {}) },
});
const args = (outputs: CheckOutputs, clientId = "c1"): CheckArgs => ({
  clientId,
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "pnpm build",
  setup: null,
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
  outputs,
});

describe("a keyed check's key (AFK-4128)", () => {
  it("differs for another client, product, repo, check, paths, inputs or image", () => {
    const o = build("a".repeat(24));
    const base = reuseKey("c1", o, INPUTS, DIGEST);
    const others = [
      reuseKey("c2", o, INPUTS, DIGEST),
      reuseKey("c1", { ...o, product: "shop2" }, INPUTS, DIGEST),
      reuseKey("c1", { ...o, repo: "api" }, INPUTS, DIGEST),
      reuseKey("c1", { ...o, check: "pool" }, INPUTS, DIGEST),
      reuseKey("c1", { ...o, keep: [".next"] }, INPUTS, DIGEST),
      reuseKey("c1", o, "b".repeat(64), DIGEST),
      reuseKey("c1", o, INPUTS, `sha256:${"e".repeat(64)}`),
    ];
    expect(new Set([base, ...others]).size).toBe(8);
    // Never a run's group: the same key across runs is what makes it reusable.
    expect(reuseKey("c1", build("b".repeat(24)), INPUTS, DIGEST)).toBe(base);
  });
});

describe("a keyed check in a cell (AFK-4128)", () => {
  let dir: string;
  let server: Server;
  let port: number;
  let agent: InstanceType<typeof Agent>;
  let digest: string | null = DIGEST;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-reuse-"));
    agent = new Agent({ ...cfg, keepDir: dir }, {} as never);
    agent.zotDigest = async () => digest;
    server = createServer((req, res) => {
      const m = /^\/keeps\/(.+)$/.exec(req.url ?? "");
      if (m && req.method === "POST") agent.keeps!.receive(m[1], req, res);
      else res.writeHead(403).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const post = (token: string, body: Buffer) =>
    new Promise<number>((resolve) => {
      const r = request({ host: "127.0.0.1", port, path: `/keeps/${token}`, method: "POST", headers: { "content-length": body.length } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode!));
      });
      r.on("error", () => resolve(0));
      r.end(body);
    });
  /** A run of the checks: what outputsFor gives build, and keep-out's send where it runs. */
  const run = async (group: string, opts: { landing?: string; clientId?: string; send?: string } = {}) => {
    const c = { ...client, id: opts.clientId ?? "c1" };
    const got = await agent.outputsFor(c, args(build(group, opts.landing), c.id));
    if (got.reused) return { got, staged: false };
    const token = got.tokens!.stage!;
    expect(await post(token, Buffer.from(opts.send ?? "made"))).toBe(200);
    const staged = !!agent.keeps!.stages.get(token)?.staged;
    agent.keeps!.forget(token);
    return { got, staged };
  };
  const output = (group: string, clientId = "c1") => agent.keeps!.output(clientId, group, outputKey(clientId, build(group), "build"));

  it("runs where nothing is published, pins its image, and stages for its landing only once it lands", async () => {
    const first = await run("a".repeat(24), { landing: "landing-1" });
    expect(first.got.reused).toBeUndefined();
    expect(first.got.args.image).toBe(`zot.fixture.test/mirror/docker.io/library/node@${DIGEST}`);
    expect(first.staged).toBe(true);
    // Staged, it is nobody's to reuse yet: a run beside it in another landing runs too.
    const beside = await run("b".repeat(24));
    expect(beside.got.reused).toBeUndefined();
    // A run outside a landing (a scan, a record run) publishes nothing.
    expect(beside.staged).toBe(false);
    agent.keeps!.settle("c1", "b".repeat(24), false);
    // Published once its landing landed, with the commit it was made at.
    expect(agent.keeps!.settle("c1", "landing-1", true)).toMatchObject({ published: 1 });
    agent.keeps!.settle("c1", "a".repeat(24), false);
    const later = await run("c".repeat(24));
    expect(later.got.reused).toEqual({ from: FROM });
    // Filed as that run's output, so its needers read it, and gone with that run.
    expect(readFileSync(output("c".repeat(24)), "utf8")).toBe("made");
    agent.keeps!.settle("c1", "c".repeat(24), false);
    expect(readdirSync(path.join(dir, "kept")).sort()).toHaveLength(2);
  });

  it("discards what a landing that didn't land staged, so no later run reuses it", async () => {
    const inputs = "b".repeat(64);
    const o = (group: string, landing?: string) => ({ ...build(group, landing), reuse: { ...build(group, landing).reuse!, inputs } });
    const failed = await agent.outputsFor(client, args(o("1".repeat(24), "landing-2")));
    expect(await post(failed.tokens!.stage!, Buffer.from("stale"))).toBe(200);
    expect(agent.keeps!.stages.get(failed.tokens!.stage!)?.staged).toBe(true);
    agent.keeps!.forget(failed.tokens!.stage!);
    expect(agent.keeps!.settle("c1", "landing-2", false)).toMatchObject({ published: 0, discarded: 1 });
    agent.keeps!.settle("c1", "1".repeat(24), false);
    expect((await agent.outputsFor(client, args(o("2".repeat(24))))).reused).toBeUndefined();
    agent.keeps!.forget(...[...agent.keeps!.stages.keys()]);
  });

  it("never serves another client, product, repo or image what it published", async () => {
    const other = (o: Partial<CheckOutputs>, clientId = "c1") => agent.outputsFor({ ...client, id: clientId }, args({ ...build("e".repeat(24)), ...o }, clientId));
    expect((await other({}, "c2")).reused).toBeUndefined();
    expect((await other({ product: "shop2" })).reused).toBeUndefined();
    expect((await other({ repo: "api" })).reused).toBeUndefined();
    digest = `sha256:${"e".repeat(64)}`;
    expect((await other({})).reused).toBeUndefined();
    digest = DIGEST;
    expect((await other({})).reused).toEqual({ from: FROM });
  });

  it("neither reuses nor stages where its image has no digest to key it by", async () => {
    digest = null;
    const got = await agent.outputsFor(client, args(build("f".repeat(24), "landing-3")));
    digest = DIGEST;
    expect(got.reused).toBeUndefined();
    expect(got.args.image).toBe("node:24");
    expect(agent.keeps!.stages.get(got.tokens!.stage!)?.also).toBeUndefined();
  });

  it("keys by setup's image digest too, where it runs setup", async () => {
    const withSetup = (group: string) => ({ ...args(build(group)), setup: "set -e\npnpm install", setupImage: "node:22" });
    let setupDigest = `sha256:${"5".repeat(64)}`;
    agent.zotDigest = async (_repo: string, tag: string) => (tag === "22" ? setupDigest : DIGEST);
    const first = await agent.outputsFor(client, withSetup("3".repeat(24)));
    expect(first.reused).toBeUndefined();
    expect(first.args.setupImage).toBe(`zot.fixture.test/mirror/docker.io/library/node@${setupDigest}`);
    // Published under the key with the setup digest: a run whose setup tag now names another digest misses.
    writeFileSync(path.join(dir, "kept", `${reuseKey("c1", build("3".repeat(24)), INPUTS, DIGEST, setupDigest)}.tar`), "s");
    writeFileSync(path.join(dir, "kept", `${reuseKey("c1", build("3".repeat(24)), INPUTS, DIGEST, setupDigest)}.json`), JSON.stringify({ from: FROM }));
    expect((await agent.outputsFor(client, withSetup("4".repeat(24)))).reused).toEqual({ from: FROM });
    setupDigest = `sha256:${"6".repeat(64)}`;
    expect((await agent.outputsFor(client, withSetup("5".repeat(24)))).reused).toBeUndefined();
    agent.zotDigest = async () => digest;
    agent.keeps!.forget(...[...agent.keeps!.stages.keys()]);
    for (const g of ["3", "4", "5"]) agent.keeps!.settle("c1", g.repeat(24), false);
    for (const f of readdirSync(path.join(dir, "kept"))) if (f.startsWith(reuseKey("c1", build("3".repeat(24)), INPUTS, DIGEST, `sha256:${"5".repeat(64)}`))) rmSync(path.join(dir, "kept", f));
  });

  it("reaches the hub whole: a reused answer's commit and a staged run's flag, read through the hub's own reader (2.5)", async () => {
    const wire = (answer: unknown) => checkResultOf(JSON.parse(JSON.stringify(answer)));
    // The agent's own answer for a run whose key a landed run published: no pod is made.
    agent.served.set("c1", client as never);
    const reused = wire(await agent.check(args(build("7".repeat(24)))));
    expect(reused.reused).toEqual({ from: FROM });
    expect(reused.outputs).toEqual({ sent: true, note: null });
    // A staged run's outputs, as check() answers them.
    const file = output("7".repeat(24));
    expect(wire({ setup: null, check: { code: 0, reason: "Completed", output: "ok" }, error: null, outputs: outputsBack(file, "", true) }).outputs).toEqual({ sent: true, note: null, staged: true });
    expect(wire({ setup: null, check: { code: 0, reason: "Completed", output: "ok" }, error: null, outputs: outputsBack(file, "") }).outputs).toEqual({ sent: true, note: null });
    // A commit the hub would never name reads as no reuse.
    expect(wire({ setup: null, check: null, error: null, reused: { from: "../etc" } }).reused).toBeUndefined();
    agent.keeps!.settle("c1", "7".repeat(24), false);
  });

  it("trims a published copy's commit with it", () => {
    const kept = readdirSync(path.join(dir, "kept"));
    expect(kept.filter((f) => f.endsWith(".json"))).toHaveLength(1);
    agent.keeps!.capBytes = 0;
    agent.keeps!.trim();
    expect(readdirSync(path.join(dir, "kept"))).toEqual([]);
    expect(existsSync(path.join(dir, "kept"))).toBe(true);
  });
});
