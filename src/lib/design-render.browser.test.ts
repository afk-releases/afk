import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { stillsBrowsers } from "./design-render";

/**
 * A browser `launch()` starts dies with the process that launched it
 * (AFK-2769), however that process goes. Runs where a browser is installed,
 * as the stills' own browser tests do, and is skipped where none is.
 *
 * The server is a plain `node` of its own, loading `design-render.ts` as the
 * runner does, with no build: a SIGKILL of the test's own process would end
 * the test.
 */

const exe = stillsBrowsers()[0];

const SERVER = `
import { launch } from ${JSON.stringify(path.resolve(__dirname, "design-render.ts"))};
process.on("SIGTERM", () => process.exit(0));
await launch(process.argv[1], { noSandbox: process.platform === "linux" });
console.log("up");
setInterval(() => {}, 1000);
`;

const servers: ChildProcess[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.kill("SIGKILL");
});

/** Every pid beneath `root`, read now from `ps`. */
function descendants(root: number): number[] {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", cwd: tmpdir() })
    .split("\n")
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter(([pid, ppid]) => pid > 0 && ppid >= 0);
  const out: number[] = [];
  const walk = (p: number) => {
    for (const [pid, ppid] of rows) {
      if (ppid === p) {
        out.push(pid);
        walk(pid);
      }
    }
  };
  walk(root);
  return out;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Start a server that has launched a browser; its process, and the browser's pids. */
async function serverWithBrowser(): Promise<{ server: ChildProcess; browser: number[] }> {
  const server = spawn(process.execPath, ["--input-type=module", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "-e", SERVER, exe!], { stdio: ["ignore", "pipe", "inherit"] });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.stdout!.on("data", (c: Buffer) => c.toString().includes("up") && resolve());
    server.once("exit", (code) => reject(new Error(`the server exited (${code}) before its browser was up`)));
  });
  return { server, browser: descendants(server.pid!) };
}

async function gone(pids: number[], withinMs = 10_000): Promise<number[]> {
  const deadline = Date.now() + withinMs;
  while (Date.now() < deadline && pids.some(alive)) await new Promise((r) => setTimeout(r, 100));
  const left = pids.filter(alive);
  for (const pid of left) process.kill(pid, "SIGKILL");
  return left;
}

describe.skipIf(!exe)("a launched browser's life", () => {
  it("ends with a server killed by SIGKILL, which runs no exit hook", async () => {
    const { server, browser } = await serverWithBrowser();
    expect(browser.length).toBeGreaterThan(0);
    server.kill("SIGKILL");
    expect(await gone(browser)).toEqual([]);
  }, 30_000);

  it("ends with a server stopped by SIGTERM", async () => {
    const { server, browser } = await serverWithBrowser();
    expect(browser.length).toBeGreaterThan(0);
    server.kill("SIGTERM");
    expect(await gone(browser)).toEqual([]);
  }, 30_000);
});
