import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { query, type SpawnOptions, type SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { cliSecretFilePaths, transcriptRedactions, withMcpConfigFile, writeGitTokenConfig } from "./cli-secret-files";
import { gitIncludeEnv } from "./git-remote";
import { makeRules, redactText } from "./redaction";

const dirs: string[] = [];
function folder(): string {
  const d = mkdtempSync(path.join(tmpdir(), "afk-cli-secret-files-"));
  dirs.push(d);
  return path.join(d, "session");
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A spawner whose CLI exits when told to, recording the args it was spawned with. */
function fakeSpawner() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    killed: false,
    exitCode: null,
    kill: () => true,
  });
  const spawned: SpawnOptions[] = [];
  const spawner = (opts: SpawnOptions): SpawnedProcess => {
    spawned.push(opts);
    return child as unknown as SpawnedProcess;
  };
  return { spawner, spawned, exit: () => child.emit("exit", 0, null) };
}

const TOKEN = "s3cr3t-session-token";
const servers = {
  harness: { type: "http" as const, url: "http://127.0.0.1:5/mcp/harness", headers: { authorization: `Bearer ${TOKEN}` } },
  playwright: { type: "stdio" as const, command: "npx", args: ["@playwright/mcp@0.0.83"] },
};

describe("withMcpConfigFile", () => {
  it("writes the servers to a file of mode 600, in a directory of 700, and names it in extraArgs", () => {
    const { mcpConfig } = cliSecretFilePaths(folder());
    const out = withMcpConfigFile({ mcpServers: servers, extraArgs: { name: "afk/do/X-1" } }, mcpConfig);
    expect(out.mcpServers).toEqual({});
    expect(out.extraArgs).toEqual({ name: "afk/do/X-1", "mcp-config": mcpConfig });
    expect(JSON.parse(readFileSync(mcpConfig, "utf8"))).toEqual({ mcpServers: servers });
    expect(statSync(mcpConfig).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(mcpConfig)).mode & 0o777).toBe(0o700);
  });

  it("keeps in-process servers, which the SDK hands over on stdin", () => {
    const { mcpConfig } = cliSecretFilePaths(folder());
    const sdk = { type: "sdk" as const, name: "docs", instance: {} as never };
    const out = withMcpConfigFile({ mcpServers: { ...servers, docs: sdk } }, mcpConfig);
    expect(out.mcpServers).toEqual({ docs: sdk });
    expect(Object.keys(JSON.parse(readFileSync(mcpConfig, "utf8")).mcpServers)).toEqual(["harness", "playwright"]);
  });

  it("leaves options with nothing to file as they were", () => {
    const options = { mcpServers: {} };
    const { mcpConfig } = cliSecretFilePaths(folder());
    expect(withMcpConfigFile(options, mcpConfig)).toBe(options);
    expect(existsSync(mcpConfig)).toBe(false);
  });

  it("removes the file when the CLI exits", () => {
    const { mcpConfig } = cliSecretFilePaths(folder());
    const cli = fakeSpawner();
    const out = withMcpConfigFile({ mcpServers: servers, spawnClaudeCodeProcess: cli.spawner }, mcpConfig);
    out.spawnClaudeCodeProcess!({ command: "claude", args: [], env: {}, signal: new AbortController().signal });
    expect(existsSync(mcpConfig)).toBe(true);
    cli.exit();
    expect(existsSync(mcpConfig)).toBe(false);
  });

  it("gives each runner its own pair, so one's exit leaves the next one's", () => {
    const dir = folder();
    const a = cliSecretFilePaths(dir);
    const b = cliSecretFilePaths(dir);
    expect(a.mcpConfig).not.toBe(b.mcpConfig);
    expect(a.gitConfig).not.toBe(b.gitConfig);
    expect(a.afkTool).not.toBe(b.afkTool);
    expect(path.dirname(a.gitConfig)).toBe(dir);
    expect(path.dirname(a.afkTool)).toBe(dir);
  });

  it("leaves the token off the argv the SDK builds, which names the file instead", async () => {
    const { mcpConfig } = cliSecretFilePaths(folder());
    const cli = fakeSpawner();
    const options = withMcpConfigFile({ mcpServers: servers, spawnClaudeCodeProcess: cli.spawner }, mcpConfig);
    const q = query({ prompt: "hi", options: { ...options, pathToClaudeCodeExecutable: process.execPath } });
    // Nothing answers on the fake CLI's stdout, so the stream is never read
    // to its end: only the spawn is wanted.
    void (async () => {
      for await (const _ of q) break;
    })().catch(() => {});
    for (let i = 0; i < 100 && cli.spawned.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    q.close();
    cli.exit();
    expect(cli.spawned).toHaveLength(1);
    const args = cli.spawned[0].args;
    expect(args.join(" ")).not.toContain(TOKEN);
    expect(args.join(" ")).not.toContain("Bearer");
    expect(args[args.indexOf("--mcp-config") + 1]).toBe(mcpConfig);
    expect(args.filter((a) => a === "--mcp-config")).toHaveLength(1);
  });
});

describe("writeGitTokenConfig", () => {
  it("is read by git through the include the environment names, sending the header to afk's remote only", () => {
    const { gitConfig } = cliSecretFilePaths(folder());
    writeGitTokenConfig(gitConfig, "http://127.0.0.1:2350/", TOKEN);
    expect(statSync(gitConfig).mode & 0o777).toBe(0o600);
    const env = { ...process.env, ...gitIncludeEnv(gitConfig, {}), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const header = (url: string) => {
      try {
        return execFileSync("git", ["config", "--get-urlmatch", "http.extraHeader", url], { env, encoding: "utf8", cwd: tmpdir() }).trim();
      } catch {
        return null;
      }
    };
    expect(header("http://127.0.0.1:2350/git/afk/afk.git")).toBe(`Authorization: Bearer ${TOKEN}`);
    expect(header("https://github.com/laurence79/afk.git")).toBeNull();
    expect(JSON.stringify(gitIncludeEnv(gitConfig, {}))).not.toContain(TOKEN);
  });

  it("is redacted printed whole, by the session's token and by the pattern alone, as a read of history applies it (AFK-6871)", () => {
    const { gitConfig } = cliSecretFilePaths(folder());
    // A base64url token as runner-link mints, with its `_` and `-`, built so a secret scan of the tree doesn't read it as one.
    const token = ["Zq9_fake-Lm2Np4", "Rs6Tu8Vw0Yb1Cd3Ef5Gh7Jk9Mn0P"].join("");
    writeGitTokenConfig(gitConfig, "http://afk-cell-agent.cell.svc:8083", token);
    const printed = readFileSync(gitConfig, "utf8");
    expect(printed).toContain(token);
    for (const rules of [makeRules([[token, "afk session token"]]), makeRules([])]) {
      const out = redactText(printed, rules).text;
      expect(out).not.toContain(token);
      expect(out).toMatch(/extraHeader = Authorization: Bearer \[redacted: [a-z ]+ …Mn0P\]/);
    }
  });
});

describe("transcriptRedactions", () => {
  it("takes out the OpenBao token its file holds and the Claude credential its environment carries (AFK-859)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-redact-"));
    try {
      const file = path.join(dir, "bao-token");
      writeFileSync(file, "s.bao-token-value\n");
      expect(
        transcriptRedactions({ BAO_TOKEN_FILE: file, CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x", AWS_REGION: "eu-north-1" }),
      ).toEqual([
        ["s.bao-token-value", "OpenBao session token"],
        ["sk-ant-oat01-x", "Claude credential"],
      ]);
      expect(transcriptRedactions({ BAO_TOKEN_FILE: path.join(dir, "gone") })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("takes out what its credential files hold, and a pod's files (AFK-994)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-redact-"));
    try {
      mkdirSync(path.join(dir, "credentials"));
      const cred = path.join(dir, "credentials", "STRIPE_KEY");
      writeFileSync(cred, "rk_test_abcdefghij1234567890\n"); // gitleaks:allow
      const notCred = path.join(dir, "settings.json");
      writeFileSync(notCred, "abcdefghij1234567890abcdefghij");
      expect(
        transcriptRedactions({ STRIPE_KEY: cred, SETTINGS: notCred }, [{ path: "/pod/secrets/credentials/KUBECONFIG", content: "token: abcdef1234567890abcdef12" }]), // gitleaks:allow
      ).toEqual([
        ["rk_test_abcdefghij1234567890", "credential STRIPE_KEY"], // gitleaks:allow
        ["abcdef1234567890abcdef12", "credential KUBECONFIG"],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves a pod file's own name alone, so the path a runner answers with stays whole (AFK-3162)", () => {
    // A fake token of the shape secretsInFile takes, built so no secret scanner reads it as one.
    const fake = `fake_${"0".repeat(24)}`;
    const kubeconfig = ["contexts:", "  - name: afk-tw-afk-3162-hub-hub", "users:", "  - user:", `      token: ${fake}`, ""].join("\n");
    expect(transcriptRedactions({}, [{ path: "/afk-secrets/files/afk-tw-afk-3162-hub-hub.kubeconfig", content: kubeconfig }])).toEqual([
      [fake, "credential afk-tw-afk-3162-hub-hub.kubeconfig"],
    ]);
  });

  it("leaves the session's own id alone and takes out the gateway token beside it (AFK-4152)", () => {
    const sessionId = "0f9c2a64-3b1e-4d7a-9c55-7e2b8d41e7e8";
    // A fake gateway token of the shape secretsInFile takes, built so no secret scanner reads it as one.
    const token = `afkgw1.${"0".repeat(12)}_fake_${"1".repeat(12)}`;
    const config = JSON.stringify({ browser: { launchOptions: { proxy: { server: "http://gateway:3128", username: sessionId, password: token } } } }, null, 2);
    const files = [{ path: "/afk-secrets/playwright-mcp.json", content: config }];
    expect(transcriptRedactions({}, files, sessionId)).toEqual([[token, "credential playwright-mcp.json"]]);
    // Another session's id in a credential file is still taken.
    expect(transcriptRedactions({}, files, "11111111-2222-4333-8444-555555555555")).toEqual([
      [sessionId, "credential playwright-mcp.json"],
      [token, "credential playwright-mcp.json"],
    ]);
  });
});
