/**
 * The agent in a person's shell pod on a hub (AFK-1124, ADR 0083).
 *
 *   node agent.mts serve   the pod's own process: holds the shells
 *   node agent.mts pipe    what the hub's server execs: one connection to it
 *
 * The pod listens on no port. Its shells are reached only through the
 * Kubernetes exec API, which only the hub's server's Role reaches: each exec
 * runs `pipe`, which joins the exec's stdin and stdout to the agent's unix
 * socket, and the two ends speak `shell-wire.ts`'s frames, each connection
 * served by `shell-agent-core.ts`. The shells are `shell-host.ts`'s, the same bookkeeping a Mac's terminal does, so the
 * scrollback, reattach and a command card's placement work as on the M5, and
 * the shells outlive the hub's server: a release or a second replica just
 * execs again.
 *
 * Nothing it holds is written anywhere lasting: home is a memory-backed
 * emptyDir, and an hour with no byte in or out of any shell ends the agent,
 * and with it the pod, whose sign-ins go with it. The server deletes the
 * finished pod; the termination message says it went for idleness.
 */
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { ensureCaBundle, ensureHomeKubeconfig, pushList, serveConnection, type AgentContext } from "../src/lib/shell-agent-core.ts";
import { createShellHost, TERM } from "../src/lib/shell-host.ts";

const SOCK = process.env.AFK_SHELL_SOCK || "/run/afk-shell/agent.sock";
const IDLE_MS = Number(process.env.AFK_SHELL_IDLE_MS || 60 * 60 * 1000);
const HOME = process.env.HOME || os.homedir();

if (process.argv[2] === "pipe") pipe();
else if (process.argv[2] === "serve") void serve();
else {
  console.error("usage: agent.mts serve | pipe");
  process.exit(2);
}

function pipe(): void {
  const conn = net.connect(SOCK);
  conn.on("error", (e) => {
    console.error(`afk-shell: ${e.message}`);
    process.exit(1);
  });
  process.stdin.pipe(conn);
  conn.pipe(process.stdout);
  conn.on("end", () => process.exit(0));
  process.stdin.on("end", () => conn.end());
}

async function serve(): Promise<void> {
  // Before any shell starts: the person's kubeconfig, and the installation's
  // contexts copied beside it, both in home, where kubectl can write (AFK-4805).
  ensureHomeKubeconfig(HOME);
  // And the installation's CA beside the public roots, in memory, where the
  // pod mounts one (AFK-8593).
  ensureCaBundle();
  const pty = await import("node-pty");
  let last = Date.now();
  const ctx = { home: HOME, watchers: new Set() } as unknown as AgentContext;
  ctx.host = createShellHost({
    async spawn(req) {
      const shell = process.env.SHELL || "/bin/bash";
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && !k.startsWith("AFK_SHELL_")) env[k] = v;
      }
      const child = pty.spawn(shell, ["-l"], {
        name: TERM,
        cols: 80,
        rows: 24,
        cwd: existsSync(req.cwd) ? req.cwd : HOME,
        encoding: null,
        env: { ...env, TERM },
      });
      return { pty: child };
    },
    changed: () => pushList(ctx),
    activity() {
      last = Date.now();
    },
  });

  mkdirSync(path.dirname(SOCK), { recursive: true });
  rmSync(SOCK, { force: true });
  const server = net.createServer((conn) => serveConnection(conn, ctx));
  server.listen(SOCK, () => {
    chmodSync(SOCK, 0o600);
    console.log(`afk-shell: serving on ${SOCK}, ending after ${IDLE_MS} ms idle`);
  });

  const end = async (why: string) => {
    try {
      writeFileSync("/dev/termination-log", why);
    } catch {
      // Not in a pod: a test, or a run by hand.
    }
    await ctx.host.closeAll();
    process.exit(0);
  };
  setInterval(() => {
    if (Date.now() - last >= IDLE_MS) void end("idle");
  }, Math.min(30_000, Math.max(1_000, IDLE_MS / 4))).unref();
  process.on("SIGTERM", () => void end("stopped"));
}
