import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/*
 * The Security lead's term 3 on the forwarder's route (AFK-9839, §1 of
 * AFK-9772's record), as a test (AFK-9773): a runner behind a gateway, booted
 * with its session's gateway token, leaves that token in no environ, no
 * cmdline and no file what its session starts can read. The runner runs as
 * a pod's does (AFK_GATEWAY set, sealed by sealed.c built as the image builds
 * it), against a stand-in hub, with a stand-in CLI that writes its own env
 * and argv where the census reads them and starts a child of its own. The
 * census then reads, as the session's uid, every descendant of the runner's
 * environ and cmdline, the runner's own (refused: it is sealed), and every
 * file under the session's home, secrets dir and workspace. Skipped where
 * there is no C compiler or no Node headers to build the seal with.
 */

const ROOT = path.resolve(__dirname, "..");
const HEADERS = path.join(path.dirname(path.dirname(process.execPath)), "include", "node");
const buildable = process.platform === "linux" && spawnSync("cc", ["--version"], { cwd: tmpdir() }).status === 0 && existsSync(path.join(HEADERS, "node_api.h"));
const HELD = "afkgw2.census.c.p.do.a.1.2.sig";

const dir = mkdtempSync(path.join(tmpdir(), "afk-census-"));
let runner: ChildProcess | null = null;
let hub: http.Server | null = null;
afterAll(() => {
  runner?.kill("SIGKILL");
  hub?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Every pid whose parent chain reaches `root`. */
function descendants(root: number): number[] {
  const parent = new Map<number, number>();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      parent.set(Number(name), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]));
    } catch {
      // Gone already.
    }
  }
  const out: number[] = [];
  for (const pid of parent.keys()) {
    for (let p = parent.get(pid); p && p > 1; p = parent.get(p)) {
      if (p === root) {
        out.push(pid);
        break;
      }
    }
  }
  return out;
}

function filesUnder(at: string): string[] {
  if (!existsSync(at)) return [];
  return readdirSync(at, { recursive: true, encoding: "utf8" })
    .map((f) => path.join(at, f))
    .filter((f) => {
      try {
        return statSync(f).isFile();
      } catch {
        return false;
      }
    });
}

describe.runIf(buildable)("a runner behind a gateway leaves its session no gateway token (AFK-9773, term 3)", () => {
  it("in no environ, cmdline or file its session can read, while the forwarder holds it", { timeout: 90_000 }, async () => {
    const sealed = path.join(dir, "sealed.node");
    const made = spawnSync("cc", ["-shared", "-fPIC", "-O2", `-I${HEADERS}`, "-DNODE_GYP_MODULE_NAME=sealed", "-o", sealed, path.join(ROOT, "images", "runner", "sealed.c")], { cwd: dir, encoding: "utf8" });
    expect(made.status, made.stderr).toBe(0);
    const home = path.join(dir, "home");
    const secrets = path.join(dir, "secrets");
    const work = path.join(dir, "workspace");
    const seen = path.join(dir, "seen");
    for (const d of [home, secrets, work, seen]) mkdirSync(d, { recursive: true });
    // The stand-in CLI: its env and argv where the census reads them, and a child of its own, as a session's shell is.
    const cli = path.join(dir, "claude");
    writeFileSync(cli, `#!/bin/sh\nenv > ${seen}/cli.env\necho "$@" > ${seen}/cli.argv\nsleep 60 &\nexec sleep 60\n`);
    chmodSync(cli, 0o755);
    // A stand-in hub that takes every call, holding the inbox's long poll.
    hub = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (req.url?.includes("/inbox")) return void setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end('{"items":[]}'), 2000);
        res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      });
    });
    const port = await new Promise<number>((r) => hub!.listen(0, "127.0.0.1", () => r((hub!.address() as AddressInfo).port)));
    const proxy = "http://afk-pod-forwarder.invalid:3128";
    const boot = {
      protocol: 1,
      sessionId: "census-session",
      token: "afkrun.census",
      server: `http://127.0.0.1:${port}`,
      label: "census",
      options: { cwd: work, pathToClaudeCodeExecutable: cli },
      env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: "localhost,127.0.0.1,::1" },
      hooks: [],
      canUseTool: false,
      mcp: [],
      files: [{ path: path.join(secrets, "playwright-mcp.json"), content: JSON.stringify({ browser: { launchOptions: { proxy: { server: proxy } } } }) }],
      gateway: { token: HELD },
      // As a pod's boot has it: the CLI's env is then the runner's own beneath the boot's, as a terminal's is.
      toolchainEnv: { container: {}, remote: {} },
    };
    let log = "";
    runner = spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", path.join(ROOT, "runner", "runner.mts")], {
      env: { NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: home, AFK_GATEWAY: "afk-gateway.cell.svc", AFK_RUNNER_SEALED_NODE: sealed },
      stdio: ["pipe", "ignore", "pipe"],
    });
    runner.stderr!.on("data", (d: Buffer) => (log += d.toString("utf8")));
    runner.stdin!.end(JSON.stringify(boot));
    const end = Date.now() + 60_000;
    while (!existsSync(path.join(seen, "cli.env")) && Date.now() < end) await new Promise((r) => setTimeout(r, 250));
    expect(existsSync(path.join(seen, "cli.env")), log).toBe(true);
    await new Promise((r) => setTimeout(r, 500));
    expect(log).toMatch(/forwarding to its gateway from 127\.0\.0\.1/);
    expect(log).not.toContain(HELD);

    // The runner's own environ is root's: it is sealed.
    expect(() => readFileSync(`/proc/${runner!.pid}/environ`)).toThrow(/EACCES/);
    // Every descendant's environ and cmdline that the session's uid can read: none holds the token.
    const pids = descendants(runner.pid!);
    expect(pids.length).toBeGreaterThanOrEqual(2);
    const read: string[] = [];
    for (const pid of pids) {
      for (const what of ["environ", "cmdline"]) {
        try {
          const text = readFileSync(`/proc/${pid}/${what}`, "utf8");
          read.push(`${pid}/${what}`);
          expect(text, `${pid}/${what}`).not.toContain(HELD);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT" && (e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
        }
      }
    }
    expect(read.length).toBeGreaterThanOrEqual(4);
    // The CLI was given the forwarder's loopback address, with no userinfo.
    const env = readFileSync(path.join(seen, "cli.env"), "utf8");
    expect(env).toMatch(/^HTTPS_PROXY=http:\/\/127\.0\.0\.1:\d+$/m);
    // Every file it can read under its home, its secrets and its workspace: none holds the token.
    const files = [...filesUnder(home), ...filesUnder(secrets), ...filesUnder(work), ...filesUnder(seen)];
    expect(files.some((f) => f.endsWith("playwright-mcp.json"))).toBe(true);
    for (const f of files) expect(readFileSync(f, "utf8"), f).not.toContain(HELD);
  });
});
