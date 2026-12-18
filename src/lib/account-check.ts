import type { ModelInfo, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import {
  expectedApiKeySource,
  isKeylessSecret,
  isRolesAnywhereSecret,
  rolesAnywhereTrust,
  mapModel,
  readAccountSecret,
  providerModelId,
  type AccountSecret,
} from "./account-token";
import { type Account, accountCredentialNoun, type AccountProvider, credentialNoun, isScriptedProvider, type ModelMove, type ModelPin, type ProviderSettings, refuserOf } from "./domain/clients";
import { holdSeat } from "./kiro-catalogue";
import { kiroCredentialOf } from "./kiro-signin";
import { KiroRefused, readKiroSeat, type KiroModel, type KiroSeat } from "./kiro-management";
import { aliasFamilyWords, KIRO_AUTO, kiroAliasId } from "./kiro-models";
import { followSeat } from "./kiro-follow";
import { CREDENTIAL_JOB_LABEL, isCredentialJob, type CredentialJob } from "./domain/credentials";
import { SESSION_JOBS, type SessionJob } from "./domain/jobs";
import { apiKeyHomeRegion, modelServed, type ModelServed, profileDestinations } from "./bedrock-access";
import { idOutsideResidency, outsideResidency, residencyOf, residencyWords } from "./bedrock-residency";
import { deploymentServed } from "./foundry-access";
import { assumeBedrockRole, googleAccessToken } from "./keyless-exchange";
import { createSession, RolesAnywhereRefused, rolesAnywhereRefusal } from "./roles-anywhere";
import { hubCertificate, rolesAnywhereSubject } from "./gateway/roles-anywhere-pki";
import { vertexModelServed } from "./vertex-access";
import { afkOwnReady } from "./openbao";
import { SECRETS_DIR } from "./repo-path";
import { minimalLaunch } from "./shell-env";
import { readChain, resolveDials, type Chain, type ModelScope } from "./model-dials";
import { getClient } from "./store/bound/clients";
import { recordLimitReadings } from "./store/bound/limit-readings";
import { listProductNames } from "./store/bound/products";
import { readPools } from "./pool-read";
import { rateLimitReadings } from "./rate-limit-readings";
import { liftEarlyReset } from "./early-reset";
import type { LimitReadingEntry } from "./store/limit-readings";
import { CLASSIFIER_MODEL } from "./todo-kind";
import { REST_MODEL } from "./rest-verdict";
import { QUESTION_KIND_MODEL } from "./question-kind";
import { removeTree } from "./remove-tree";
import { onHub } from "./hub";
import { log } from "./log";

/** What the jobs handed no credential are called, as the check's lines name each job (AFK-10220, AFK-10942). */
const UNCREDENTIALED_LABEL: Record<Exclude<SessionJob, CredentialJob>, string> = { click_op: "Click op driver", go_ahead: "Go-ahead check", conversation: "Conversation" };

/**
 * Check (AFK-839): whether an account can run afk's sessions, asked of the
 * account itself before a session finds out. It boots a CLI on the account
 * exactly as a classifier is booted (`minimalLaunch`: its provider's
 * variables and credential helper, no shell, no settings sources), reads the
 * catalogue the account is offered (`supportedModels()`), and spends one
 * short turn to prove the credential signs in.
 *
 * It reports, for each of afk's models, whether the account maps it, whether
 * its catalogue lists it, and whether auto mode runs on it, and calls out
 * the rows that fail. A session on a row that fails would fail too: an
 * unmapped model at spawn, a model without auto mode at `init` (as a Mac
 * process; in a cell any model will do, AFK-1008). For an API
 * key it also confirms the turn signed in through `apiKeyHelper`, since
 * anything else is the machine's own login.
 *
 * On Bedrock the catalogue lists models the AWS account isn't served, and a
 * refused model reads as a refused key, so Check also asks Bedrock itself
 * (`bedrock-access.ts`, AFK-841): each mapped model is called once, an
 * unserved one says why (its agreement, or AWS), and the CLI's turn runs on
 * a model that is served. An API key refused in its Region names the Region
 * it does work in. Foundry's catalogue likewise lists models its resource
 * doesn't deploy, so each mapped deployment is called once there too
 * (`foundry-access.ts`).
 */

/** One of afk's models, as this account would run it. */
export interface CheckRow {
  /** What afk's settings hold: a first-party ID, an alias, or `default` for the CLI's own. */
  model: string;
  /** Who runs on it: jobs, or the classifier calls. */
  usedBy: string[];
  /** The provider's ID for it, or null where the account doesn't map it. */
  mapped: string | null;
  /** Its catalogue lists it. Null where it isn't mapped, so there is nothing to look for. */
  served: boolean | null;
  /** Auto mode runs on it. Null where the catalogue doesn't say. */
  autoMode: boolean | null;
  /** Why it isn't served, where the provider itself said: Bedrock's or Foundry's answer. */
  reason?: string;
  /** On Kiro (AFK-6738), the effort levels the seat lists for it, where it's served. */
  efforts?: string[];
  /**
   * On Bedrock (AFK-2152), where its calls may go that the account's
   * residency doesn't allow: the destination Regions its inference profile
   * names, or what its prefix reaches where Bedrock didn't say. Absent
   * where it stays within it.
   */
  outside?: string;
}

export interface CheckReport {
  /** The credential signed a turn in, through the route the provider must use. */
  signedIn: boolean;
  /** Why it didn't, in words for Settings. */
  error: string | null;
  /**
   * The provider refused the credential itself (AFK-1983), which stamps the
   * account as a session's refused turn does. A Bedrock API key refused in
   * its Region counts: a session's `cloud_credential_error` there stamps it
   * too. A model the provider doesn't serve, or a turn that failed some
   * other way, is not a refusal.
   */
  refused: boolean;
  /** Each failing row, in words for Settings. */
  problems: string[];
  rows: CheckRow[];
  checkedAt: string;
  /** On Kiro (AFK-6738): the seat's Claude models, each with its effort levels, as ListAvailableModels listed them. */
  catalogue?: KiroModel[];
  /**
   * On a Kiro account (AFK-6738, AFK-6878): what each of afk's aliases its
   * map leaves out would run as, the seat's newest of the family, which the
   * dialog fills in. A draft's rows show them; a stored account's rows read
   * its stored map until the suggestions are saved.
   */
  suggested?: Record<string, string>;
  /**
   * On a stored Kiro account (AFK-7346): its map as stored once Check moved
   * its aliases up to the seat's newest, with the aliases a person pinned and
   * each move afk made, which the dialog takes as its stored map.
   */
  stored?: { modelMap: Record<string, string>; pinned: Record<string, ModelPin>; moved: Record<string, ModelMove> };
  /**
   * On IAM Roles Anywhere (AFK-2634): every subject the account's role must
   * trust, Check's own (`cell:hub account:<id>`) and each cell's whose
   * clients' pools hold the account.
   */
  subjects?: string[];
}

/** How long Check waits on the CLI, end to end: a refused key retries for minutes, and Check stops at the first refusal. */
const CHECK_TIMEOUT_MS = 90_000;

/** What the classifiers call their models, beside the job settings' IDs. */
function classifierModels(): [string, string][] {
  return [
    [CLASSIFIER_MODEL, "todo kinds"],
    [REST_MODEL, "rest verdicts"],
    [QUESTION_KIND_MODEL, "question routing"],
  ];
}

/**
 * afk's models and who uses each: every job's resolved model, then the
 * classifiers' aliases, on every provider, since afk's own calls run on a
 * Kiro account too (AFK-7009). Given an account, every scope it serves is resolved
 * (AFK-982): the levels whose pool holds it (AFK-2754) — All clients'
 * chain, each such client's, and each such live product's where a model
 * set there differs — named after the job (`Do on Acme Limited`). Without
 * one, as for a draft, All clients' alone.
 */
export async function afkModels(account?: Account): Promise<{ model: string; usedBy: string[] }[]> {
  const by = new Map<string, string[]>();
  const add = (model: string, who: string) => {
    const was = by.get(model) ?? [];
    if (!was.includes(who)) by.set(model, [...was, who]);
  };
  // One pool world, and one chain for each scope, which every job resolves over (AFK-4109).
  const pools = await readPools();
  const chains = new Map<string, Promise<Chain>>();
  const chainOf = (scope: ModelScope) => {
    const key = `${scope.productId ?? ""}/${scope.clientId ?? ""}`;
    let chain = chains.get(key);
    if (!chain) chains.set(key, (chain = readChain(scope, { world: pools })));
    return chain;
  };
  // A job with no model runs on the CLI's own default, which is a row too.
  const at = async (job: SessionJob, scope: ModelScope = {}) => resolveDials(await chainOf(scope), job).model ?? "default";
  // The levels whose pool, own or used, holds the account (AFK-2754).
  const levels = account ? pools.levelsHolding(account.id) : [];
  const active = new Set(levels.some((l) => l.kind === "product") ? (await listProductNames()).filter((p) => p.status === "active").map((p) => p.id) : []);
  const clients = levels.flatMap((l) => (l.kind === "client" ? [l.id] : []));
  const products = levels.flatMap((l) => (l.kind === "product" && active.has(l.id) ? [l.id] : []));
  // Every scope's chain read side by side, before the jobs walk them.
  const productClients = products.flatMap((id) => pools.clientOf({ kind: "product", id }) ?? []);
  await Promise.all([
    chainOf({}),
    ...[...clients, ...productClients].map((clientId) => chainOf({ clientId })),
    ...products.map((productId) => chainOf({ productId })),
  ]);
  for (const job of SESSION_JOBS) {
    // A click op's driver and the go-ahead check are handed no credential, so they have no label there (AFK-10220, AFK-10942).
    const label = isCredentialJob(job) ? CREDENTIAL_JOB_LABEL[job] : UNCREDENTIALED_LABEL[job];
    const all = await at(job as SessionJob);
    if (!account || levels.length === 0 || levels.some((l) => l.kind === "all")) add(all, label);
    for (const client of clients) {
      const own = await at(job as SessionJob, { clientId: client });
      add(own, own === all ? label : `${label} on ${pools.nameOf({ kind: "client", id: client })}`);
    }
    for (const product of products) {
      const its = await at(job as SessionJob, { productId: product });
      const client = pools.clientOf({ kind: "product", id: product });
      const own = client ? await at(job as SessionJob, { clientId: client }) : all;
      if (its !== own || !(client && clients.includes(client))) add(its, its === all ? label : `${label} on ${pools.nameOf({ kind: "product", id: product })}`);
    }
  }
  // afk's own one-turn calls, which run on whatever account the pick gives, a Kiro one too (AFK-7009).
  for (const [model, who] of classifierModels()) add(model, who);
  return [...by].map(([model, usedBy]) => ({ model, usedBy }));
}

function mappedOrNull(account: Account, model: string, opts: { seat?: boolean } = {}): string | null {
  return providerModelId(account, model, opts);
}

/** An ID without the context-window suffix a catalogue value may carry (`claude-fable-5-1[1m]`). */
const bare = (id: string) => id.toLowerCase().replace(/\[.*\]$/, "");

/**
 * The catalogue's entry for a model, however each names it: catalogues
 * differ by account, so one lists Fable as `fable` and another as
 * `claude-fable-5-1[1m]`. An alias matches an entry of its family.
 */
function findInCatalogue(catalogue: ModelInfo[], asked: string, mapped: string): ModelInfo | undefined {
  const wanted = new Set([bare(asked), bare(mapped)]);
  const exact = catalogue.find(
    (m) => wanted.has(bare(m.value)) || (m.resolvedModel !== undefined && wanted.has(bare(m.resolvedModel))),
  );
  if (exact) return exact;
  const alias = bare(asked);
  if (!/^(opus|sonnet|haiku|fable)$/.test(alias)) return undefined;
  return catalogue.find(
    (m) => bare(m.resolvedModel ?? m.value).startsWith(`claude-${alias}`) || m.displayName?.toLowerCase() === alias,
  );
}

/** The rows, from what the account maps and what its catalogue says. */
export function checkRows(
  account: Account,
  models: { model: string; usedBy: string[] }[],
  catalogue: ModelInfo[] | null,
): CheckRow[] {
  return models.map(({ model, usedBy }) => {
    // The map as stored, never the seat's newest it falls to (AFK-8555), so Check suggests what the map leaves out.
    const mapped = mappedOrNull(account, model, { seat: false });
    if (!mapped) return { model, usedBy, mapped: null, served: null, autoMode: null };
    const listed = catalogue ? findInCatalogue(catalogue, model, mapped) : undefined;
    return {
      model,
      usedBy,
      mapped,
      served: catalogue ? !!listed : null,
      autoMode: listed?.supportsAutoMode ?? null,
    };
  });
}

/**
 * A row that can't be shown to run in auto mode: the catalogue says it
 * doesn't, or the provider serves a model the catalogue doesn't vouch for
 * (unlisted, as Bedrock serves Sonnet 4.6, or listed without the field), and
 * the CLI starts a model without auto mode in `default` (AFK-1067).
 */
function withoutAutoMode(row: CheckRow): boolean {
  return row.autoMode === false || (row.served === true && row.autoMode === null);
}

/**
 * Each failing row in a sentence, naming who it stops. A model without auto
 * mode stops only a Mac process: on a hub every session runs in a cell, in
 * full bypass, which any model runs in (AFK-1008).
 */
export function checkProblems(account: Account, rows: CheckRow[], inCell = onHub()): string[] {
  const problems: string[] = [];
  for (const row of rows) {
    const who = row.usedBy.join(", ");
    // On Kiro an alias the map leaves out runs on the seat's newest of its family (AFK-8555), so it starts.
    const seat = !row.mapped && account.provider === "kiro" ? providerModelId(account, row.model) : null;
    if (row.model === KIRO_AUTO && account.provider !== "kiro") problems.push(`Auto is Kiro's, so ${who} won't start on ${account.name}.`);
    else if (seat) problems.push(`${row.model} isn't in the map, so ${who} ${row.usedBy.length === 1 ? "runs" : "run"} the seat's newest ${aliasFamilyWords(row.model) ?? row.model} (${seat}) until you save one.`);
    else if (!row.mapped) problems.push(`${row.model} isn't mapped, so ${who} won't start on ${account.name}.`);
    else if (row.served === false) {
      problems.push(
        row.reason
          ? `${account.name} isn't served ${row.mapped}: ${row.reason.replace(/\.$/, "")}. So ${who} won't start.`
          : `${account.name} isn't served ${row.mapped}, so ${who} won't start.`,
      );
    }
    else if (row.outside) {
      const mode = residencyOf(account.providerSettings);
      problems.push(
        `${row.mapped} reaches ${row.outside}, outside this account's residency ` +
          `(${residencyWords(mode, account.providerSettings.region ?? "")}), so ${who} won't start.`,
      );
    }
    // Auto mode is Claude Code's: a Kiro session's gates are its permission answers (AFK-6738).
    else if (!inCell && account.provider !== "kiro" && withoutAutoMode(row) && !row.usedBy.every((w) => /todo kinds|rest verdicts|question routing/.test(w))) {
      problems.push(
        row.autoMode === false
          ? `${row.mapped} has no auto mode here, so ${who} would stop at their first turn.`
          : `The CLI doesn't say ${row.mapped} runs in auto mode, so ${who} would stop at their first turn here.`,
      );
    }
  }
  return problems;
}

/** One message that never ends: a turn's prompt. */
async function* oneTurn(text: string): AsyncGenerator<SDKUserMessage> {
  yield { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null } as SDKUserMessage;
}

/** What one Check run found out from the CLI. */
interface Probe {
  catalogue: ModelInfo[] | null;
  apiKeySource: string | null;
  refused: boolean;
  failure: string | null;
  succeeded: boolean;
  /** The account's usage, as the turn's rate_limit_events reported it. */
  readings: LimitReadingEntry[];
}

async function probe(
  account: Account,
  model: string | undefined,
  { catalogue = true, check = false }: { catalogue?: boolean; check?: boolean } = {},
): Promise<Probe> {
  // Check's own turn writes its helper files to a directory of the turn's own, removed when the turn ends, so a Roles
  // Anywhere account's certificate and key are on disk for that turn alone (AFK-2634).
  const turnDir = check ? path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "account-checks", `turn-${randomBytes(6).toString("hex")}`) : null;
  if (turnDir) await mkdir(turnDir, { recursive: true, mode: 0o700 });
  try {
    return await probeIn(account, model, catalogue, turnDir ? await minimalLaunch(account, { dir: turnDir }) : await minimalLaunch(account));
  } finally {
    if (turnDir) await removeTree(turnDir);
  }
}

async function probeIn(account: Account, model: string | undefined, catalogue: boolean, launch: Awaited<ReturnType<typeof minimalLaunch>>): Promise<Probe> {
  const out: Probe = { catalogue: null, apiKeySource: null, refused: false, failure: null, succeeded: false, readings: [] };
  // The SDK loads at the call, so a file that never makes one never loads it (AFK-2346).
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const q = query({
    prompt: oneTurn("Reply with the single word OK."),
    options: {
      cwd: homedir(),
      env: launch.env,
      settings: launch.settings,
      model,
      maxTurns: 1,
      allowedTools: [],
      settingSources: [],
      extraArgs: { name: "platform/account-check" },
    },
  });
  const timer = setTimeout(() => q.close(), CHECK_TIMEOUT_MS);
  timer.unref?.();
  try {
    if (catalogue) out.catalogue = await q.supportedModels().catch(() => null);
    for await (const message of q as AsyncIterable<SDKMessage>) {
      const m = message as {
        type: string;
        subtype?: string;
        apiKeySource?: string;
        error?: string;
        error_status?: number | null;
        is_error?: boolean;
        result?: string;
      };
      if (m.type === "system" && m.subtype === "init") out.apiKeySource = m.apiKeySource ?? null;
      if (m.type === "rate_limit_event") out.readings.push(...rateLimitReadings(m, account.id, new Date().toISOString()));
      const refusal =
        m.error === "authentication_failed" ||
        m.error === "cloud_credential_error" ||
        (m.subtype === "api_retry" && (m.error_status === 401 || m.error_status === 403));
      if (refusal) {
        // A refused key retries for minutes before the CLI gives up: the first refusal is the answer.
        out.refused = true;
        break;
      }
      if (m.type === "assistant" && m.error) out.failure = m.error;
      if (m.type === "result") {
        out.succeeded = !m.is_error && !out.failure;
        if (m.is_error && !out.failure) out.failure = typeof m.result === "string" ? m.result.slice(0, 200) : "the turn failed";
        break;
      }
    }
  } catch (e) {
    out.failure ??= e instanceof Error ? e.message : String(e);
  } finally {
    clearTimeout(timer);
    q.close();
  }
  return out;
}

/** What Bedrock or Foundry itself said: each mapped model served or not, and a refused Bedrock API key's home Region. */
interface ProviderFindings {
  served: Map<string, ModelServed>;
  homeRegion: string | null;
  /** On Bedrock, each mapped ID that leaves the account's residency, and what it reaches (AFK-2152). */
  outside: Map<string, string>;
}

/**
 * Each of afk's mapped models called once on the provider itself, Bedrock or
 * Foundry, and where every Bedrock call was refused, an API key's home
 * Region. Null for a provider whose catalogue is its word.
 */
async function askProvider(account: Account, models: { model: string }[]): Promise<ProviderFindings | null> {
  const stored = readAccountSecret(account);
  const keyless = isKeylessSecret(stored);
  // Agent Platform is asked only keyless (AFK-1073): its key route ended with AFK-841.
  if (account.provider !== "bedrock" && account.provider !== "foundry" && !(account.provider === "vertex" && keyless)) return null;
  const region = account.providerSettings.region ?? "";
  const resource = account.providerSettings.resource ?? "";
  // A keyless account's calls sign with what its cloud trades afk's token for, and a Roles Anywhere one's with
  // what Roles Anywhere trades the hub's certificate for (AFK-2634).
  const secret =
    account.provider === "bedrock" && isRolesAnywhereSecret(stored)
      ? await rolesAnywhereSession(account)
      : keyless && account.provider === "bedrock"
        ? await assumeBedrockRole(account)
        : stored;
  const google = keyless && account.provider === "vertex" ? await googleAccessToken(account) : null;
  const project = account.providerSettings.project ?? "";
  const ask = (id: string) =>
    account.provider === "foundry"
      ? deploymentServed(secret, resource, id)
      : google
        ? vertexModelServed(google, project, region, id)
        : modelServed(secret, region, id);
  const ids = [...new Set(models.map((m) => mappedOrNull(account, m.model)).filter((id): id is string => !!id))];
  const answers = await Promise.all(
    ids.map((id) =>
      ask(id).catch(
        (e): ModelServed => ({ served: false, reason: e instanceof Error ? e.message : String(e), refusedCredential: false }),
      ),
    ),
  );
  const served = new Map(ids.map((id, i) => [id, answers[i]]));
  const allRefused = answers.length > 0 && answers.every((a) => a.refusedCredential);
  const homeRegion =
    account.provider === "bedrock" && allRefused && secret.bearerToken?.trim()
      ? await apiKeyHomeRegion(secret, region).catch(() => null)
      : null;
  const outside = account.provider === "bedrock" && !allRefused ? await residencyReach(account, secret, ids) : new Map<string, string>();
  return { served, homeRegion, outside };
}

/** An hour's credentials of a Roles Anywhere account's role, traded for the hub's own certificate. */
async function rolesAnywhereSession(account: Account): Promise<AccountSecret> {
  const held = await hubCertificate(account.id);
  return createSession(rolesAnywhereTrust(account), held.certificate, held.privateKey, fetch, 900);
}

/** Every subject a Roles Anywhere account's role must trust: Check's, then each cell's that serves a client using it. */
export async function rolesAnywhereSubjects(account: Account): Promise<string[]> {
  const pools = await readPools();
  const clients = new Set<string>();
  for (const level of pools.levelsHolding(account.id)) {
    const client = pools.clientOf(level);
    if (client) clients.add(client);
  }
  const cells = new Set<string>();
  for (const id of clients) {
    const cell = (await getClient(id))?.cellId;
    if (cell && cell !== "local") cells.add(cell);
  }
  return [rolesAnywhereSubject("hub", account.id), ...[...cells].sort().map((c) => rolesAnywhereSubject(c, account.id))];
}

/**
 * Each mapped ID whose calls may leave the account's residency (AFK-2152),
 * with the Regions outside it its inference profile names. Where Bedrock
 * doesn't say, the ID's prefix is judged as a spawn judges it.
 */
async function residencyReach(account: Account, secret: AccountSecret, ids: string[]): Promise<Map<string, string>> {
  const region = account.providerSettings.region ?? "";
  const mode = residencyOf(account.providerSettings);
  const reach = await Promise.all(
    ids.map(async (id) => {
      const destinations = await profileDestinations(secret, region, id).catch(() => null);
      if (!destinations) return idOutsideResidency(id, mode, region);
      const out = outsideResidency(destinations, mode, region);
      return out.length > 0 ? out.join(", ") : null;
    }),
  );
  return new Map(ids.flatMap((id, i) => (reach[i] ? [[id, reach[i]] as [string, string]] : [])));
}

/**
 * The model the CLI's turn runs on: the cheapest the account runs, a
 * classifier's Haiku, unless the provider said it isn't served, when it is
 * the first mapped model the provider does serve within the account's
 * residency. A turn on an unserved model would read as a refused key.
 */
function turnModel(account: Account, said: ProviderFindings | null): string | undefined {
  const haiku = mappedOrNull(account, REST_MODEL);
  if (!said) return mapModel(account, haiku ? REST_MODEL : undefined);
  // Never on an ID outside the account's residency (AFK-2152).
  const fits = (id: string) => !!said.served.get(id)?.served && !said.outside.has(id);
  if (haiku && fits(haiku)) return haiku;
  for (const id of said.served.keys()) if (fits(id)) return id;
  return haiku ?? undefined;
}

/** The provider's own answer wins over the catalogue's: served or not, and why. */
export function withProvider(rows: CheckRow[], said: { served: Map<string, ModelServed>; outside?: Map<string, string> } | null): CheckRow[] {
  if (!said) return rows;
  return rows.map((was) => {
    const outside = was.mapped ? said.outside?.get(was.mapped) : undefined;
    const row = outside ? { ...was, outside } : was;
    const answer = row.mapped ? said.served.get(row.mapped) : undefined;
    // A refused credential is said once, as Check's error, not on every row.
    if (!answer || answer.refusedCredential) return row;
    return answer.served ? { ...row, served: true } : { ...row, served: false, ...(answer.reason ? { reason: answer.reason } : {}) };
  });
}

/**
 * Check an account: its catalogue, a one-turn sign-in, and a row per model.
 * The turn's usage readings are recorded against a stored account as a
 * session's are; a draft's (`record: false`) has no account to hold them.
 */
/**
 * How long a scripted account's Check holds before it answers, where the
 * server is told (`AFK_SCRIPTED_CHECK_HOLD_MS`, AFK-4711): a fixture's
 * stand-in for a sign-in slow to answer, so a drive sees the dialog checking
 * past the door's cut. At most `CHECK_TIMEOUT_MS`; none where unset.
 */
function scriptedHold(): Promise<void> {
  const ms = Math.min(Number(process.env.AFK_SCRIPTED_CHECK_HOLD_MS) || 0, CHECK_TIMEOUT_MS);
  return ms > 0 ? new Promise((done) => setTimeout(done, ms)) : Promise.resolve();
}

export async function checkAccount(account: Account, { record = true, byHand = false }: { record?: boolean; byHand?: boolean } = {}): Promise<CheckReport> {
  // A scripted account (AFK-1369) signs nothing in and calls no model.
  if (isScriptedProvider(account.provider)) {
    await scriptedHold();
    return { signedIn: false, error: "A scripted account calls no model, so there is nothing to check.", refused: false, problems: [], rows: [], checkedAt: new Date().toISOString() };
  }
  await afkOwnReady();
  const models = await afkModels(account);
  if (account.provider === "kiro") return await checkKiro(account, models, !record, byHand);
  const subjects =
    account.provider === "bedrock" && isRolesAnywhereSecret(readAccountSecret(account)) ? { subjects: await rolesAnywhereSubjects(account) } : {};
  let result: Probe;
  let said: ProviderFindings | null = null;
  try {
    said = await askProvider(account, models);
    result = await probe(account, turnModel(account, said), { check: true });
  } catch (e) {
    // A Roles Anywhere refusal names which of its parts refused (AFK-2634), and is a refused credential.
    if (e instanceof RolesAnywhereRefused) {
      return {
        signedIn: false,
        error: rolesAnywhereRefusal(e),
        refused: true,
        problems: [],
        rows: checkRows(account, models, null),
        checkedAt: new Date().toISOString(),
        ...subjects,
      };
    }
    // The credential could not be read, or the CLI could not be spawned.
    return {
      signedIn: false,
      error: e instanceof Error ? e.message : String(e),
      refused: false,
      problems: [],
      rows: checkRows(account, models, null),
      checkedAt: new Date().toISOString(),
      ...subjects,
    };
  }
  // A reading that can't be stored costs the next reading's age, never Check's answer.
  if (record) await recordLimitReadings(result.readings).catch((e) => log.error("account-check", `${account.name}'s readings weren't stored`, e));
  const rows = withProvider(checkRows(account, models, result.catalogue), said);
  const noun = credentialNoun(account.provider);
  const wanted = expectedApiKeySource(account.provider);
  let error: string | null = null;
  let refused = false;
  if (said?.homeRegion) {
    refused = true;
    error =
      `Bedrock refused this API key in ${account.providerSettings.region}, and takes it in ${said.homeRegion}. ` +
      `A Bedrock API key from an AWS project works only in the project's home Region: set this account's Region to ${said.homeRegion}, or use IAM credentials.`;
  } else if (said && said.served.size > 0 && [...said.served.values()].every((s) => !s.served && !s.refusedCredential)) {
    error = `${refuserOf(account.provider)} took this ${noun}, but serves it none of afk's models.`;
  } else if (result.refused) {
    refused = true;
    error = `${refuserOf(account.provider)} refused this ${noun}.`;
  }
  else if (wanted && result.apiKeySource && result.apiKeySource !== wanted) {
    error = `The CLI didn't sign in with this key (it reported ${result.apiKeySource}, not ${wanted}).`;
  } else if (!result.succeeded) error = result.failure ? `The test turn failed: ${result.failure}.` : "The CLI didn't answer in time.";
  return {
    signedIn: error === null,
    error,
    refused,
    problems: checkProblems(account, rows),
    rows,
    checkedAt: new Date().toISOString(),
    ...subjects,
  };
}

/**
 * Check a Kiro account (AFK-6738): its seat asked through Kiro's management
 * API from afk's server (`kiro-management.ts`), GetProfile, then
 * ListAvailableModels and GetUsageLimits, with no CLI and no turn. A row is
 * served where the seat lists its Kiro ID among its Claude models, with
 * that model's effort levels. Auto mode is Claude Code's, so no row has it.
 */
async function checkKiro(asked: Account, models: { model: string; usedBy: string[] }[], draft: boolean, byHand: boolean): Promise<CheckReport> {
  const at = () => new Date().toISOString();
  let account = asked;
  let unread = checkRows(account, models, null);
  let seat: KiroSeat;
  try {
    const region = account.providerSettings.region?.trim();
    if (!region) throw new Error(`${account.name} has no Region. Set the Region its Kiro profile is in.`);
    seat = await readKiroSeat(await kiroCredentialOf(account), region);
  } catch (e) {
    const refused = e instanceof KiroRefused;
    return {
      signedIn: false,
      error: refused ? `Kiro refused this ${accountCredentialNoun(account)} (${e.message}).` : e instanceof Error ? `${e.message}.`.replace(/\.\.$/, ".") : String(e),
      refused,
      problems: [],
      rows: unread,
      checkedAt: at(),
    };
  }
  const bareId = (id: string) => id.replace(/\[[^\]]*\]$/, "");
  // What the seat runs, Auto among it (AFK-9120), so a dial on Auto reads served.
  const served = new Map(seat.runs.map((m) => [m.id, m]));
  // A stored account's aliases follow the seat's newest (AFK-7346), moved before its rows are read.
  if (!draft) {
    account = await followSeat(account, [...served.keys()]);
    unread = checkRows(account, models, null);
    // The pickers' catalogue and an unmapped alias read what Check read (AFK-8555).
    holdSeat(account, seat.runs);
  }
  // The aliases a map leaves out, as the seat's newest of their family, which the dialog fills in; a draft's rows show them.
  const suggested: Record<string, string> = {};
  for (const row of unread) {
    const id = row.mapped ? null : kiroAliasId(row.model, [...served.keys()]);
    if (id) suggested[row.model] = id;
  }
  const rows = (draft ? checkRows({ ...account, modelMap: { ...suggested, ...account.modelMap } }, models, null) : unread).map((row): CheckRow => {
    if (!row.mapped) return row;
    const listed = served.get(bareId(row.mapped));
    return { ...row, served: !!listed, ...(listed ? { efforts: listed.efforts } : {}) };
  });
  const error = seat.claude.length === 0 ? `Kiro took this key, but the seat serves none of Claude's models (it lists ${seat.listed}).` : null;
  // A stored account's credits, read on the way, are its window's newest reading (AFK-6742); a draft has no account to hold them.
  // A person's Check is what lifts a seat with no cap off its month used up (AFK-8299).
  if (!draft && seat.usage) {
    const usage = seat.usage;
    await import("./kiro-credits")
      .then((k) => k.recordCreditsReading(account, usage, Date.now(), byHand))
      .catch((e) => log.error("account-check", `${account.name}'s credits weren't stored`, e));
  }
  return {
    signedIn: error === null,
    error,
    refused: false,
    problems: checkProblems(account, rows),
    rows,
    checkedAt: at(),
    catalogue: seat.claude,
    ...(Object.keys(suggested).length > 0 ? { suggested } : {}),
    ...(draft ? {} : { stored: { modelMap: account.modelMap, pinned: account.providerSettings.pinned ?? {}, moved: account.providerSettings.moved ?? {} } }),
  };
}

/** What one usage turn found (AFK-2755): whether the credential was refused, and how many windows it read. */
export interface UsageRead {
  refused: boolean;
  readings: number;
}

/**
 * Read a subscription's usage with one short turn (AFK-2755): Check's turn
 * on the cheapest model it maps, without the catalogue or the model rows,
 * its readings recorded as a session's are, and a usage stamp lifted where
 * they say Anthropic reset the window early (`liftEarlyReset`). Throws where the credential
 * can't be read or the CLI can't be spawned.
 */
export async function readUsage(account: Account): Promise<UsageRead> {
  await afkOwnReady();
  const result = await probe(account, turnModel(account, null), { catalogue: false });
  // Marked as the refresh's own, which alone may read a reset used (AFK-10638).
  await recordLimitReadings(result.readings, { refresh: true });
  // The turn's own reading, under 100% in every window, lifts a stamp Anthropic's early reset outdated (AFK-6299).
  await liftEarlyReset(account, { succeeded: result.succeeded, refused: result.refused, utilizations: result.readings.map((r) => r.utilization) });
  return { refused: result.refused, readings: result.readings.length };
}

/**
 * Check a draft from Add account, before anything is stored: its secret is
 * written to a scratch file in afk's own secrets for the CLI's helper to
 * read, and removed when Check is done.
 */
export async function checkDraft(draft: {
  name: string;
  provider: AccountProvider;
  secret: AccountSecret;
  providerSettings: ProviderSettings;
  modelMap: Record<string, string>;
}): Promise<CheckReport> {
  // A keyless account's cloud trusts it by its subject, which it has only once added (AFK-1073), and so does a
  // Roles Anywhere account's role (AFK-2634).
  if (isKeylessSecret(draft.secret) || isRolesAnywhereSecret(draft.secret)) {
    return {
      signedIn: false,
      error: "Add the account first: its cloud trusts it by its subject, which it gets when it's added. Then Check it.",
      refused: false,
      problems: [],
      rows: [],
      checkedAt: new Date().toISOString(),
    };
  }
  const dir = path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "account-checks", randomBytes(6).toString("hex"));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tokenPath = path.join(/*turbopackIgnore: true*/ dir, "secret");
  writeFileSync(tokenPath, draft.provider === "subscription" ? draft.secret.token : JSON.stringify(draft.secret), { mode: 0o600 });
  const account: Account = {
    id: `check-${path.basename(dir)}`,
    name: draft.name || "This account",
    provider: draft.provider,
    tokenPath,
    providerSettings: draft.providerSettings,
    modelMap: draft.modelMap,
    isDefault: false,
    tokenRefusedAt: null,
    holder: null,
    budgets: { daily: null, weekly: null, monthly: null },
    providerStop: null,
    usageLimit: null,
    credentialUnreadable: null,
    toolsByCommand: false,
    createdAt: new Date().toISOString(),
  };
  try {
    return await checkAccount(account, { record: false });
  } finally {
    await removeTree(dir);
    // The helper files `minimalLaunch` wrote for this draft.
    await removeTree(path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "account-helpers", account.id));
  }
}

