import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import { Agent as HttpsAgent, createServer as createHttpsServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CheckArgs } from "../src/lib/cells/types.ts";

/**
 * A check's tree, gzipped where both ends can (AFK-13362): the check pod's
 * `tree` container asks its cell agent for it gzipped, the agent asks the
 * hub, and a hub older than that sends a plain tar, which the same `tar -xf`
 * reads. An agent older than that never asks, so the hub sends it plain.
 * The hub here is afk's own tree route behind a real HTTPS server, or, as an
 * older hub, git's plain archive whatever is asked; the pod is the rendered
 * `tree` container's own script, with only its paths and its `wget` moved
 * to this machine.
 */

vi.mock("@/lib/cells/http", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/cells/http")>()), agentCell: async () => ({ cellId: "cell-1" }) }));

const { offerTree, withdrawTree } = await import("../src/lib/cells/checks");
const { GET } = await import("../src/app/api/cells/agent/tree/[token]/route");
const { Agent, checkPod, fetchesOf, readConfig } = await import("./agent.mts");

const dir = mkdtempSync(path.join(tmpdir(), "afk-tree-gzip-"));
const repo = path.join(dir, "repo");
let sha: string;
let token: string;
let hub: Server;
/** Which hub answers: afk's route as it is, or one from before AFK-13362 that sends a plain tar whatever is asked. */
let hubIs: "new" | "old" = "new";
/** What each ask of the hub was, and the content-type the hub answered with. */
const asked: { url: string; type: string }[] = [];

async function answer(req: IncomingMessage, res: ServerResponse) {
  const url = req.url ?? "";
  if (hubIs === "old") {
    res.writeHead(200, { "content-type": "application/x-tar" });
    asked.push({ url, type: "application/x-tar" });
    res.end(execFileSync("git", ["-C", repo, "archive", "--format=tar", `${sha}^{tree}`], { cwd: dir, maxBuffer: 16 << 20 }));
    return;
  }
  const t = url.split("?")[0].split("/").pop()!;
  const r = await GET(new Request(`https://hub.test${url}`), { params: Promise.resolve({ token: t }) });
  const type = r.headers.get("content-type") ?? "";
  asked.push({ url, type });
  res.writeHead(r.status, { "content-type": type });
  res.end(Buffer.from(await r.arrayBuffer()));
}

beforeAll(async () => {
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", path.join(dir, "k"), "-out", path.join(dir, "c")], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["init", "-q", "-b", "main", repo], { cwd: dir });
  // Text, as afk's tree is, so the gzip is far smaller than the tar.
  writeFileSync(path.join(repo, "big.txt"), "export const line = 'a check reads this tree';\n".repeat(100_000));
  mkdirSync(path.join(repo, "src"));
  writeFileSync(path.join(repo, "src", "small.ts"), "hello\n");
  execFileSync("git", ["-C", repo, "add", "."], { cwd: dir });
  execFileSync("git", ["-C", repo, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", "one"], { cwd: dir });
  sha = execFileSync("git", ["-C", repo, "rev-parse", "main"], { cwd: dir, encoding: "utf8" }).trim();
  token = offerTree("cell-1", repo, sha);
  hub = createHttpsServer({ key: readFileSync(path.join(dir, "k")), cert: readFileSync(path.join(dir, "c")) }, (req, res) => void answer(req, res));
  await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
});
afterAll(() => {
  withdrawTree(token);
  hub.closeAllConnections();
  hub.close();
  rmSync(dir, { recursive: true, force: true });
});

const cfg = () => readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: `https://127.0.0.1:${(hub.address() as AddressInfo).port}`, HUB_JOIN: "https://join.example.test", CELL_ZOT_HOST: "zot.fixture.example.test", CELL_CLIENT_ROLE: "r" });

function agent() {
  const a = new Agent(cfg(), {} as never);
  a.https = new HttpsAgent({ rejectUnauthorized: false });
  a.identity = { cellId: "cell-1", token: "afkcell.c1.sig" } as unknown as typeof a.identity;
  return a;
}

/** The check pod's `tree` container as the agent renders it, for a check with no other repo, kit or changed paths. */
function treeScript(): string {
  const args = { clientId: "c1", name: "afk-check-0a1b2c3d", image: "node:24", run: "true", setup: null, setupImage: null, env: {}, memoryBytes: 1 << 30, cpuMillis: null, setupMemoryBytes: null, setupCpuMillis: null, timeoutMs: 60_000, services: [], tree: token, repos: [] } as unknown as CheckArgs;
  const pod = checkPod(cfg(), { id: "c1", slug: "personal", name: "Personal" }, args);
  const tree = (pod.spec.initContainers as { name: string; command: string[] }[]).find((c) => c.name === "tree")!;
  return tree.command[2];
}

/** Runs the rendered script on this machine: its forwarder at `port`, its /work and /scratch under a new directory, and `wget -qO <file> <url>` done by node. `older` drops the script's ask for a gzip, as a pod an older agent rendered. */
async function runPod(port: number, older = false): Promise<{ work: string; fetched: Buffer; message: string }> {
  const root = mkdtempSync(path.join(dir, "pod-"));
  mkdirSync(path.join(root, "work"));
  mkdirSync(path.join(root, "scratch"));
  let local = treeScript().replaceAll("http://afk-cell-agent.afk-cell-fixture.svc:8082/", `http://127.0.0.1:${port}/`).replaceAll("/scratch/", `${root}/scratch/`).replaceAll(" /work tree", ` ${root}/work tree`).replaceAll("/dev/termination-log", `${root}/termination-log`);
  if (older) local = local.replaceAll("?packed=gzip", "");
  // What came is kept, before the script's own rm.
  local = local.replace("\nrm -f", `\ncp ${root}/scratch/t.tar ${root}/fetched\nrm -f`);
  const wget = `wget() { node -e 'fetch(process.argv[2]).then(async (r) => { if (!r.ok) process.exit(1); require("fs").writeFileSync(process.argv[1], Buffer.from(await r.arrayBuffer())); })' "$2" "$3"; }`;
  await promisify(execFile)("sh", ["-c", `${wget}\n${local}`], { cwd: root });
  return { work: path.join(root, "work"), fetched: readFileSync(path.join(root, "fetched")), message: readFileSync(path.join(root, "termination-log"), "utf8") };
}

/** A pod's fetch through a new agent's forwarder. */
async function throughForwarder(older = false) {
  const forwarder = agent().treeForwarder(0) as unknown as HttpServer;
  await new Promise<void>((r) => (forwarder.listening ? r() : forwarder.once("listening", () => r())));
  try {
    return await runPod((forwarder.address() as AddressInfo).port, older);
  } finally {
    forwarder.closeAllConnections();
    forwarder.close();
  }
}

/** Every file in a directory, by its path under it, with its bytes. */
const files = (root: string) =>
  readdirSync(root, { recursive: true })
    .map(String)
    .filter((f) => statSync(path.join(root, f)).isFile())
    .sort()
    .map((f) => [f, readFileSync(path.join(root, f)).toString("hex")]);
const isGzip = (b: Buffer) => b.subarray(0, 2).toString("hex") === "1f8b";

describe("a check pod's tree, gzipped where both ends can (AFK-13362)", () => {
  beforeEach(() => {
    asked.length = 0;
    hubIs = "new";
  });

  it("is asked for gzipped by the pod's tree container", () => {
    expect(treeScript()).toContain(`\nf "http://afk-cell-agent.afk-cell-fixture.svc:8082/trees/${token}?packed=gzip" /work tree\n`);
  });

  it("stamps the fetch in the container's termination message, which the agent reads into the check's times (AFK-14220)", async () => {
    const { fetched, message } = await throughForwarder();
    expect(message).toMatch(/^tree \d{16} \d{16} \d{16} \d+\n$/);
    const pod = { status: { initContainerStatuses: [{ name: "tree", state: { terminated: { exitCode: 0, message } } }] } };
    const [f, ...rest] = fetchesOf(pod).fetches!;
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ of: "tree", bytes: fetched.length });
    const at = [f.startedAt, f.fetchedAt, f.endedAt].map(Date.parse);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    // Stamped by the script's own `date`, on the machine's clock, so read as a span rather than against this process's.
    expect(at[2] - at[0]).toBeLessThan(60_000);
  });

  it("comes gzipped from a new hub through a new agent, and unpacks whole", async () => {
    const { work, fetched } = await throughForwarder();
    expect(asked).toEqual([{ url: `/api/cells/agent/tree/${token}?packed=gzip`, type: "application/gzip" }]);
    expect(isGzip(fetched)).toBe(true);
    expect(fetched.length).toBeLessThan(statSync(path.join(repo, "big.txt")).size / 10);
    expect(files(work)).toEqual(files(repo).filter(([f]) => !f.startsWith(".git")));
  });

  it("comes plain from an older hub that ignores the ask, through a new agent, and the same tar line unpacks it whole", async () => {
    hubIs = "old";
    const { work, fetched } = await throughForwarder();
    expect(asked).toEqual([{ url: `/api/cells/agent/tree/${token}?packed=gzip`, type: "application/x-tar" }]);
    expect(isGzip(fetched)).toBe(false);
    expect(files(work)).toEqual(files(repo).filter(([f]) => !f.startsWith(".git")));
  });

  it("comes plain from a new hub to an older agent, which never asks for a gzip, and unpacks whole", async () => {
    const { work, fetched } = await throughForwarder(true);
    expect(asked).toEqual([{ url: `/api/cells/agent/tree/${token}`, type: "application/x-tar" }]);
    expect(isGzip(fetched)).toBe(false);
    expect(files(work)).toEqual(files(repo).filter(([f]) => !f.startsWith(".git")));
  });

  it("asks the hub for nothing but a plain tar or the gzip, whatever else a pod puts in its query, and says which it sends", async () => {
    for (const [q, type] of [["packed=gzip", "application/gzip"], ["packed=gzip&x=1", "application/x-tar"], ["packed=zstd", "application/x-tar"], ["x=1", "application/x-tar"]]) {
      const forwarder = agent().treeForwarder(0) as unknown as HttpServer;
      await new Promise<void>((r) => (forwarder.listening ? r() : forwarder.once("listening", () => r())));
      try {
        const r = await fetch(`http://127.0.0.1:${(forwarder.address() as AddressInfo).port}/trees/${token}?${q}`);
        expect(r.headers.get("content-type")).toBe(type);
        await r.arrayBuffer();
      } finally {
        forwarder.closeAllConnections();
        forwarder.close();
      }
    }
    expect(asked.map((a) => a.url)).toEqual([`/api/cells/agent/tree/${token}?packed=gzip`, ...Array(3).fill(`/api/cells/agent/tree/${token}`)]);
  });
});
