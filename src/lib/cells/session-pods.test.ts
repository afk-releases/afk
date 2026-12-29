import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { podBootModule, sessionSecretsDir, relocate, secretFiles } from "./sessions.fixture";
import { simSocketPath } from "../sim-sockets";

/**
 * Sessions in cells (AFK-639), off-cluster: how a boot is moved into a pod,
 * its browser, and what a boot ticket is traded for. The agent's side is
 * `cell-agent/agent.test.ts`, and the mocks and values these files share are
 * `sessions.fixture.ts`, imported first.
 */

describe("a pod's boot", () => {
  it("moves every hub path and origin to the pod's, longest first, wherever it appears", () => {
    const moved = relocate(
      {
        cwd: "/data/products/afk",
        env: { AFK_URL: "https://machines.afk.example.com", CRED: "/data/session-secrets/s1/credentials/x" },
        settings: { apiKeyHelper: "cat '/data/session-secrets/s1/account-helpers/key'" },
        prompt: "Workspace: /data/products/afk — afk's remote: https://machines.afk.example.com/git/afk/afk.git",
        list: ["/data/products/afk/afk", 3, null],
      },
      [
        ["/data/products/afk", "/afk-disk/workspace"],
        ["/data/session-secrets/s1", "/afk-secrets"],
        ["https://machines.afk.example.com", "http://pod"],
      ],
    );
    expect(moved).toEqual({
      cwd: "/afk-disk/workspace",
      env: { AFK_URL: "http://pod", CRED: "/afk-secrets/credentials/x" },
      settings: { apiKeyHelper: "cat '/afk-secrets/account-helpers/key'" },
      prompt: "Workspace: /afk-disk/workspace — afk's remote: http://pod/git/afk/afk.git",
      list: ["/afk-disk/workspace/afk", 3, null],
    });
  });

  it("carries the session's credentials and helpers, never its OpenBao token or its runner's own files", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-pod-secrets-"));
    try {
      mkdirSync(path.join(dir, "credentials"));
      writeFileSync(path.join(dir, "credentials", "npm-token"), "npm");
      writeFileSync(path.join(dir, "bao-token"), "hvs.x");
      writeFileSync(path.join(dir, "runner-ab12.gitconfig"), "[http]");
      expect(await secretFiles(dir)).toEqual([{ rel: "credentials/npm-token", content: "npm" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a start in words at a secrets file past what a credential or a session's file may be, and carries one at it (AFK-8988)", async () => {
    const { MAX_CREDENTIAL_BYTES } = await import("../credential-files");
    const { SESSION_FILE_MAX_BYTES } = await import("../session-files");
    const { POD_SECRET_FILE_MAX, secretFileTooLarge } = podBootModule;
    expect(POD_SECRET_FILE_MAX).toBe(MAX_CREDENTIAL_BYTES);
    expect(POD_SECRET_FILE_MAX).toBe(SESSION_FILE_MAX_BYTES);
    const dir = mkdtempSync(path.join(tmpdir(), "afk-pod-secrets-"));
    try {
      mkdirSync(path.join(dir, "credentials"));
      writeFileSync(path.join(dir, "credentials", "kubeconfig"), "k".repeat(POD_SECRET_FILE_MAX));
      expect((await secretFiles(dir)).map((f) => [f.rel, f.content.length])).toEqual([["credentials/kubeconfig", POD_SECRET_FILE_MAX]]);
      writeFileSync(path.join(dir, "credentials", "kubeconfig"), "k".repeat(POD_SECRET_FILE_MAX + 1));
      await expect(secretFiles(dir)).rejects.toThrow(secretFileTooLarge("credentials/kubeconfig", POD_SECRET_FILE_MAX + 1));
      // A runner's own file is never the pod's, however large.
      writeFileSync(path.join(dir, "credentials", "kubeconfig"), "k");
      writeFileSync(path.join(dir, "runner-ab12.mcp.json"), "m".repeat(POD_SECRET_FILE_MAX + 1));
      expect((await secretFiles(dir)).map((f) => f.rel)).toEqual(["credentials/kubeconfig"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives a pod's CLI no OpenBao token and no shell of the hub's", async () => {
    const { podLaunch } = podBootModule;
    const account = { id: "a", name: "A", provider: "subscription", tokenPath: "/nope", providerSettings: {}, modelMap: {} } as never;
    const token = await import("../account-token");
    const spy = vi.spyOn(token, "accountLaunch").mockResolvedValue({ env: { CLAUDE_CODE_OAUTH_TOKEN: "t" }, settings: {} });
    try {
      const { env } = await podLaunch(account, "s1", { BAO_ADDR: "http://bao", BAO_TOKEN: "hvs", BAO_TOKEN_FILE: "/x", NPM_TOKEN: "/data/session-secrets/s1/credentials/npm" }, "/usr/bin:/bin");
      expect(env.BAO_TOKEN).toBeUndefined();
      expect(env.BAO_ADDR).toBeUndefined();
      expect(env.BAO_TOKEN_FILE).toBeUndefined();
      expect(env.NPM_TOKEN).toBe("/data/session-secrets/s1/credentials/npm");
      expect(env.HOME).toBe("/afk-disk/home");
      expect(env.PATH).toBe("/afk-disk/home/.mise/shims:/usr/bin:/bin:/opt/afk/bin");
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("t");
      // A pod's CLI runs as a host's does (AFK-15171).
      expect(env.CLAUDE_CODE_ENTRYPOINT).toBe("claude-vscode");
      expect(env.CLAUDE_CODE_FIZZY_GROVE).toBe("1");
      expect(env.CLAUDE_CODE_FORK_SUBAGENT).toBe("0");
      // Its runner offers its leases' sockets at afk's own paths (AFK-965); no simctl reaches a pod.
      expect(env.IDB_COMPANION).toBe(simSocketPath("s1"));
      expect(env.AFK_SIM_SET).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
  it("sends a pod's traffic through its runner's forwarder, with no userinfo and a placeholder for its subscription's credential (AFK-1000, AFK-9773)", async () => {
    const { podLaunch } = podBootModule;
    const account = { id: "a", name: "A", provider: "subscription", tokenPath: "/nope", providerSettings: {}, modelMap: {} } as never;
    const { env } = await podLaunch(account, "s1", {}, "/usr/bin", { token: "afkgw1.tok", route: { kind: "model", header: "authorization", value: "Bearer real" } });
    for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) {
      expect(env[k], k).toBe("http://afk-pod-forwarder.invalid:3128");
      expect(new URL(env[k]).username + new URL(env[k]).password, k).toBe("");
    }
    expect(env.NODE_USE_ENV_PROXY).toBe("1");
    expect(env.NO_PROXY.split(",")).toEqual(["localhost", "127.0.0.1", "::1"]);
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.ANTHROPIC_BASE_URL).toBe("http://afk-pod-forwarder.invalid:8080");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("afk-gateway-placeholder-CLAUDE_CODE_OAUTH_TOKEN");
    expect(JSON.stringify(env)).not.toContain("Bearer real");
    expect(JSON.stringify(env)).not.toContain("afkgw1.tok");
  });

  it("points a Kiro session's engine telemetry at its runner's forwarder, with no OTLP headers, the key and the token never in the pod (AFK-7065, AFK-9773)", async () => {
    const { podLaunch } = podBootModule;
    const account = { id: "a", name: "K", provider: "kiro", tokenPath: "/nope", providerSettings: { region: "eu-central-1" }, modelMap: {} } as never;
    const { env } = await podLaunch(account, "s1", {}, "/usr/bin", { token: "afkgw2.tok", route: { kind: "kiro", region: "eu-central-1", value: "Bearer ksk_real" } });
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("http://afk-pod-forwarder.invalid:4318");
    expect(env.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined();
    expect(env.HTTPS_PROXY).toBe("http://afk-pod-forwarder.invalid:3128");
    expect(JSON.stringify(env)).not.toContain("ksk_real");
    expect(JSON.stringify(env)).not.toContain("afkgw2.tok");
  });

  it("skips WebFetch's claude.ai preflight in every pod, keeping its account's settings (AFK-3970)", async () => {
    const { podLaunch } = podBootModule;
    const account = { id: "a", name: "A", provider: "subscription", tokenPath: "/nope", providerSettings: {}, modelMap: {} } as never;
    const keyed = await podLaunch(account, "s1", {}, "/usr/bin", { token: "afkgw1.tok", route: { kind: "model", header: "x-api-key", value: "real" } });
    expect(keyed.settings.skipWebFetchPreflight).toBe(true);
    expect(keyed.settings.apiKeyHelper).toBe("printf '%s\\n' afk-gateway-placeholder-ANTHROPIC_API_KEY");
    const token = await import("../account-token");
    const spy = vi.spyOn(token, "accountLaunch").mockResolvedValue({ env: {}, settings: { apiKeyHelper: "own" } });
    try {
      const bare = await podLaunch(account, "s1", {}, "/usr/bin");
      expect(bare.settings).toEqual({ apiKeyHelper: "own", skipWebFetchPreflight: true });
    } finally {
      spy.mockRestore();
    }
  });

  it("names afk as a pod's git author and committer, over anything its credentials say (AFK-1042)", async () => {
    const { podLaunch } = podBootModule;
    const account = { id: "a", name: "A", provider: "subscription", tokenPath: "/nope", providerSettings: {}, modelMap: {} } as never;
    const token = await import("../account-token");
    const spy = vi.spyOn(token, "accountLaunch").mockResolvedValue({ env: { CLAUDE_CODE_OAUTH_TOKEN: "t" }, settings: {} });
    try {
      const git = { GIT_AUTHOR_NAME: "afk (SHOP-7)", GIT_AUTHOR_EMAIL: "noreply@afk.example", GIT_COMMITTER_NAME: "afk", GIT_COMMITTER_EMAIL: "noreply@afk.example" };
      const { env } = await podLaunch(account, "s1", { GIT_AUTHOR_NAME: "A Person" }, "/usr/bin", null, git);
      expect(env).toMatchObject(git);
    } finally {
      spy.mockRestore();
    }
  });

  it("hands a pod a placeholder for a credential the gateway injects, keeps its account's helpers back, and its gateway token for its runner alone (AFK-9773)", async () => {
    const { podBoot } = podBootModule;
    const secrets = sessionSecretsDir("s9");
    mkdirSync(path.join(secrets, "credentials"), { recursive: true });
    writeFileSync(path.join(secrets, "credentials", "api"), "real-token");
    writeFileSync(path.join(secrets, "claude-api-key"), "sk-real");
    try {
      const boot = { sessionId: "s9", token: "afkrun", options: {}, env: {}, protocol: 1, server: "http://hub" } as never;
      const params = { cwd: "/w", memoryDir: null, plugin: "/p", repoRoot: "/r", origin: null };
      const out = await podBoot(boot, params, { token: "afkgw1.tok", placeholders: new Map([[path.join(secrets, "credentials", "api"), "afk-gateway-placeholder-API\n"]]), routed: true });
      const files = Object.fromEntries((out.files ?? []).map((f) => [f.path, f.content]));
      expect(files["/afk-secrets/credentials/api"]).toBe("afk-gateway-placeholder-API\n");
      expect(files["/afk-secrets/claude-api-key"]).toBeUndefined();
      expect(JSON.parse(files["/afk-secrets/playwright-mcp.json"]).browser.launchOptions.proxy).toEqual({ server: "http://afk-pod-forwarder.invalid:3128" });
      expect(JSON.parse(files["/afk-secrets/playwright-mcp.json"]).browser.launchOptions.args).toEqual(["--remote-debugging-port=9222"]);
      expect(JSON.stringify(out)).not.toContain("real-token");
      expect(JSON.stringify(out)).not.toContain("sk-real");
      // The token is in the boot's own field, which the runner's forwarder takes, and nowhere else.
      expect(out.gateway).toEqual({ token: "afkgw1.tok" });
      expect(JSON.stringify({ ...out, gateway: undefined })).not.toContain("afkgw1.tok");
    } finally {
      rmSync(secrets, { recursive: true, force: true });
    }
  });
});

describe("a pod's browser (AFK-963)", () => {
  it("gets the pod's debugging port in place of the hub's, keeps a presenter's config with its paths moved, and drops the Mac's agent", async () => {
    const { podBoot } = podBootModule;
    const dir = mkdtempSync(path.join(tmpdir(), "afk-screen-"));
    const file = path.join(dir, "s7.json");
    writeFileSync(file, JSON.stringify({
      browser: {
        isolated: true,
        initScript: ["/hub/afk/plugin/afk/driving/cursor.js"],
        launchOptions: { channel: "chrome", ignoreDefaultArgs: ["--mute-audio"], args: ["--force-device-scale-factor=2", "--remote-debugging-port=51234"] },
        contextOptions: { userAgent: "Mozilla/5.0 (Macintosh…)" },
      },
    }));
    try {
      const options = { mcpServers: { playwright: { type: "stdio", command: "npx", args: ["@playwright/mcp@0.0.83", "--config", file] } } };
      const boot = { sessionId: "s7", token: "afkrun", options, env: {}, protocol: 1, server: "http://hub" } as never;
      const out = await podBoot(boot, { cwd: "/w", memoryDir: null, plugin: "/hub/afk/plugin/afk", repoRoot: "/r", origin: null });
      const files = Object.fromEntries((out.files ?? []).map((f) => [f.path, f.content]));
      const config = JSON.parse(files["/afk-secrets/playwright-mcp.json"]);
      expect(config.browser.launchOptions.args).toEqual(["--force-device-scale-factor=2", "--remote-debugging-port=9222"]);
      expect(config.browser.launchOptions.ignoreDefaultArgs).toEqual(["--mute-audio"]);
      // The image carries Chromium's headless shell alone, never Google Chrome (AFK-1175).
      expect(config.browser.browserName).toBe("chromium");
      expect(config.browser.launchOptions.channel).toBeUndefined();
      expect(config.browser.launchOptions.proxy).toBeUndefined();
      expect(config.browser.initScript).toEqual(["/opt/afk/plugin/afk/driving/cursor.js"]);
      expect(config.browser.contextOptions).toBeUndefined();
      const playwright = (out.options as { mcpServers: Record<string, { args: string[] }> }).mcpServers.playwright;
      expect(playwright.args).toEqual(["--isolated", "--headless", "--idle-timeout", "0", "--config", "/afk-secrets/playwright-mcp.json"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gets the debugging port where the hub wrote no config", async () => {
    const { podBoot } = podBootModule;
    const boot = { sessionId: "s8", token: "afkrun", options: {}, env: {}, protocol: 1, server: "http://hub" } as never;
    const out = await podBoot(boot, { cwd: "/w", memoryDir: null, plugin: "/p", repoRoot: "/r", origin: null });
    const config = JSON.parse((out.files ?? []).find((f) => f.path === "/afk-secrets/playwright-mcp.json")!.content);
    expect(config).toEqual({ browser: { browserName: "chromium", launchOptions: { args: ["--remote-debugging-port=9222"] } } });
  });

  it("starts the image's scripted CLI for a scripted account, and Claude Code otherwise (AFK-1369)", async () => {
    const { podBoot } = podBootModule;
    const boot = { sessionId: "s10", token: "afkrun", options: {}, env: {}, protocol: 1, server: "http://hub" } as never;
    const cli = async (scripted?: boolean) =>
      ((await podBoot(boot, { cwd: "/w", memoryDir: null, plugin: "/p", repoRoot: "/r", origin: null, scripted })).options as { pathToClaudeCodeExecutable: string }).pathToClaudeCodeExecutable;
    expect(await cli(true)).toBe("/opt/afk/bin/claude-scripted");
    expect(await cli(false)).toBe("/opt/afk/bin/claude");
    expect(await cli()).toBe("/opt/afk/bin/claude");
  });

  it("hands a scripted session the board's keyed scripts as a file, and any other session nothing (AFK-3726)", async () => {
    const { podBoot, POD_SCRIPTED_SCRIPTS } = podBootModule;
    const boot = { sessionId: "s11", token: "afkrun", options: {}, env: { HOME: "/h" }, protocol: 1, server: "http://hub" } as never;
    const scripts = JSON.stringify({ "An idea": [[{ say: "asked" }]] });
    const run = (scripted: boolean, given: string | null) => podBoot(boot, { cwd: "/w", memoryDir: null, plugin: "/p", repoRoot: "/r", origin: null, scripted, scripts: given });
    const on = await run(true, scripts);
    expect(on.files?.find((f) => f.path === POD_SCRIPTED_SCRIPTS)?.content).toBe(scripts);
    expect(on.env).toEqual({ HOME: "/h", AFK_SCRIPTED_SCRIPTS: POD_SCRIPTED_SCRIPTS });
    for (const off of [await run(false, scripts), await run(true, null)]) {
      expect(off.files?.some((f) => f.path === POD_SCRIPTED_SCRIPTS)).toBe(false);
      expect(off.env).toEqual({ HOME: "/h" });
    }
  });

  it("carries each repo's own instructions in a Kiro session's engine, and none where it has none (AFK-9118)", async () => {
    const { podBoot } = podBootModule;
    const boot = { sessionId: "s12", token: "afkrun", options: {}, env: {}, protocol: 1, server: "http://hub" } as never;
    const kiro = { kind: "kiro" as const, command: "/opt/afk/bin/kiro-cli", region: "eu-central-1", creditPrice: 0.04, scripted: false };
    const instructions = [{ repo: "app", file: "AGENTS.md", commit: "a".repeat(40), content: "Run the checks before you land.", cut: false }];
    const run = (engine: Parameters<typeof podBoot>[1]["engine"]) => podBoot(boot, { cwd: "/w", memoryDir: null, plugin: "/p", repoRoot: "/r", origin: null, engine });
    expect((await run({ ...kiro, instructions })).engine).toEqual({ kind: "kiro", command: kiro.command, region: kiro.region, creditPrice: kiro.creditPrice, instructions });
    expect((await run({ ...kiro, instructions: [] })).engine).toEqual({ kind: "kiro", command: kiro.command, region: kiro.region, creditPrice: kiro.creditPrice });
    expect((await run(kiro)).engine).not.toHaveProperty("instructions");
    expect((await run(null)).engine).toBeUndefined();
  });
});

describe("a boot ticket", () => {
  it("is read from a warm pod's annotations once its claim has put it there (AFK-966)", async () => {
    const { ticketInAnnotations } = await import("../runner-protocol");
    const written = 'agents.x-k8s.io/sandbox-template-ref="warm-conversation"\nafk.dev-squad.com/boot-ticket="afkboot.abcdefghijklmnopqrstuvwxyz012345"\nafk.dev-squad.com/memory="1610612736"';
    expect(ticketInAnnotations(written)).toBe("afkboot.abcdefghijklmnopqrstuvwxyz012345");
    expect(ticketInAnnotations('afk.dev-squad.com/memory="1"')).toBeNull();
    expect(ticketInAnnotations('afk.dev-squad.com/boot-ticket="afkrun.not-a-ticket"')).toBeNull();
    expect(ticketInAnnotations('afk.dev-squad.com/boot-ticket="afkboot.a\\"b"')).toBeNull();
  });

  it("is traded once, and only by the cell its session was sent to", async () => {
    const { tradeBootTicket } = podBootModule;
    const g = globalThis as unknown as { __afkBootTickets: Map<string, unknown> };
    const boot = { sessionId: "s1", token: "tok" };
    g.__afkBootTickets.set("afkboot.one", { boot, cellId: "c1", expires: Date.now() + 60_000 });
    expect(await tradeBootTicket("afkboot.one", "afkcell.c2")).toEqual({ refused: "that ticket is for a session in another cell" });
    expect(await tradeBootTicket("afkboot.one", null)).toEqual({ refused: "that ticket is for a session in another cell" });
    expect(await tradeBootTicket("afkboot.one", "afkcell.c1")).toEqual({ boot });
    expect(await tradeBootTicket("afkboot.one", "afkcell.c1")).toEqual({ refused: "that boot ticket is spent, expired or no session's" });
    g.__afkBootTickets.set("afkboot.old", { boot, cellId: "c1", expires: Date.now() - 1 });
    expect("refused" in (await tradeBootTicket("afkboot.old", "afkcell.c1"))).toBe(true);
  });

  describe("held for its gateway's route (AFK-4498)", () => {
    const boot = { sessionId: "s3", token: "tok" } as never;
    const gate = () => {
      let open!: () => void;
      const until = new Promise<void>((r) => (open = r));
      return { until, open };
    };

    it("is refused at once, held or not, where its cell isn't its session's", async () => {
      const { issueBootTicket, tradeBootTicket } = podBootModule;
      const ticket = issueBootTicket(boot, "c1", 60_000, { until: gate().until });
      const at = Date.now();
      expect(await tradeBootTicket(ticket, "afkcell.c2", 5_000)).toEqual({ refused: "that ticket is for a session in another cell" });
      expect(Date.now() - at).toBeLessThan(1_000);
    });

    it("answers held past its window, leaving the ticket for the runner's next try, and says when the pod first tried", async () => {
      const { issueBootTicket, tradeBootTicket } = podBootModule;
      const { until, open } = gate();
      const tried = vi.fn();
      const ticket = issueBootTicket(boot, "c1", 60_000, { until, tried });
      expect(await tradeBootTicket(ticket, "afkcell.c1", 20)).toEqual({ held: "its cell's gateway doesn't carry its session's route yet" });
      expect(await tradeBootTicket(ticket, "afkcell.c1", 20)).toEqual({ held: "its cell's gateway doesn't carry its session's route yet" });
      expect(tried).toHaveBeenCalled();
      open();
      expect(await tradeBootTicket(ticket, "afkcell.c1", 20)).toEqual({ boot });
      expect(await tradeBootTicket(ticket, "afkcell.c1", 20)).toEqual({ refused: "that boot ticket is spent, expired or no session's" });
    });

    it("answers the moment its route is carried, not at the window's end", async () => {
      const { issueBootTicket, tradeBootTicket } = podBootModule;
      const { until, open } = gate();
      const ticket = issueBootTicket(boot, "c1", 60_000, { until });
      const at = Date.now();
      const traded = tradeBootTicket(ticket, "afkcell.c1", 10_000);
      setTimeout(open, 30);
      expect(await traded).toEqual({ boot });
      expect(Date.now() - at).toBeLessThan(2_000);
    });

    it("goes out at once where its route was already carried, or its wait gave up", async () => {
      const { issueBootTicket, tradeBootTicket } = podBootModule;
      const carried = issueBootTicket(boot, "c1", 60_000, { until: Promise.resolve(0) });
      const failed = issueBootTicket(boot, "c1", 60_000, { until: Promise.reject(new Error("no")) });
      await new Promise((r) => setTimeout(r, 0));
      const at = Date.now();
      expect(await tradeBootTicket(carried, "afkcell.c1", 5_000)).toEqual({ boot });
      expect(await tradeBootTicket(failed, "afkcell.c1", 5_000)).toEqual({ boot });
      expect(Date.now() - at).toBeLessThan(1_000);
    });

    it("waits under the machines door's 60 s cap on a request", () => {
      expect(podBootModule.TRADE_HOLD_MS).toBeLessThan(60_000);
    });
  });

  it("outlives a pool making a node, where its session's wait is longer (AFK-1292)", async () => {
    const { issueBootTicket, tradeBootTicket } = podBootModule;
    const boot = { sessionId: "s2", token: "tok" } as never;
    const now = Date.now();
    const short = issueBootTicket(boot, "c1");
    const long = issueBootTicket(boot, "c1", 25 * 60_000);
    vi.spyOn(Date, "now").mockReturnValue(now + 15 * 60_000);
    try {
      expect("refused" in (await tradeBootTicket(short, "afkcell.c1"))).toBe(true);
      expect(await tradeBootTicket(long, "afkcell.c1")).toEqual({ boot });
    } finally {
      vi.restoreAllMocks();
    }
  });
});
