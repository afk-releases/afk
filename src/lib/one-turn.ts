import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { isRolesAnywhereSecret, mapModel, providerModelId, readAccountSecret, rolesAnywhereTrust, SCRIPTED_SCRIPTS } from "./account-token";
import { holdsSignIn, isScriptedProvider, KIRO_CREDIT_PRICE, type Account } from "./domain/clients";
import type { ClassifierCost, ModelUsageBlob } from "./domain/spend";

/** What a call cost, as every caller books it. */
export type OneTurnCost = Required<ClassifierCost>;
import type { EngineProcess, KiroQueryParams } from "./kiro-engine";
import { FENCE_STAND_IN_KEY, openKiroFence, type FenceDial, type FenceSignIn, type TelemetrySend } from "./kiro-fence";
import { kiroStubbed } from "./kiro-stub";
import { kiroAccessToken } from "./kiro-signin";
import { log } from "./log";
import { afkOwnReady } from "./openbao";
import { removeTree } from "./remove-tree";
import type { HeldCertificate } from "./roles-anywhere-held";
import { SECRETS_DIR } from "./repo-path";
import { minimalEnv, minimalLaunchReady } from "./shell-env";
import { BACKFILL_RANK, ONE_TURN_RANK, takePlace, type OneTurnEngine } from "./one-turn-line";
import { peakWatch, peakWords, type PeakWatch, type ProcReads } from "./cli-peak";
import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";

/**
 * One of afk's own one-turn model calls (AFK-7009): a todo's kind and size,
 * its waits, a question's kind, a turn's rest verdict, a commit subject's
 * form (AFK-4572), and the research and upstream judges. Each is one prompt and one answer, with no tools, run on
 * afk's server on the account its pick gave, whatever its engine.
 *
 * - **On Claude Code** it is the Agent SDK's `query()` as it always was: the
 *   rubric as the system prompt, `allowedTools: []`, no settings sources.
 * - **On a Kiro account** it is a cold kiro-cli of its own (`kiroQuery`),
 *   one turn under a custom agent with no tools, which fails closed unless
 *   Kiro reports the session's mode offering none, and with every permission
 *   request rejected. Its home is a directory of the call's own, holding the
 *   region pin, the agent and whatever kiro-cli keeps of the session, and is
 *   deleted once its process has gone. The account's key is read from
 *   OpenBao for the call and reaches kiro-cli in its environment alone, never
 *   a file, a log or its config (the Kiro plan's decision 6.1). On an account
 *   that holds a sign-in (AFK-8031), kiro-cli holds a stand-in instead, and
 *   the access token stays in the hub's memory: the fence puts it in. Where Kiro
 *   is the stand-in (`kiroStubbed`), the call runs afk's scripted ACP agent,
 *   which answers the script keyed by the call's steering name.
 * - **Its only way out is the call's own fence** (`kiro-fence.ts`): a proxy
 *   on loopback that tunnels to the account's management and runtime hosts
 *   alone. kiro-cli is given it as its proxy, and its engine's telemetry
 *   exporter, which ignores a proxy, as its endpoint, which sends that
 *   telemetry's two POSTs on to the account's own collector (AFK-7065), so
 *   the key reaches no other host. On a sign-in it ends kiro-cli's TLS for
 *   those two hosts with a CA of the call's own, whose bundle is kiro-cli's
 *   `SSL_CERT_FILE`, puts the token in, and sends no telemetry (the Security
 *   lead's decision 7 of plan 0b0fe3c7). kiro-cli's own extra model call, a
 *   session's title, is off.
 * - **Every call waits in the one line** (`one-turn-line.ts`, AFK-8989), on
 *   either engine: let in while the container's memory has room for its
 *   CLI's measured peak, in the order `ONE_TURN_RANK` sets, a call a
 *   session waits on first, then verdicts, then a todo's readings, then the
 *   boot's backfills, which can queue them by the hundred. A call with a
 *   timeout waits for its place no longer than that, and fails as it does;
 *   once let in, every call is closed at {@link ONE_TURN_BOUND_MS}, or its
 *   timeout where that is sooner, so a CLI that never answers can't hold
 *   the line.
 *
 * - **Each Kiro call leaves one line in the hub's log** (AFK-7306): the
 *   call, who it was for where the caller says (AFK-8162), the account, the alias asked for and the Kiro id kiro-cli
 *   accepted, the tool tags Kiro reported, and the ms it waited for a slot
 *   and to the answer, or, where it failed closed, why, and the peak its
 *   kiro-cli's process tree reached (AFK-9924). Never the key or kiro-cli's
 *   environment.
 * - **Each Claude Code call leaves one line too** (AFK-9924): the call, who
 *   it was for, the account and the peak its CLI's process tree reached.
 *   Both peaks are read by `cli-peak.ts` from the pid the spawn hook gives,
 *   once more at the turn's result, so `CLI_PEAK_BYTES` can be read against
 *   the calls the hub runs.
 *
 * What the call cost is told to `onSpend` whatever came back, as each caller
 * books it: on Kiro, the turn's credits at the account's price per credit,
 * under afk's alias for the model, never Kiro's id for it.
 *
 * `oneTurn` gives null for a failed call. The judges call `oneTurnOrWhy`
 * instead (AFK-9497), which says why it failed, so a refusal can name the
 * cause rather than read as a judge that gave no verdict.
 */

/** Which call it is: its place in the Kiro line, and the name its stand-in's script is keyed by. */
export type OneTurnCall = "question-kind" | "rest-verdict" | "peer-verdict" | "research-judge" | "upstream-judge" | "narrowing-judge" | "reword-judge" | "press-judge" | "request-judge" | "ask-judge" | "todo-kind" | "todo-waits" | "subject-form" | "doc-hub-ahead";

export interface OneTurnAsk {
  call: OneTurnCall;
  prompt: string;
  /** The rules: Claude Code's system prompt, Kiro's one steering document. */
  rubric: string;
  /** afk's alias for the model (`sonnet`, `haiku`), mapped to the account's own id at the call. */
  model: string;
  /** The account the call runs on. Null only from a hand-run script, on the shell's own login. */
  account: Account | null;
  onSpend?: (cost: OneTurnCost) => void;
  /** Where set, the call is given up this long after it starts, and reaches no `result`. */
  timeoutMs?: number;
  /** Who the call is for, as its line in the hub's log names it (AFK-8162). Absent where the caller can't say. */
  for?: OneTurnFor;
  /** A boot backfill's call, which waits behind every other (AFK-8989). */
  backfill?: boolean;
  /** A place in the line its caller already holds (`oneTurnPlace`), which the call frees once it ends. */
  place?: () => void;
}

/** A session, the todo it is on or both, or `afk` where the call is made for afk itself. */
export type OneTurnFor = "afk" | { session?: string; todo?: string };

/** The words a call's line gives who it was for: ` for session <id> (<ref>)`, ` for afk itself`, or none. */
export function forWords(who: OneTurnFor | undefined): string {
  if (!who) return "";
  if (who === "afk") return " for afk itself";
  if (who.session) return ` for session ${who.session}${who.todo ? ` (${who.todo})` : ""}`;
  return who.todo ? ` for ${who.todo}` : "";
}

/** Test seams: how kiro-cli is started, and a look at the call's home before it goes. */
export interface OneTurnDeps {
  spawn?: KiroQueryParams["spawn"];
  /** How the fence reaches Kiro's two hosts: the network, unless a probe answers for them. */
  dial?: FenceDial;
  /** How the fence sends the engine's telemetry on to Kiro's collector: HTTPS, unless a test answers for it. */
  telemetrySend?: TelemetrySend;
  /** A sign-in's access token: `kiroAccessToken`, from hub memory or renewed, unless a test answers for it. */
  accessToken?: (account: Account) => Promise<string>;
  /** What the fence checks Kiro's certificate against on a sign-in: the system roots, unless a test names its own. */
  roots?: string[];
  beforeRemove?: (home: string) => void | Promise<void>;
  /** The longest a call holds its place: {@link ONE_TURN_BOUND_MS} but in a test. */
  boundMs?: number;
  /** How long the call waits for Kiro's report that its mode offers no tools: kiro-engine's `KIRO_WATCH` but in a test. */
  noToolsMs?: number;
  /** How a CLI's process tree is read under /proc: the files, unless a test answers for them. */
  procReads?: ProcReads;
  /** How a Claude Code call's CLI is started: as the SDK starts it, unless a test answers for it. */
  claudeSpawn?: (o: SpawnOptions) => SpawnedProcess & { pid?: number; stderr?: NodeJS.ReadableStream | null };
  /** The hub's own certificate for a Roles Anywhere account: `hubCertificate`, issued by the installation's CA, unless a test answers for it. */
  hubCertificate?: (accountId: string) => Promise<HeldCertificate>;
  /** How that certificate is traded for an hour: Roles Anywhere's `CreateSession` over HTTPS, unless a test answers for it. */
  rolesAnywhereFetch?: typeof fetch;
}

/**
 * The longest a call holds its place, its CLI's start included: a cold
 * kiro-cli start reached its first model request in about 4 s, so this
 * leaves a slow turn room while a stalled host frees the line in two
 * minutes, not at the watchdog's fifteen. Claude Code's calls are held to it
 * too (AFK-8989).
 */
export const ONE_TURN_BOUND_MS = 120_000;

/** How long a closed call waits for its kiro-cli to end before it gives its slot back anyway. */
const KIRO_END_MS = 10_000;

/** Each call's place in the line: lower goes first. */
export const ONE_TURN_RANKS: Record<OneTurnCall, number> = ONE_TURN_RANK;

/** Which CLI an account's call runs. */
export const engineOf = (account: Account | null): OneTurnEngine => (account?.provider === "kiro" ? "kiro" : "claude");

/**
 * A place in the line for `call` on `account`'s engine, for a caller that
 * reads what it asks only once it holds one, so a reading never asks about
 * words since changed (AFK-8989): hand it to the call as `place`. Null where
 * `waitMs` passed first.
 */
export function oneTurnPlace(call: OneTurnCall, account: Account | null, o: { backfill?: boolean; waitMs?: number } = {}): Promise<(() => void) | null> {
  return takePlace(engineOf(account), o.backfill ? BACKFILL_RANK : ONE_TURN_RANK[call], o.waitMs);
}

/** A call's own place, or the one its caller holds; null where its timeout passed in line. */
async function placeFor(ask: OneTurnAsk): Promise<(() => void) | null> {
  return ask.place ?? (await oneTurnPlace(ask.call, ask.account, { backfill: ask.backfill, waitMs: ask.timeoutMs }));
}

/** What a call that waited out its timeout in line gives its caller. */
const notLetIn = (ask: OneTurnAsk) => ({ why: `no place in afk's one-turn line within the call's timeout of ${ask.timeoutMs} ms` });

/** The custom agent a Kiro call runs under, which has no tools (`installNoToolsAgent`). */
export const ONE_TURN_AGENT = "afk-one-turn";

/** The steering a Kiro call's rubric goes under, which the stand-in keys its script by. */
export const oneTurnSteering = (call: OneTurnCall) => `afk-one-turn-${call}`;

/** kiro-cli in the hub's image (`images/hub/Dockerfile`), through the runner image's own wrapper. */
const HUB_KIRO_CLI = "/opt/afk/bin/kiro-cli";

/** afk's scripted ACP agent, which a stand-in's call starts in kiro-cli's place: beside the server, as the scripted CLI is. */
const KIRO_SCRIPTED = path.join(/*turbopackIgnore: true*/ process.cwd(), "runner", "kiro-scripted.mjs");

/** What a call gave: what the model said, or, where it failed before answering, why, in one line holding no key and nothing of the call's environment. */
export type OneTurnOutcome = { said: string } | { why: string };

/** The most of a failed call's why that reaches its caller: one line, as research's reason is cut. */
export const ONE_TURN_WHY_CAP = 300;

/** The call's answer, or null where it failed, gave up or said nothing. Never throws. */
export async function oneTurn(ask: OneTurnAsk, deps: OneTurnDeps = {}): Promise<string | null> {
  const outcome = await oneTurnOrWhy(ask, deps);
  return "said" in outcome ? outcome.said : null;
}

/** `oneTurn`, saying why a call that gave no answer failed (AFK-9497). Never throws. */
export async function oneTurnOrWhy(ask: OneTurnAsk, deps: OneTurnDeps = {}): Promise<OneTurnOutcome> {
  // A scripted account calls no model (AFK-1369): no answer, as for a failed call, but where a fixture board's seed keys one for the call.
  if (ask.account && isScriptedProvider(ask.account.provider)) {
    ask.place?.();
    const said = scriptedAnswer(ask.call, SCRIPTED_SCRIPTS, ask.prompt);
    return said !== null ? { said } : { why: `${ask.account.name} is a scripted account, and its seed keys no answer for ${ask.call}` };
  }
  try {
    if (ask.account?.provider === "kiro") return await onKiro(ask, ask.account, deps);
    return await onClaude(ask, deps);
  } catch (e) {
    if (process.env.KIND_DEBUG) log.error("one-turn", `${ask.call} failed`, e);
    return { why: whyLine(e instanceof Error ? e.message : String(e), []) };
  }
}

/** A failed call's why as its caller is given it: each of `secrets` taken out, on one line, cut at {@link ONE_TURN_WHY_CAP}. */
export function whyLine(why: string, secrets: string[]): string {
  // Longest first, so a secret that holds another is taken out whole.
  const said = [...new Set(secrets)].sort((a, b) => b.length - a.length).reduce((s, secret) => s.split(secret).join("[a secret]"), why);
  return said.replace(/\s+/g, " ").trim().slice(0, ONE_TURN_WHY_CAP) || "it gave no reason";
}

/**
 * What a Claude Code call's failure must never carry: the account's
 * credential, and every value of the call's environment long enough to be
 * one, since the helper or the provider may put a key there. A short value
 * such as `1` or `true` stays, or it would be taken out of every word.
 */
function claudeSecrets(account: Account | null, env: Record<string, string> | undefined): string[] {
  const values = Object.values(env ?? {});
  if (account) {
    try {
      values.push(...Object.values(readAccountSecret(account)));
    } catch {
      // A credential that can't be read is in nothing the call said.
    }
  }
  return values.filter((v) => typeof v === "string" && v.trim().length >= 8).map((v) => v.trim());
}

/**
 * What a scripted account answers a one-turn call (AFK-7227): nothing, unless
 * the fixture board's seed keys a script for the call under
 * `scripted:<its steering name>` in the scripts file a scripted session reads
 * (`SCRIPTED_SCRIPTS`), whose `say` steps are the answer. A step with a
 * `when` answers only a prompt holding that text, ahead of the steps
 * without one (AFK-10222), so a judge on a copy can refuse one press and
 * allow the rest. A key of its own,
 * apart from the Kiro stand-in's, so a seed answers only the calls it means
 * to on a scripted account, and every other still answers nothing.
 */
export function scriptedAnswer(call: OneTurnCall, file: string = SCRIPTED_SCRIPTS, prompt = ""): string | null {
  if (!existsSync(file)) return null;
  try {
    const steps = (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>)[`scripted:${oneTurnSteering(call)}`];
    if (!Array.isArray(steps)) return null;
    const says = steps.filter((s): s is { say: string; when?: unknown } => !!s && typeof (s as { say?: unknown }).say === "string");
    const met = says.filter((s) => typeof s.when === "string" && prompt.includes(s.when));
    const said = (met.length > 0 ? met : says.filter((s) => s.when === undefined)).map((s) => s.say);
    return said.length > 0 ? said.join("\n") : null;
  } catch {
    return null;
  }
}

async function onClaude(ask: OneTurnAsk, deps: OneTurnDeps): Promise<OneTurnOutcome> {
  let env: Record<string, string> | undefined;
  const release = await placeFor(ask);
  if (!release) return notLetIn(ask);
  const cli = claudeSpawner(deps.claudeSpawn, deps.procReads);
  // From here the place goes back on any end, a throw included, or the line would hold it for good (rule 2.31).
  try {
    return await onClaudeWith(ask, deps, cli, (e) => void (env = e));
  } catch (e) {
    if (process.env.KIND_DEBUG) log.error("one-turn", `${ask.call} failed`, e);
    const said = e instanceof Error ? e.message : String(e);
    // The tail the SDK's own spawn would have added to its exit error, which a spawner of afk's has to keep itself.
    const tail = cli.stderrTail().trim();
    return { why: whyLine(tail && !said.includes(tail) ? `${said}. stderr: ${tail}` : said, claudeSecrets(ask.account, env)) };
  } finally {
    release();
    const peak = await cli.tree.stop();
    if (cli.tree.watched || peak) log.info("one-turn", `${ask.call}${forWords(ask.for)} on ${ask.account?.name ?? "the shell's own login"}: ${peakWords("Claude Code", peak)}`);
  }
}

/** The most of a Claude Code CLI's stderr a call keeps, its newest characters, as the SDK keeps its own spawn's. */
const STDERR_TAIL = 2_000;

/**
 * How a Claude Code call's CLI is started (AFK-9924): as the SDK's own spawn
 * starts it, all three stdio piped with its forwarded signal, but through
 * afk, so its pid is known and its tree's peak read while it runs. The SDK
 * hears no stderr from a spawner of afk's, so its tail is kept here for the
 * call's why.
 */
function claudeSpawner(start?: (o: SpawnOptions) => SpawnedProcess & { pid?: number; stderr?: NodeJS.ReadableStream | null }, reads?: ProcReads) {
  const tree = peakWatch({ reads });
  let tail = "";
  const spawnCli = (o: SpawnOptions): SpawnedProcess => {
    const child = start
      ? start(o)
      : spawn(o.command, o.args, { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, signal: o.signal, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on("data", (chunk: string | Buffer) => {
      tail = (tail + String(chunk)).slice(-STDERR_TAIL);
    });
    // A CLI that can't start is said by its error event, which the SDK hears; there is no tree to read.
    tree.watch(child.pid);
    return child;
  };
  return { tree, spawn: spawnCli, stderrTail: () => tail };
}

async function onClaudeWith(
  ask: OneTurnAsk,
  deps: OneTurnDeps,
  cli: { tree: PeakWatch; spawn: (o: SpawnOptions) => SpawnedProcess },
  launched: (env: Record<string, string>) => void,
): Promise<OneTurnOutcome> {
  const own = await hubSignedDir(ask.account, deps);
  try {
    // The account's provider names the model its own way (AFK-839), and an
    // API-key account signs in through the helper its settings name.
    const launch = await minimalLaunchReady(ask.account, own ? { dir: own } : undefined);
    launched(launch.env);
    return await onClaudeLaunched(ask, deps, cli, launch);
  } finally {
    if (own) await removeTree(own);
  }
}

/**
 * Where a call on a Bedrock account that signs through IAM Roles Anywhere
 * writes the hub's own certificate (AFK-11303): afk's server signs its own
 * tool-less calls as `cell:hub account:<id>`, as it signs Check's turn, so the
 * certificate is issued or renewed first and written, mode 600, into a
 * directory of this call's own that the call removes when it ends. It is
 * traded once first, as Check's is, since Claude Code says nothing of a
 * credential export that fails and waits out the call: a refusal fails the
 * call at once, naming the part that refused. Null on every other account,
 * whose helpers go where they always did.
 */
async function hubSignedDir(account: Account | null, deps: OneTurnDeps): Promise<string | null> {
  if (account?.provider !== "bedrock") return null;
  await afkOwnReady();
  if (!isRolesAnywhereSecret(readAccountSecret(account))) return null;
  const issue = deps.hubCertificate ?? (await import("./gateway/roles-anywhere-pki")).hubCertificate;
  const held = await issue(account.id);
  const { createSession, RolesAnywhereRefused, rolesAnywhereRefusal } = await import("./roles-anywhere");
  try {
    await createSession(rolesAnywhereTrust(account), held.certificate, held.privateKey, deps.rolesAnywhereFetch ?? fetch, 900);
  } catch (e) {
    if (e instanceof RolesAnywhereRefused) throw new Error(rolesAnywhereRefusal(e));
    throw new Error(`IAM Roles Anywhere could not be reached to trade afk's certificate for ${account.name}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const dir = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "one-turn", `call-${randomBytes(6).toString("hex")}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

async function onClaudeLaunched(
  ask: OneTurnAsk,
  deps: OneTurnDeps,
  cli: { tree: PeakWatch; spawn: (o: SpawnOptions) => SpawnedProcess },
  launch: Awaited<ReturnType<typeof minimalLaunchReady>>,
): Promise<OneTurnOutcome> {
  // The SDK loads at the call, so a file that never makes one never loads it (AFK-2346).
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const q = query({
    prompt: ask.prompt,
    options: {
      // Nowhere in particular, and that is the point: with no tools and a
      // custom system prompt there is nothing for a working directory to
      // supply, and the home directory is the one that is certain to exist
      // and certain to hold no project settings.
      cwd: homedir(),
      env: launch.env,
      model: ask.account ? mapModel(ask.account, ask.model) : ask.model,
      maxTurns: 1,
      // Nothing to read and nothing to change: what is judged is in the
      // prompt. An empty allow-list also keeps this from ever needing the
      // permission bridge a session has.
      allowedTools: [],
      // SDK isolation: without this the SDK loads ~/.claude/settings.json,
      // booting every MCP server and plugin installed, which cost about a
      // minute a call, and what a todo *is* must not depend on what happens
      // to be installed.
      settingSources: [],
      settings: launch.settings,
      // On the command line, as before SDK 0.3.345 deprecated leaving it unset (AFK-15171).
      settingsDelivery: "argv",
      systemPrompt: ask.rubric,
      spawnClaudeCodeProcess: cli.spawn,
    },
  });
  // Every call is bounded, as a Kiro call is, so a CLI that never answers gives its place back.
  const timer = setTimeout(() => q.close(), Math.min(ask.timeoutMs ?? Infinity, deps.boundMs ?? ONE_TURN_BOUND_MS));
  timer.unref?.();
  try {
    for await (const message of q) {
      if (message.type !== "result") continue;
      // While the CLI still runs, so what the answer took counts.
      await cli.tree.read();
      // Before the subtype check on purpose: a refusal or a reply that
      // parses into nothing still spawned a CLI and still cost money. A call
      // the timeout kills never reaches a `result` and stays unrecorded.
      ask.onSpend?.({ model: ask.model, cumUsd: message.total_cost_usd, modelUsage: (message as { modelUsage?: ModelUsageBlob }).modelUsage ?? null });
      return message.subtype === "success" ? { said: message.result } : { why: `Claude Code's turn ended ${message.subtype}` };
    }
    return { why: "Claude Code ended without a result, or the call's timeout closed it" };
  } finally {
    clearTimeout(timer);
    q.close();
  }
}

async function onKiro(ask: OneTurnAsk, account: Account, deps: OneTurnDeps): Promise<OneTurnOutcome> {
  const asked = Date.now();
  // kiro-cli's process tree, read once it is spawned (AFK-9924).
  const tree = peakWatch({ reads: deps.procReads });
  // The account's secret, a key or a sign-in's access token: taken out of the call's line, should Kiro ever echo it.
  let key: string | undefined;
  try {
    const { region, creditPrice } = account.providerSettings;
    if (!region) throw new Error(`${account.name} names no Region, which its kiro-cli is pinned to`);
    // kiro-cli reads no alias pins, so an alias the map pins goes to it as the pinned Kiro id, as research resolves it.
    const model = providerModelId(account, ask.model) ?? mapModel(account, ask.model);
    await afkOwnReady();
    const signedIn = holdsSignIn(account);
    // A sign-in's access token stays in the hub's memory, and the fence puts it in (AFK-8031): kiro-cli holds a stand-in.
    const profileArn = signedIn ? readAccountSecret(account).profileArn?.trim() : undefined;
    if (signedIn && !profileArn) throw new Error(`${account.name}'s sign-in names no Kiro profile`);
    if (!signedIn) {
      key = readAccountSecret(account).apiKey?.trim();
      if (!key) throw new Error(`${account.name} holds no Kiro key`);
    }
    const standIn = kiroStubbed();
    const release = await placeFor(ask);
    if (!release) return notLetIn(ask);
    // From here the place goes back on any end, a throw included, or the line would hold it for good (rule 2.31).
    try {
      let signIn: FenceSignIn | undefined;
      if (signedIn && profileArn) {
        // Read once the call holds its slot, so a long line never hands kiro-cli a token near its end.
        key = await (deps.accessToken ?? ((a: Account) => kiroAccessToken(a)))(account);
        signIn = { token: key, profileArn, ...(deps.roots ? { roots: deps.roots } : {}) };
      }
      if (!key) throw new Error(`${account.name} holds no Kiro key`);
      return await inSlot(ask, account, deps, { region, model, key, signIn, standIn, creditPrice, asked, waitedMs: Date.now() - asked, tree });
    } finally {
      release();
    }
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    callLine(ask, account, key, `failed closed after ${Date.now() - asked} ms, giving no answer: ${why}`, "warn", tree);
    return { why: whyLine(why, key ? [key] : []) };
  }
}

/**
 * The one line a Kiro call leaves in the hub's log (AFK-7306): the call, the
 * account, and how it went, and once kiro-cli was spawned, the peak its
 * process tree reached (AFK-9924). Never the key, which is taken out of
 * anything Kiro or kiro-cli said should it ever echo it, nor the environment.
 */
function callLine(ask: OneTurnAsk, account: Account, key: string | undefined, how: string, level: "info" | "warn" = "info", tree?: PeakWatch): void {
  const peak = tree?.peak() ?? null;
  const read = tree?.watched || peak ? `; ${peakWords("kiro-cli", peak)}` : "";
  const said = key ? `${how}${read}`.split(key).join("[the key]") : `${how}${read}`;
  log[level]("one-turn", `${ask.call}${forWords(ask.for)} on ${account.name}: ${said}`);
}

async function inSlot(
  ask: OneTurnAsk,
  account: Account,
  deps: OneTurnDeps,
  a: { region: string; model: string | undefined; key: string; signIn: FenceSignIn | undefined; standIn: boolean; creditPrice: unknown; asked: number; waitedMs: number; tree: PeakWatch },
): Promise<OneTurnOutcome> {
  const { region, model, key, signIn, standIn, creditPrice, asked, waitedMs, tree } = a;
  const home = await mkdtemp(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-kiro-turn-"));
  // Its engine's telemetry goes on to the account's collector (AFK-7065), never a stand-in's, and never on a sign-in.
  const fence = await openKiroFence(region, deps.dial, standIn || signIn ? undefined : { key, send: deps.telemetrySend }, signIn).catch(async (e: unknown) => {
    await removeTree(home);
    throw e;
  });
  try {
    const { kiroQuery } = await import("./kiro-engine");
    const env: Record<string, string> = {
      ...(await minimalEnv(null)),
      HOME: home,
      // On a sign-in, a stand-in: the token never reaches kiro-cli (term 7 of plan 0b0fe3c7).
      KIRO_API_KEY: signIn ? FENCE_STAND_IN_KEY : key,
      // kiro-cli's own log, in the call's home, which goes with it.
      KIRO_CHAT_LOG_FILE: path.join(/*turbopackIgnore: true*/ home, "kiro-chat.log"),
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      // The installation's CA, where the server is given one (AFK-2633); on a sign-in, the call's bundle, which holds it too.
      ...(fence.certFile ? { SSL_CERT_FILE: fence.certFile } : process.env.SSL_CERT_FILE ? { SSL_CERT_FILE: process.env.SSL_CERT_FILE } : {}),
      ...(process.env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS } : {}),
      // The fence, as its proxy and as its telemetry's endpoint, letting past it only the account's hosts and collector.
      HTTPS_PROXY: fence.url,
      HTTP_PROXY: fence.url,
      https_proxy: fence.url,
      http_proxy: fence.url,
      NO_PROXY: "",
      no_proxy: "",
      OTEL_EXPORTER_OTLP_ENDPOINT: fence.url,
      // One model call a turn: no title written for the session by a second one.
      KIRO_DISABLE_SESSION_TITLE_LLM: "true",
      ...(standIn && existsSync(SCRIPTED_SCRIPTS) ? { AFK_SCRIPTED_SCRIPTS: SCRIPTED_SCRIPTS } : {}),
    };
    let sent = false;
    // The prompt ends only once the result is heard, as kiro-engine ends kiro-cli once its prompt ends: so the tree is read at the result while kiro-cli still runs.
    let heard = () => {};
    const resultHeard = new Promise<void>((resolve) => (heard = resolve));
    const prompt: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          if (sent) {
            await resultHeard;
            return { value: undefined, done: true };
          }
          sent = true;
          return { value: { type: "user", message: { role: "user", content: ask.prompt } }, done: false };
        },
      }),
    };
    const startScripted: NonNullable<KiroQueryParams["spawn"]> = (_command, args, o) =>
      spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", KIRO_SCRIPTED, ...args], { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: "pipe" }) as unknown as EngineProcess;
    // As kiro-engine starts kiro-cli where it is given no spawn.
    const startKiro: NonNullable<KiroQueryParams["spawn"]> = (command, args, o) => spawn(command, args, { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: "pipe" }) as unknown as EngineProcess;
    const start = deps.spawn ?? (standIn ? startScripted : startKiro);
    const q = kiroQuery({
      prompt,
      options: {
        cwd: home,
        env,
        model,
        systemPrompt: ask.rubric,
        oneTurn: { agent: ONE_TURN_AGENT, steering: oneTurnSteering(ask.call) },
        // The second wall: nothing is allowed, should Kiro ask about a tool the agent was meant not to have.
        canUseTool: async () => ({ behavior: "deny", message: "afk's own one-turn calls use no tools" }),
      },
      engine: {
        kind: "kiro",
        command: HUB_KIRO_CLI,
        region,
        creditPrice: typeof creditPrice === "number" && creditPrice > 0 ? creditPrice : KIRO_CREDIT_PRICE,
      },
      spawn: (command, args, o) => {
        const child = start(command, args, o);
        tree.watch(child.pid);
        return child;
      },
      ...(deps.noToolsMs === undefined ? {} : { watch: { noToolsMs: deps.noToolsMs } }),
    });
    // Every Kiro call is bounded, kiro-cli's start included: closing it ends the child, which fails a request still waiting on it.
    const boundMs = Math.min(ask.timeoutMs ?? Infinity, deps.boundMs ?? ONE_TURN_BOUND_MS);
    let bounded = false;
    const timer = setTimeout(() => {
      bounded = true;
      q.close();
    }, boundMs);
    timer.unref?.();
    // What a call the bound closed says, whether kiro-cli then ended quietly or with its signal.
    const boundWhy = () => `kiro-cli gave no result within the call's bound of ${boundMs} ms`;
    // What Kiro reported at the turn's start: the model it accepted, and the tool tags under the agent with none.
    let accepted = "";
    let tags: unknown = null;
    try {
      for await (const m of q) {
        const message = m as { type?: string; subtype?: string; result?: unknown; total_cost_usd?: number; modelUsage?: ModelUsageBlob; model?: string; afk_tool_tags?: unknown };
        if (message.type === "system" && message.subtype === "init") {
          accepted = message.model ?? "";
          tags = message.afk_tool_tags ?? null;
        }
        if (message.type !== "result") continue;
        // While kiro-cli still runs, so what the answer took counts.
        await tree.read();
        heard();
        // Booked before the subtype check, as on Claude: a failed answer still spent its credits.
        ask.onSpend?.({ model: ask.model, cumUsd: message.total_cost_usd ?? 0, modelUsage: message.modelUsage ?? null });
        const answered = message.subtype === "success" && typeof message.result === "string";
        const ran = `${ask.model} asked for, ${accepted || "no model"} accepted, tool tags ${JSON.stringify(tags)}, ${waitedMs} ms waiting for a slot`;
        if (answered) {
          callLine(ask, account, key, `${ran}, ${Date.now() - asked} ms to the answer`, "info", tree);
          return { said: message.result as string };
        }
        const why = `Kiro's turn ended ${message.subtype}${typeof message.result === "string" && message.result ? ` (${message.result})` : ""}`;
        callLine(ask, account, key, `${ran}, failed closed after ${Date.now() - asked} ms, giving no answer: ${why}`, "warn", tree);
        return { why: whyLine(why, [key]) };
      }
      const why = bounded ? boundWhy() : "kiro-cli ended without a result";
      callLine(ask, account, key, `failed closed after ${Date.now() - asked} ms, giving no answer: ${why}`, "warn", tree);
      return { why };
    } catch (e) {
      if (bounded) throw new Error(boundWhy());
      throw e;
    } finally {
      heard();
      clearTimeout(timer);
      q.close();
      // A child that won't end still gives its slot back: the wait for it is bounded too.
      await Promise.race([q.ended(), new Promise((r) => setTimeout(r, KIRO_END_MS).unref?.())]);
      await tree.stop();
    }
  } finally {
    try {
      await deps.beforeRemove?.(home);
    } finally {
      await fence.close();
      tellRefused(account, fence.refused);
      tellFailed(ask, account, fence.failed);
      await removeTree(home);
    }
  }
}

/** The hosts a call's kiro-cli asked for past its fence, each said once a process in the hub's log. */
const told = new Set<string>();
function tellRefused(account: Account, hosts: string[]): void {
  const fresh = hosts.filter((h) => !told.has(h));
  if (!fresh.length) return;
  for (const h of fresh) told.add(h);
  log.warn("one-turn", `${account.name}'s kiro-cli asked for ${fresh.join(", ")}, past its fence, and was refused: it reaches only Kiro's management and runtime hosts`);
}

/** What failed at a sign-in's fence, by code alone (term 7.5). */
function tellFailed(ask: OneTurnAsk, account: Account, codes: string[]): void {
  if (codes.length) log.warn("one-turn", `${ask.call}${forWords(ask.for)} on ${account.name}: its fence met ${codes.join(", ")}`);
}
