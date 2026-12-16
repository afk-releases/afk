import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Account, type AccountProvider, accountCredentialNoun, credentialNoun, holdsSignIn, isPaidProvider, isScriptedProvider, PROVIDER_LABEL, providerMapsModels, providerTakesKeyless, refuserOf } from "./domain/clients";
import { mintAccountToken } from "./account-issuer";
import { KIRO_AUTO, kiroAliasId } from "./kiro-models";
import { seatIdsOf } from "./kiro-seat-held";
import { kiroStubbed } from "./kiro-stub";
import { hubRolesAnywhereCertificate } from "./roles-anywhere-held";
import { residencyRefusal } from "./bedrock-residency";
import { afkOwnSecret, afkOwnTaken, deleteAfkOwn, holdsAfkOwn, isOpenBaoRef, writeAfkOwn } from "./openbao";
import { AFK_HOME, newAccountsDir, repoDirName, SECRETS_DIR } from "./repo-path";

/**
 * The credentials behind Claude accounts (AFK-428, AFK-839), and what a
 * spawn is given from them: its environment, and the settings that name a
 * credential helper.
 *
 * Each provider's secret fields (`AccountSecret`) are written from Settings
 * and read back only to hand to a child process. They never enter the
 * store, a response or a log line. The store holds where they are: on the
 * real board a reference into OpenBao (`openbao:afk/accounts/<slug>`, AFK-643),
 * read from afk's own secrets in memory (`openbao.ts`), and elsewhere a
 * mode-600 file, which for a subscription holds the bare token and for
 * every other provider a JSON object of its fields.
 *
 * How each provider's credential reaches the CLI, from AFK-838's probe
 * (*Providers*):
 * - **A subscription**: `CLAUDE_CODE_OAUTH_TOKEN`.
 * - **An Anthropic API key**: the `apiKeyHelper` setting, a command printing
 *   the key from the spawn's own secret file. Never `ANTHROPIC_API_KEY`,
 *   which the CLI under the SDK ignores until the key is approved in
 *   `.claude.json`, falling back silently to the machine's claude.ai login.
 * - **Bedrock**: `CLAUDE_CODE_USE_BEDROCK` and `AWS_REGION`, with either a
 *   Bedrock API key in `AWS_BEARER_TOKEN_BEDROCK`, or IAM keys through the
 *   `awsCredentialExport` setting, a command that mints an STS session from
 *   the spawn's own secret file (`runner/aws-session.mjs`). Never the AWS
 *   credential chain, so a product's own AWS credentials can't sign the CLI in.
 * - **Agent Platform**: `CLAUDE_CODE_USE_VERTEX`, its region and project, and
 *   `GOOGLE_APPLICATION_CREDENTIALS` naming a file in the spawn's own
 *   directory: a service account's key, or for a keyless account an
 *   `external_account` credential (below).
 * - **Foundry**: `ANTHROPIC_FOUNDRY_API_KEY` (AFK-841).
 *
 * **Keyless** (AFK-1073): an Agent Platform or Bedrock account whose secret
 * is `{ keyless: "true" }` holds no cloud key. It signs in on an identity
 * token afk itself issues (`account-issuer.ts`), which the cloud trusts:
 * Agent Platform through Workload Identity Federation, an `external_account`
 * file whose subject token comes from `runner/account-token.mjs`; Bedrock
 * through STS `AssumeRoleWithWebIdentity` in `awsCredentialExport`. A
 * session's CLI fetches each token from afk with its own runner token; a
 * call that belongs to no session (a classifier, Check) is handed one
 * freshly minted in a file, which outlives it by minutes.
 *
 * Every paid provider gets `CLAUDE_CODE_PROMPT_CACHE_TTL=1h` (its default is
 * five minutes, and afk keeps roles warm for an hour), and every provider
 * with model IDs of its own gets the `ANTHROPIC_DEFAULT_*_MODEL` pins from the
 * account's model map: unpinned, `haiku` on Bedrock is Haiku 4.5.
 *
 * No database import: `shell-env.ts` builds the classifier's environment
 * from this, and that module is kept free of the store.
 */

/** A provider's secret fields, as stored. */
export type AccountSecret = Record<string, string>;

export { credentialNoun, refuserOf };

/**
 * The account's secret fields. Read at every spawn and never cached, so a
 * replaced credential takes effect on the next one.
 *
 * Throws, naming the account, when they are missing, unreadable or empty.
 * There is no fallback to the Keychain or to the default account: a silent
 * fallback would bill another payer without anyone choosing that.
 */
/**
 * The account's own credential is missing, unreadable or empty (AFK-1983):
 * a fault in the account, so every spawn on it fails the same way. A start
 * that fails on it stamps the account and the sweep holds its work. Never
 * thrown for OpenBao being sealed or unreachable, which is the board's.
 */
export class CredentialUnreadable extends Error {
  /** What recognises one: `instanceof` fails across the server's bundles, each with its own copy of this class. */
  readonly credentialUnreadable = true;
  constructor(
    readonly accountId: string,
    message: string,
  ) {
    super(message);
    this.name = "CredentialUnreadable";
  }
}

/** Whether `e` is a `CredentialUnreadable`, from whichever bundle's copy threw it. */
export function isCredentialUnreadable(e: unknown): e is CredentialUnreadable {
  return e instanceof Error && (e as Partial<CredentialUnreadable>).credentialUnreadable === true && typeof (e as Partial<CredentialUnreadable>).accountId === "string";
}

export function readAccountSecret(account: Account): AccountSecret {
  // A scripted account (AFK-1369) holds no credential: there is nothing to read.
  if (isScriptedProvider(account.provider)) return {};
  const noun = accountCredentialNoun(account);
  // A sign-in is never pasted (AFK-8027): its holder signs in again.
  const fix = holdsSignIn(account) ? `Sign in again in Settings › Model accounts.` : `Paste one into Settings › Model accounts.`;
  if (isOpenBaoRef(account.tokenPath)) {
    const secret = afkOwnSecret(account.tokenPath);
    if (!secret || !hasSecretFields(account.provider, secret)) {
      throw new CredentialUnreadable(account.id, `${account.name}'s Claude ${noun} is not in OpenBao (${account.tokenPath}). ${fix}`);
    }
    return secret;
  }
  let raw: string;
  try {
    raw = readFileSync(/*turbopackIgnore: true*/ account.tokenPath, "utf8").trim();
  } catch (e) {
    const reason = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
    throw new CredentialUnreadable(account.id, `${account.name}'s Claude ${noun} could not be read from ${account.tokenPath} (${reason}). ${fix}`);
  }
  if (!raw) throw new CredentialUnreadable(account.id, `${account.name}'s Claude ${noun} file ${account.tokenPath} is empty. ${fix}`);
  if (account.provider === "subscription") return { token: raw };
  let secret: unknown;
  try {
    secret = JSON.parse(raw);
  } catch {
    throw new CredentialUnreadable(account.id, `${account.name}'s Claude ${noun} file ${account.tokenPath} is not readable. ${fix}`);
  }
  if (!secret || typeof secret !== "object" || !hasSecretFields(account.provider, secret as AccountSecret)) {
    throw new CredentialUnreadable(account.id, `${account.name}'s Claude ${noun} file ${account.tokenPath} is missing its fields. ${fix}`);
  }
  return secret as AccountSecret;
}

function hasSecretFields(provider: AccountProvider, s: AccountSecret): boolean {
  const filled = (k: string) => typeof s[k] === "string" && s[k].trim() !== "";
  switch (provider) {
    case "subscription":
      return filled("token");
    case "anthropic":
    case "foundry":
      return filled("apiKey");
    case "kiro":
      // A key, or a sign-in with its client and refresh token (AFK-8027); one a holder change dropped holds neither.
      return filled("apiKey") || (s.signIn === "true" && ["clientId", "clientSecret", "refreshToken", "idcRegion", "profileArn"].every(filled));
    case "bedrock":
      return isKeylessSecret(s) || isRolesAnywhereSecret(s) || filled("bearerToken") || (filled("accessKeyId") && filled("secretAccessKey"));
    case "vertex":
      return isKeylessSecret(s) || filled("serviceAccountJson");
    case "scripted":
      return true;
  }
}

/** A keyless account's secret: no cloud key, only the mark (AFK-1073). */
export function isKeylessSecret(s: AccountSecret): boolean {
  return s.keyless === "true";
}

/**
 * A Bedrock account on IAM Roles Anywhere (AFK-2634): no cloud key either,
 * only the mark. Its trust anchor, profile and role are its settings, and
 * what signs is a day's certificate from the installation's CA, which only
 * a cell's gateway and afk's server's Check ever hold.
 */
export function isRolesAnywhereSecret(s: AccountSecret): boolean {
  return s.rolesAnywhere === "true";
}

/** Whether this account signs through IAM Roles Anywhere. Throws where `readAccountSecret` does. */
export function isRolesAnywhere(account: Account): boolean {
  return account.provider === "bedrock" && isRolesAnywhereSecret(readAccountSecret(account));
}

/** A Roles Anywhere account's trust, as its settings name it. Throws, naming the account, where any part is unset. */
export function rolesAnywhereTrust(account: Account): { trustAnchorArn: string; profileArn: string; roleArn: string; region: string } {
  const s = account.providerSettings;
  const trustAnchorArn = s.trustAnchorArn?.trim();
  const profileArn = s.profileArn?.trim();
  const roleArn = s.roleArn?.trim();
  const region = s.region?.trim();
  if (!trustAnchorArn || !profileArn || !roleArn || !region) {
    throw new Error(`${account.name} signs through IAM Roles Anywhere but names no trust anchor, profile, role or Region. Set them in Settings › Model accounts.`);
  }
  return { trustAnchorArn, profileArn, roleArn, region };
}

/** Why a session outside a cell can't run on a Roles Anywhere account. */
export function rolesAnywhereOutsideCell(account: Account): string {
  return `${account.name} signs through IAM Roles Anywhere, which serves only sessions in a cell: its certificate is the cell's gateway's, and no session's own CLI holds it.`;
}

/** Whether this account signs in keyless. Throws where `readAccountSecret` does. */
export function isKeyless(account: Account): boolean {
  return providerTakesKeyless(account.provider) && isKeylessSecret(readAccountSecret(account));
}

/**
 * The audience a keyless account's tokens carry: what its cloud's trust
 * names. Agent Platform's is its Workload Identity provider's full name;
 * AWS's, the client ID an IAM OIDC provider is made with. Throws, naming
 * the account, where its trust isn't set.
 */
export function keylessAudience(account: Account): string {
  if (account.provider === "vertex") {
    const wp = account.providerSettings.workloadProvider?.trim();
    if (!wp) throw new Error(`${account.name} signs in keyless but names no Workload Identity provider. Set one in Settings › Model accounts.`);
    return `//iam.googleapis.com/${wp}`;
  }
  if (account.provider === "bedrock") return "sts.amazonaws.com";
  throw new Error(`${account.name} (${PROVIDER_LABEL[account.provider]}) can't sign in keyless`);
}

/** The files a spawn's credential helpers read, in the directory it is given. */
export function accountHelperFiles(dir: string): {
  apiKey: string;
  awsKeys: string;
  awsRole: string;
  awsRolesAnywhere: string;
  gcpKey: string;
  accountToken: string;
} {
  return {
    apiKey: path.join(/*turbopackIgnore: true*/ dir, "claude-api-key"),
    awsKeys: path.join(/*turbopackIgnore: true*/ dir, "claude-aws-keys.json"),
    awsRole: path.join(/*turbopackIgnore: true*/ dir, "claude-aws-role.json"),
    awsRolesAnywhere: path.join(/*turbopackIgnore: true*/ dir, "claude-aws-roles-anywhere.json"),
    gcpKey: path.join(/*turbopackIgnore: true*/ dir, "claude-gcp-key.json"),
    accountToken: path.join(/*turbopackIgnore: true*/ dir, "claude-account-token"),
  };
}

/**
 * The command `awsCredentialExport` runs: the runner's own node, on the
 * script that mints an STS session from the keys in `file`. Beside the
 * runner, so a release carries it and a pod needs no AWS CLI.
 */
export const AWS_SESSION_SCRIPT = path.join(/*turbopackIgnore: true*/ process.cwd(), "runner", "aws-session.mjs");

/** afk's scripted CLI (AFK-1369), which a scripted account's sessions run in place of Claude Code. */
export const SCRIPTED_CLI = path.join(/*turbopackIgnore: true*/ process.cwd(), "runner", "claude-scripted.mjs");

/**
 * Where a fixture board's seed keeps scripts keyed by the prompt that runs
 * them (AFK-1859), so a journey types a person's words and no afk-script
 * shows on its pages. A scripted session on a Mac is handed it as
 * `AFK_SCRIPTED_SCRIPTS`; a pod's gets a copy among its boot's files, at the
 * path that names there (AFK-3726, `cells/pod-boot.ts`).
 */
export const SCRIPTED_SCRIPTS = path.join(/*turbopackIgnore: true*/ AFK_HOME, "scripted", "scripts.json");

/** The command a keyless session's credential runs for its token (AFK-1073), beside it. */
export const ACCOUNT_TOKEN_SCRIPT = path.join(/*turbopackIgnore: true*/ process.cwd(), "runner", "account-token.mjs");

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Written beside, under a name no other call takes, and renamed over, so a
 * helper reading at the same moment sees one whole file. Through
 * `node:fs/promises`, since a session's secrets dir is on a hub's shared
 * volume (AFK-14253).
 */
async function writeHelperFile(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.next`;
  try {
    await writeFile(next, content, { mode: 0o600, flag: "wx" });
    await chmod(next, 0o600);
    await rename(next, file);
  } catch (e) {
    await rm(next, { force: true });
    throw e;
  }
}

/** Why a Kiro account gives Claude Code no launch (AFK-6738): its seat runs kiro-cli. */
export function kiroRunsNoClaudeCode(name: string): string {
  return `${name} is a Kiro account, which runs kiro-cli, not Claude Code.`;
}

/** Why a Kiro account's session has no launch off a cell's gateway (AFK-6741): its key never enters the pod. */
export function kiroNeedsGateway(name: string): string {
  return `${name} is a Kiro account, whose sessions run only in a cell whose gateway holds its key.`;
}

/** The settings keys a launch may set: the credential helpers. */
export type AccountSettings = {
  apiKeyHelper?: string;
  awsCredentialExport?: string;
};

/** What one spawn on an account is given. */
export interface AccountLaunch {
  env: Record<string, string>;
  settings: AccountSettings;
}

/** The model families the CLI's aliases pin, and the variable that pins each. */
const ALIAS_PINS = [
  ["opus", "ANTHROPIC_DEFAULT_OPUS_MODEL"],
  ["sonnet", "ANTHROPIC_DEFAULT_SONNET_MODEL"],
  ["haiku", "ANTHROPIC_DEFAULT_HAIKU_MODEL"],
] as const;

/**
 * Each alias's pin from the model map: the newest first-party ID of that
 * family the map holds (IDs sort by version within a family), mapped. A
 * family the map leaves out is left unpinned, and `mapModel` refuses its
 * alias rather than let the provider's own default answer.
 */
export function aliasPins(modelMap: Record<string, string>): Record<string, string> {
  const pins: Record<string, string> = {};
  for (const [family, variable] of ALIAS_PINS) {
    const ids = Object.keys(modelMap).filter((id) => id.toLowerCase().includes(family) && modelMap[id]).sort();
    if (ids.length > 0) pins[variable] = modelMap[ids[ids.length - 1]];
  }
  return pins;
}

/**
 * A model the session or call asks for, as this account's provider names
 * it. A subscription and an API key take first-party IDs as they are; a
 * provider with IDs of its own takes the model map's entry, or an alias
 * whose family the map pins. Anything else throws naming the account and
 * the model, so a spawn fails saying so rather than going idle on
 * `model_not_found`. Undefined stays undefined: the CLI's default, pinned;
 * on Kiro it is the account's `default`, since kiro-cli sent none runs Kiro's
 * Auto (AFK-8555).
 * On Bedrock it also throws where the model, or any alias pin the launch
 * carries, leaves the account's residency (AFK-2152), naming the account,
 * the model and the mode.
 */
export function mapModel(account: Account, model: string | undefined | null): string | undefined {
  if (providerMapsModels(account.provider)) {
    // Every ID the CLI may call stays within a Bedrock account's residency (AFK-2152).
    const resolved = model ? providerModelId(account, model) : null;
    const ids = [
      ...(model && resolved ? [{ model, id: resolved }] : []),
      ...Object.values(aliasPins(account.modelMap)).map((id) => ({ model: id, id })),
    ];
    const refusal = residencyRefusal(account, ids);
    if (refusal) throw new Error(refusal);
  }
  // An unset dial on Kiro runs the account's default (AFK-8555): sent none, kiro-cli runs Kiro's Auto, which isn't Claude's.
  if (!model && account.provider === "kiro") {
    const id = providerModelId(account, "default");
    if (id) return id;
    throw new Error(`${account.name} (${PROVIDER_LABEL[account.provider]}) maps no default model, and afk has read no Sonnet on its seat. Map default in Settings › Model accounts.`);
  }
  if (!model) return undefined;
  if (model === KIRO_AUTO && account.provider !== "kiro") {
    throw new Error(`${account.name} (${PROVIDER_LABEL[account.provider]}) can't run Auto: Auto is Kiro's, and only a Kiro account runs it.`);
  }
  if (!providerMapsModels(account.provider)) return model;
  const mapped = mapEntry(account.modelMap, model);
  if (mapped) return mapped;
  // A value already in the provider's own terms (a pinned ID passed back),
  // or an alias, which the CLI resolves through its pin. kiro-cli pins no
  // alias, so a Kiro seat is sent the ID the alias runs as (AFK-8555).
  const id = providerModelId(account, model);
  if (id) return account.provider === "kiro" ? id : model;
  throw new Error(
    `${account.name} (${PROVIDER_LABEL[account.provider]}) doesn't map ${model}. ` +
      `Map it to a model the provider serves in Settings › Model accounts.`,
  );
}

/** A model ID without its context-window tag: `claude-fable-5-1[1m]` is `claude-fable-5-1`. */
const withoutTag = (model: string) => model.replace(/\[[^\]]*\]$/, "");

/**
 * A model's entry in the map (AFK-2987): its own, else the entry of the
 * model without its context-window tag, with the tag carried onto the
 * provider's ID, which the CLI takes there as it does on a first-party one
 * (`claude-fable-5-1` → `eu.anthropic.claude-fable-5-1-v1:0` serves
 * `claude-fable-5-1[1m]` as `eu.anthropic.claude-fable-5-1-v1:0[1m]`). An
 * entry that already carries a tag keeps its own.
 */
function mapEntry(modelMap: Record<string, string>, model: string): string | null {
  const own = modelMap[model]?.trim();
  if (own) return own;
  const bare = withoutTag(model);
  if (bare === model) return null;
  const mapped = modelMap[bare]?.trim();
  if (!mapped) return null;
  return withoutTag(mapped) === mapped ? `${mapped}${model.slice(bare.length)}` : mapped;
}

/**
 * The provider's own ID a model runs as on this account: itself on a
 * subscription or an API key, its model map's entry, or for an alias the
 * ID its family is pinned to. Null where the account doesn't map it.
 */
export function providerModelId(account: Account, model: string, opts: { seat?: boolean } = {}): string | null {
  // `seat: false` reads the map and its pins alone (AFK-8555): what Check's rows show a person, so it suggests the rest.
  const seatIds = () => (account.provider === "kiro" && opts.seat !== false ? seatIdsOf(account) : []);
  // Auto is Kiro's (AFK-9120): a Kiro seat runs it as it is, and no other account runs it.
  if (model === KIRO_AUTO) return account.provider === "kiro" ? KIRO_AUTO : null;
  if (!providerMapsModels(account.provider)) return model;
  // The CLI's own default, which on a provider with IDs of its own is Sonnet, pinned.
  // A map may name it outright, as a Kiro account's Add fills it (AFK-6738).
  if (model === "default") {
    const id = mapEntry(account.modelMap, model) ?? aliasPins(account.modelMap).ANTHROPIC_DEFAULT_SONNET_MODEL ?? null;
    return id ?? kiroAliasId(model, seatIds());
  }
  const mapped = mapEntry(account.modelMap, model);
  if (mapped) return mapped;
  const values = Object.values(account.modelMap);
  if (values.includes(model) || values.includes(withoutTag(model))) return model;
  const alias = model.toLowerCase().replace(/\[.*\]$/, "");
  const pin = ALIAS_PINS.find(([family]) => family === alias);
  const pinned = (pin && aliasPins(account.modelMap)[pin[1]]) || null;
  // On Kiro, an alias the map doesn't hold runs on the seat's newest of its family, as one it holds follows it (AFK-7346, AFK-8555).
  return pinned ?? kiroAliasId(model, seatIds());
}

/**
 * Everything a spawn on this account needs: its environment and the
 * settings naming its credential helpers. The helpers' files are written
 * into `dir`, mode 600: a session's own `session-secrets/<id>/`, or for a
 * call that belongs to no session, afk's own (`accountHelperDir`). Throws,
 * naming the account, where `readAccountSecret` does.
 */
export async function accountLaunch(account: Account, dir: string, opts: { session?: boolean; hubSigned?: boolean } = {}): Promise<AccountLaunch> {
  // A scripted account's sessions reach no Claude (AFK-1369): no variable,
  // no helper and no file in the session's secrets.
  // The comparison, not the predicate, narrows the switch below to the providers that mint.
  if (account.provider === "scripted") return { env: {}, settings: {} };
  // A Kiro seat runs kiro-cli, never Claude Code (AFK-6738), and its key stays in the cell's gateway
  // (`gatewayLaunch`), never in a pod's env (AFK-6741). Where Kiro is the stand-in, its session runs
  // afk's scripted ACP agent, which reads no key: kiro-cli's variable holds a placeholder.
  if (account.provider === "kiro") {
    if (opts.session && kiroStubbed()) return { env: { KIRO_API_KEY: "afk-kiro-standin-placeholder" }, settings: {} };
    throw new Error(opts.session ? kiroNeedsGateway(account.name) : kiroRunsNoClaudeCode(account.name));
  }
  const secret = readAccountSecret(account);
  const keyless = providerTakesKeyless(account.provider) && isKeylessSecret(secret);
  // A keyless call that belongs to no session reads a token minted now.
  const tokenFile = async () => {
    await writeHelperFile(files.accountToken, `${mintAccountToken(account.id, keylessAudience(account)).token}\n`);
    return files.accountToken;
  };
  const files = accountHelperFiles(dir);
  const settings = account.providerSettings;
  const paid: Record<string, string> = isPaidProvider(account.provider) ? { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" } : {};
  const pins = providerMapsModels(account.provider) ? aliasPins(account.modelMap) : {};
  switch (account.provider) {
    case "subscription":
      return { env: { CLAUDE_CODE_OAUTH_TOKEN: secret.token.trim() }, settings: {} };
    case "anthropic":
      await writeHelperFile(files.apiKey, `${secret.apiKey.trim()}\n`);
      return { env: { ...paid }, settings: { apiKeyHelper: `cat ${quote(files.apiKey)}` } };
    case "bedrock": {
      const region = settings.region?.trim();
      if (!region) throw new Error(`${account.name} has no AWS Region. Set one in Settings › Model accounts.`);
      const env: Record<string, string> = { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: region, ...pins, ...paid };
      if (isRolesAnywhereSecret(secret)) {
        // Only a cell's gateway signs a session's calls (AFK-2634): no session's own CLI ever holds the certificate.
        // afk's server signs with its own `cell:hub` one for Check's turn and its own tool-less one-turn calls
        // (AFK-11303), each in a directory of the call's own, and never for anything else, the model catalogue among it.
        if (!opts.hubSigned) throw new Error(rolesAnywhereOutsideCell(account));
        const held = hubRolesAnywhereCertificate(account.id);
        if (!held) throw new Error(`${account.name} signs through IAM Roles Anywhere, and afk's server holds no certificate for it yet. Check issues one.`);
        // By shorthand, so no bundle of this reads to gitleaks as a key beside its name (AFK-12416).
        const { certificate, privateKey } = held;
        await writeHelperFile(files.awsRolesAnywhere, JSON.stringify({ ...rolesAnywhereTrust(account), certificate, privateKey }));
        return {
          env,
          settings: { awsCredentialExport: [process.execPath, AWS_SESSION_SCRIPT, "--roles-anywhere", files.awsRolesAnywhere, region].map(quote).join(" ") },
        };
      }
      if (keyless) {
        const roleArn = settings.roleArn?.trim();
        if (!roleArn) throw new Error(`${account.name} signs in keyless but names no IAM role. Set one in Settings › Model accounts.`);
        await writeHelperFile(
          files.awsRole,
          JSON.stringify({ RoleArn: roleArn, RoleSessionName: `afk-${account.id}`.slice(0, 64), ...(opts.session ? {} : { TokenFile: await tokenFile() }) }),
        );
        return {
          env,
          settings: { awsCredentialExport: [process.execPath, AWS_SESSION_SCRIPT, "--web-identity", files.awsRole, region].map(quote).join(" ") },
        };
      }
      if (secret.bearerToken?.trim()) {
        return { env: { ...env, AWS_BEARER_TOKEN_BEDROCK: secret.bearerToken.trim() }, settings: {} };
      }
      await writeHelperFile(
        files.awsKeys,
        JSON.stringify({ Credentials: { AccessKeyId: secret.accessKeyId.trim(), SecretAccessKey: secret.secretAccessKey.trim() } }),
      );
      return {
        env,
        settings: {
          awsCredentialExport: [process.execPath, AWS_SESSION_SCRIPT, files.awsKeys, region].map(quote).join(" "),
        },
      };
    }
    case "vertex": {
      await writeHelperFile(files.gcpKey, keyless ? JSON.stringify(externalAccount(account, opts.session ? null : await tokenFile())) : secret.serviceAccountJson);
      return {
        env: {
          ...(keyless && opts.session ? { GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: "1" } : {}),
          CLAUDE_CODE_USE_VERTEX: "1",
          CLOUD_ML_REGION: settings.region?.trim() ?? "",
          ANTHROPIC_VERTEX_PROJECT_ID: settings.project?.trim() ?? "",
          GOOGLE_APPLICATION_CREDENTIALS: files.gcpKey,
          ...pins,
          ...paid,
        },
        settings: {},
      };
    }
    case "foundry":
      return {
        env: {
          CLAUDE_CODE_USE_FOUNDRY: "1",
          ANTHROPIC_FOUNDRY_RESOURCE: settings.resource?.trim() ?? "",
          ANTHROPIC_FOUNDRY_API_KEY: secret.apiKey.trim(),
          ...pins,
          ...paid,
        },
        settings: {},
      };
  }
}

/**
 * A keyless Agent Platform account's `external_account` credential: Google's
 * STS trades afk's token for a federated one, which then impersonates the
 * account's service account where it names one. A session's subject token
 * comes from running `account-token.mjs`, fresh each exchange; a call with no
 * session reads the file `tokenFile` names.
 */
export function externalAccount(account: Account, tokenFile: string | null): Record<string, unknown> {
  const sa = account.providerSettings.serviceAccount?.trim();
  return {
    type: "external_account",
    audience: keylessAudience(account),
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    token_url: "https://sts.googleapis.com/v1/token",
    ...(sa ? { service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${sa}:generateAccessToken` } : {}),
    credential_source: tokenFile
      ? { file: tokenFile, format: { type: "text" } }
      : { executable: { command: `${process.execPath} ${ACCOUNT_TOKEN_SCRIPT} gcp`, timeout_millis: 30_000 } },
  };
}

/** Where a call that belongs to no session keeps its account's helper files: afk's own secrets. */
export function accountHelperDir(account: Account): string {
  return path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "account-helpers", account.id);
}

/**
 * The `apiKeySource` a session on this provider must report at `init`, or
 * null where the CLI reports none to check. An API-key account that reports
 * anything but `apiKeyHelper` is running on some other login.
 */
export function expectedApiKeySource(provider: AccountProvider): string | null {
  return provider === "anthropic" ? "apiKeyHelper" : null;
}

/**
 * The `provider` a turn on this account must report in each of its
 * `modelUsage` entries (AFK-841), or null where none has been seen to check.
 * `apiKeySource` reads `none` on every cloud provider, so a turn's own report
 * of where it ran is what tells a Foundry or Bedrock session from one that
 * fell back to the machine's claude.ai login. Agent Platform's is unproved.
 */
export function expectedUsageProvider(provider: AccountProvider): string | null {
  switch (provider) {
    case "subscription":
    case "anthropic":
      return "firstParty";
    case "bedrock":
      return "bedrock";
    case "foundry":
      return "foundry";
    case "kiro":
      // The converter's own word (AFK-6741): what kiro-cli ran is Kiro's, whatever model it was.
      return "kiro";
    case "vertex":
    case "scripted":
      return null;
  }
}

/**
 * Every variable that chooses a provider or carries a Claude credential.
 * The login shell's are dropped before a spawn (`withoutProviderEnv`), so
 * only the account decides: provider settings outrank the OAuth token, and
 * a `CLAUDE_CODE_USE_BEDROCK` in `.zshrc` would otherwise move every session.
 */
export function isProviderVariable(name: string): boolean {
  return (
    /^CLAUDE_CODE_USE_/.test(name) ||
    /^ANTHROPIC_/.test(name) ||
    name === "AWS_BEARER_TOKEN_BEDROCK" ||
    name === "CLAUDE_CODE_OAUTH_TOKEN" ||
    name === "CLAUDE_CODE_PROMPT_CACHE_TTL" ||
    name === "CLOUD_ML_REGION"
  );
}

/** An environment with every provider variable taken out. */
export function withoutProviderEnv<T extends Record<string, string | undefined>>(env: T): T {
  const out = { ...env };
  for (const key of Object.keys(out)) if (isProviderVariable(key)) delete out[key];
  return out;
}

/**
 * The environment a spawn on a subscription account needs. Kept for the
 * callers that only ever hand over a token; every other provider goes
 * through `accountLaunch`.
 */
export async function accountEnv(account: Account, dir: string = accountHelperDir(account)): Promise<Record<string, string>> {
  return (await accountLaunch(account, dir)).env;
}

/**
 * A provider's pasted credential, trimmed, or the reason it cannot be one.
 * Loose on purpose, as `readPastedToken` is: whether the provider accepts it
 * is Check's to find out, and the first spawn's.
 */
export function readPastedSecret(provider: AccountProvider, body: Record<string, unknown>): { secret: AccountSecret } | { error: string } {
  const one = (key: string, what: string): { value: string } | { error: string } => {
    const v = typeof body[key] === "string" ? (body[key] as string).trim() : "";
    if (!v) return { error: `Paste the ${what}.` };
    if (/\s/.test(v)) return { error: `The ${what} is one unbroken string — this has spaces or line breaks in it.` };
    return { value: v };
  };
  switch (provider) {
    case "subscription": {
      const t = readPastedToken(body.token);
      return "error" in t ? t : { secret: { token: t.token } };
    }
    case "anthropic":
    case "foundry":
    case "kiro": {
      const k = one("apiKey", "API key");
      return "error" in k ? k : { secret: { apiKey: k.value } };
    }
    case "bedrock": {
      if (body.keyless === true) return { secret: { keyless: "true" } };
      if (body.rolesAnywhere === true) return { secret: { rolesAnywhere: "true" } };
      if (typeof body.bearerToken === "string" && body.bearerToken.trim()) {
        const k = one("bearerToken", "Bedrock API key");
        return "error" in k ? k : { secret: { bearerToken: k.value } };
      }
      const id = one("accessKeyId", "access key ID");
      if ("error" in id) return { error: "Paste a Bedrock API key, or an IAM access key ID and secret access key." };
      const sk = one("secretAccessKey", "secret access key");
      if ("error" in sk) return sk;
      return { secret: { accessKeyId: id.value, secretAccessKey: sk.value } };
    }
    case "vertex": {
      if (body.keyless === true) return { secret: { keyless: "true" } };
      const raw = typeof body.serviceAccountJson === "string" ? body.serviceAccountJson.trim() : "";
      try {
        if (raw && typeof JSON.parse(raw) === "object") return { secret: { serviceAccountJson: raw } };
      } catch {
        // falls through
      }
      return { error: "Paste the service account's JSON key." };
    }
    case "scripted":
      return { error: "A scripted account holds no credential." };
  }
}

/**
 * A pasted token, trimmed, or the reason it cannot be one. Loose on purpose:
 * the shape `claude setup-token` prints is its own business, and a check
 * stricter than "one unbroken string" would refuse the next format it adopts.
 * Whether Claude accepts the token is found out at the first spawn.
 */
export function readPastedToken(raw: unknown): { token: string } | { error: string } {
  const token = typeof raw === "string" ? raw.trim() : "";
  if (!token) return { error: "Paste the token `claude setup-token` printed." };
  if (/\s/.test(token)) return { error: "A token is one unbroken string — this has spaces or line breaks in it." };
  return { token };
}

/**
 * Write a new account's token to `<dir>/<slug>.token`, mode 600, and return
 * the path. It never overwrites: a name whose file already exists takes the
 * next free `-2`, `-3`, so two accounts can never share or clobber a file.
 */
export function writeNewToken(name: string, token: string, dir: string = newAccountsDir()): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const slug = repoDirName(name) || "account";
  for (let n = 1; ; n++) {
    const file = path.join(/*turbopackIgnore: true*/ dir, `${n === 1 ? slug : `${slug}-${n}`}.token`);
    try {
      // `wx`: fail rather than open a file that is already there.
      writeFileSync(file, `${token}\n`, { flag: "wx", mode: 0o600 });
      return file;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}

/**
 * Replace an account's token in place. It is written beside the file and
 * renamed over it, so a spawn reading at the same moment sees the old token
 * or the new one, never half of either.
 */
export function replaceToken(tokenPath: string, token: string): void {
  mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
  const next = `${tokenPath}.next`;
  writeFileSync(next, `${token}\n`, { mode: 0o600 });
  renameSync(next, tokenPath);
}

/** What a provider's secret is, as a file holds it: a subscription's bare token, every other provider's JSON. */
function secretFileContent(provider: AccountProvider, secret: AccountSecret): string {
  return provider === "subscription" ? secret.token : JSON.stringify(secret);
}

/**
 * A new account's credential, stored where this instance keeps afk's own
 * secrets: OpenBao on the real board (AFK-643), a new file anywhere else, in
 * `newAccountsDir()`: a test copy's own home (AFK-1054).
 * Returns what the row holds. Never overwrites, as `writeNewToken` doesn't.
 */
export async function storeNewSecret(name: string, provider: AccountProvider, secret: AccountSecret): Promise<string> {
  if (!holdsAfkOwn()) return writeNewToken(name, secretFileContent(provider, secret));
  const slug = repoDirName(name) || "account";
  let n = 1;
  while (afkOwnTaken(`accounts/${n === 1 ? slug : `${slug}-${n}`}`)) n++;
  return writeAfkOwn(`accounts/${n === 1 ? slug : `${slug}-${n}`}`, secret);
}

/** A subscription's token, stored as `storeNewSecret` stores any credential. */
export async function storeNewToken(name: string, token: string): Promise<string> {
  return storeNewSecret(name, "subscription", { token });
}

/** Replace an account's credential where it lives. */
export async function replaceSecretAt(tokenPath: string, provider: AccountProvider, secret: AccountSecret): Promise<void> {
  if (!isOpenBaoRef(tokenPath)) return replaceToken(tokenPath, secretFileContent(provider, secret));
  await writeAfkOwn(tokenPath.slice("openbao:afk/".length), secret);
}

/** Replace a subscription account's token where it lives. */
export async function replaceTokenAt(tokenPath: string, token: string): Promise<void> {
  return replaceSecretAt(tokenPath, "subscription", { token });
}

/** Remove a token whose account never made it into the store. */
export async function discardToken(tokenPath: string): Promise<void> {
  if (isOpenBaoRef(tokenPath)) await deleteAfkOwn(tokenPath);
  else rmSync(tokenPath, { force: true });
}
