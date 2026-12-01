/**
 * A session's afk token, handed to its CLI in files rather than on its
 * command line or in its environment (AFK-771).
 *
 * The token reaches the CLI twice: as the bearer on each MCP server the
 * runner proxies, and as the header the session's git sends to afk's remote
 * (AFK-650). The SDK writes `mcpServers` onto the CLI's argv as
 * `--mcp-config <json>`, and git's config went in as `GIT_CONFIG_VALUE_<n>`,
 * so `ps aux` or `ps -E` in any session printed every live session's token,
 * and the runner redacts only its own. Every session runs as the same OS
 * user, so what keeps one session from reading another's files is the
 * directory they go in: the session's own `session-secrets/<id>/`, mode 700,
 * which the classifier's credential line already calls another session's
 * grant. Never the runners folder, which sessions are sent to for logs.
 *
 * - **MCP:** every server that is not an in-process `sdk` one goes in a file,
 *   passed as `extraArgs["mcp-config"]`, so the SDK writes
 *   `--mcp-config <path>`; with no such server left in `mcpServers` it writes
 *   no JSON of its own. Removed when its CLI exits.
 * - **Git:** the header goes in a git config file, and the environment
 *   carries only `include.path` naming it (`gitIncludeEnv`). Written before
 *   the CLI starts, removed when the runner exits.
 * - **`afk-tool`** (AFK-7502): the runner's loopback URL and the token, as
 *   JSON, in a file `AFK_TOOL_CONFIG` names, so the command reaches the
 *   session's tools on either engine. Written once the runner's port is
 *   listening, removed when the runner exits.
 *
 * Each runner names its own files, never shared: a revive starts a new runner
 * while the old one may still be on its way out, and the old one's clean-up
 * must not take the new one's files with it.
 *
 * The runner runs this file under node's type stripping, so only erasable
 * TypeScript here, and imports carry their `.ts`.
 */
import type { Options, SpawnOptions, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { secretsInFile, type ExactSecret } from "./redaction.ts";

/** Fresh file names for one runner of a session, in its secrets directory. */
export function cliSecretFilePaths(dir: string): { mcpConfig: string; gitConfig: string; afkTool: string } {
  const spawn = randomBytes(4).toString("hex");
  return {
    mcpConfig: path.join(/*turbopackIgnore: true*/ dir, `runner-${spawn}.mcp.json`),
    gitConfig: path.join(/*turbopackIgnore: true*/ dir, `runner-${spawn}.gitconfig`),
    afkTool: path.join(/*turbopackIgnore: true*/ dir, `runner-${spawn}.afk-tool.json`),
  };
}

/** Take a secret file away; already gone is fine. */
export function removeCliSecretFile(file: string): void {
  rmSync(file, { force: true });
}

function writePrivate(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, content, { mode: 0o600 });
  // `mode` applies only to a file the write creates.
  chmodSync(file, 0o600);
}

/**
 * Git config that sends `token` with every request to afk's remote at
 * `origin`, as `http.<afk>/git/.extraHeader`, written to `file`.
 */
export function writeGitTokenConfig(file: string, origin: string, token: string): void {
  writePrivate(file, `[http "${origin.replace(/\/+$/, "")}/git/"]\n\textraHeader = Authorization: Bearer ${token}\n`);
}

/**
 * What `afk-tool` reads (AFK-7502): the runner's loopback on `port` and the
 * session's `token`, written to `file`, and whether the runner serves the
 * session's browser there too (AFK-10252).
 */
export function writeAfkToolConfig(file: string, port: number, token: string, browser = false): void {
  writePrivate(file, `${JSON.stringify({ url: `http://127.0.0.1:${port}`, token, ...(browser ? { browser: true } : {}) })}\n`);
}

/**
 * The options with every MCP server the CLI is to connect to itself written
 * to `file` and named by its path, and their spawner wrapped so the file goes
 * when the CLI exits. In-process `sdk` servers stay, since the SDK hands those
 * over on stdin. Options with no such server come back as they were.
 */
export function withMcpConfigFile<O extends Pick<Options, "mcpServers" | "extraArgs" | "spawnClaudeCodeProcess">>(
  options: O,
  file: string,
): O {
  const kept: NonNullable<Options["mcpServers"]> = {};
  const filed: NonNullable<Options["mcpServers"]> = {};
  for (const [name, server] of Object.entries(options.mcpServers ?? {})) {
    if (server.type === "sdk" && "instance" in server) kept[name] = server;
    else filed[name] = server;
  }
  if (Object.keys(filed).length === 0) return options;
  writePrivate(file, JSON.stringify({ mcpServers: filed }));
  const spawner = options.spawnClaudeCodeProcess;
  return {
    ...options,
    mcpServers: kept,
    extraArgs: { ...options.extraArgs, "mcp-config": file },
    spawnClaudeCodeProcess: spawner
      ? (spawn: SpawnOptions): SpawnedProcess => {
          const child = spawner(spawn);
          child.once("exit", () => removeCliSecretFile(file));
          return child;
        }
      : undefined,
  };
}

/**
 * The variables a Claude account's credential still reaches the CLI in,
 * because Claude Code offers that provider no other route (AFK-859,
 * *Providers*): a subscription's token, a Bedrock API key, a Foundry key.
 */
export const CLAUDE_CREDENTIAL_VARS = ["CLAUDE_CODE_OAUTH_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "ANTHROPIC_FOUNDRY_API_KEY"] as const;

/**
 * What the runner takes out of everything it sends afk, beside the session's
 * own afk token: its OpenBao token, read from the file `BAO_TOKEN_FILE`
 * names (AFK-859), its Claude credential where that is in its environment,
 * and what its credential files hold (AFK-994): each file its environment
 * names under a `credentials` folder (its own, read from OpenBao at spawn,
 * or a product's held as a file), and a pod's files, but never a run that
 * is part of a pod file's own name, as a kubeconfig's context named for its
 * file is, and never the session's own id (AFK-4152), which the pod's
 * Playwright config carries as its proxy's user name beside the gateway
 * token. A `ps`, `env` or `cat` the session runs would otherwise copy them
 * into its transcript. Each with what it reads as instead.
 */
export function transcriptRedactions(
  env: Record<string, string | undefined>,
  files: { path: string; content: string }[] = [],
  sessionId?: string,
): ExactSecret[] {
  const out: ExactSecret[] = [];
  if (env.BAO_TOKEN_FILE) {
    const token = readSmall(env.BAO_TOKEN_FILE)?.trim();
    if (token) out.push([token, "OpenBao session token"]);
  }
  for (const name of CLAUDE_CREDENTIAL_VARS) {
    const value = env[name]?.trim();
    if (value) out.push([value, "Claude credential"]);
  }
  for (const [name, value] of Object.entries(env)) {
    if (!value || !path.isAbsolute(value) || !value.split(path.sep).includes("credentials")) continue;
    const content = readSmall(value);
    if (content) for (const secret of secretsInFile(content)) if (secret !== sessionId) out.push([secret, `credential ${name}`]);
  }
  for (const file of files) {
    // Its own name is no secret, and the path the runner answers with carries it.
    const name = path.basename(file.path);
    for (const secret of secretsInFile(file.content)) if (!name.includes(secret) && secret !== sessionId) out.push([secret, `credential ${name}`]);
  }
  return out;
}

/** A file's content, where it is one small enough to be a credential; null otherwise. */
function readSmall(file: string): string | null {
  try {
    if (!statSync(/*turbopackIgnore: true*/ file).isFile() || statSync(/*turbopackIgnore: true*/ file).size > 256 * 1024) return null;
    return readFileSync(/*turbopackIgnore: true*/ file, "utf8");
  } catch {
    // No file, nothing of it to take out.
    return null;
  }
}
