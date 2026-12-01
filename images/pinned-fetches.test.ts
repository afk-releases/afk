import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

/**
 * The pinned GitHub release assets afk's images carry (AFK-5995):
 * images/fetch.sh tries a transient failure again until its deadline and
 * fails anything else at once, the gateway's refusal of the CONNECT among
 * them; the hub image carries agent-sandbox's manifest at the chart's pin;
 * and integration's sandbox-install Job copies it from there, fetching
 * nothing. The servers here are on loopback, so no run reaches GitHub.
 */

const ROOT = path.resolve(import.meta.dirname, "..");
const SCRIPT = path.join(ROOT, "images/fetch.sh");
const BODY = "a pinned asset\n";
const SHA = createHash("sha256").update(BODY).digest("hex");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Serves each request by the next of `answers`, the last repeating; counts them. */
async function serve(answers: ((res: ServerResponse) => void)[]) {
  let seen = 0;
  const server = createServer((_req, res) => answers[Math.min(seen++, answers.length - 1)](res));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/asset`;
  return { url, seen: () => seen, close: () => new Promise((done) => server.close(done)) };
}

const status = (code: number) => (res: ServerResponse) => res.writeHead(code).end("no");
const body = (res: ServerResponse) => res.writeHead(200).end(BODY);
const reset = (res: ServerResponse) => res.socket?.destroy();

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

const PROXY_VARS = ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY", "no_proxy", "NO_PROXY"];

function run(url: string, o: { via?: string; sha?: string; env?: Record<string, string> } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "fetch-"));
  dirs.push(dir);
  const file = path.join(dir, "asset");
  const env: NodeJS.ProcessEnv = { ...process.env, FETCH_MAX_TIME: "1", FETCH_GAPS: "0", FETCH_DEADLINE_S: "30", ...o.env };
  for (const v of PROXY_VARS) delete env[v];
  if (o.via) Object.assign(env, { https_proxy: o.via, HTTPS_PROXY: o.via });
  const started = Date.now();
  return new Promise<{ code: number | null; stderr: string; ms: number; file: string }>((done) => {
    const child = spawn("sh", [SCRIPT, url, file, o.sha ?? SHA], { env });
    let stderr = "";
    child.stderr.on("data", (b) => (stderr += b));
    child.on("close", (code) => done({ code, stderr, ms: Date.now() - started, file }));
  });
}

describe.skipIf(process.platform !== "linux")("images/fetch.sh", () => {
  it("tries 504s and a reset again, and keeps what the next try serves once it matches its pin", async () => {
    const s = await serve([status(504), reset, status(504), body]);
    const r = await run(s.url);
    await s.close();
    expect(s.seen()).toBe(4);
    expect(r.stderr).toContain(`fetch: try 1 fetching ${s.url} failed (answered 504)`);
    expect(r.stderr).toContain("try 2");
    expect(r.code).toBe(0);
    expect(readFileSync(r.file, "utf8")).toBe(BODY);
  });

  it("gives up at its deadline, counted from the first try, naming the URL and the last answer", async () => {
    const s = await serve([status(504)]);
    const r = await run(s.url, { env: { FETCH_DEADLINE_S: "3", FETCH_GAPS: "1" } });
    await s.close();
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(new RegExp(`fetch: couldn't fetch ${s.url} after \\d tries over \\ds: answered 504`));
    expect(s.seen()).toBeGreaterThanOrEqual(2);
    expect(r.ms).toBeLessThan(6_000);
    expect(existsSync(r.file)).toBe(false);
  });

  it("fails a 404 at once", async () => {
    const s = await serve([status(404)]);
    const r = await run(s.url);
    await s.close();
    expect(s.seen()).toBe(1);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`fetch: couldn't fetch ${s.url}: answered 404`);
  });

  it.each([403, 407])("fails a proxy's %d to the CONNECT at once, read from curl's http_connect, as the gateway refuses a host", async (code) => {
    const p = await proxy(code);
    const r = await run("https://asset.example.test/asset", { via: p.url });
    await p.close();
    expect(p.seen()).toBe(1);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`fetch: couldn't fetch https://asset.example.test/asset: the proxy refused the CONNECT with ${code}`);
  });

  it("tries a proxy's 503 to the CONNECT again, as a fault upstream of the gateway", async () => {
    const p = await proxy(503);
    // The deadline counts whole seconds, so a gap of 0 and then one past it
    // makes exactly two tries however long the first takes under load.
    const r = await run("https://asset.example.test/asset", { via: p.url, env: { FETCH_DEADLINE_S: "3", FETCH_GAPS: "0 30" } });
    await p.close();
    expect(p.seen()).toBe(2);
    expect(r.stderr).toContain("after 2 tries");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("curl: (56)");
  });

  it("refuses what doesn't match its pinned sha256, and leaves no file", async () => {
    const s = await serve([body]);
    const r = await run(s.url, { sha: "0".repeat(64) });
    await s.close();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`fetch: ${s.url} doesn't match its pinned sha256`);
    expect(existsSync(r.file)).toBe(false);
  });
});

const read = (p: string) => readFileSync(path.join(ROOT, p), "utf8");
const arg = (dockerfile: string, name: string) => dockerfile.match(new RegExp(`^ARG ${name}=(\\S+)$`, "m"))?.[1];

describe("the images' pinned GitHub fetches", () => {
  it("go through fetch.sh, never a bare curl of a GitHub release", () => {
    for (const f of ["images/runner/Dockerfile", "images/hub/Dockerfile"]) {
      const d = read(f);
      expect(d, f).not.toMatch(/curl[^\n]*github\.com/);
      expect(d, f).toMatch(/sh \/tmp\/fetch\.sh "https:\/\/github\.com\//);
    }
    expect(read("images/runner/Dockerfile.dockerignore")).toContain("!images/fetch.sh");
  });

  it("carry agent-sandbox in the hub image at the integration chart's pin", () => {
    const hub = read("images/hub/Dockerfile");
    const values = parseAllDocuments(read("deploy/integration/chart/values.yaml"))[0].toJS().agentSandbox;
    expect(arg(hub, "AGENT_SANDBOX_VERSION")).toBe(values.version);
    expect(arg(hub, "AGENT_SANDBOX_SHA256")).toBe(values.sha256);
  });
});

const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!helm)("integration's sandbox-install Job", () => {
  it("copies the manifest from the hub image, fetching nothing, and keeps each container's last lines as its message", () => {
    const out = execFileSync(
      "helm",
      [
        "template", "afk-integration", path.join(ROOT, "deploy/integration/chart"), "-n", "devsquad-afk-integration",
        ...["env=integration", "image=hub", "host=integration-afk.cell.afk.example.com", "gateway.name=cell", "gateway.namespace=cell", "cell.runner=runner", "cell.toolchain.image=toolchain", "installWait=25"].flatMap((s) => ["--set", s]),
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const job = parseAllDocuments(out).map((d) => d.toJS()).find((d) => d?.kind === "Job" && d.metadata.name === "afk-integration-sandbox-install");
    const pod = job.spec.template.spec;
    const [copy] = pod.initContainers;
    expect(copy.image).toBe("hub");
    expect(copy.envFrom).toBeUndefined();
    const version = parseAllDocuments(read("deploy/integration/chart/values.yaml"))[0].toJS().agentSandbox.version;
    expect(copy.command.join("\n")).toContain(`/app/agent-sandbox/${version}/sandbox-with-extensions.yaml`);
    expect(JSON.stringify(pod)).not.toMatch(/github\.com|fetch\(/);
    expect(pod.containers[0].command.join("\n")).toMatch(/sha256sum -c -/);
    for (const c of [...pod.initContainers, ...pod.containers]) expect(c.terminationMessagePolicy, c.name).toBe("FallbackToLogsOnError");
  });
});
