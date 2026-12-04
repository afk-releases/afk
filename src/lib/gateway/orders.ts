import { readFileSync } from "node:fs";
import { clickOpVariantsOf } from "../click-op-egress";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { isKeylessSecret, isRolesAnywhereSecret, readAccountSecret, rolesAnywhereTrust } from "../account-token";
import { clientsOfCell, getCell } from "../store/bound/cells";
import { getClient } from "../store/bound/clients";
import { credentialsForProductJob, listClientCredentials, listCredentials } from "../store/bound/credentials";
import { isOpenBaoRef, kvRead, openBaoConfig, refPathForJob, sessionLogin } from "../openbao";
import { listClientEgressEntries, listEgressEntries } from "../store/bound/egress";
import { listPoolMembers } from "../store/bound/pools";
import { getProduct, listProducts, listProductsForClient } from "../store/bound/products";
import { accountLiveForClient, getSession, liveSpawnAccountsByClient } from "../store/bound/sessions";
import { getSetting } from "../store/bound/settings";
import { kiroTelemetryHost } from "../kiro-fence";
import { cellRegistries, takesAccountSlots, takesBedrockSlots, takesKiroSignIn, takesKiroSlots, takesRolesAnywhere, takesRuleKeys } from "../cells/gateway-config";
import { heldAccessToken, isSignInSecret, kiroAccessToken, signInCellLine, signInGeneration } from "../kiro-signin";
import type { Credential, CredentialJob } from "../domain/credentials";
import { holdsSignIn, type Account, type AccountProvider } from "../domain/clients";
import { gatewayWritable, writeForClient, type GatewayWrite } from "./writer";
import type { AccountBedrockRoute, AccountKiroRoute, AccountModelRoute, EgressEntry, GatewayClient, GatewayCredential, GatewayOrders, GatewayProduct } from "../cells/types";
import type { ClientEgressEntryRecord, CredentialBinding, EgressEntryRecord } from "../domain/delivery-chains";
import { CLAUDE_BINDING, ENVIRONMENT_BINDING, ciSpec, ciKey as ciSettingKey, productEntries, type CiRepo, type GivenEntry } from "./allow-list";
import { BASE_LIST, baseListFor } from "./base-list";
import { gatewayRevocations } from "./revocations";
import { EVAL_JOB, GATEWAY_TOKEN_TTL_S, REPLAY_JOB, gatewayPublicKey, tokenJob } from "./token";
import { latestAct } from "../kill-switch-engaged";
import { readPools, type PoolWorld } from "../pool-read";
import { heldAccountSlots } from "./slots";
import { copyDriversOf, designHostOf, standsFor } from "./copy-driver";
import { replayStands, stagingPlacesOf } from "./staging-driver";
import { proofStands } from "./proof-driver";
import { fixtureWriterEntry } from "./fixture-writer";
import { SELF_REVIEW_PATHS, stagingClusterStands, stagingClustersOf } from "./staging-cluster";
import { armRules, azureReaderStands, currentAzureReader } from "./azure-reader";
import { openThrowawayGroups, throwawayRoutesOf } from "./throwaway-routes";
import { joinHosts, readEntries, readFence, readListeners, type ReadSource } from "./read-entries";
import type { Product } from "../domain/products";
import {
  ciCredentialKey,
  claudeAccountKey,
  claudeAccountRemote,
  slotVersion,
  claudeKey,
  claudeRemote,
  boundEnvironmentHosts,
  environmentCredentialKey,
  environmentDriverStands,
  forgetIfSame,
  forgetWritten,
  holdingSlots,
  clientCredentialKey,
  clientCredentialRemote,
  productCredentialKey,
  productCredentialRemote,
  recordWritten,
  same,
  writtenCredentials,
  type Written,
} from "./written";
import { log } from "../log";
import { placeholderFor, type ClaudeRoute } from "./launch";
import { dueRenewal, issueRolesAnywhereCertificate } from "./roles-anywhere-pki";

/** The job a research session's token names (AFK-1007). */
export const RESEARCH_JOB = "research";

/**
 * The jobs a lander's check's and a toolchain build's tokens name
 * (AFK-1457). Their code has passed no review, so their variant of a
 * product is its entries with nothing injected: no product credential, no
 * Claude account, no Reading CI token, no Bedrock host. The gateway refuses
 * them the model listener and private addresses (`cell-agent/gateway.mts`).
 */
export const CHECK_JOB = "check";
export const BUILD_JOB = "build";
/** A Do's own environment's pods (AFK-1562), which run its unlanded branch: unreviewed too. */
export const ENVIRONMENT_JOB = "environment";
export const UNREVIEWED_JOBS = [CHECK_JOB, BUILD_JOB, ENVIRONMENT_JOB] as const;

/**
 * A product's journey replays on its staging places (AFK-6584,
 * `staging-driver.ts`): its entries with every injection taken out, as a
 * check's, and each afk hub's staging place's host, inspected, with that
 * place's driver token in `authorization` and the live channel's upgrade let
 * through. The one variant that puts it in. Each other staging place
 * (`bare`, AFK-11362) is a product's own server, whose host is tunnelled with
 * nothing put in, so its requests reach it as sent; where the product's own
 * entries already name it, that entry stands, its injections taken out.
 */
export function replayVariant(productId: string, entries: EgressEntry[], places: { host: string; credential: string }[], bare: { host: string; port?: number }[] = []): GatewayProduct {
  const own = unreviewedVariant(productId, REPLAY_JOB, false, entries).entries.filter((e) => !places.some((p) => p.host === e.host.toLowerCase()));
  const signedIn = places.map((p): EgressEntry => ({ host: p.host, mode: "inspect", upgrades: ["websocket"], inject: [{ header: "authorization", credential: p.credential }] }));
  const named = (b: { host: string; port?: number }) => [...own, ...signedIn].some((e) => e.host.toLowerCase() === b.host && (e.port ?? 443) === (b.port ?? 443));
  const tunnelled = bare.filter((b, i) => !named(b) && bare.findIndex((o) => o.host === b.host && o.port === b.port) === i).map((b): EgressEntry => ({ host: b.host, ...(b.port ? { port: b.port } : {}), mode: "tunnel" }));
  return { id: productId, job: REPLAY_JOB, open: false, entries: [...own, ...signedIn, ...tunnelled] };
}

/** A product's variant for a check, a build or a Do's environment: its entries, rules and all, with every injection taken out. */
export function unreviewedVariant(productId: string, job: string, open: boolean, entries: EgressEntry[]): GatewayProduct {
  return {
    id: productId,
    job,
    open,
    entries: entries.map(({ inject: _inject, sigv4: _sigv4, clientCertificate: _cert, ...e }) => ({
      ...e,
      // A rule's own key goes too (AFK-9815): a joined entry's rules each carry theirs.
      ...(e.rules ? { rules: e.rules.map(({ inject: _ruleInject, ...r }) => r) } : {}),
    })),
  };
}

/**
 * A product's research sessions (AFK-1007): no data, so none of the
 * product's entries and nothing injected but the model's own credential
 * (a Bedrock account's host, in `extra`; an API key or subscription goes by
 * the model listener). The one variant that is open (AFK-1008): the open web is
 * what a research session is for. The gateway refuses it the hub, the cell and
 * private addresses (`research_refused` in `cell-agent/gateway.mts`).
 */
export function researchVariant(productId: string, extra: EgressEntry[]): GatewayProduct {
  return { id: productId, job: RESEARCH_JOB, open: true, entries: extra.map((e) => ({ ...e })) };
}

/**
 * A product's eval pods (AFK-4320): none of the product's entries, so the
 * base list alone, and the model's own credential (a Bedrock account's host,
 * in `extra`; an API key or subscription goes by the model listener). Never
 * open, whatever the product is: the gateway keeps it off the hub, the cell
 * and private addresses too (`cell-agent/gateway.mts`).
 */
export function evalVariant(productId: string, extra: EgressEntry[]): GatewayProduct {
  return { id: productId, job: EVAL_JOB, open: false, entries: extra.map((e) => ({ ...e })) };
}

/** The job afk's go-ahead check's token names (AFK-10942): its session's own job. */
export const GO_AHEAD_JOB = "go_ahead";

/**
 * afk's go-ahead check's pods (AFK-10942, Decided 19 of AFK-10876's plan):
 * closed, as a click op's driver's is, so they meet none of the base list
 * and none of the product's entries, and hold only the model's own route (a
 * Bedrock account's host, in `extra`; an API key or subscription goes by the
 * model listener). Its clone comes from afk's remote through its runner,
 * which no variant reaches.
 */
export function goAheadVariant(productId: string, extra: EgressEntry[]): GatewayProduct {
  return { id: productId, job: GO_AHEAD_JOB, open: false, closed: true, entries: extra.map((e) => ({ ...e })) };
}

/**
 * A variant as the gateway is told it: one that is open (research, the only
 * one since AFK-1008) keeps the base list's read-only hosts tunnelled, as
 * every host it doesn't list is (AFK-1561). Every other variant's sessions,
 * checks and builds meet their rules; for an open one they would close
 * nothing, since any other host is open to it. A host the
 * variant names itself keeps its own entry. Only afk's own list is opened:
 * a cell's own registry and its asset bucket (AFK-2149) stay as the cell's
 * base list has them, inspected, so research's package managers get the
 * registry's token and the bucket is never tunnelled (AFK-7733).
 */
export function openVariant(p: GatewayProduct, base: EgressEntry[] = baseListFor(null)): GatewayProduct {
  if (!p.open) return p;
  const key = (e: EgressEntry) => `${e.host.toLowerCase()}:${e.port ?? 443}`;
  const own = new Set(p.entries.map(key));
  const afks = new Set(BASE_LIST.map(key));
  const kept = base.filter((e) => e.mode === "inspect" && afks.has(key(e)) && !own.has(key(e))).map((e): EgressEntry => ({ host: e.host, mode: "tunnel", ...(e.port ? { port: e.port } : {}) }));
  return kept.length > 0 ? { ...p, entries: [...p.entries, ...kept] } : p;
}

/** What a session with no product (an exploration at its client) is to the gateway: its client's own. */
export function gatewayProductOf(clientId: string, productId: string | null): string {
  return productId ?? `client-${clientId}`;
}

/**
 * What the hub tells a cell's egress gateway (AFK-1000), and the credentials
 * it writes for it.
 *
 * - **Allow-list entries** are each product's in afk's store (AFK-1006,
 *   `allow-list.ts`), its client's other products' with them (their rules,
 *   never their credentials) unless the client keeps its products apart,
 *   and the Reading CI rule where the product has it on. Each binds
 *   credentials by the product credential's variable.
 * - **Credentials** reach the gateway through OpenBao's `gateway` mount,
 *   under `<scope>/clients/<client>/`, which only that client's `gateway`
 *   JWT reads (AFK-870's call). afk's server writes them as a session is
 *   dispatched, from what that session would have been handed: its Claude
 *   account's secret, and each of its product's credentials an entry binds.
 *   The pod is handed a placeholder instead. Only what has been written is
 *   in the orders, since External Secrets syncs none of a Secret while any
 *   one of its keys is missing. Reading CI's token is minted from afk's
 *   GitHub App and written by its sweep (`ci-token.ts`).
 * - **Every list is enforced** (AFK-1008, ADR 0098): with no classifier in
 *   a cell, a product's sessions, each job's, its checks and builds, and a
 *   client's own sessions reach only what their variant lists, and anything
 *   else through research. Research is the one open variant: a host it
 *   doesn't list is tunnelled and logged, and so are the base list's
 *   read-only hosts (`openVariant`).
 */

export type { CredentialBinding } from "../domain/delivery-chains";
export { CLAUDE_BINDING } from "./allow-list";

// ---------------------------------------------------------------------------
// The Claude credential.

export function claudeRoute(account: Account): ClaudeRoute {
  const secret = readAccountSecret(account);
  // A keyless account's credential is a token minted per call (AFK-1073),
  // which the gateway has no way to ask for yet: its pod signs in itself.
  if (isKeylessSecret(secret)) return null;
  switch (account.provider) {
    case "anthropic":
      return { kind: "model", header: "x-api-key", value: secret.apiKey.trim() };
    case "subscription":
      return { kind: "model", header: "authorization", value: `Bearer ${secret.token.trim()}` };
    case "bedrock": {
      // IAM Roles Anywhere (AFK-2634): no secret at all here. The slot is a certificate for the cell, issued as it is written.
      if (isRolesAnywhereSecret(secret)) {
        const { region, ...trust } = rolesAnywhereTrust(account);
        return { kind: "bedrock", region, property: "rolesAnywhere", trust };
      }
      const region = account.providerSettings.region?.trim();
      if (!region) return null;
      if (secret.bearerToken?.trim()) return { kind: "bedrock", region, property: "value", value: `Bearer ${secret.bearerToken.trim()}` };
      const file = `[default]\naws_access_key_id = ${secret.accessKeyId.trim()}\naws_secret_access_key = ${secret.secretAccessKey.trim()}\n`;
      return { kind: "bedrock", region, property: "credentials", value: file };
    }
    case "kiro": {
      // kiro-cli sends the key as a bearer on every call (AFK-6713); the gateway overwrites the placeholder's.
      const region = account.providerSettings.region?.trim();
      if (!region) return null;
      // A sign-in's slot holds the hour's access token alone, from hub memory (AFK-8027, term 4.1): never its refresh
      // token or client secret. A caller that writes a slot fetches it first (`kiroAccessToken`).
      if (isSignInSecret(secret)) {
        const token = heldAccessToken(account.id);
        if (!token) throw new Error(`${account.name}'s sign-in holds no access token yet: afk renews it within ten minutes`);
        // The profile Kiro's own list gave at sign-in (term 4.9), which the gateway sets on each request (AFK-8028).
        const profileArn = String(secret.profileArn ?? "");
        if (!isKiroProfileArn(profileArn)) throw new Error(`${account.name}'s sign-in names no Kiro profile afk can put in`);
        return { kind: "kiro", region, value: `Bearer ${token}`, profileArn };
      }
      return { kind: "kiro", region, value: `Bearer ${secret.apiKey.trim()}` };
    }
    default:
      return null;
  }
}

/**
 * The Bedrock runtime host a Bedrock account's sessions reach, inspected so the gateway signs: with an AWS
 * credentials file, by swapping in a Bedrock API key, or (AFK-2634) with the hour's credentials the cell agent trades the
 * slot's certificate for through IAM Roles Anywhere.
 */
function bedrockEntry(region: string, key: string, w: Pick<Written, "property" | "trust">): EgressEntry {
  const host = `bedrock-runtime.${region}.amazonaws.com`;
  if (w.property === "rolesAnywhere" && w.trust) {
    return { host, mode: "inspect", sigv4: { service: "bedrock", region, credential: certificateKey(key), rolesAnywhere: { privateKey: privateKeyKey(key), ...w.trust } } };
  }
  return w.property === "credentials"
    ? { host, mode: "inspect", sigv4: { service: "bedrock", region, credential: key } }
    : { host, mode: "inspect", inject: [{ header: "authorization", credential: key }] };
}

/**
 * The two calls of Kiro's cloud config (AFK-7095, the Security lead's terms of 14 Nov 2026 on AFK-7099): the
 * manifest an org admin and the seat's own synced layer publish, and the contents of the files it lists, both
 * Smithy RPCv2 CBOR posts. Nothing else on that host is let through: no memory sync, settings or remote session.
 */
export const KIRO_CLOUD_CONFIG_PATH = "^/service/KiroWebBearerService/operation/(GetResolvedConfigManifest|GetResolvedConfigContents)$";

/**
 * A Kiro account's hosts (AFK-6740, the Security lead's term 6): its region's management and runtime APIs,
 * inspected, each with the account's key overwriting whatever Authorization kiro-cli sent, with no rule, so
 * nothing goes through bare; and `app.kiro.dev`, its cloud config, for {@link KIRO_CLOUD_CONFIG_PATH} alone
 * (AFK-7095). No other Kiro host: no wildcard, no us-east-1, no telemetry, Cognito or download host. Only a
 * session's token meets them (the proxy's Lua refuses research, an eval and unreviewed code), and the hub's
 * own kiro-cli calls never do (`kiro-fence.ts`).
 */
export function kiroEntries(region: string, key: string, profileArn?: string): EgressEntry[] {
  const inject = [{ header: "authorization", credential: key }];
  // A sign-in's slot (AFK-8028): `tokentype` dropped and its profile set on each request, a CBOR body taken only on
  // the cloud config's posts, the one place kiro-cli sends one. The cloud config is Kiro's web service, which takes a
  // sign-in as kiro-cli's own does and serves a profile only in its own region (AFK-10541).
  const signIn = (cloud: boolean) =>
    profileArn ? { kiroSignIn: { profileArn, ...(cloud ? { cbor: true, web: true, ...(kiroCloudCell(profileArn) ? {} : { noCloudCell: true }) } : {}) } } : {};
  return [
    ...["management", "runtime"].map((api): EgressEntry => ({ host: `${api}.${region}.kiro.dev`, mode: "inspect", inject, ...signIn(false) })),
    { host: "app.kiro.dev", mode: "inspect", inject, rules: [{ methods: ["POST"], path: KIRO_CLOUD_CONFIG_PATH }], ...signIn(true) },
  ];
}

/**
 * The regions whose Identity Center profiles `app.kiro.dev` serves a cloud config for (AFK-10541): its home alone,
 * as kiro-cli 3.2.1's own table has it (`cellFor` in its engine: home us-east-1, no regional cells). For a sign-in on
 * any other region kiro-cli never pulls, and reads the seat's cloud config as off.
 */
export const KIRO_CLOUD_REGIONS = ["us-east-1"];

/** Whether `app.kiro.dev` serves a cloud config to a sign-in on this profile, by its region. */
export function kiroCloudCell(profileArn: string): boolean {
  return KIRO_CLOUD_REGIONS.includes(profileArn.split(":")[3] ?? "");
}

/**
 * A Kiro profile's ARN as `ListAvailableProfiles` gives one (`arn:aws:codewhisperer:<region>:<account>:profile/<id>`),
 * the only form the gateway sets on a sign-in's requests (AFK-8028); `cell-agent/gateway.mts` holds the same.
 */
export const KIRO_PROFILE_ARN = /^arn:aws(-[a-z]+)*:codewhisperer:[a-z]{2}(-[a-z]+)+-\d:\d{12}:profile\/[A-Za-z0-9_-]{1,64}$/;

export function isKiroProfileArn(arn: string): boolean {
  return KIRO_PROFILE_ARN.test(arn);
}

/** A Roles Anywhere slot's two keys in the gateway's credentials (AFK-2634): its certificate and its key, from one OpenBao path. */
export const certificateKey = (key: string) => `${key}-crt`;
export const privateKeyKey = (key: string) => `${key}-key`;

/** What a slot's record puts in the orders' credentials: one key, or a Roles Anywhere slot's two. */
function slotCredentials(key: string, w: Written): GatewayCredential[] {
  if (w.property === "rolesAnywhere") {
    return [
      { key: certificateKey(key), client: w.client, remoteKey: w.remoteKey, property: "certificate" },
      { key: privateKeyKey(key), client: w.client, remoteKey: w.remoteKey, property: "privateKey" },
    ];
  }
  return [{ key, client: w.client, remoteKey: w.remoteKey, property: w.property, ...(w.version ? { version: w.version } : {}) }];
}

// ---------------------------------------------------------------------------
// At dispatch.

/**
 * A check of the account's sign-in, read now, for a write that fetched its access token before taking its slot's
 * claim (AFK-9370): called under the claim, it throws where a drop or a new sign-in has moved the sign-in since, so
 * nothing of the one before is written. A no-op for an account on a key.
 */
function signedInAs(account: Account): () => void {
  if (!holdsSignIn(account)) return () => {};
  const generation = signInGeneration(account.id);
  return () => {
    if (signInGeneration(account.id) !== generation) throw new Error(`${account.name}'s sign-in changed before its slot was written, so it wasn't`);
  };
}

/**
 * Write what a session's gateway injects for it, and say what its pod gets
 * instead: the account's secret, and each bound product credential the
 * session was handed (`credentials`, its variables' file paths), for its
 * job. Returns the files to rewrite in the pod with placeholders.
 *
 * `byAccount` is a cell whose gateway routes by account (AFK-2758): the
 * secret goes into its account's own slot, and `byAccount` comes back true
 * where it did, for the session's token to name the account. A Bedrock
 * account takes its own slot only where the gateway signs Bedrock by account
 * too (`bedrockByAccount`, AFK-3059); elsewhere it fills the client's one
 * slot, which its host is signed with by product.
 */
export async function writeGatewayCredentials(d: {
  clientId: string;
  productId: string | null;
  productSlug: string | null;
  job: string;
  account: Account;
  credentials: Record<string, string>;
  /** The variables of `credentials` its spawn handed from its client's own rows (AFK-12674), never read again here. */
  clientHanded?: string[];
  byAccount?: boolean;
  bedrockByAccount?: boolean;
  /** Its cell's gateway signs through IAM Roles Anywhere (AFK-2634), as its agent last said. */
  rolesAnywhere?: boolean;
  /** Its cell's gateway puts a Kiro account's key in by account (AFK-6740), as its agent last said. */
  kiro?: boolean;
  /** And lets a research token through to its Kiro account's hosts (AFK-7049), as its agent last said. */
  kiroResearch?: boolean;
  /** And puts a Kiro account's sign-in in (AFK-8027), as its agent last said. */
  kiroSignIn?: boolean;
}): Promise<{ placeholders: Map<string, string>; route: ClaudeRoute; byAccount: boolean; skipped: MissingField[] }> {
  // A sign-in runs only where the cell's gateway can put one in (AFK-8027): any other sends it as a key, which Kiro
  // refuses. Its access token is fetched before the slot is written, renewed where it is near its hour, and the sign-in
  // it is of read first, so a drop before the write writes nothing (`unchanged`, AFK-9370).
  const unchanged = signedInAs(d.account);
  if (holdsSignIn(d.account)) {
    if (!d.kiroSignIn) throw new Error(signInCellLine(d.account.name));
    await kiroAccessToken(d.account);
  }
  const route = claudeRoute(d.account);
  if (route?.kind === "bedrock" && route.property === "rolesAnywhere" && !d.rolesAnywhere) {
    throw new Error(`${d.account.name} signs through IAM Roles Anywhere, and this cell's agent is older than that: upgrade the cell before its sessions run on it`);
  }
  if (route?.kind === "kiro") {
    // Only the account's own slot carries a Kiro key (AFK-6740), so a cell whose gateway can't take one runs none of its sessions.
    if (!d.byAccount || !d.kiro) throw new Error(`${d.account.name} is a Kiro account, and this cell's agent is older than Kiro's gateway route: upgrade the cell before its sessions run on it`);
    // Research runs on its parent's Kiro account (AFK-7049, plan 8e923f6d's decision 10), through a gateway that lets it
    // meet that account's hosts; evals stay on afk's own accounts (decision 12), and the gateway refuses them Kiro's hosts.
    const job = tokenJob(d.job);
    if (job === EVAL_JOB) throw new Error(`${d.account.name} is a Kiro account, and ${job} never runs on one`);
    if (job === RESEARCH_JOB && !d.kiroResearch) throw new Error(`${d.account.name} is a Kiro account, and this cell's agent is older than research on Kiro: upgrade the cell before research runs on it`);
  }
  const batch: CredentialBatch = { clientId: d.clientId, writes: [], records: [], skipped: [], forget: [], recorded: null };
  const byAccount = !!d.byAccount && (route?.kind === "model" || route?.kind === "kiro" || (route?.kind === "bedrock" && !!d.bedrockByAccount));
  if (route) {
    const slot = byAccount ? await claudeAccountSlot(d.clientId, d.account, route) : await claudeSlot(d.clientId, d.account, route);
    batch.writes.push(slot.write);
    batch.records.push([byAccount ? claudeAccountKey(d.clientId, d.account.id) : claudeKey(d.clientId), slot.written]);
  }
  const placeholders = new Map<string, string>();
  const done = async () => {
    // Each slot claimed across its write and its record (AFK-9370), so the dropped sweep never clears one between them.
    await holdingSlots(
      batch.writes.map((w) => ({ client: d.clientId, path: w.path })),
      async () => {
        unchanged();
        await writeForClient(d.clientId, batch.writes);
        for (const [key, w] of batch.records) await recordWritten(key, w);
      },
    );
    await forgetWritten(batch.forget);
    return { placeholders, route, byAccount, skipped: batch.skipped };
  };
  const job = tokenJob(d.job);
  if (!d.productId || !d.productSlug) {
    await writeClientCopies(batch, job, d, placeholders);
    return done();
  }
  const bound = boundCredentials(await listEgressEntries(d.productId));
  const scoped = await todoScopedVars(d.productId, job);
  for (const [envVar, fields] of bound) {
    const file = d.credentials[envVar];
    // A credential naming todos is never the gateway's to inject (AFK-1780): its orders are by job, so it would
    // reach every Do of the product. Its Do's pod keeps the real file.
    if (!file || scoped.has(envVar)) continue;
    const content = readFileSync(/*turbopackIgnore: true*/ file, "utf8");
    // The pod's copy has every bound field swapped, or is all placeholder where one binding takes the whole file.
    const pod: PodCopy = { pod: content, whole: null };
    for (const b of fields.values()) {
      const key = productCredentialKey(d.clientId, d.productId, job, envVar, b.field);
      const bound = await bindOrForget(batch, content, { b, envVar, key }, `${d.productSlug} (${job})`);
      podAfter(pod, b, envVar, bound);
      if ("skipped" in bound) continue;
      const { value } = bound;
      const remote = productCredentialRemote(d.clientId, d.productId, job, envVar, b.field);
      batch.writes.push({ path: remote, key, data: { value } });
      batch.records.push([key, {
        client: d.clientId,
        remoteKey: remote,
        property: "value",
        product: d.productId,
        job,
        envVar,
      }]);
    }
    placeholders.set(file, pod.whole ?? pod.pod);
  }
  await writeClientCopies(batch, job, d, placeholders);
  return done();
}

/**
 * What one session's credentials write in a batch: the slots and their
 * records, and the bindings whose field the credential lacks (AFK-4544),
 * whose slots are forgotten so no earlier token is injected.
 */
type CredentialBatch = {
  clientId: string;
  writes: GatewayWrite[];
  records: [string, Written][];
  skipped: MissingField[];
  forget: string[];
  recorded: Record<string, Written> | null;
};

/** Each credential the entries bind, one binding per field (AFK-1933): a kubeconfig's token for each cluster it reaches. */
function boundCredentials(entries: { inject?: CredentialBinding[] }[]): Map<string, Map<string, CredentialBinding>> {
  const bound = new Map<string, Map<string, CredentialBinding>>();
  for (const b of entries.flatMap((e) => e.inject ?? [])) {
    if (b.credential === CLAUDE_BINDING || b.credential === ENVIRONMENT_BINDING) continue;
    const fields = bound.get(b.credential) ?? new Map<string, CredentialBinding>();
    fields.set(b.field ?? "", b);
    bound.set(b.credential, fields);
  }
  return bound;
}

/**
 * A binding's value and placeholder in `content`, or a skip where its field
 * is missing: then its slot is forgotten, and its earlier value written
 * empty in the same batch (AFK-7954), only where one was recorded, so no
 * path is made. A credential that can't be read (AFK-12132) skips with
 * `whole`, the placeholder alone, which the pod's copy becomes, never the
 * real file.
 */
async function bindOrForget(batch: CredentialBatch, content: string | UnreadCredential, at: { b: CredentialBinding; envVar: string; key: string }, who: string): Promise<{ value: string; placeholder: string } | { skipped: true; whole: string | null }> {
  const { b, envVar, key } = at;
  try {
    if (content instanceof UnreadCredential) throw content;
    return bindingValue(content, b, envVar);
  } catch (e) {
    if (!(e instanceof MissingField)) throw e;
    batch.skipped.push(e);
    batch.forget.push(key);
    batch.recorded ??= await writtenCredentials();
    const was = batch.recorded[key];
    if (was?.client === batch.clientId) batch.writes.push({ path: was.remoteKey, key, data: { value: "" } });
    log.warn("gateway", `${who}: ${e.message}, so the gateway injects nothing for it`);
    return { skipped: true, whole: e instanceof UnreadCredential ? placeholderFor(envVar) + "\n" : null };
  }
}

/**
 * The client's own list (AFK-11819): each client credential an entry of it
 * binds, read from the client's own row as a session of the job reads it
 * (AFK-12655), a file or an OpenBao reference, never from the copy the
 * session was handed, which may be a product's of the same name, into the
 * client's slot for the job. Written for every session of the client, its
 * products' and its own. The pod's copy is swapped only where its spawn
 * handed the session the client's row itself (`clientHanded`, AFK-12674),
 * never as the rows read by dispatch, and is keyed by the path it was
 * handed. One whose row reaches the job no more by dispatch (retired,
 * removed, or moved off it) is the placeholder alone, with nothing injected.
 */
async function writeClientCopies(batch: CredentialBatch, job: string, d: { credentials: Record<string, string>; clientHanded?: string[] }, placeholders: Map<string, string>): Promise<void> {
  const bound = boundCredentials(await listClientEgressEntries(batch.clientId));
  if (!bound.size) return;
  const reaching = new Map((await listClientCredentials(batch.clientId)).filter((c) => reachesJob(c, job)).map((c) => [c.envVar, c]));
  const handedVars = new Set(d.clientHanded ?? []);
  for (const [envVar, fields] of bound) {
    const handed = handedVars.has(envVar) ? d.credentials[envVar] : undefined;
    const row = reaching.get(envVar);
    if (row) await writeClientCopy(batch, { job, envVar, fields, row, handed }, placeholders);
    else if (handed !== undefined) placeholders.set(handed, `${placeholderFor(envVar)}\n`);
  }
}

/** Whether a client's row reaches every session of `job`: one naming todos, or retired, reaches none at the client. */
function reachesJob(c: Credential, job: string): boolean {
  return c.jobs.includes(job as CredentialJob) && c.todos.length === 0 && !c.retiredAt;
}

/**
 * One client credential's copies, and the pod's copy, where it was handed
 * the client's row, swapped on top of a product's binding of the same
 * file. One that can't be read skips its bindings as an unread credential
 * (AFK-12132), and the pod's copy is the placeholder alone.
 */
async function writeClientCopy(batch: CredentialBatch, copy: { job: string; envVar: string; fields: Map<string, CredentialBinding>; row: Credential; handed: string | undefined }, placeholders: Map<string, string>): Promise<void> {
  const { job, envVar, handed } = copy;
  const content = await clientRowContent(copy.row, job).then(
    (text) => ({ ok: true as const, text }),
    (e: unknown) => ({ ok: false as const, why: (e as NodeJS.ErrnoException).code ?? (e as Error).message }),
  );
  const read = (b: CredentialBinding) => (content.ok ? content.text : new UnreadCredential(envVar, b.field ?? "", `can't be read (${content.why})`));
  const pod = podCopy(content.ok ? content.text : "", envVar, handed === undefined ? undefined : placeholders.get(handed));
  for (const b of copy.fields.values()) {
    const key = clientCredentialKey(batch.clientId, job, envVar, b.field);
    const bound = await bindOrForget(batch, read(b), { b, envVar, key }, `${batch.clientId}'s ${envVar} (${job})`);
    podAfter(pod, b, envVar, bound);
    if ("skipped" in bound) continue;
    const remote = clientCredentialRemote(batch.clientId, job, envVar, b.field);
    batch.writes.push({ path: remote, key, data: { value: bound.value } });
    batch.records.push([key, { client: batch.clientId, remoteKey: remote, property: "value", job, envVar, clientCredential: true }]);
  }
  if (handed !== undefined) placeholders.set(handed, pod.whole ?? pod.pod);
}

/**
 * A client row's content, byte for byte, as a session of `job` at the
 * client reads it (AFK-12655): a row holding a path is its file, and one
 * holding an OpenBao reference is read with a session login for the client
 * and the job, where that job's copy sits. Only a row naming no todos is
 * read here, so the job's copy is the one. Throws where it can't be had.
 */
async function clientRowContent(row: Credential, job: string): Promise<string> {
  if (!isOpenBaoRef(row.filePath)) return readFileSync(/*turbopackIgnore: true*/ row.filePath, "utf8");
  const config = openBaoConfig();
  if (!config) throw new Error(`${row.filePath} is in OpenBao, and this afk is not on OpenBao`);
  const { token } = await sessionLogin({ sub: `afk-server:${job}`, productId: "", clientId: row.clientId ?? "", job }, config);
  const data = await kvRead(token, "working", refPathForJob(row.filePath, job), config);
  if (!data?.value) throw new Error(`the ${row.envVar} credential is not in OpenBao`);
  return data.value;
}

/** A pod's copy of a credential's file as its bindings are read: `pod` with each bound field swapped, or `whole` where it is all placeholder. */
type PodCopy = { pod: string; whole: string | null };

/**
 * The pod's copy once one binding is read: all placeholder where the binding
 * takes the whole file, or where the credential can't be read (AFK-12132),
 * else with that field swapped.
 */
function podAfter(at: PodCopy, b: CredentialBinding, envVar: string, bound: { value: string; placeholder: string } | { skipped: true; whole: string | null }): void {
  if ("skipped" in bound) at.whole = bound.whole ?? at.whole;
  else if (!b.field) at.whole = bound.placeholder;
  else if (!at.whole) at.pod = bindingValue(at.pod, b, envVar).placeholder;
}

/** Where a pod's copy of a file starts: as a product's binding already left it, else the file itself, and whole where that was all placeholder. */
function podCopy(content: string, envVar: string, already: string | undefined): PodCopy {
  if (already === undefined) return { pod: content, whole: null };
  return { pod: already, whole: already === `${placeholderFor(envVar)}\n` ? already : null };
}

/**
 * The variables of a product's credentials that name todos (AFK-1780), which the gateway never injects for `job`. A
 * retired row (AFK-11139) reaches nothing, so it scopes its variable only until a live row naming no todos gives it to
 * `job`: till then a copy written before it named todos stays out of the orders, and from then that row's own is
 * injected (AFK-12269).
 */
async function todoScopedVars(productId: string, job: string): Promise<Set<string>> {
  const rows = await listCredentials(productId);
  const given = new Set(rows.filter((c) => !c.retiredAt && c.todos.length === 0 && c.jobs.includes(job as CredentialJob)).map((c) => c.envVar));
  return new Set(rows.filter((c) => c.todos.length > 0 && !(c.retiredAt && given.has(c.envVar))).map((c) => c.envVar));
}

/** The keys of a product's copies whose variable is todo-scoped for the copy's own job (AFK-1780, AFK-12269). */
async function todoScopedCopies(productId: string, copies: [string, Written][]): Promise<Set<string>> {
  const byJob = new Map<string, Set<string>>();
  const out = new Set<string>();
  for (const [key, w] of copies) {
    if (!w.envVar) continue;
    const job = w.job ?? "";
    if (!byJob.has(job)) byJob.set(job, await todoScopedVars(productId, job));
    if (byJob.get(job)!.has(w.envVar)) out.add(key);
  }
  return out;
}

/**
 * A client's Claude slot as an account's route fills it: what to write, and what to record of it. A Roles
 * Anywhere slot (AFK-2634) is a certificate issued now for the client's cell, and its own key; no AWS key is
 * written anywhere.
 */
async function claudeSlot(clientId: string, account: Account, route: NonNullable<ClaudeRoute>): Promise<{ write: GatewayWrite; written: Written }> {
  // A Kiro key goes only in its account's own slot (AFK-6740), never the client's one.
  if (route.kind === "kiro") throw new Error(`${account.name} is a Kiro account, whose key goes only in its own slot`);
  if (route.kind === "bedrock" && route.property === "rolesAnywhere") {
    const cell = (await getClient(clientId))?.cellId;
    if (!cell) throw new Error(`${clientId} is in no cell, so no gateway signs for ${account.name}`);
    const issued = await issueRolesAnywhereCertificate(cell, clientId, account.id);
    return {
      write: { path: claudeRemote(clientId), key: claudeKey(clientId), data: { certificate: issued.certificate, privateKey: issued.privateKey } },
      written: {
        client: clientId,
        remoteKey: claudeRemote(clientId),
        property: "rolesAnywhere",
        account: account.id,
        provider: account.provider,
        region: route.region,
        trust: route.trust,
        cell,
        notAfter: issued.notAfter,
      },
    };
  }
  const property = route.kind === "bedrock" ? route.property : "value";
  return {
    write: { path: claudeRemote(clientId), key: claudeKey(clientId), data: { [property]: route.value } },
    written: {
      client: clientId,
      remoteKey: claudeRemote(clientId),
      property,
      account: account.id,
      provider: account.provider,
      ...(route.kind === "bedrock" ? { region: route.region } : {}),
    },
  };
}

/** One account's slot for a client (AFK-2758), as its route fills it: a Kiro account's key (AFK-6740) with its region. */
async function claudeAccountSlot(clientId: string, account: Account, route: NonNullable<ClaudeRoute>): Promise<{ write: GatewayWrite; written: Written }> {
  const remote = claudeAccountRemote(clientId, account.id);
  if (route.kind === "kiro") {
    // A sign-in's slot carries its version beside its value, in the one write (AFK-11195): its token is replaced in place.
    const version = route.profileArn ? slotVersion(account.id, route.value) : undefined;
    return {
      write: { path: remote, key: claudeAccountKey(clientId, account.id), data: { value: route.value, ...(version ? { version } : {}) } },
      written: {
        client: clientId,
        remoteKey: remote,
        property: "value",
        account: account.id,
        provider: account.provider,
        region: route.region,
        ...(route.profileArn ? { kiroProfileArn: route.profileArn } : {}),
        ...(version ? { version } : {}),
      },
    };
  }
  const { write, written } = await claudeSlot(clientId, account, route);
  return { write: { ...write, path: remote, key: claudeAccountKey(clientId, account.id) }, written: { ...written, remoteKey: remote } };
}

/** The model listener's header for a slot, from the provider whose secret it holds (AFK-1571); null for one it doesn't serve. */
function modelHeader(w: Written): "x-api-key" | "authorization" | null {
  return w.provider === "anthropic" ? "x-api-key" : w.provider === "subscription" ? "authorization" : null;
}

const slotWarned = new Map<string, string>();

/**
 * A client's Claude slot, made the client's pick's as it is now (AFK-1571,
 * AFK-2754). A dispatch writes it from its session's account, so a move of
 * the client's pick, by its pool or in Settings, would otherwise reach the
 * gateway only at the next dispatch. Rewritten here at the poll that
 * first sees the change. Where it can't be (the account's secret unreadable,
 * a keyless account the gateway can't route), the slot stays what it was,
 * still under its own account's header; one written before its provider was
 * recorded is left out of the orders, since its header can't be known.
 */
async function currentClaudeSlot(clientId: string, account: Account, w: Written, rolesAnywhere: boolean): Promise<Written | undefined> {
  if (w.provider && w.account === account.id) return renewed(claudeKey(clientId), w);
  const kept = w.provider ? w : undefined;
  try {
    const route = claudeRoute(account);
    if (!route || route.kind === "kiro" || (route.kind === "bedrock" && route.property === "rolesAnywhere" && !rolesAnywhere)) return kept;
    const slot = await claudeSlot(clientId, account, route);
    await holdingSlots([{ client: clientId, path: slot.write.path }], async () => {
      await writeForClient(clientId, [slot.write]);
      await recordWritten(claudeKey(clientId), slot.written);
    });
    slotWarned.delete(clientId);
    return slot.written;
  } catch (e) {
    const why = (e as Error).message;
    if (slotWarned.get(clientId) !== why) log.warn("gateway", `${clientId}: its Claude slot is still ${w.account ?? "an unrecorded account"}'s: ${why}`);
    slotWarned.set(clientId, why);
    return kept;
  }
}

/**
 * One pooled account's slot for a client (AFK-2758), written where it isn't
 * yet, so it has synced into the gateway before a session is picked onto
 * it. One recorded is kept as it is: a dispatch on the account rewrites it.
 * Where it can't be written (its secret unreadable, an account the gateway
 * doesn't route by account: Bedrock's, unless `bedrock`, AFK-3059; Kiro's, unless `kiro`, AFK-6740), it stays
 * as it was, or absent.
 */
async function currentAccountSlot(clientId: string, account: Account, w: Written | undefined, bedrock: boolean, rolesAnywhere: boolean, kiro: boolean, kiroSignIn: boolean): Promise<Written | undefined> {
  if (w?.provider) return renewed(claudeAccountKey(clientId, account.id), w);
  const warn = `${clientId}/${account.id}`;
  // A sign-in's slot is written only where the cell's gateway can put one in (AFK-8027), with the token renewed first.
  if (holdsSignIn(account) && !kiroSignIn) return w;
  const unchanged = signedInAs(account);
  try {
    if (holdsSignIn(account)) await kiroAccessToken(account);
    const route = claudeRoute(account);
    if (route?.kind !== "model" && !(route?.kind === "bedrock" && bedrock) && !(route?.kind === "kiro" && kiro)) return w;
    if (route.kind === "bedrock" && route.property === "rolesAnywhere" && !rolesAnywhere) return w;
    const slot = await claudeAccountSlot(clientId, account, route);
    await holdingSlots([{ client: clientId, path: slot.write.path }], async () => {
      unchanged();
      await writeForClient(clientId, [slot.write]);
      await recordWritten(claudeAccountKey(clientId, account.id), slot.written);
    });
    slotWarned.delete(warn);
    return slot.written;
  } catch (e) {
    const why = (e as Error).message;
    if (slotWarned.get(warn) !== why) log.warn("gateway", `${clientId}: no Claude slot for ${account.name} yet: ${why}`);
    slotWarned.set(warn, why);
    return w;
  }
}

/**
 * A Roles Anywhere slot whose certificate has less than a third of its day left, issued again for the same
 * cell and account and rewritten (AFK-2634), so the gateway's Secret holds the new one hours before the old
 * lapses: the cell agent trades the new one as it arrives (AFK-3892). Any other slot comes back as it
 * is, and so does one whose renewal failed, which is tried again at the next poll and said once.
 */
async function renewed(key: string, w: Written): Promise<Written> {
  if (w.property !== "rolesAnywhere" || !w.account || !w.cell || !dueRenewal(w.notAfter)) return w;
  try {
    const issued = await issueRolesAnywhereCertificate(w.cell, w.client, w.account);
    const next = { ...w, notAfter: issued.notAfter };
    await holdingSlots([{ client: w.client, path: w.remoteKey }], async () => {
      await writeForClient(w.client, [{ path: w.remoteKey, key, data: { certificate: issued.certificate, privateKey: issued.privateKey } }]);
      await recordWritten(key, next);
    });
    slotWarned.delete(`renew:${key}`);
    return next;
  } catch (e) {
    const why = (e as Error).message;
    if (slotWarned.get(`renew:${key}`) !== why) log.warn("gateway", `${w.client}: ${w.account}'s Roles Anywhere certificate lapses at ${w.notAfter ?? "an unknown time"} and wasn't renewed: ${why}`);
    slotWarned.set(`renew:${key}`, why);
    return w;
  }
}

/** A credential lacking a field an entry binds (AFK-4544): that one binding is skipped, never the session's whole write. */
export class MissingField extends Error {
  constructor(
    readonly envVar: string,
    readonly field: string,
    why = `has no field ${field}`,
  ) {
    super(`${envVar} ${why}`);
  }
}

/**
 * A credential a field binding can't read (AFK-12132): one that doesn't
 * parse, such as a kubeconfig that lost its line breaks, said without the
 * parser's own words, which quote the credential's opening; or one whose
 * bound field holds something other than a value, which may be the secret
 * itself. Skipped as a missing field is, and the pod given the credential's
 * placeholder alone.
 */
export class UnreadCredential extends MissingField {}

/**
 * A binding's value, as the gateway injects it, and the pod's copy of the
 * credential with that value replaced: the whole file, or one field of a
 * JSON or YAML document (a kubeconfig's token), leaving the rest (its server,
 * its CA) readable.
 */
export function bindingValue(content: string, b: CredentialBinding, envVar: string): { value: string; placeholder: string } {
  const stand = placeholderFor(envVar);
  if (!b.field) return { value: `${b.prefix ?? ""}${content.trim()}`, placeholder: `${stand}\n` };
  const json = content.trim().startsWith("{");
  const doc = parsedCredential(content, json, envVar, b.field);
  const parts = b.field.split(".");
  let at = doc as Record<string, unknown>;
  for (const p of parts.slice(0, -1)) {
    const next = at?.[p];
    if (!next || typeof next !== "object") throw new MissingField(envVar, b.field);
    at = next as Record<string, unknown>;
  }
  const last = parts[parts.length - 1];
  const found = at?.[last];
  if (found === undefined) throw new MissingField(envVar, b.field);
  if (typeof found !== "string" || !found) throw new UnreadCredential(envVar, b.field, `has no value at field ${b.field}`);
  at[last] = stand;
  return { value: `${b.prefix ?? ""}${found}`, placeholder: json ? `${JSON.stringify(doc, null, 2)}\n` : stringifyYaml(doc) };
}


/** A credential's document, or `UnreadCredential` where it doesn't parse (AFK-12132). */
function parsedCredential(content: string, json: boolean, envVar: string, field: string): unknown {
  try {
    return json ? JSON.parse(content) : parseYaml(content);
  } catch {
    throw new UnreadCredential(envVar, field, `doesn't parse as ${json ? "JSON" : "YAML"}`);
  }
}

// ---------------------------------------------------------------------------
// Slots the orders drop.

/**
 * What keeps a client's by-account slot (AFK-2758) in the orders, and out of
 * the sweep that writes a dropped one empty (AFK-7954): its account in a pool
 * of the client or of one of its products as `poolOf` runs it, or in a
 * product's own pool where `poolOf` hands back the client's; an unended
 * session of the client spawned on it; or a held pod going out on it. Never
 * the cell's report, so a stale or rolled-back one empties no slot a live
 * session uses.
 */
export interface SlotUses {
  pooled(clientId: string, productIds: string[]): Set<string>;
  live: Map<string, Set<string>>;
}

export async function slotUses(pools: PoolWorld): Promise<SlotUses> {
  const own = new Map<string, string[]>();
  for (const r of await listPoolMembers()) if (r.level.kind === "product") own.set(r.level.id, [...(own.get(r.level.id) ?? []), r.accountId]);
  const live = await liveSpawnAccountsByClient();
  for (const [client, ids] of heldAccountSlots()) for (const id of ids) live.set(client, (live.get(client) ?? new Set()).add(id));
  const members = (level: { kind: "client" | "product"; id: string }) => pools.poolOf(level).members.map((m) => m.account.id);
  return {
    pooled: (clientId, productIds) =>
      new Set([...members({ kind: "client", id: clientId }), ...productIds.flatMap((id) => [...members({ kind: "product", id }), ...(own.get(id) ?? [])])]),
    live,
  };
}

/** A record of one account's own Claude slot for a client (AFK-2758). */
function isAccountSlot(key: string, w: Written): boolean {
  return !w.product && !!w.account && key === claudeAccountKey(w.client, w.account) && w.remoteKey.endsWith(`/clients/${w.client}/claude-accounts/${w.account}`);
}

/** A record of a product credential's copy, written at dispatch for a job (`writeGatewayCredentials`). */
function isProductCopy(w: Written): boolean {
  return !!w.product && !!w.job && !!w.envVar;
}

/**
 * The records whose slots the orders no longer name, each judged by the
 * orders' own test rather than by what one cell's orders hold: a by-account
 * slot whose account nothing uses (`slotUses`), and a product credential's
 * copy where the product's own credential for its variable names todos
 * (AFK-1780), or where no credential of the product or its client reaches
 * its job any more (deleted, or the job taken off it), or the product is
 * gone from its client; and a throwaway's bearer (AFK-9290) whose group's
 * routes are closed, once it was recorded a tick ago: a first open records
 * its bearers before it writes the routes, which are read after the records.
 */
async function droppedSlots(now = Date.now()): Promise<[string, Written][]> {
  const written = Object.entries(await writtenCredentials());
  const out: [string, Written][] = [];
  const slots = written.filter(([key, w]) => isAccountSlot(key, w));
  if (slots.length > 0) {
    const uses = await slotUses(await readPools());
    const products = new Map<string, string[]>();
    for (const [key, w] of slots) {
      if (!products.has(w.client)) products.set(w.client, (await listProductsForClient(w.client)).map((p) => p.id));
      if (uses.pooled(w.client, products.get(w.client)!).has(w.account!) || uses.live.get(w.client)?.has(w.account!)) continue;
      out.push([key, w]);
    }
  }
  // Per product and job: the client the product is under now, and the variables a credential reaches the job with.
  const reached = new Map<string, { client: string | null; vars: Set<string> }>();
  const reachOf = async (productId: string, job: string) => {
    const k = `${productId}:${job}`;
    let r = reached.get(k);
    if (!r) {
      const product = await getProduct(productId);
      const scoped = product ? await todoScopedVars(productId, job) : new Set<string>();
      // A job no credential can reach has none: its copies are all dropped.
      const vars = product ? (await credentialsForProductJob(productId, job as CredentialJob)).map((c) => c.envVar) : [];
      r = { client: product?.clientId ?? null, vars: new Set(vars.filter((v) => !scoped.has(v))) };
      reached.set(k, r);
    }
    return r;
  };
  out.push(...(await droppedClientCopies(written)));
  for (const [key, w] of written) {
    if (!isProductCopy(w)) continue;
    const r = await reachOf(w.product!, w.job!);
    if (r.client === w.client && r.vars.has(w.envVar!)) continue;
    out.push([key, w]);
  }
  const bearers = written.filter(([, w]) => w.throwawayGroup);
  if (bearers.length > 0) {
    const open = await openThrowawayGroups();
    for (const [key, w] of bearers) if (!open.has(w.throwawayGroup!) && (w.writtenAt ?? 0) <= now - BEARER_GRACE_MS) out.push([key, w]);
  }
  return out;
}

/** The copies of client credentials (AFK-11819) whose credential no longer reaches their job. */
async function droppedClientCopies(written: [string, Written][]): Promise<[string, Written][]> {
  const reach = new Map<string, Set<string>>();
  const out: [string, Written][] = [];
  for (const [key, w] of written.filter(([, w]) => isClientCopy(w))) {
    if (!reach.has(w.client)) reach.set(w.client, await clientCredentialReach(w.client));
    if (!reach.get(w.client)!.has(`${w.job}:${w.envVar}`)) out.push([key, w]);
  }
  return out;
}

/** How long a throwaway's bearer waits for its group's routes before the dropped sweep counts it: one egress tick. */
const BEARER_GRACE_MS = 10 * 60_000;

/**
 * The slots the orders drop, written empty and forgotten (AFK-7954), on the
 * egress sweep: the `gateway-writer` role only creates and updates, and a
 * `gateway/` mount that keeps one version (AFK-2974) keeps none of the key
 * once it is written over. An account's uses are read again just before its
 * slot is written, so a session spawned since keeps it. A record is
 * forgotten only once its write succeeds, and the first refusal stops the
 * tick, the rest kept for the next. On a hub with nowhere to write, the
 * records are forgotten alone, as a removed account's are. Returns the keys
 * cleared.
 */
export async function clearDroppedSlots(now = Date.now()): Promise<string[]> {
  let dropped: [string, Written][];
  try {
    dropped = await droppedSlots(now);
  } catch (e) {
    log.warn("gateway", `the slots the orders drop weren't read, so none was written empty: ${(e as Error).message}`);
    return [];
  }
  const writable = gatewayWritable();
  const cleared: string[] = [];
  for (const [key, w] of dropped) {
    // Its slot claimed from the re-checks to the forget (AFK-9370): a dispatch or a throwaway writing it again lands
    // wholly before, and is seen, or wholly after, and keeps its token and its record.
    const outcome = await holdingSlots([{ client: w.client, path: w.remoteKey }], async () => {
      if (!same((await writtenCredentials())[key], w)) return "kept";
      if (isAccountSlot(key, w) && (heldAccountSlots().get(w.client)?.has(w.account!) || (await accountLiveForClient(w.client, w.account!)))) return "kept";
      if (writable) {
        try {
          await writeForClient(w.client, [{ path: w.remoteKey, key, data: { value: "" } }]);
        } catch (e) {
          log.warn("gateway", `${key} wasn't written empty, so it and the slots after it wait for the next sweep: ${(e as Error).message}`);
          return "refused";
        }
      }
      return (await forgetIfSame(key, w)) ? "cleared" : "kept";
    });
    if (outcome === "refused") break;
    if (outcome === "cleared") cleared.push(key);
  }
  if (cleared.length > 0) log.info("gateway", `${writable ? "wrote empty and forgot" : "forgot"} the slots the orders no longer name: ${cleared.join(", ")}`);
  return cleared;
}

// ---------------------------------------------------------------------------
// The orders.

/** A cell's gateway orders: every client it serves, their products' entries, and the credentials written for them. */
export async function gatewayOrders(cellId: string): Promise<GatewayOrders> {
  const written = await writtenCredentials();
  const openGroups = await openThrowawayGroups();
  const revoked = await gatewayRevocations();
  const stored = await listEgressEntries();
  const storedClients = await listClientEgressEntries();
  const clients: GatewayClient[] = [];
  const credentials: GatewayCredential[] = [];
  // A cell whose gateway routes by account (AFK-2758) gets a slot per account
  // its clients' pools hold and their live sessions run on.
  const cell = await getCell(cellId);
  const byAccount = takesAccountSlots(cell);
  // And signs Bedrock by account (AFK-3059): a Bedrock account's slot is its runtime host's, signed with its own credential.
  const bedrockByAccount = takesBedrockSlots(cell);
  // And signs through IAM Roles Anywhere (AFK-2634), with the hour its agent trades a certificate for (AFK-3892).
  const rolesAnywhere = takesRolesAnywhere(cell);
  // And puts a Kiro account's key in by account (AFK-6740): a Kiro account's slot is its two hosts'.
  const kiroSlots = takesKiroSlots(cell);
  // And puts a Kiro account's sign-in in (AFK-8027), where it does that.
  const kiroSignIn = takesKiroSignIn(cell);
  // And reads packages and images from registries of its own (AFK-2149), in place of the public ones afk's base list names.
  const base = baseListFor(cellRegistries(cell));
  // And takes a key on each rule (AFK-9815): every source's GitHub rules are joined into one entry per host, and a
  // client's read uses reach its sessions, only there.
  const ruleKeys = takesRuleKeys(cell);
  const everyProduct = ruleKeys ? await listProducts() : [];
  // Each client's one pick (AFK-2754's per-client rule): its pool's, kept on
  // the slot's account while that has room. Where the whole pool is held, the
  // slot stays as it was written. On a cell that routes by account the slot
  // is frozen as last written, for the tokens minted before that, which name
  // no account: those sessions all ran on its account.
  const pools = await readPools();
  const uses = byAccount ? await slotUses(pools) : null;
  for (const c of await clientsOfCell(cellId)) {
    const ck = claudeKey(c.id);
    const account = byAccount ? null : pools.pickAt({ kind: "client", id: c.id }).account;
    const extra: EgressEntry[] = [];
    let model: GatewayClient["model"] = null;
    const recorded = written[ck];
    const claude =
      recorded && recorded.client === c.id
        ? account
          ? await currentClaudeSlot(c.id, account, recorded, rolesAnywhere)
          : recorded.provider
            ? await renewed(ck, recorded)
            : undefined
        : undefined;
    if (claude) {
      credentials.push(...slotCredentials(ck, claude));
      // The header is the provider's whose secret the slot holds (AFK-1571).
      const header = modelHeader(claude);
      if (header) model = { header, credential: ck };
      else if (claude.provider === "bedrock" && claude.region) {
        extra.push(bedrockEntry(claude.region, ck, claude));
      }
    }
    const ofClient = await listProductsForClient(c.id);
    // The client's read uses (AFK-9815), each as its fence leaves it now, for every session of the client but research,
    // evals and unreviewed code; and the join that gives each GitHub host one entry.
    // Each held to what it may write into the cell's config across the listeners the client's variants carry it in (AFK-10360).
    const ciOn = new Set<string>();
    if (ruleKeys) for (const p of ofClient) if ((await getSetting(ciSettingKey(p.id))) === "on") ciOn.add(p.id);
    const reads = ruleKeys ? readUseEntries(c.id, written, everyProduct, readListeners(ofClient.map((p) => p.id), ciOn, stored)) : [];
    if (ruleKeys) for (const [key, w] of Object.entries(written)) if (w.read && w.client === c.id) credentials.push({ key, client: c.id, remoteKey: w.remoteKey, property: w.property });
    const keyed = (entries: EgressEntry[]) => (ruleKeys ? joinHosts(entries, base, reads) : entries);
    // A slot per account the client's pools hold, its own and its products',
    // written here ahead of any session picked onto it, so none meets a slot
    // still syncing; and per account a live session still runs on. Each
    // under its own provider's header.
    const accounts: AccountModelRoute[] = [];
    const bedrock: AccountBedrockRoute[] = [];
    const kiro: AccountKiroRoute[] = [];
    if (uses) {
      const pooled = uses.pooled(c.id, ofClient.map((p) => p.id));
      for (const id of [...new Set([...pooled, ...(uses.live.get(c.id) ?? [])])].sort()) {
        const key = claudeAccountKey(c.id, id);
        const recorded = written[key]?.client === c.id && written[key]?.account === id ? written[key] : undefined;
        const at = pooled.has(id) ? pools.accounts.get(id) : undefined;
        const w = at ? await currentAccountSlot(c.id, at, recorded, bedrockByAccount, rolesAnywhere, kiroSlots, kiroSignIn) : recorded ? await renewed(key, recorded) : undefined;
        if (!w) continue;
        const header = modelHeader(w);
        if (header) accounts.push({ account: id, header, credential: key });
        else if (bedrockByAccount && w.provider === "bedrock" && w.region) {
          bedrock.push({ account: id, entry: bedrockEntry(w.region, key, w) });
        } else if (kiroSlots && w.provider === "kiro" && w.region) {
          // A sign-in's slot goes only to a cell whose gateway puts one in (AFK-8028), and only with a profile of Kiro's form.
          const signIn = w.kiroProfileArn !== undefined;
          if (signIn && (!kiroSignIn || !isKiroProfileArn(w.kiroProfileArn!))) continue;
          const telemetry = kiroTelemetryHost(w.region);
          kiro.push({
            account: id,
            entries: kiroEntries(w.region, key, w.kiroProfileArn),
            ...(telemetry ? { telemetry: { host: telemetry, credential: key, ...(signIn ? { signIn: true as const } : {}) } } : {}),
          });
        } else continue;
        credentials.push(...slotCredentials(key, w));
      }
    }
    const products: GatewayProduct[] = [];
    // The environments whose own entry still binds their driver token (AFK-10500): a record outliving its entry goes nowhere.
    const bound = boundEnvironmentHosts(stored);
    const ids = new Set(ofClient.map((p) => p.id));
    const siblings = (await getClient(c.id))?.productsApart ? [] : stored.filter((e) => ids.has(e.productId));
    // The client's own list (AFK-11819), for every product of the client, apart or not, and its own sessions.
    const ofList = await clientListOrders(c.id, written, storedClients, model);
    credentials.push(...ofList.credentials);
    for (const p of ofClient) {
      const entries: GivenEntry[] = productEntries(p.id, siblings, stored.filter((e) => e.productId === p.id), ofList.list);
      // A copy written before its credential named todos (AFK-1780) is dropped from the orders.
      const mine = Object.entries(written).filter(([, w]) => w.client === c.id && w.product === p.id);
      const scoped = await todoScopedCopies(p.id, mine);
      const ofProduct = mine.filter(([key]) => !scoped.has(key));
      // A pinned copy's driver token (AFK-3726) only while its copy stands with that holder.
      const drivers = ofProduct.some(([, w]) => w.session && !w.throwawayGroup && !w.proof && !w.stagingCluster && !w.azureReader) ? await copyDriversOf(p) : [];
      // A staging place's driver token (AFK-6584) only while that place stands as an afk hub's staging step's, and a
      // proof's lease of one (AFK-6794) only while that place stands and the lease hasn't lapsed. Every other staging
      // place is reached bare by the replay variant (AFK-11362), so the places are read whatever is written.
      const stagingPlaces = await stagingPlacesOf(p);
      const staging = stagingPlaces.filter((d) => d.hub);
      const proofs = ofProduct.filter(([, w]) => w.proof && proofStands(w, staging, revoked));
      // A staging cluster's read-only lease (AFK-7223) only while its cluster stands and the lease hasn't lapsed.
      const clusters = ofProduct.some(([, w]) => w.stagingCluster) ? await stagingClustersOf(p) : [];
      const reads = ofProduct.filter(([, w]) => w.stagingCluster && stagingClusterStands(w, clusters, revoked));
      // Azure's reader's hour (AFK-5537) only while it hasn't lapsed, on the subscription the hub still names.
      const reader = ofProduct.some(([, w]) => w.azureReader) ? currentAzureReader() : null;
      const azureReads = reader ? ofProduct.filter(([, w]) => w.azureReader && azureReaderStands(w, reader, revoked)) : [];
      // A throwaway's bearer (AFK-3162) only while its group's routes are open.
      const routes = await throwawayRoutesOf(c.id, p.id);
      const stands = (w: Written) => (w.throwawayGroup ? openGroups.has(w.throwawayGroup) : standsFor(drivers, w));
      for (const [key, w] of ofProduct) if (w.replay ? replayStands(staging, w) : w.proof ? proofs.some(([k]) => k === key) : w.stagingCluster ? reads.some(([k]) => k === key) : w.azureReader ? azureReads.some(([k]) => k === key) : w.session ? stands(w) : environmentDriverStands(bound, key, w)) credentials.push({ key, client: c.id, remoteKey: w.remoteKey, property: w.property });
      const ci = ciEntry(p.id, written[ciCredentialKey(c.id, p.id)], (await getSetting(ciSettingKey(p.id))) === "on");
      const jobs = [...new Set([...ofProduct.flatMap(([, w]) => (w.job ? [w.job] : [])), ...ofList.jobs])].sort();
      const forJob = (job: string | null): EgressEntry[] =>
        entries.map((e) => {
          // A client entry's own credentials only, from the client's copies (AFK-11819).
          if (e.client) return asEgress(e, ofList.inject(e.inject, job));
          const inject = (e.inject ?? [])
            .map((b) => {
              // The provider's header, never the entry's: a subscription's bearer goes in authorization, and an AWS
              // credential nowhere (AFK-1573).
              if (b.credential === CLAUDE_BINDING) return model;
              if (b.credential === ENVIRONMENT_BINDING) {
                // Only this product's own entry: a sibling's carries its rules, never its credentials.
                const key = e.productId === p.id ? environmentCredentialKey(c.id, p.id, e.host) : null;
                return key && written[key]?.environmentHost === e.host ? { header: b.header, credential: key } : null;
              }
              const key = job && !scoped.has(b.credential) ? productCredentialKey(c.id, p.id, job, b.credential, b.field) : null;
              return key && written[key] ? { header: b.header, credential: key } : null;
            })
            .filter((x): x is { header: string; credential: string } => x !== null);
          return asEgress(e, inject);
        });
      const unjoined = (job: string | null) => [...forJob(job), ...(ci ? [ci] : []), ...extra];
      const own = (job: string | null) => keyed(unjoined(job));
      products.push({ id: p.id, open: false, entries: own(null) });
      for (const job of jobs.filter(hasOwnVariant)) products.push({ id: p.id, job, open: false, entries: own(job) });
      products.push(researchVariant(p.id, extra));
      // Always present: an eval's token with no variant of its own would take the product's, injections and all.
      // And the go-ahead check's (AFK-10942), for the same reason.
      products.push(evalVariant(p.id, extra), goAheadVariant(p.id, extra));
      // Always present: a check's or a build's token with no variant of its own would take the product's, injections and all.
      for (const job of UNREVIEWED_JOBS) products.push(unreviewedVariant(p.id, job, false, forJob(null)));
      // Always present, for the same reason: a replay's pod meets its staging places signed in, and nothing else of the product's injected.
      const places = ofProduct.flatMap(([key, w]) => (w.replay && w.environmentHost && replayStands(staging, w) ? [{ host: w.environmentHost, credential: key }] : []));
      products.push(replayVariant(p.id, forJob(null), places, stagingPlaces.filter((d) => !d.hub)));
      // Each session holding a copy (AFK-3726): its job's entries and the copy's host, signed in, its live channel's
      // websocket upgrade let through (AFK-5085), and its design origin, read alone (AFK-13013). Written after
      // the product's own variant, so a gateway that reads no `session` keeps meeting that one.
      // And each session holding a throwaway's routes (AFK-3162): its hosts, as a copy's holder its copy's.
      const held = new Map<string, EgressEntry[]>(routes);
      // Each session holding a proof's lease (AFK-6794, `proof-driver.ts`): the staging place's host, read alone;
      // or, for a proof's steps (AFK-7224), by any method, its live channel's websocket upgrade let through.
      // A steps lease's fixture writer token (AFK-9602, `fixture-writer.ts`): api.github.com, its organization's repos written.
      for (const [key, w] of proofs) {
        const inject = [{ header: "authorization", credential: key }];
        held.set(w.session!, [
          ...(held.get(w.session!) ?? []),
          w.fixtureWriter
            ? fixtureWriterEntry(w.fixtureWriter, key)
            : w.steps
            ? { host: w.environmentHost!, mode: "inspect", upgrades: ["websocket"], inject }
            : { host: w.environmentHost!, mode: "inspect", rules: [{ methods: ["GET", "HEAD"] }], inject },
        ]);
      }
      // Each session holding a staging cluster's lease (AFK-7223, `staging-cluster.ts`): its API host against its own CA,
      // read alone, and the two self-reviews kubectl's can-i posts, which create nothing. No upgrade, so no exec,
      // attach or port-forward.
      for (const [key, w] of reads) {
        held.set(w.session!, [
          ...(held.get(w.session!) ?? []),
          {
            host: w.environmentHost!,
            ...(w.port ? { port: w.port } : {}),
            mode: "inspect",
            ...(w.upstreamCa ? { upstreamCa: w.upstreamCa } : {}),
            rules: [{ methods: ["GET", "HEAD"] }, ...SELF_REVIEW_PATHS.map((path) => ({ methods: ["POST"], path: `^${path.replace(/\./g, "\\.")}$` }))],
            inject: [{ header: "authorization", credential: key }],
          },
        ]);
      }
      // Each session holding Azure's reader (AFK-5537, `azure-reader.ts`): Resource Manager's host, GET and HEAD
      // under the subscription, and POST on its Cost Management query alone.
      for (const [key, w] of azureReads) {
        held.set(w.session!, [
          ...(held.get(w.session!) ?? []),
          { host: w.environmentHost!, mode: "inspect", rules: armRules(w.azureReader!), inject: [{ header: "authorization", credential: key }] },
        ]);
      }
      for (const d of drivers) {
        const key = environmentCredentialKey(c.id, p.id, d.host);
        if (!standsFor([d], written[key] ?? {})) continue;
        held.set(d.session, [...(held.get(d.session) ?? []), { host: d.host, mode: "inspect", upgrades: ["websocket"], inject: [{ header: "authorization", credential: key }] }]);
        // Its design origin (AFK-13013): read alone, with nothing put in, since a design's frame signs in to nothing.
        const designs = designHostOf(d.host);
        if (designs) held.set(d.session, [...held.get(d.session)!, { host: designs, mode: "inspect", rules: [{ methods: ["GET", "HEAD"] }] }]);
      }
      // Each click op's driver (AFK-10220): its own hosts and the model's route, closed to everything else; a
      // device-code run's (AFK-10223) its hosts alone.
      for (const d of await clickOpVariantsOf(p.id)) products.push({ id: p.id, session: d.session, open: false, closed: true, entries: [...(d.model ? extra : []), ...d.entries] });
      for (const [session, mine] of held) {
        const job = (await getSession(session).catch(() => null))?.job ?? null;
        // What the session holds stands alone for its host and port, as the gateway keeps one entry for each: a steps
        // lease's api.github.com in place of Reading CI's (AFK-9602), unless the gateway takes keys by rule.
        const taken = new Set(mine.map(hostPort));
        const theirs = unjoined(job && jobs.includes(job) ? job : null);
        // Joined, a lease's api.github.com rules go first beside Reading CI's and the read use's (AFK-9815).
        const entries = ruleKeys ? keyed([...theirs, ...mine]) : [...theirs.filter((e) => !taken.has(hostPort(e))), ...mine];
        products.push({ id: p.id, session, open: false, entries });
      }
    }
    // Sessions at the client itself, with no product: held to the base list, the client's own list (AFK-11819) and
    // its account's Bedrock host, as a product's are (AFK-1008), since a client-level exploration reads every product
    // in its client.
    products.push(...clientSessionVariants(c.id, ofList, (entries) => keyed([...entries, ...extra])));
    products.push(researchVariant(gatewayProductOf(c.id, null), extra));
    // A scan another product places under this client (AFK-1453) runs as a check at the client: nothing injected, its Bedrock host included.
    for (const job of UNREVIEWED_JOBS) products.push(unreviewedVariant(gatewayProductOf(c.id, null), job, false, []));
    clients.push({
      id: c.id,
      products: products.map((p) => openVariant(p, base)),
      model,
      ...(byAccount ? { accounts } : {}),
      ...(bedrockByAccount ? { bedrock, ...(claude ? { slot: ck } : {}) } : {}),
      ...(kiroSlots ? { kiro } : {}),
    });
  }
  return { publicKey: gatewayPublicKey(), revoked, ...(await killSwitchOrders()), base, clients, credentials };
}

/**
 * The kill switch's part of every cell's orders (AFK-1062): while it's
 * engaged the gateway refuses everything, and every token issued at or
 * before its last act (engaged or released) is refused for as long as a
 * token could outlive it, so a session that ignored the stop holds nothing
 * that works after release either. Nothing at all where it was never used.
 */
export async function killSwitchOrders(now = Date.now()): Promise<Pick<GatewayOrders, "revokedBefore" | "stopped">> {
  const last = await latestAct();
  if (!last) return {};
  const at = Math.floor(Date.parse(last.at) / 1000);
  const out: Pick<GatewayOrders, "revokedBefore" | "stopped"> = {};
  if (at > Math.floor(now / 1000) - GATEWAY_TOKEN_TTL_S) out.revokedBefore = at;
  if (last.act === "engage") out.stopped = true;
  return out;
}

const hostPort = (e: Pick<EgressEntry, "host" | "port">) => `${e.host.toLowerCase()}:${e.port ?? 443}`;

/** A job whose sessions have a variant of their own: research, evals, replays, the go-ahead check and unreviewed jobs have theirs apart. */
function hasOwnVariant(job: string): boolean {
  return !variantsApart().includes(job);
}

/** The jobs whose variants are written apart, each always present: research, evals, replays, the go-ahead check and the unreviewed jobs. */
const variantsApart = (): readonly string[] => [RESEARCH_JOB, EVAL_JOB, REPLAY_JOB, GO_AHEAD_JOB, ...UNREVIEWED_JOBS];

/** A client's own list as its orders give it (AFK-11819). */
type ClientListOrders = {
  list: ClientEgressEntryRecord[];
  /** The client's copies its credentials still reach, for the orders' credentials. */
  credentials: GatewayCredential[];
  /** The jobs the copies were written for: each gets a variant of its own, putting them in. */
  jobs: string[];
  /** What a client entry puts in for `job`'s sessions: the model's key, and the client's own copies, where written, never a product's. */
  inject: (bindings: CredentialBinding[] | undefined, job: string | null) => { header: string; credential: string }[];
};

async function clientListOrders(clientId: string, written: Record<string, Written>, stored: ClientEgressEntryRecord[], model: GatewayClient["model"]): Promise<ClientListOrders> {
  const copies = Object.entries(written).filter(([, w]) => isClientCopy(w) && w.client === clientId);
  const reach = await clientCredentialReach(clientId);
  const binding = (b: CredentialBinding, job: string | null) => {
    if (b.credential === CLAUDE_BINDING) return model;
    const key = job ? clientCredentialKey(clientId, job, b.credential, b.field) : null;
    return key && written[key] && reach.has(`${job}:${b.credential}`) ? { header: b.header, credential: key } : null;
  };
  return {
    list: stored.filter((e) => e.clientId === clientId),
    credentials: copies.filter(([, w]) => reach.has(`${w.job}:${w.envVar}`)).map(([key, w]) => ({ key, client: clientId, remoteKey: w.remoteKey, property: w.property })),
    jobs: [...new Set(copies.map(([, w]) => w.job!))].sort(),
    inject: (bindings, job) => (bindings ?? []).map((b) => binding(b, job)).filter((x) => x !== null),
  };
}

/** The variants for sessions at the client itself (AFK-11819): one with nothing of the client's put in, and one per job its copies were written for. */
function clientSessionVariants(clientId: string, ofList: ClientListOrders, keyed: (entries: EgressEntry[]) => EgressEntry[]): GatewayProduct[] {
  const id = gatewayProductOf(clientId, null);
  const forJob = (job: string | null) => keyed(ofList.list.map((e) => asEgress(e, ofList.inject(e.inject, job))));
  return [{ id, open: false, entries: forJob(null) }, ...ofList.jobs.filter(hasOwnVariant).map((job) => ({ id, job, open: false, entries: forJob(job) }))];
}

/** A stored entry as the gateway is told it, with what it puts in. */
function asEgress(e: Omit<EgressEntryRecord, "productId">, inject: { header: string; credential: string }[]): EgressEntry {
  const out: EgressEntry = { host: e.host, mode: e.mode };
  if (e.port !== 443) out.port = e.port;
  if (e.rules?.length) out.rules = e.rules;
  if (e.upgrades?.length) out.upgrades = e.upgrades;
  if (e.upstreamCa) out.upstreamCa = e.upstreamCa;
  return inject.length > 0 ? { ...out, inject } : out;
}

/** A record of a client credential's copy for its client's own list (AFK-11819, `writeGatewayCredentials`). */
function isClientCopy(w: Written): boolean {
  return !!w.clientCredential && !w.product && !!w.job && !!w.envVar;
}

/**
 * Each `job:VAR` a client's own credential reaches now (AFK-11819): a copy
 * of one that no longer does (deleted, its job taken off it, retired) is
 * dropped from the orders and written empty by the dropped sweep.
 */
async function clientCredentialReach(clientId: string): Promise<Set<string>> {
  return new Set((await listClientCredentials(clientId)).filter((c) => c.todos.length === 0 && !c.retiredAt).flatMap((c) => c.jobs.map((j) => `${j}:${c.envVar}`)));
}

/**
 * A client's read uses (AFK-9815) as the gateway's entries, from the keys
 * written for them (`read-token.ts`): each use's GitHub hosts or git host,
 * keyed on its scope, as the fence leaves it read from every product now. A
 * use whose whole owner another client holds first renders nothing, as does
 * one past what it may write across `listeners` (`readEntries`).
 */
export function readUseEntries(clientId: string, written: Record<string, Written>, products: Product[], listeners = 1): EgressEntry[] {
  const uses = new Map<string, { read: NonNullable<Written["read"]>; git?: string; api?: string }>();
  for (const [key, w] of Object.entries(written)) {
    if (!w.read || w.client !== clientId) continue;
    const at = uses.get(w.read.use) ?? { read: w.read };
    at[w.read.host] = key;
    uses.set(w.read.use, at);
  }
  const out: EgressEntry[] = [];
  for (const { read, git, api } of [...uses.values()].sort((a, b) => a.read.use.localeCompare(b.read.use))) {
    if (!git) continue;
    const source: ReadSource = { owner: read.owner, origin: read.origin, repos: read.repos, classic: read.classic, git, api: read.owner ? (api ?? null) : null };
    const fence = readFence(clientId, source, products);
    if (fence.whole) continue;
    out.push(...readEntries(source, fence.repos, listeners));
  }
  return out;
}

/**
 * A product's Reading CI rule, where it is on and its token has been
 * written: api.github.com inspected, with GET on its repos' Actions only.
 * Off, or with no token yet, api.github.com stays the base list's, read only.
 */
function ciEntry(productId: string, w: Written | undefined, on: boolean): EgressEntry | null {
  if (!on || !w?.ci?.length || w.product !== productId) return null;
  const repos: CiRepo[] = w.ci.map((r) => ({ owner: r.slice(0, r.indexOf("/")), repo: r.slice(r.indexOf("/") + 1) }));
  const spec = ciSpec(repos, ciCredentialKey(w.client, productId));
  return { host: "api.github.com", mode: "inspect", rules: spec.rules, inject: spec.inject!.map((b) => ({ header: b.header, credential: b.credential })) };
}
