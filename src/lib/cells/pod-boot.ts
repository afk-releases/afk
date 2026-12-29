import { randomBytes, timingSafeEqual } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { ACCOUNT_TOKEN_SCRIPT, accountHelperFiles, accountLaunch, AWS_SESSION_SCRIPT, SCRIPTED_SCRIPTS } from "../account-token";
import { CLI_HOST_ENV } from "../guardrails/cli-launch";
import { KIRO_CREDIT_PRICE, type Account } from "../domain/clients";
import { RUNNERS_ROOT } from "../repo-path";
import { simSocketPath } from "../sim-sockets";
import type { RunnerParams } from "../runner-link";
import { BOOT_TICKET_PREFIX, GATEWAY_PORTS, POD_CDP_PORT, POD_FILES_DIR, POD_FORWARDER, POD_SERVER, type BootFile, type KiroEngineBoot, type RunnerBoot } from "../runner-protocol";
import { gatewayLaunch, placeholderFor, type ClaudeRoute } from "../gateway/launch";
import { sessionSecretsDir } from "../session-secrets";
import { cellInPool } from "./joining";

/**
 * What a session's pod holds (AFK-639): its boot, relocated into the pod —
 * the env, options, settings and files its credentials and account need, its
 * runner's forwarder and placeholders in place of its gateway token and its
 * Claude credential (AFK-9773) — and the one-time ticket
 * its runner trades for that boot, only in the cell its session was sent to.
 * Kept out of `sessions.ts` so the guardrail manifest holds it alone
 * (AFK-1371); admission and dispatch stay there.
 */

// ---------------------------------------------------------------------------
// The boot, relocated into the pod.

/** Where a session's things are in its pod (the agent's `sessionSandbox` mounts them there). */
export const POD = {
  /** The session's cwd, on its own disk: empty at its start, where it clones a repo when it needs the code (AFK-4626). */
  workspace: "/afk-disk/workspace",
  /** Its home, on its disk too, so its CLI's transcript and its mise tools outlive a suspend. */
  home: "/afk-disk/home",
  /**
   * Its scratch directory, `AFK_SCRATCH` (AFK-2132), on its disk too, so its
   * clones outlive a revive into a new pod, which starts with `/tmp` empty
   * (AFK-8121), and go with the disk once the session can't come back.
   */
  scratch: "/afk-disk/scratch",
  /** In memory: its token's files, its credentials, its account's helpers. */
  secrets: "/afk-secrets",
  /** The runner image, copied in. */
  runner: "/opt/afk",
  /** Its product's mise cache (AFK-1070): a disk its product's pods share, or a folder of its own disk. */
  mise: "/opt/mise",
} as const;

/**
 * Every path and origin of the hub's in a boot, moved to where the pod has
 * them: strings are rewritten wherever they appear, in the options, the env
 * and the settings alike. Pure; the order of `moves` is the order applied,
 * longest first so a path inside another is moved whole.
 */
export function relocate<T>(value: T, moves: [string, string][]): T {
  const ordered = [...moves].filter(([from]) => from).sort((a, b) => b[0].length - a[0].length);
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      let out = v;
      for (const [from, to] of ordered) if (out.includes(from)) out = out.split(from).join(to);
      return out;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

/**
 * What of a session's secrets dir never goes to its pod: its OpenBao token
 * (AFK-630's call: a pod reaches no OpenBao), and the files its runner writes
 * itself (the token's own, under `runner/`).
 */
const NOT_FOR_PODS = /^(bao-token.*|runner-.*|runner\/.*)$/;

/**
 * The most one file of a session's secrets dir may be for its pod (AFK-8988): what every writer of the dir holds
 * a file to: a credential, at most `MAX_CREDENTIAL_BYTES` in credential-files.ts, a session's own file, held to
 * the same in session-files.ts, and the account's helpers, far under it. A test holds the figures equal. The boot
 * carries each file whole, held in the hub's memory for its ticket's life, into the pod's memory-backed secrets dir.
 */
export const POD_SECRET_FILE_MAX = 256 * 1024;

/** What a start meets where a file of its secrets dir is past {@link POD_SECRET_FILE_MAX}, in place of a pod that starts without the file. */
export function secretFileTooLarge(rel: string, bytes: number): string {
  return `its file ${rel} is ${bytes} bytes, past the ${POD_SECRET_FILE_MAX} a credential or a session's file may be, so its pod is not started without it; replace the credential with a smaller one`;
}

/**
 * The files under a session's secrets dir, read whole, at their relative
 * paths; throws, in words, at one past {@link POD_SECRET_FILE_MAX}. Walked
 * through `node:fs/promises`, since the dir is on a hub's shared volume
 * (AFK-14253).
 */
export async function secretFiles(dir: string): Promise<{ rel: string; content: string }[]> {
  const out: { rel: string; content: string }[] = [];
  const walk = async (at: string) => {
    let names: string[];
    try {
      names = await readdir(/*turbopackIgnore: true*/ at);
    } catch {
      return;
    }
    for (const name of names) {
      const full = path.join(/*turbopackIgnore: true*/ at, name);
      const st = await stat(/*turbopackIgnore: true*/ full);
      const rel = path.relative(dir, full);
      if (st.isDirectory()) await walk(full);
      else if (st.isFile() && !NOT_FOR_PODS.test(rel)) {
        if (st.size > POD_SECRET_FILE_MAX) throw new Error(secretFileTooLarge(rel, st.size));
        out.push({ rel, content: await readFile(/*turbopackIgnore: true*/ full, "utf8") });
      }
    }
  };
  await walk(dir);
  return out;
}

/** A session's way out through its cell's egress gateway (AFK-1000): its token, and how its Claude account goes through. */
export interface PodGateway {
  token: string;
  route: ClaudeRoute;
  /**
   * Its client has a read use on GitHub (AFK-9815): `gh` is given a stand-in
   * token, which the gateway takes out or puts the key in place of, since
   * `gh` won't run with none.
   */
  githubRead?: boolean;
}

export { GATEWAY_PORTS };

/**
 * Where a pod's session reaches its gateway's proxy, model and Kiro telemetry (AFK-7065) listeners: its runner's
 * forwarder (AFK-9773), which puts the session's token on each request, so nothing the session starts holds it. The
 * runner puts in each listener's loopback address.
 */
export const POD_FORWARDS = {
  proxy: `http://${POD_FORWARDER}:${GATEWAY_PORTS.proxy}`,
  model: `http://${POD_FORWARDER}:${GATEWAY_PORTS.model}`,
  telemetry: `http://${POD_FORWARDER}:${GATEWAY_PORTS.telemetry}`,
} as const;

/** Where the runner writes the gateway's CA, and that CA beside the system's (`runner.mts`). */
export const POD_CA = { gateway: `/afk-secrets/gateway-ca.crt`, bundle: `/afk-secrets/ca-bundle.crt` } as const;

/**
 * What a pod is told so everything in it leaves through the gateway: the
 * standard proxy variables, naming its runner's forwarder with no userinfo
 * (AFK-9773), Node told to honour them, git never prompting on a refusal, and
 * the CA bundle its inspected hosts' certificates chain to. What ignores them
 * fails closed. The forwarder's model and telemetry listeners are on loopback,
 * which no proxy is asked for.
 */
export function gatewayEnv(): Record<string, string> {
  const proxy = POD_FORWARDS.proxy;
  return {
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    https_proxy: proxy,
    http_proxy: proxy,
    NO_PROXY: "localhost,127.0.0.1,::1",
    no_proxy: "localhost,127.0.0.1,::1",
    NODE_USE_ENV_PROXY: "1",
    GIT_TERMINAL_PROMPT: "0",
    NODE_EXTRA_CA_CERTS: POD_CA.gateway,
    SSL_CERT_FILE: POD_CA.bundle,
    CURL_CA_BUNDLE: POD_CA.bundle,
    GIT_SSL_CAINFO: POD_CA.bundle,
    REQUESTS_CA_BUNDLE: POD_CA.bundle,
  };
}

/**
 * The env a pod's CLI gets: its account's and credentials', afk's, and the
 * pod's own, never the hub's shell; and the settings its account adds (an
 * API key's helper). No OpenBao token: its credentials come as files. Where
 * its cell runs a gateway, its traffic goes through it, and its Claude
 * account's credential stays there where AFK-990 proved it can. WebFetch
 * skips its claude.ai preflight: the gateway decides what it reaches.
 */
export async function podLaunch(
  account: Account,
  sessionId: string,
  credentials: Record<string, string>,
  toolchainPath: string,
  gateway: PodGateway | null = null,
  git: Record<string, string> = {},
  mise: string = `${POD.home}/.mise`,
): Promise<{ env: Record<string, string>; settings: Record<string, unknown> }> {
  const launch = gateway
    ? await gatewayLaunch(account, sessionSecretsDir(sessionId), gateway.route, { model: POD_FORWARDS.model, telemetry: POD_FORWARDS.telemetry })
    : await accountLaunch(account, sessionSecretsDir(sessionId), { session: true });
  const { BAO_ADDR: _addr, BAO_TOKEN: _token, BAO_TOKEN_FILE: _tokenFile, ...creds } = credentials;
  // WebFetch's preflight asks claude.ai about every domain, which no
  // allow-list reaches, so it fails whatever the host; the gateway's
  // allow-list is the stricter gate (AFK-3970).
  return { settings: { ...(launch.settings as Record<string, unknown>), skipWebFetchPreflight: true }, env: {
    ...creds,
    ...(gateway ? gatewayEnv() : {}),
    ...(gateway?.githubRead && !creds.GH_TOKEN && !creds.GITHUB_TOKEN ? { GH_TOKEN: placeholderFor("GH_TOKEN") } : {}),
    ...CLI_HOST_ENV,
    ...launch.env,
    // afk as author and committer, named with the session's ref (AFK-1042).
    ...git,
    AFK_SESSION_ID: sessionId,
    // Its newest lease's companion, a socket its runner offers in the pod as
    // afk does on a Mac (AFK-965). No AFK_SIM_SET: no simctl reaches a pod.
    IDB_COMPANION: simSocketPath(sessionId),
    // The hub, as the pod reaches it: its cell agent's runner forwarder.
    AFK_URL: POD_SERVER,
    HOME: POD.home,
    USER: "afk",
    SHELL: "/bin/bash",
    LANG: "C.UTF-8",
    TMPDIR: "/tmp",
    // Its scratch directory (AFK-2132), on its own disk (AFK-8121).
    AFK_SCRATCH: POD.scratch,
    // Its product's mise cache where its cell keeps one (AFK-1070), else its own disk.
    MISE_DATA_DIR: mise,
    MISE_YES: "1",
    MISE_IDIOMATIC_VERSION_FILE_ENABLE_TOOLS: "node,python,ruby,go,java,bun,deno,terraform",
    MISE_TRUSTED_CONFIG_PATHS: "/",
    PATH: `${mise}/shims:${toolchainPath}:${POD.runner}/bin`,
    AFK_RUNNER_HOME: POD.runner,
  } };
}

/**
 * Where the pod's Playwright MCP reads its config: its browser's debugging
 * port (AFK-963), which the runner lists its pages on and pipes a watched
 * page's CDP from, and its proxy, which Chromium takes only this way.
 */
const PLAYWRIGHT_CONFIG = "/afk-secrets/playwright-mcp.json";
/**
 * A scripted session's prompt-keyed scripts (AFK-1859), handed to its pod as
 * a file (AFK-3726), so a journey on a hub copy types a person's words as it
 * does on a Mac.
 */
export const POD_SCRIPTED_SCRIPTS = "/afk-secrets/scripted-scripts.json";

/** The board's prompt-keyed scripts, where its seed wrote any: a fixture board's (`seed-tier.mts`, `e2e/seed.mts`). */
export async function scriptedScripts(file: string = SCRIPTED_SCRIPTS): Promise<string | null> {
  return readFile(/*turbopackIgnore: true*/ file, "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
}

/**
 * The pod's Playwright config: what the hub's own screen config carries
 * beside its port (a product manager's presenter, AFK-622), the pod's
 * debugging port in place of the hub's, and its runner's forwarder as its
 * proxy where there is a gateway, with no username or password (AFK-9773). The Mac's headed user agent stays behind: the pod's Chromium is
 * Linux's.
 *
 * It names Chromium, with no channel (AFK-1175): `@playwright/mcp` given no
 * browser launches the `chrome` channel, Google Chrome at
 * /opt/google/chrome, which the runner image doesn't carry. Named, it
 * launches the image's headless shell under `PLAYWRIGHT_BROWSERS_PATH`.
 */
export function podPlaywrightConfig(proxy: { server: string } | null, base: Record<string, unknown> = {}): object {
  const browser = (base.browser ?? {}) as { launchOptions?: { args?: string[] } & Record<string, unknown>; contextOptions?: Record<string, unknown> } & Record<string, unknown>;
  const { contextOptions: given, ...rest } = browser;
  const { userAgent: _ua, ...contextOptions } = given ?? {};
  const { channel: _channel, executablePath: _exe, ...launchOptions } = browser.launchOptions ?? {};
  const args = (browser.launchOptions?.args ?? []).filter((a) => !a.startsWith("--remote-debugging-port="));
  return {
    ...base,
    browser: {
      ...rest,
      browserName: "chromium",
      launchOptions: { ...launchOptions, args: [...args, `--remote-debugging-port=${POD_CDP_PORT}`], ...(proxy ? { proxy } : {}) },
      ...(Object.keys(contextOptions).length ? { contextOptions } : {}),
    },
  };
}

/** The screen config the hub wrote for the session's own browser (`openScreen`), where its `playwright` server names one. */
async function hubScreenConfig(options: RunnerParams["options"]): Promise<Record<string, unknown>> {
  const args = (options.mcpServers?.playwright as { args?: string[] } | undefined)?.args ?? [];
  const at = args.indexOf("--config");
  if (at < 0 || !args[at + 1]) return {};
  try {
    return JSON.parse(await readFile(args[at + 1], "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * A Kiro account's engine, as its pod's runner drives it (AFK-6741): the
 * runner image's kiro-cli wrapper, or afk's scripted ACP agent where Kiro is
 * the stand-in (`standIn`, a tier's and the suite's: `kiroStubbed`), at the
 * account's region and price per credit. Null for any other account, which
 * runs Claude Code.
 */
export function kiroEngineOf(account: Account, standIn: boolean): (KiroEngineBoot & { scripted: boolean }) | null {
  if (account.provider !== "kiro") return null;
  const { region, creditPrice } = account.providerSettings;
  if (!region) throw new Error(`${account.name} names no Region, which its kiro-cli is pinned to`);
  const scripted = standIn;
  return {
    kind: "kiro",
    scripted,
    command: `${POD.runner}/bin/${scripted ? "kiro-scripted" : "kiro-cli"}`,
    region,
    creditPrice: typeof creditPrice === "number" && creditPrice > 0 ? creditPrice : KIRO_CREDIT_PRICE,
  };
}

/**
 * A pod's options: the SDK's CLI is the runner image's, and its browser is
 * the image's Playwright, headless. On a scripted account (AFK-1369) the CLI
 * is the image's scripted one, which calls no model. On a Kiro account it is
 * kiro-cli, which the runner drives over ACP (AFK-6741): a runner from
 * before that reads no engine and fails to start it as Claude Code.
 */
function podOptions(options: RunnerParams["options"], scripted: boolean, engine: KiroEngineBoot | null = null): RunnerParams["options"] {
  const servers = { ...(options.mcpServers ?? {}) } as Record<string, unknown>;
  const playwright = servers.playwright as { type?: string; args?: string[] } | undefined;
  if (playwright?.type === "stdio") {
    servers.playwright = {
      ...playwright,
      command: `${POD.runner}/bin/playwright-mcp`,
      args: ["--isolated", "--headless", "--idle-timeout", "0", "--config", PLAYWRIGHT_CONFIG],
    };
  }
  return { ...options, mcpServers: servers as never, pathToClaudeCodeExecutable: engine ? engine.command : `${POD.runner}/bin/${scripted ? "claude-scripted" : "claude"}` };
}

/**
 * A pod-reachable boot for this session, and the files it needs. Pure but for
 * reading its secrets dir. With a gateway, a credential the gateway injects
 * is a placeholder in the pod (`placeholders`, by its path here), the
 * account's helper files stay here, the browser is given the forwarder as its
 * proxy, and the session's gateway token goes to the runner alone, as
 * `gateway` (AFK-9773).
 */
export async function podBoot(
  boot: RunnerBoot,
  params: { cwd: string; memoryDir: string | null; plugin: string; repoRoot: string; origin: string | null; scripted?: boolean; scripts?: string | null; engine?: (KiroEngineBoot & { scripted?: boolean }) | null },
  gateway: { token: string; placeholders: Map<string, string>; routed: boolean } | null = null,
): Promise<RunnerBoot> {
  const secrets = sessionSecretsDir(boot.sessionId);
  const moves: [string, string][] = [
    [secrets, POD.secrets],
    [path.join(/*turbopackIgnore: true*/ RUNNERS_ROOT, boot.sessionId), `${POD.secrets}/runner`],
    [RUNNERS_ROOT, `${POD.secrets}/runner`],
    [params.cwd, POD.workspace],
    // The runner image carries afk's plugin as the checkout does, under `plugin/afk`.
    [params.plugin, `${POD.runner}/plugin/afk`],
    [AWS_SESSION_SCRIPT, `${POD.runner}/app/runner/aws-session.mjs`],
    [ACCOUNT_TOKEN_SCRIPT, `${POD.runner}/app/runner/account-token.mjs`],
    [process.execPath, `${POD.runner}/bin/node`],
    ...(params.memoryDir ? ([[params.memoryDir, `${POD.home}/.afk-memory`]] as [string, string][]) : []),
    // Briefings name afk's remote and peers' URLs at the hub's own origin;
    // the pod reaches it at its runner forwarder, which the runner names.
    ...(params.origin ? ([[params.origin, POD_SERVER]] as [string, string][]) : []),
  ];
  const helpers = new Set(gateway?.routed ? Object.values(accountHelperFiles(secrets)) : []);
  const files: BootFile[] = (await secretFiles(secrets))
    .filter((f) => !helpers.has(path.join(/*turbopackIgnore: true*/ secrets, f.rel)))
    .map((f) => ({ path: path.join(/*turbopackIgnore: true*/ POD.secrets, f.rel), content: gateway?.placeholders.get(path.join(/*turbopackIgnore: true*/ secrets, f.rel)) ?? podHelperContent(path.join(/*turbopackIgnore: true*/ secrets, f.rel), f.content, moves, secrets) }));
  const proxy = gateway ? { server: POD_FORWARDS.proxy } : null;
  const base = relocate(await hubScreenConfig(boot.options as RunnerParams["options"]), moves);
  files.push({ path: PLAYWRIGHT_CONFIG, content: `${JSON.stringify(podPlaywrightConfig(proxy, base), null, 2)}\n` });
  // The board's keyed scripts, only for a scripted session's CLI or ACP agent, which alone read them.
  const scripts = (params.scripted === true || params.engine?.scripted === true) && params.scripts ? params.scripts : null;
  if (scripts) files.push({ path: POD_SCRIPTED_SCRIPTS, content: scripts });
  const env = scripts ? { ...boot.env, AFK_SCRIPTED_SCRIPTS: POD_SCRIPTED_SCRIPTS } : boot.env;
  const engine: KiroEngineBoot | null = params.engine
    ? { kind: "kiro", command: params.engine.command, region: params.engine.region, creditPrice: params.engine.creditPrice, ...(params.engine.instructions?.length ? { instructions: params.engine.instructions } : {}) }
    : null;
  const moved = relocate({ ...boot, env, options: podOptions(boot.options as RunnerParams["options"], params.scripted === true, engine) as Record<string, unknown> }, moves);
  return { ...moved, token: boot.token, files, filesDir: POD_FILES_DIR, keepsTranscript: true, ...(engine ? { engine } : {}), ...(gateway ? { gateway: { token: gateway.token } } : {}) };
}


/**
 * A helper file as the pod reads it: a keyless account's `external_account`
 * credential (AFK-1073) names its command's node and script by the hub's
 * paths, so those are moved as the boot's own are. Every other file is
 * handed over as it is.
 */
function podHelperContent(file: string, content: string, moves: [string, string][], secrets: string): string {
  if (file !== accountHelperFiles(secrets).gcpKey || !content.includes('"external_account"')) return content;
  let out = content;
  for (const [from, to] of moves) out = out.split(from).join(to);
  return out;
}

// ---------------------------------------------------------------------------
// Tickets.

const TICKET_MS = 10 * 60_000;
/**
 * How long one trade is held while its ticket's hold stands (AFK-4498):
 * under the machines door's 60 s cap on a request and the cell agent's
 * runner forwarder's 600 s, as an agent's long poll is.
 */
export const TRADE_HOLD_MS = 25_000;

/**
 * What holds a ticket's trade (AFK-4498): its session's gateway route, which
 * its pod is asked for beside. `until` settles once every replica carries it
 * or the wait gives up; `tried` hears the runner's first try, which is when
 * its pod came up; `handed` hears the boot handed over, `refused` a trade
 * that reached the hub and was refused, in the words it was refused in, and
 * `released` the hold lifting, for the words of a start whose runner then
 * stays silent (AFK-13385).
 */
export interface BootHold {
  until: Promise<unknown>;
  tried?: () => void;
  handed?: () => void;
  refused?: (why: string) => void;
  released?: () => void;
}

interface KeptBoot {
  boot: RunnerBoot;
  cellId: string;
  /** When it was issued: a kept ticket is good no longer than its cap from here (AFK-5797). */
  issued: number;
  expires: number;
  hold?: BootHold;
  /** Whether its hold still stands. */
  held?: boolean;
}

/** Boots waiting for their ticket. */
const tg = globalThis as unknown as {
  __afkBootTickets?: Map<string, KeptBoot>;
  __afkSpentTickets?: Map<string, { sessionId: string; cellId: string; expires: number }>;
  __afkBootRetraded?: Map<string, () => void>;
};
const tickets = (tg.__afkBootTickets ??= new Map());
/** Tickets already traded, kept for their life by session (AFK-4382): never a boot, only who it was for. */
const spent = (tg.__afkSpentTickets ??= new Map());
/** The starts waiting on their runner's hello, by session, each told when its spent ticket is traded again. */
const retraded = (tg.__afkBootRetraded ??= new Map());

export function mintTicket(): string {
  return `${BOOT_TICKET_PREFIX}${randomBytes(24).toString("base64url")}`;
}

/**
 * A one-time ticket for this boot, good in this cell for ten minutes (a
 * research pod's, AFK-1007), or for `lifeMs`: a session's lasts its hub's
 * whole wait for its runner, past a pool making a node for it (AFK-1292).
 * With a `hold`, its trade waits for it (AFK-4498).
 */
export function issueBootTicket(boot: RunnerBoot, cellId: string, lifeMs = TICKET_MS, hold?: BootHold): string {
  const ticket = mintTicket();
  const kept: KeptBoot = { boot, cellId, issued: Date.now(), expires: Date.now() + lifeMs };
  if (hold) {
    kept.hold = hold;
    kept.held = true;
    const lift = () => {
      kept.held = false;
      hold.released?.();
    };
    hold.until.then(lift, lift);
  }
  tickets.set(ticket, kept);
  return ticket;
}

/**
 * Keep a session's ticket good `lifeMs` past now (AFK-5797), as its cell
 * reports its pod waiting for room: never past `capMs` from its issue, and
 * never one already traded or expired. It mints nothing.
 */
export function keepBootTicket(ticket: string, lifeMs: number, capMs: number, now = Date.now()): void {
  const kept = tickets.get(ticket);
  if (!kept || kept.expires < now) return;
  kept.expires = Math.max(kept.expires, Math.min(now + lifeMs, kept.issued + capMs));
}

const SPENT = "that boot ticket is spent, expired or no session's";
const OTHER_CELL = "that ticket is for a session in another cell";

function findTicket(ticket: string): [string, KeptBoot] | null {
  for (const [t, kept] of tickets)
    if (kept.expires < Date.now()) {
      // Its own runner's trade, come after its end (AFK-13385).
      if (t.length === ticket.length && timingSafeEqual(Buffer.from(t), Buffer.from(ticket))) kept.hold?.refused?.(SPENT);
      tickets.delete(t);
    }
  const match = [...tickets.keys()].find((t) => t.length === ticket.length && timingSafeEqual(Buffer.from(t), Buffer.from(ticket)));
  const kept = match ? tickets.get(match) : undefined;
  return match && kept ? [match, kept] : null;
}

/**
 * Trade a ticket for its boot, once, and only for the cell its session was
 * sent to: `cellToken` is the agent's, which its forwarder adds to every
 * request a pod makes, so a pod can't speak for another cell's session.
 * While its hold stands (AFK-4498) the trade waits up to `holdMs`, answering
 * the moment the hold lifts, and is otherwise `held`, its ticket unspent for
 * the runner's next try: the ticket is spent only as its boot is handed over.
 */
export async function tradeBootTicket(ticket: string, cellToken: string | null, holdMs = TRADE_HOLD_MS): Promise<{ boot: RunnerBoot } | { refused: string } | { held: string }> {
  const found = findTicket(ticket);
  if (!found) {
    // Traded once already (AFK-4382): where its answer was lost, as when the
    // cell's agent restarts mid-trade, the pod asks again and is refused for
    // good. Its own cell asking again tells the start, which asks the cell
    // for its pod again with a fresh ticket. It hands back no boot. A held
    // ticket (AFK-4498) is never here: it is spent only as its boot goes.
    for (const [t, was] of spent) if (was.expires < Date.now()) spent.delete(t);
    const was = [...spent.keys()].find((t) => t.length === ticket.length && timingSafeEqual(Buffer.from(t), Buffer.from(ticket)));
    const by = was ? spent.get(was) : undefined;
    if (by && cellToken && (await cellInPool(cellToken)) === by.cellId) retraded.get(by.sessionId)?.();
    return { refused: SPENT };
  }
  const [, kept] = found;
  const cellId = cellToken ? await cellInPool(cellToken) : null;
  if (cellId !== kept.cellId) {
    kept.hold?.refused?.(OTHER_CELL);
    return { refused: OTHER_CELL };
  }
  if (kept.hold && kept.held) {
    kept.hold.tried?.();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = kept.hold.until.then(
      () => undefined,
      () => undefined,
    );
    await Promise.race([settled, new Promise<void>((r) => (timer = setTimeout(r, holdMs)))]).finally(() => clearTimeout(timer));
    if (kept.held) return { held: "its cell's gateway doesn't carry its session's route yet" };
  } else kept.hold?.tried?.();
  // Found again: a trade beside this one, or the ticket's end, may have taken it while it waited.
  const now = findTicket(ticket);
  if (!now || now[1] !== kept) {
    kept.hold?.refused?.(SPENT);
    return { refused: SPENT };
  }
  tickets.delete(now[0]);
  spent.set(now[0], { sessionId: kept.boot.sessionId, cellId: kept.cellId, expires: kept.expires });
  kept.hold?.handed?.();
  return { boot: kept.boot };
}

/**
 * Told when a session's spent ticket is traded again by its own cell
 * (AFK-4382), while its start waits on its runner's hello. The returned
 * function stops listening.
 */
export function onTicketRetraded(sessionId: string, told: () => void): () => void {
  retraded.set(sessionId, told);
  return () => {
    if (retraded.get(sessionId) === told) retraded.delete(sessionId);
  };
}
