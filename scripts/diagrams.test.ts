import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * scripts/diagrams.sh's fetch of D2 (AFK-5238): a transient failure is tried
 * again, four tries in all, and a spent bound exits 75, the lander's
 * NETWORK_EXIT. The server here is on loopback and serves bytes of its own,
 * which can't match the pinned sha256, so no run reaches GitHub or renders.
 */

const WT = path.resolve(import.meta.dirname, "..");
const SCRIPT = path.join(WT, "scripts/diagrams.sh");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Serves each request by the next of `answers`, the last repeating; counts them. */
async function serve(answers: ((res: ServerResponse) => void)[]) {
  let seen = 0;
  const server = createServer((_req, res) => answers[Math.min(seen++, answers.length - 1)](res));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/d2.tar.gz`;
  return { url, seen: () => seen, close: () => new Promise((done) => server.close(done)) };
}

const status = (code: number) => (res: ServerResponse) => res.writeHead(code).end("no");
const bytes = (res: ServerResponse) => res.writeHead(200).end("not d2");

/** A proxy on loopback that answers every CONNECT with `code`, as the cell gateway refuses a host; counts them. */
async function proxy(code: number) {
  let seen = 0;
  const server: Server = createServer((_req, res) => res.writeHead(400).end());
  server.on("connect", (_req, socket) => {
    seen++;
    socket.end(`HTTP/1.1 ${code} Refused\r\nContent-Length: 0\r\n\r\n`);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, seen: () => seen, close: () => new Promise((done) => server.close(done)) };
}

/** The pod's own proxy variables, lower and upper case, so a test's proxy alone is in play. */
const PROXY_VARS = ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY", "no_proxy", "NO_PROXY"];

function run(url: string, via?: string): Promise<{ code: number | null; stderr: string; ms: number }> {
  const cache = mkdtempSync(path.join(tmpdir(), "d2-cache-"));
  dirs.push(cache);
  const env: NodeJS.ProcessEnv = { ...process.env, D2_URL: url, D2_CACHE: cache, D2_FETCH_MAX_TIME: "1", D2_FETCH_GAPS: "0 0 0" };
  for (const v of PROXY_VARS) delete env[v];
  if (via) Object.assign(env, { https_proxy: via, HTTPS_PROXY: via, no_proxy: "", NO_PROXY: "" });
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn("sh", [SCRIPT, "--check"], { cwd: cache, env });
    let stderr = "";
    child.stderr.on("data", (b) => (stderr += b));
    child.on("close", (code) => done({ code, stderr, ms: Date.now() - started }));
  });
}

describe.skipIf(process.platform !== "linux")("diagrams.sh's fetch of D2", () => {
  it("tries a 504 again, and holds what the next try serves to the pinned sha256", async () => {
    const s = await serve([status(504), bytes]);
    const r = await run(s.url);
    await s.close();
    expect(s.seen()).toBe(2);
    expect(r.stderr).toContain(`try 1 of 4 fetching D2 from ${s.url} failed (answered 504)`);
    expect(r.stderr).toContain("checksum did NOT match");
    expect(r.code).not.toBe(0);
    expect(r.code).not.toBe(75);
  });

  it("exits 75 after four tries answered 504, naming the URL", async () => {
    const s = await serve([status(504)]);
    const r = await run(s.url);
    await s.close();
    expect(s.seen()).toBe(4);
    expect(r.code).toBe(75);
    expect(r.stderr).toContain(`diagrams: couldn't fetch D2 from ${s.url} after 4 tries: answered 504`);
    expect(r.ms).toBeLessThan(20_000);
  });

  it("fails a 404 at once, not as the network's", async () => {
    const s = await serve([status(404)]);
    const r = await run(s.url);
    await s.close();
    expect(s.seen()).toBe(1);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`diagrams: couldn't fetch D2 from ${s.url}: answered 404`);
  });

  it("fails a proxy's 403 to the CONNECT at once, not as the network's", async () => {
    const p = await proxy(403);
    const r = await run("https://d2.example.test/d2.tar.gz", p.url);
    await p.close();
    expect(p.seen()).toBe(1);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("diagrams: couldn't fetch D2 from https://d2.example.test/d2.tar.gz: the proxy refused the CONNECT with 403");
  });

  it("tries a proxy's 503 to the CONNECT again, and exits 75 once the tries are spent", async () => {
    const p = await proxy(503);
    const r = await run("https://d2.example.test/d2.tar.gz", p.url);
    await p.close();
    expect(p.seen()).toBe(4);
    expect(r.code).toBe(75);
    expect(r.stderr).toContain("after 4 tries: curl: (56)");
  });

  it("cuts a try held past its cap, and takes the next", async () => {
    const s = await serve([(res) => setTimeout(() => bytes(res), 3000), bytes]);
    const r = await run(s.url);
    await s.close();
    expect(s.seen()).toBe(2);
    expect(r.stderr).toContain("try 1 of 4");
    expect(r.stderr).toContain("checksum did NOT match");
    expect(r.code).not.toBe(75);
  });
});
