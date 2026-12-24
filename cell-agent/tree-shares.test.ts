import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { get as httpGet, type IncomingMessage, type Server as HttpServer } from "node:http";
import { Agent as HttpsAgent, createServer as createHttpsServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CheckArgs } from "../src/lib/cells/types.ts";
import { Agent, readConfig, type Kube } from "./agent.mts";
import { Readable } from "node:stream";
import { TreeShares } from "./tree-shares.mts";

/** Whether a share's writes to its file fail, as on a full /tmp, or wait in `held`, as on a slow disk, each until the case lets it go. */
const disk = vi.hoisted(() => ({ full: false, held: null as (() => void)[] | null }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const write = ((...args: unknown[]) => {
    const go = () => {
      if (!disk.full) return (fs.write as (...a: unknown[]) => void)(...args);
      const done = args[args.length - 1] as (e: Error) => void;
      setImmediate(() => done(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" })));
    };
    if (disk.held) disk.held.push(go);
    else go();
  }) as typeof fs.write;
  return { ...fs, default: { ...fs, write }, write };
});

/**
 * A check's tree fetched from the hub once for every pod that checks it
 * (AFK-14918). The hub here is a real HTTPS server that counts each ask by
 * its token, sends half a tree, and holds the rest until the case lets it
 * go, so pods' asks overlap as a landing's do; the pods are GETs on the
 * agent's own forwarder.
 */

const dir = mkdtempSync(path.join(tmpdir(), "afk-tree-shares-test-"));
let hub: Server;
/** Each token the hub was asked for, in order. */
const asked: string[] = [];
/** The tree the hub sends for a token: a 4 MiB body of its token's first byte. */
const treeOf = (token: string) => Buffer.alloc(4 << 20, token.charCodeAt(0));
/** What the hub does with a token after its first half: send the rest once let go, cut, or go quiet; or refuse it outright. */
let after: Record<string, "send" | "cut" | "stall" | "refuse"> = {};
let letGo: () => void = () => {};
let held: Promise<void> = Promise.resolve();

beforeAll(async () => {
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", path.join(dir, "k"), "-out", path.join(dir, "c")], { cwd: dir, stdio: "ignore" });
  hub = createHttpsServer({ key: readFileSync(path.join(dir, "k")), cert: readFileSync(path.join(dir, "c")) }, (req, res) => {
    const [url, query] = (req.url ?? "").split("?");
    const token = url.split("/").pop()!;
    asked.push(token);
    const does = after[token] ?? "send";
    if (does === "refuse") {
      res.writeHead(404);
      res.end();
      return;
    }
    const tree = treeOf(token);
    res.writeHead(200, { "content-type": query === "packed=gzip" ? "application/gzip" : "application/x-tar" });
    res.write(tree.subarray(0, tree.length / 2));
    if (does === "cut") setTimeout(() => req.socket.destroy(), 50);
    if (does === "send") void held.then(() => res.end(tree.subarray(tree.length / 2)));
  });
  await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
});
afterAll(() => {
  hub.closeAllConnections();
  hub.close();
  rmSync(dir, { recursive: true, force: true });
});

let a: Agent;
let forwarder: HttpServer;
let root: string;

beforeEach(async () => {
  asked.length = 0;
  after = {};
  disk.full = false;
  disk.held = null;
  held = new Promise((r) => (letGo = r));
  root = mkdtempSync(path.join(dir, "tmp-"));
  a = new Agent(readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: `https://127.0.0.1:${(hub.address() as AddressInfo).port}`, HUB_JOIN: "https://join.example.test", CELL_ZOT_HOST: "zot.fixture.example.test", CELL_CLIENT_ROLE: "r" }), {} as Kube);
  a.https = new HttpsAgent({ rejectUnauthorized: false });
  a.identity = { cellId: "c1", token: "afkcell.c1.sig" } as unknown as typeof a.identity;
  a.treeShares = new TreeShares(root);
  forwarder = a.treeForwarder(0) as unknown as HttpServer;
  await new Promise<void>((r) => (forwarder.listening ? r() : forwarder.once("listening", () => r())));
});
afterEach(() => {
  letGo();
  forwarder.closeAllConnections();
  forwarder.close();
});

const A = "a".repeat(40);
const B = "b".repeat(40);
const tokenOf = (c: string) => c.repeat(32);

type Got = { status?: number; type?: string; bytes: Buffer; error?: string };

/** A pod's GET of its tree on the forwarder; `cancelAfter` drops it once that many bytes came. */
function pod(token: string, gzip = true, cancelAfter?: number): Promise<Got> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const req = httpGet(`http://127.0.0.1:${(forwarder.address() as AddressInfo).port}/trees/${token}${gzip ? "?packed=gzip" : ""}`, (res) => {
      const got = (error?: string) => resolve({ status: res.statusCode, type: res.headers["content-type"], bytes: Buffer.concat(chunks), ...(error ? { error } : {}) });
      res.on("data", (d: Buffer) => {
        chunks.push(d);
        if (cancelAfter !== undefined && Buffer.concat(chunks).length >= cancelAfter) {
          req.destroy();
          got("cancelled");
        }
      });
      res.on("error", (e) => got(e.message));
      res.on("end", () => got());
    });
    // A forwarder that cuts before the tree's first byte never sent its headers.
    req.on("error", (e) => resolve({ bytes: Buffer.concat(chunks), error: e.message }));
  });
}

/** Waits until the hub has been asked `n` times, and a moment for any ask still on its way. */
async function hubAsked(n: number): Promise<void> {
  for (let i = 0; i < 200 && asked.length < n; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 100));
}

/** The files this process holds open under the agent's /tmp. */
const openFiles = () => readdirSync("/proc/self/fd").flatMap((fd) => {
  try {
    const to = readlinkSync(`/proc/self/fd/${fd}`);
    return to.startsWith(root) ? [to] : [];
  } catch {
    return [];
  }
});

/** The files the shares hold under the agent's /tmp. */
const shareFiles = () => readdirSync(root, { recursive: true }).map(String).filter((f) => f.endsWith(".tree"));

describe("a check's tree, fetched from the hub once for every pod that checks it (AFK-14918)", () => {
  it("reaches the hub once for pods asking at once for one candidate in one namespace, each pod getting the whole tree", async () => {
    a.treeShares.name(tokenOf("p"), "fixture-acme-checks", A);
    a.treeShares.name(tokenOf("q"), "fixture-acme-checks", A);
    a.treeShares.name(tokenOf("r"), "fixture-acme-checks", A);
    const pods = [pod(tokenOf("p")), pod(tokenOf("q")), pod(tokenOf("r"))];
    await hubAsked(1);
    letGo();
    const got = await Promise.all(pods);
    expect(asked).toEqual([tokenOf("p")]);
    for (const g of got) expect({ status: g.status, type: g.type, whole: g.bytes.equals(treeOf(tokenOf("p"))) }).toEqual({ status: 200, type: "application/gzip", whole: true });
  });

  it("serves a pod that asks after the share has ended from its file, without asking the hub again", async () => {
    a.treeShares.name(tokenOf("p"), "fixture-acme-checks", A);
    a.treeShares.name(tokenOf("q"), "fixture-acme-checks", A);
    letGo();
    expect((await pod(tokenOf("p"))).bytes.length).toBe(4 << 20);
    expect((await pod(tokenOf("q"))).bytes.equals(treeOf(tokenOf("p")))).toBe(true);
    expect(asked).toEqual([tokenOf("p")]);
  });

  it("fetches on its own a tree of another namespace, another candidate or another packing", async () => {
    a.treeShares.name(tokenOf("p"), "fixture-acme-checks", A);
    a.treeShares.name(tokenOf("q"), "fixture-globex-checks", A);
    a.treeShares.name(tokenOf("r"), "fixture-acme-checks", B);
    a.treeShares.name(tokenOf("s"), "fixture-acme-checks", A);
    const pods = [pod(tokenOf("p")), pod(tokenOf("q")), pod(tokenOf("r")), pod(tokenOf("s"), false)];
    await hubAsked(4);
    letGo();
    const got = await Promise.all(pods);
    expect([...asked].sort()).toEqual([tokenOf("p"), tokenOf("q"), tokenOf("r"), tokenOf("s")]);
    expect(got.map((g) => [g.type, g.bytes.length])).toEqual([
      ["application/gzip", 4 << 20],
      ["application/gzip", 4 << 20],
      ["application/gzip", 4 << 20],
      ["application/x-tar", 4 << 20],
    ]);
  });

  it("fetches on its own a token no running check named, and one whose check has ended", async () => {
    a.treeShares.name(tokenOf("q"), "fixture-acme-checks", A);
    a.treeShares.name(tokenOf("r"), "fixture-acme-checks", A);
    a.treeShares.unname(tokenOf("r"));
    letGo();
    await Promise.all([pod(tokenOf("p")), pod(tokenOf("p")), pod(tokenOf("r"))]);
    expect(asked).toEqual([tokenOf("p"), tokenOf("p"), tokenOf("r")]);
  });

  it("names no share for a candidate that isn't a tree hash", async () => {
    a.treeShares.name(tokenOf("p"), "fixture-acme-checks", "main");
    a.treeShares.name(tokenOf("q"), "fixture-acme-checks", "main");
    letGo();
    await Promise.all([pod(tokenOf("p")), pod(tokenOf("q"))]);
    expect([...asked].sort()).toEqual([tokenOf("p"), tokenOf("q")]);
  });

  it("lets each waiting pod fetch on its own token where the share's fetch is refused", async () => {
    after = { [tokenOf("p")]: "refuse" };
    a.treeShares.name(tokenOf("p"), "fixture-acme-checks", A);
    a.treeShares.name(tokenOf("q"), "fixture-acme-checks", A);
    letGo();
    const [p, q] = await Promise.all([pod(tokenOf("p")), pod(tokenOf("q"))]);
    expect([p.status, q.status, q.bytes.equals(treeOf(tokenOf("q")))]).toEqual([404, 200, true]);
    expect([...asked].sort()).toEqual([tokenOf("p"), tokenOf("p"), tokenOf("q")]);
  });

  it("cuts every pod reading where the hub's connection closes mid-tree, and starts afresh on the next ask", async () => {
    after = { [tokenOf("p")]: "cut" };
    a.treeShares.name(tokenOf("p"), "fixture-acme-checks", A);
    a.treeShares.name(tokenOf("q"), "fixture-acme-checks", A);
    const got = await Promise.all([pod(tokenOf("p")), pod(tokenOf("q"))]);
    expect(got.map((g) => [g.status, g.error, g.bytes.length <= 2 << 20])).toEqual([
      [200, "aborted", true],
      [200, "aborted", true],
    ]);
    expect(shareFiles()).toEqual([]);
    letGo();
    expect((await pod(tokenOf("q"))).bytes.equals(treeOf(tokenOf("q")))).toBe(true);
    expect(asked).toEqual([tokenOf("p"), tokenOf("q")]);
  });

  it("cuts every pod reading where the hub goes quiet mid-tree past the agent's wait, and starts afresh on the next ask", async () => {
    after = { [tokenOf("p")]: "stall" };
    a.treeIdleMs = 300;
    a.treeShares.name(tokenOf("p"), "fixture-acme-checks", A);
    a.treeShares.name(tokenOf("q"), "fixture-acme-checks", A);
    const said = vi.spyOn(process.stderr, "write");
    const got = await Promise.all([pod(tokenOf("p")), pod(tokenOf("q"))]);
    expect(said.mock.calls.map(([l]) => String(l)).filter((l) => l.includes("tree was cut"))).toEqual(Array(2).fill("[cell-agent] a check's tree was cut: the hub sent nothing more for 0.3 s\n"));
    said.mockRestore();
    expect(got.map((g) => [g.status, g.error])).toEqual([
      [200, "aborted"],
      [200, "aborted"],
    ]);
    letGo();
    expect((await pod(tokenOf("q"))).bytes.length).toBe(4 << 20);
    expect(asked).toEqual([tokenOf("p"), tokenOf("q")]);
  });

  it("cuts every pod reading where its file can't be written, and starts afresh on the next ask", async () => {
    a.treeShares.name(tokenOf("p"), "fixture-acme-checks", A);
    a.treeShares.name(tokenOf("q"), "fixture-acme-checks", A);
    disk.full = true;
    letGo();
    const said = vi.spyOn(process.stderr, "write");
    const got = await Promise.all([pod(tokenOf("p")), pod(tokenOf("q"))]);
    expect(said.mock.calls.map(([l]) => String(l)).filter((l) => l.includes("tree was cut"))).toEqual(Array(2).fill("[cell-agent] a check's tree was cut: the tree could not be written for its pods: ENOSPC: no space left on device, write\n"));
    said.mockRestore();
    expect(got.map((g) => [g.status, g.error, g.bytes.length])).toEqual([
      [undefined, "socket hang up", 0],
      [undefined, "socket hang up", 0],
    ]);
    expect(shareFiles()).toEqual([]);
    disk.full = false;
    expect((await pod(tokenOf("q"))).bytes.equals(treeOf(tokenOf("q")))).toBe(true);
    expect(asked).toEqual([tokenOf("p"), tokenOf("q")]);
  });

  it("leaves every other pod whole where one pod drops its download", async () => {
    a.treeShares.name(tokenOf("p"), "fixture-acme-checks", A);
    a.treeShares.name(tokenOf("q"), "fixture-acme-checks", A);
    const p = pod(tokenOf("p"), true, 1);
    const q = pod(tokenOf("q"));
    expect((await p).error).toBe("cancelled");
    letGo();
    expect((await q).bytes.equals(treeOf(tokenOf("p")))).toBe(true);
    expect(asked).toEqual([tokenOf("p")]);
    // The dropped pod's read let go of its file, as the whole pod's did.
    await new Promise((r) => setTimeout(r, 50));
    expect(openFiles()).toEqual([]);
  });

  it("removes a share's file once the last check naming its tree ends, and the next ask fetches on its own", async () => {
    a.treeShares.name(tokenOf("p"), "fixture-acme-checks", A);
    a.treeShares.name(tokenOf("q"), "fixture-acme-checks", A);
    letGo();
    await pod(tokenOf("p"));
    a.treeShares.unname(tokenOf("p"));
    expect(shareFiles()).toHaveLength(1);
    a.treeShares.unname(tokenOf("q"));
    expect(shareFiles()).toEqual([]);
    a.treeShares.name(tokenOf("q"), "fixture-acme-checks", A);
    await pod(tokenOf("q"));
    expect(asked).toEqual([tokenOf("p"), tokenOf("q")]);
  });

  it("stops the hub's answer, and lets go of its file, where the last check naming its tree ends mid-tree", async () => {
    a.treeShares.name(tokenOf("p"), "fixture-acme-checks", A);
    const p = pod(tokenOf("p"));
    await hubAsked(1);
    a.treeShares.unname(tokenOf("p"));
    expect((await p).error).toBe("aborted");
    await new Promise((r) => setTimeout(r, 50));
    expect([openFiles(), shareFiles()]).toEqual([[], []]);
  });

  it("clears at its first share the files an earlier life of the agent left on its /tmp", async () => {
    const earlier = path.join(root, "afk-tree-shares-999999999");
    mkdirSync(earlier);
    writeFileSync(path.join(earlier, "left.tree"), "");
    a.treeShares.name(tokenOf("p"), "fixture-acme-checks", A);
    letGo();
    await pod(tokenOf("p"));
    expect(existsSync(earlier)).toBe(false);
    expect(shareFiles().map((f) => path.dirname(f))).toEqual([`afk-tree-shares-${process.pid}`]);
  });

  it("is named by a check's task from its start to its end, by its checks namespace and candidate", async () => {
    a.served.set("c1", { id: "c1", slug: "acme", name: "Acme" } as never);
    const given = (name: string, tree: string) => ({ clientId: "c1", name, tree, repos: [], candidate: A }) as unknown as CheckArgs;
    const during: number[] = [];
    // Each check's pod asks on its own check's token while its check runs.
    a.runCheck = async (_client, g) => {
      during.push((await pod(g.tree)).bytes.length);
      return { setup: null, check: null, error: null };
    };
    const checks = Promise.all([a.check(given("afk-check-1", tokenOf("p"))), a.check(given("afk-check-2", tokenOf("q")))]);
    await hubAsked(1);
    letGo();
    await checks;
    expect(during).toEqual([4 << 20, 4 << 20]);
    expect(asked).toEqual([tokenOf("p")]);
    expect(shareFiles()).toEqual([]);
  });
});

/**
 * The hub's answer as a share takes it (AFK-15080): a stream the case feeds
 * chunk by chunk, as TLS records come, with the share's writes to its file
 * held until the case lets them go, what the share does to the hub (pausing
 * it) and the lines it logs.
 */
describe("a share's fetch of its tree from the hub (AFK-15080)", () => {
  const KB64 = Buffer.alloc(64 << 10, "t");
  const BACKLOG = 1 << 20;
  let lines: string[];
  let shares: TreeShares;
  let up: Readable & { headers: Record<string, string>; complete: boolean };

  beforeEach(() => {
    // Each case's own lines, which a share left by a case before can't reach.
    const mine: string[] = (lines = []);
    // A backlog of 1 MiB: sixteen of the hub's 64 KiB chunks.
    shares = new TreeShares(root, (l) => mine.push(l), BACKLOG);
    up = Object.assign(new Readable({ read() {} }), { headers: { "content-type": "application/gzip" }, complete: false });
    disk.held = [];
  });
  afterEach(() => release());

  /** Lets every held write go, and every later one through. */
  const release = () => {
    const held = disk.held ?? [];
    disk.held = null;
    for (const go of held.splice(0)) go();
  };
  /** Lets the oldest held write go, once one is held. */
  const letOne = async () => {
    await vi.waitFor(() => expect(disk.held!.length).toBeGreaterThan(0));
    disk.held!.shift()!();
  };
  /** A pod's read of the share on `token`, to its end or its error. */
  const read = async (token: string) => {
    const got = await shares.serve(token, "gzip", async () => up as unknown as IncomingMessage);
    const chunks: Buffer[] = [];
    try {
      for await (const c of got!.body) chunks.push(c as Buffer);
      return { bytes: Buffer.concat(chunks).length };
    } catch (e) {
      return { bytes: Buffer.concat(chunks).length, error: (e as Error).message };
    }
  };
  /** Until the share has taken every chunk the hub sent, or, paused, all it will. */
  const taken = () => vi.waitFor(() => expect(up.readableLength === 0 || up.isPaused()).toBe(true));
  /** The bytes of the share's file. */
  const fileBytes = () => statSync(path.join(root, shareFiles()[0])).size;
  /** The share's line with its timings as `T`. */
  const told = () => lines.filter((l) => l.startsWith("the shared tree")).map((l) => l.replace(/\d+\.\d\d s/g, "T"));
  const whole = (n: number) => {
    up.complete = true;
    for (let i = 0; i < n; i++) up.push(KB64);
    up.push(null);
  };

  it("takes the hub's answer while a write waits on the disk, and pauses the hub only once the backlog is full", async () => {
    shares.name(tokenOf("p"), "fixture-acme-checks", A);
    const p = read(tokenOf("p"));
    await vi.waitFor(() => expect(up.listenerCount("data")).toBe(1));
    // The first chunk's write waits on the disk; fourteen more fit beside it in the backlog.
    for (let i = 0; i < 15; i++) up.push(KB64);
    await vi.waitFor(() => expect(up.readableLength).toBe(0));
    expect(up.isPaused()).toBe(false);
    up.push(KB64);
    await vi.waitFor(() => expect(up.isPaused()).toBe(true));
    release();
    await vi.waitFor(() => expect(up.isPaused()).toBe(false));
    whole(0);
    expect(await p).toEqual({ bytes: 16 * KB64.length });
  });

  it("counts the write in flight against the backlog, so the hub resumed under a held write pauses with no more than the backlog unwritten", async () => {
    shares.name(tokenOf("p"), "fixture-acme-checks", A);
    const p = read(tokenOf("p"));
    let sent = 0;
    const send = async () => {
      while (!up.isPaused() && sent < 64 * KB64.length) {
        up.push(KB64);
        sent += KB64.length;
        await taken();
      }
    };
    await send();
    expect(sent).toBe(BACKLOG);
    // The first write lands; what waited behind it goes as the second, which the disk holds too.
    await letOne();
    await vi.waitFor(() => expect(disk.held!.length).toBe(1));
    await send();
    expect(up.isPaused()).toBe(true);
    expect(sent - fileBytes()).toBeLessThanOrEqual(BACKLOG);
    release();
    await vi.waitFor(() => expect(up.isPaused()).toBe(false));
    whole(0);
    expect(await p).toEqual({ bytes: sent });
  });

  it("keeps the hub paused where the write that follows a landed one still holds the backlog, and resumes it once that lands", async () => {
    shares.name(tokenOf("p"), "fixture-acme-checks", A);
    const p = read(tokenOf("p"));
    await vi.waitFor(() => expect(up.listenerCount("data")).toBe(1));
    // A chunk larger than the backlog waits behind the first write.
    up.push(KB64);
    up.push(Buffer.alloc(BACKLOG + KB64.length, "t"));
    await vi.waitFor(() => expect(up.isPaused()).toBe(true));
    await letOne();
    await vi.waitFor(() => expect(disk.held!.length).toBe(1));
    expect(up.isPaused()).toBe(true);
    release();
    await vi.waitFor(() => expect(up.isPaused()).toBe(false));
    whole(0);
    expect(await p).toEqual({ bytes: BACKLOG + 2 * KB64.length });
  });

  it("writes every chunk still waiting before a pod's read ends, where the hub's end comes while a write is in flight", async () => {
    shares.name(tokenOf("p"), "fixture-acme-checks", A);
    shares.name(tokenOf("q"), "fixture-acme-checks", A);
    const pods = [read(tokenOf("p")), read(tokenOf("q"))];
    whole(5);
    await vi.waitFor(() => expect(up.readableEnded).toBe(true));
    expect(disk.held).toHaveLength(1);
    release();
    expect(await Promise.all(pods)).toEqual([{ bytes: 5 * KB64.length }, { bytes: 5 * KB64.length }]);
    expect(told()).toEqual([`the shared tree of fixture-acme-checks/${A} for 2 pods: ${5 * KB64.length} bytes; the hub's answer began after T, and it ended after T`]);
  });

  it("logs once how a share's fetch stopped where the hub cut it, with the pods it served", async () => {
    shares.name(tokenOf("p"), "fixture-acme-checks", A);
    const p = read(tokenOf("p"));
    release();
    up.push(KB64);
    await vi.waitFor(() => expect(fileBytes()).toBe(KB64.length));
    up.destroy();
    expect(await p).toEqual({ bytes: KB64.length, error: "the hub's connection closed before the whole tree came" });
    shares.unname(tokenOf("p"));
    expect(told()).toEqual([`the shared tree of fixture-acme-checks/${A} for 1 pod: ${KB64.length} bytes; the hub's answer began after T, and it stopped after T (the hub's connection closed before the whole tree came)`]);
  });

  it("logs once how a share's fetch stopped where its file couldn't be written, and lets go of the hub's answer", async () => {
    shares.name(tokenOf("p"), "fixture-acme-checks", A);
    const p = read(tokenOf("p"));
    disk.full = true;
    release();
    for (let i = 0; i < 3; i++) up.push(KB64);
    expect((await p).error).toBe("the tree could not be written for its pods: ENOSPC: no space left on device, write");
    expect(up.destroyed).toBe(true);
    expect(told()).toEqual([`the shared tree of fixture-acme-checks/${A} for 1 pod: 0 bytes; the hub's answer began after T, and it stopped after T (the tree could not be written for its pods: ENOSPC: no space left on device, write)`]);
  });

  it("logs once how a share's fetch stopped where its last check ended mid-tree, and nothing more as the hub's answer closes", async () => {
    shares.name(tokenOf("p"), "fixture-acme-checks", A);
    const p = read(tokenOf("p"));
    await vi.waitFor(() => expect(up.listenerCount("data")).toBe(1));
    shares.unname(tokenOf("p"));
    release();
    expect((await p).error).toBe("no check that checks this tree runs any more");
    await vi.waitFor(() => expect(up.destroyed).toBe(true));
    expect(told()).toEqual([`the shared tree of fixture-acme-checks/${A} for 1 pod: 0 bytes; the hub's answer began after T, and it stopped after T (no check that checks this tree runs any more)`]);
  });

  it("logs once a share whose fetch the hub refused, which no answer began", async () => {
    shares.name(tokenOf("p"), "fixture-acme-checks", A);
    expect(await shares.serve(tokenOf("p"), "gzip", () => Promise.reject(new Error("the hub refused the tree: 404")))).toBeNull();
    expect(told()).toEqual([`the shared tree of fixture-acme-checks/${A} for 1 pod: 0 bytes; the hub's answer never began, and it stopped after T (the hub refused the tree: 404)`]);
  });
});
