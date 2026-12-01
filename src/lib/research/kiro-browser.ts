import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { BrowserHost, hostable, KEEPALIVE_MS, rpcError, serveBrowser } from "../browser-host.ts";
import { writeAfkToolConfig } from "../cli-secret-files.ts";
import { removeTree } from "../remove-tree.ts";
import type { KiroBrowser } from "../kiro-tools.ts";

/**
 * A Kiro research turn's browser (AFK-10525), started by the research
 * worker rather than by kiro-cli, as a session's runner starts a session's
 * (AFK-10252): an org that allows MCP only from its own registry drops every
 * server afk hands kiro-cli, so a browser handed over that way is never
 * there. The worker starts the turn's Playwright server behind a
 * `BrowserHost`, serves it on a loopback of the turn's own as
 * `/mcp/playwright`, behind a token of its own, and the turn reaches it by
 * `afk-tool`, with a shim on its PATH and the config `afk-tool` reads in a
 * mode-600 file, both in a directory of the turn's own, which also takes the
 * screenshots `afk-tool` writes. Research has no afk tools, so `/mcp/harness`
 * lists none. Where the browser doesn't start, the turn is told why.
 *
 * Only erasable TypeScript here: the pod's runner loads it under node's type
 * stripping.
 */

/** How `afk-tool` is run: the runner's node on `runner/afk-tool.mjs`. */
export interface AfkToolCommand {
  command: string;
  args: string[];
}

export interface HostedResearchBrowser {
  /** How the turn reaches it, which its steering says. */
  browser: KiroBrowser;
  /** What the turn's env gains: `afk-tool` on its PATH, its config and its scratch. */
  env: Record<string, string>;
  /** The browser, its loopback and its directory gone. */
  close(): void;
}


const quoted = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Starts the turn's browser from its stdio spec, or says why it can't. Null
 * where the spec is none the host can start.
 */
export async function hostResearchBrowser(
  spec: unknown,
  afkTool: AfkToolCommand,
  o: { cwd: string; env: Record<string, string | undefined>; keepaliveMs?: number },
): Promise<HostedResearchBrowser | null> {
  if (!hostable(spec)) return null;
  const env = Object.fromEntries(Object.entries(o.env).filter((e): e is [string, string] => typeof e[1] === "string"));
  const host = new BrowserHost({ server: spec, cwd: o.cwd, env });
  const state = await host.start();
  if (!state.up) {
    host.close();
    return { browser: { how: "none", why: state.why }, env: {}, close: () => {} };
  }
  const dir = mkdtempSync(path.join(tmpdir(), "afk-research-browser-"));
  const token = randomBytes(24).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  const server = http.createServer((req, res) => {
    const auth = Buffer.from(req.headers.authorization ?? "");
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      res.writeHead(401);
      return void res.end();
    }
    if (req.method === "POST" && req.url === "/mcp/playwright") return void serveBrowser(host, req, res, o.keepaliveMs ?? KEEPALIVE_MS).catch(() => res.destroy());
    if (req.method === "POST" && req.url === "/mcp/harness") return void harness(req, res);
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const config = path.join(dir, "afk-tool.json");
  writeAfkToolConfig(config, port, token, true);
  const binDir = path.join(dir, "bin");
  mkdirSync(binDir);
  writeFileSync(path.join(binDir, "afk-tool"), `#!/bin/sh\nexec ${[afkTool.command, ...afkTool.args].map(quoted).join(" ")} "$@"\n`, { mode: 0o755 });
  return {
    browser: { how: "command" },
    env: { PATH: [binDir, env.PATH].filter(Boolean).join(":"), AFK_TOOL_CONFIG: config, AFK_SCRATCH: dir },
    close: () => {
      if (!server.listening) return;
      host.close();
      server.close();
      server.closeAllConnections();
      void removeTree(dir);
    },
  };
}

/** Research's afk tools, as `afk-tool list` asks for them: none. */
async function harness(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  let m: { id?: unknown; method?: unknown } | null = null;
  try {
    m = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    // Answered as not one message below.
  }
  res.writeHead(200, { "content-type": "application/json" });
  if (m?.method === "tools/list") return void res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id ?? null, result: { tools: [] } }));
  res.end(JSON.stringify(rpcError(m?.id, "research has no afk tools: only its browser's, named browser_<tool>")));
}
