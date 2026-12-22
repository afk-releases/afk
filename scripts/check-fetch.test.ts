import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { NETWORK_EXIT, networkFailure } from "../src/lib/check-place/shared.ts";

/**
 * The `kube` check's pinned fetches (AFK-7448): scripts/check-fetch.sh tries
 * a transient failure again within its bound and then exits 75, fails
 * anything else at once, and says nothing on a retried try that
 * `networkFailure` would read; and the agent-sandbox manifest that
 * scripts/kube-api.sh fetches is the one cluster-base installs. The servers
 * here are on loopback, so no run reaches the outside.
 */

const ROOT = path.resolve(import.meta.dirname, "..");
const SCRIPT = path.join(ROOT, "scripts/check-fetch.sh");
const BODY = "a pinned asset\n";
const SHA = createHash("sha256").update(BODY).digest("hex");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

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
/** Sends the headers and then nothing, so curl's --max-time ends the try with its exit 28. */
const stall = (res: ServerResponse) => res.writeHead(200, { "content-length": "100" }).write("x");

/** A proxy on loopback answering every CONNECT with `code`, as the cell gateway refuses a host. */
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
  const dir = mkdtempSync(path.join(tmpdir(), "check-fetch-"));
  dirs.push(dir);
  const file = path.join(dir, "asset");
  const env: NodeJS.ProcessEnv = { ...process.env, CHECK_FETCH_MAX_TIME: "1", CHECK_FETCH_GAPS: "0", CHECK_FETCH_DEADLINE_S: "30", ...o.env };
  for (const v of PROXY_VARS) delete env[v];
  if (o.via) Object.assign(env, { https_proxy: o.via, HTTPS_PROXY: o.via });
  return new Promise<{ code: number | null; stderr: string; file: string }>((done) => {
    const child = spawn("sh", [SCRIPT, url, file, o.sha ?? SHA], { cwd: dir, env });
    let stderr = "";
    child.stderr.on("data", (b) => (stderr += b));
    child.on("close", (code) => done({ code, stderr, file }));
  });
}

describe.skipIf(process.platform !== "linux")("scripts/check-fetch.sh", () => {
  it("tries 504s and a reset again, and keeps what the next try serves once it matches its pin", async () => {
    const s = await serve([status(504), reset, body]);
    const r = await run(s.url);
    await s.close();
    expect(s.seen()).toBe(3);
    expect(r.stderr).toContain(`check-fetch: try 1 fetching ${s.url} failed (answered 504)`);
    expect(r.stderr).toMatch(/try 2 fetching .* failed \(curl exit (52|56)\)/);
    expect(r.code).toBe(0);
    expect(readFileSync(r.file, "utf8")).toBe(BODY);
  });

  it("exits 75 once its bound is spent, naming the URL, the tries and curl's last words, and its retried tries quote nothing networkFailure reads", async () => {
    const s = await serve([stall]);
    const r = await run(s.url, { env: { CHECK_FETCH_DEADLINE_S: "4", CHECK_FETCH_GAPS: "1" } });
    await s.close();
    expect(r.code).toBe(NETWORK_EXIT);
    expect(r.stderr).toMatch(new RegExp(`check-fetch: couldn't fetch ${s.url} after \\d tries over \\ds: curl exit 28 \\(curl: \\(28\\) Operation timed out`));
    expect(existsSync(r.file)).toBe(false);
    const retried = r.stderr.split("\n").filter((l) => l.includes("trying again"));
    expect(retried.length).toBeGreaterThan(0);
    for (const line of retried) expect(networkFailure(line), line).toBeNull();
  });

  it("fails a 404 at once", async () => {
    const s = await serve([status(404)]);
    const r = await run(s.url);
    await s.close();
    expect(s.seen()).toBe(1);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`check-fetch: couldn't fetch ${s.url}: answered 404`);
  });

  it("fails a proxy's 403 to the CONNECT at once, as the gateway refuses a host off its list", async () => {
    const p = await proxy(403);
    const r = await run("https://asset.example.test/asset", { via: p.url });
    await p.close();
    expect(p.seen()).toBe(1);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("check-fetch: couldn't fetch https://asset.example.test/asset: the proxy refused the CONNECT with 403");
  });

  it("refuses what doesn't match its pinned sha256, and leaves no file", async () => {
    const s = await serve([body]);
    const r = await run(s.url, { sha: "0".repeat(64) });
    await s.close();
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`check-fetch: ${s.url} doesn't match its pinned sha256`);
    expect(existsSync(r.file)).toBe(false);
  });
});

describe.skipIf(process.platform !== "linux")("scripts/kube-api.sh", () => {
  // A curl that answers every fetch with a body no pin matches, and a uname
  // naming the machine, so the first fetch fails naming the URL and the pin
  // it was held to, and nothing reaches the outside.
  const pick = (machine: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), "kube-api-"));
    dirs.push(dir);
    const bin = path.join(dir, "bin");
    execFileSync("mkdir", ["-p", bin], { cwd: dir });
    writeFileSync(path.join(bin, "uname"), `#!/bin/sh\necho ${machine}\n`, { mode: 0o755 });
    writeFileSync(path.join(bin, "curl"), '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done\necho stand-in > "$out"\nprintf "200 000"\n', { mode: 0o755 });
    try {
      execFileSync("sh", [path.join(ROOT, "scripts/kube-api.sh"), path.join(dir, "out")], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: "pipe" });
      return "";
    } catch (e) {
      return String((e as { stderr: Buffer }).stderr);
    }
  };

  it.each([
    ["x86_64", "amd64", "88619f24329ace76d9c2f7c2fbdd5a8a28831e711df403d7aaca93ece51254fb"],
    ["aarch64", "arm64", "aeed0f326a674e8dbd23852b48865dbbc4b7b165cd8e4e860f8b40052b13d728"],
    ["arm64", "arm64", "aeed0f326a674e8dbd23852b48865dbbc4b7b165cd8e4e860f8b40052b13d728"],
  ])("on a machine that names itself %s, fetches %s's kube-apiserver against that build's pin", (machine, arch, sha) => {
    expect(pick(machine)).toContain(`check-fetch: https://dl.k8s.io/release/v1.36.6/bin/linux/${arch}/kube-apiserver doesn't match its pinned sha256 ${sha}`);
  });

  it("fetches nothing for a machine it pins no build for", () => {
    expect(pick("riscv64")).toContain("kube-api: no kube-apiserver pinned for riscv64");
  });
});

describe("the agent-sandbox manifest the kube check fetches", () => {
  it("is the version cluster-base installs in every cell, at the integration chart's sha256", () => {
    const read = (p: string) => readFileSync(path.join(ROOT, p), "utf8");
    const installed = read("deploy/cluster-base/install.sh").match(/^AGENT_SANDBOX_VERSION=(\S+)/m)?.[1];
    const pinned = parseAllDocuments(read("deploy/integration/chart/values.yaml"))[0].toJS().agentSandbox;
    expect(installed).toBeTruthy();
    expect(pinned.version).toBe(installed);
    expect(pinned.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe.skipIf(process.platform !== "linux")("scripts/helm-bin.sh", () => {
  // As for kube-api.sh: a stand-in curl and uname, so the fetch fails naming
  // the URL and the pin it was held to, and nothing reaches the outside.
  const pick = (machine: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), "helm-bin-"));
    dirs.push(dir);
    const bin = path.join(dir, "bin");
    execFileSync("mkdir", ["-p", bin], { cwd: dir });
    writeFileSync(path.join(bin, "uname"), `#!/bin/sh\necho ${machine}\n`, { mode: 0o755 });
    writeFileSync(path.join(bin, "curl"), '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done\necho stand-in > "$out"\nprintf "200 000"\n', { mode: 0o755 });
    try {
      execFileSync("sh", [path.join(ROOT, "scripts/helm-bin.sh"), path.join(dir, "out")], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: "pipe" });
      return "";
    } catch (e) {
      return String((e as { stderr: Buffer }).stderr);
    }
  };

  it.each([
    ["x86_64", "amd64", "6cdf79e68da335e67f615c89c9ff090ff4733dbfef5ee8fd5f93ffbdd7460656"],
    ["aarch64", "arm64", "4df87b2eb63600185b960efb3eb16524e4cc50a0165555943639fae4ca462637"],
    ["arm64", "arm64", "4df87b2eb63600185b960efb3eb16524e4cc50a0165555943639fae4ca462637"],
  ])("on a machine that names itself %s, fetches %s's helm against that build's pin", (machine, arch, sha) => {
    expect(pick(machine)).toContain(`check-fetch: https://get.helm.sh/helm-v4.3.3-linux-${arch}.tar.gz doesn't match its pinned sha256 ${sha}`);
  });

  it("fetches nothing for a machine it pins no build for", () => {
    expect(pick("riscv64")).toContain("helm-bin: no helm pinned for riscv64");
  });

  it("fetches the helm the hub delivers with, images/hub/Dockerfile's HELM_VERSION", () => {
    const read = (p: string) => readFileSync(path.join(ROOT, p), "utf8");
    const hub = read("images/hub/Dockerfile").match(/^ARG HELM_VERSION=(\S+)/m)?.[1];
    expect(hub).toBeTruthy();
    expect(read("scripts/helm-bin.sh").match(/^HELM_VERSION=(\S+)/m)?.[1]).toBe(hub);
  });
});
