import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { get as httpGet, type Server as HttpServer } from "node:http";
import { Agent as HttpsAgent, createServer as createHttpsServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Agent, readConfig, type Kube } from "./agent.mts";

/**
 * A tree's download cut short (AFK-4722): three pinned copies of afk failed
 * on 3 Nov 2026 with nothing but `aborted`, Node's word for a body that ends
 * early. The agent now says it was the tree's download, how much of it came,
 * and, where its own wait on the hub ran out, that. The hub here is a real
 * HTTPS server that sends part of a tar and then cuts or stalls.
 */

const dir = mkdtempSync(path.join(tmpdir(), "afk-tree-cut-"));
let hub: Server;
/** What the hub does after its first MiB: cut the connection, or go quiet. */
let after: "cut" | "stall" = "cut";
/** The first MiB of a tar holding one 4 MiB file, so tar waits for the rest. */
let head: Buffer;

beforeAll(async () => {
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", path.join(dir, "k"), "-out", path.join(dir, "c")], { cwd: dir, stdio: "ignore" });
  writeFileSync(path.join(dir, "big"), Buffer.alloc(4 << 20, 1));
  head = execFileSync("tar", ["-c", "-C", dir, "big"], { cwd: dir, maxBuffer: 8 << 20 }).subarray(0, 1 << 20);
  hub = createHttpsServer({ key: readFileSync(path.join(dir, "k")), cert: readFileSync(path.join(dir, "c")) }, (req, res) => {
    res.writeHead(200, { "content-type": "application/x-tar" });
    res.write(head);
    if (after === "cut") setTimeout(() => req.socket.destroy(), 50);
  });
  await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
});
afterAll(() => {
  hub.closeAllConnections();
  hub.close();
  rmSync(dir, { recursive: true, force: true });
});

function agent() {
  const a = new Agent(readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: `https://127.0.0.1:${(hub.address() as AddressInfo).port}`, HUB_JOIN: "https://join.example.test", CELL_ZOT_HOST: "zot.fixture.example.test", CELL_CLIENT_ROLE: "r" }), {} as Kube);
  a.https = new HttpsAgent({ rejectUnauthorized: false });
  a.identity = { cellId: "c1", token: "afkcell.c1.sig" } as unknown as typeof a.identity;
  return a;
}

const token = "t".repeat(32);

async function throughForwarder(a: Agent) {
  const forwarder = a.treeForwarder(0) as unknown as HttpServer;
  await new Promise<void>((r) => (forwarder.listening ? r() : forwarder.once("listening", () => r())));
  try {
    return await new Promise<{ status?: number; bytes: number; error?: string }>((resolve) => {
      httpGet(`http://127.0.0.1:${(forwarder.address() as AddressInfo).port}/trees/${token}`, (res) => {
        let bytes = 0;
        res.on("data", (d: Buffer) => (bytes += d.length));
        res.on("error", (e) => resolve({ status: res.statusCode, bytes, error: e.message }));
        res.on("end", () => resolve({ status: res.statusCode, bytes }));
      });
    });
  } finally {
    forwarder.closeAllConnections();
    forwarder.close();
  }
}

describe("a tree's download cut short (AFK-4722)", () => {
  it("names the download and how much came where the hub's connection closes", async () => {
    after = "cut";
    const into = mkdtempSync(path.join(dir, "into-"));
    await expect(agent().unpackTree(token, into)).rejects.toThrow(/^the tree's download was cut after 1\.0 MiB: the hub's connection closed before the whole tree came/);
  });

  it("names its own wait running out where the hub goes quiet mid-tree", async () => {
    after = "stall";
    const a = agent();
    a.treeIdleMs = 300;
    const into = mkdtempSync(path.join(dir, "into-"));
    await expect(a.unpackTree(token, into)).rejects.toThrow("the tree's download was cut after 1.0 MiB: the hub sent nothing more for 0.3 s");
  });

  it("cuts a check pod's download where the hub's connection closes mid-tree", async () => {
    after = "cut";
    expect(await throughForwarder(agent())).toEqual({ status: 200, bytes: 1 << 20, error: "aborted" });
  });

  it("cuts a check pod's download where the hub goes quiet mid-tree", async () => {
    after = "stall";
    const a = agent();
    a.treeIdleMs = 300;
    expect(await throughForwarder(a)).toEqual({ status: 200, bytes: 1 << 20, error: "aborted" });
  });
});
