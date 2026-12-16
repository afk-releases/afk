import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { caFetch } from "./ca-fetch";
import { isRealBoard } from "./session-name";
import { SECRETS_DIR } from "./repo-path";
import { log } from "./log";

/**
 * afk's way into OpenBao (AFK-643), the secret store in the hub's cluster.
 * `deploy/hub/openbao/board.py` says what lives there and which policy reads
 * what (AFK-5931).
 *
 * An instance is on OpenBao when it is told so: `AFK_OPENBAO` names its
 * `openbao.json` ({ addr, scope, key, ca? }), or it finds `openbao.json` in
 * afk's secrets directory. On a hub that file is the server's own making (`openbao-hub.ts`,
 * AFK-2005), with `ca` naming the hub's internal CA. Anything else (a scratch server, a test) keeps the files
 * under `~/.afk`, as before.
 *
 * Identity is a JWT this server signs with its scope's private key, which
 * OpenBao checks against the public half: `kind: server` for itself, and
 * `kind: session` with the session's product, client and job for each
 * session, whose templated policy reads that product's and client's working
 * secrets for that job and nothing else. The key file is secret zero. On the
 * Mac anything running as the user can read it, so the fence between
 * sessions is real only once they run in pods (AFK-639).
 *
 * No database import, for the reason `account-token.ts` gives.
 */

export interface OpenBaoConfig {
  addr: string;
  /** `board` for the real board, `dev-<port>` for the integration tier. */
  scope: string;
  /** The path of the scope's RS256 signing key, a PEM file. */
  key: string;
  /** The path of the one CA OpenBao's certificate is checked against, where it serves TLS from a private CA (a hub's). */
  ca?: string;
}

/** A reference a row holds in place of a path: `openbao:<mount>/<path>`. */
export const REF_PREFIX = "openbao:";

export function isOpenBaoRef(ref: string): boolean {
  return ref.startsWith(REF_PREFIX);
}

/**
 * This process's OpenBao state, on `globalThis` (AFK-1982): the board loads
 * this module in several bundles at once, and a token the accounts route
 * writes must be the one the ready sweep's spawns read, as here-now.ts holds
 * its table. One process has one store, whichever copy of the module asks.
 */
interface BaoState {
  configOverride: OpenBaoConfig | null | undefined;
  /** `openbao.json` as the last awaited read found it, by the file it read (AFK-14248). */
  configRead: { file: string; config: OpenBaoConfig | null } | null;
  fetchOverride: typeof fetch | null;
  caFetches: Map<string, typeof fetch>;
  signingKey: { file: string; key: KeyObject } | null;
  serverToken: { token: string; until: number } | null;
  own: Map<string, Record<string, string>>;
  ownLoaded: boolean;
  ownLoading: Promise<void> | null;
}

const g = globalThis as unknown as { __afkOpenBao?: BaoState };

const state: BaoState = (g.__afkOpenBao ??= {
  configOverride: undefined,
  configRead: null,
  fetchOverride: null,
  caFetches: new Map(),
  signingKey: null,
  serverToken: null,
  own: new Map(),
  ownLoaded: false,
  ownLoading: null,
});

/** For tests: stand an instance on a config (or off, with null); undefined restores the default. */
export function setOpenBaoConfigForTests(config: OpenBaoConfig | null | undefined): void {
  state.configOverride = config;
  state.configRead = null;
  state.serverToken = null;
  state.signingKey = null;
}

/** The file that names this instance's OpenBao, or null where none can. */
function configFile(): string | null {
  return process.env.AFK_OPENBAO ?? (isRealBoard() ? path.join(/*turbopackIgnore: true*/ SECRETS_DIR, "openbao.json") : null);
}

function parseConfig(file: string, text: string): OpenBaoConfig {
  const raw = JSON.parse(text) as Partial<OpenBaoConfig>;
  if ([raw.addr, raw.scope, raw.key].some((v) => !v)) throw new Error(`${file} names no addr, scope and key`);
  return { addr: raw.addr!, scope: raw.scope!, key: raw.key!, ...(raw.ca ? { ca: raw.ca } : {}) };
}

/** A file's text, or null where there is none. */
async function textOrNone(file: string): Promise<string | null> {
  try {
    return await readFile(/*turbopackIgnore: true*/ file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** The scope's signing key, kept for the sign-in where it reads; one not made yet (a hub's first boot) is left for `ensureHubBoardKey`, which loads again. */
async function primeSigningKey(config: OpenBaoConfig): Promise<void> {
  if (state.signingKey?.file === config.key) return;
  const pem = await readFile(/*turbopackIgnore: true*/ config.key).catch(() => null);
  if (pem) state.signingKey = { file: config.key, key: createPrivateKey(pem) };
}

/**
 * This instance's OpenBao, or null for one that keeps its secrets in files.
 * A server answers from what {@link loadOpenBaoConfig} last read, since on a
 * hub the file is on the replicas' shared volume, where a new leader's first
 * synchronous call holds the thread for seconds (AFK-14248). Only a process
 * that never loaded it, a script or a test, reads the file here.
 */
export function openBaoConfig(): OpenBaoConfig | null {
  if (state.configOverride !== undefined) return state.configOverride;
  const file = configFile();
  if (!file) return null;
  if (state.configRead?.file === file) return state.configRead.config;
  if (!existsSync(/*turbopackIgnore: true*/ file)) return null;
  return parseConfig(file, readFileSync(/*turbopackIgnore: true*/ file, "utf8"));
}

/**
 * Reads `openbao.json`, and the signing key it names, through
 * `node:fs/promises` and keeps them for {@link openBaoConfig} and the
 * sign-in: at boot before the server leads or serves, after
 * this server writes the file, and on the OpenBao watch's tick, which
 * picks up within its period a file the other replica wrote while it led
 * (AFK-14248). A file that can't be read or parsed keeps the reading before,
 * and throws.
 */
export async function loadOpenBaoConfig(): Promise<OpenBaoConfig | null> {
  const file = configFile();
  if (!file) return null;
  const text = await textOrNone(file);
  const config = text === null ? null : parseConfig(file, text);
  state.configRead = { file, config };
  // The scope's signing key too, so the first sign-in reads no file with the thread held.
  if (config) await primeSigningKey(config);
  return config;
}

/** Whether this instance holds afk's own secrets (Claude tokens, the App key) in OpenBao. */
export function holdsAfkOwn(config = openBaoConfig()): boolean {
  return config?.scope === "board";
}

/** The working path one credential takes for one job. */
export function workingPath(scope: string, owner: { productId: string } | { clientId: string }, job: string, envVar: string): string {
  const who = "productId" in owner ? `products/${owner.productId}` : `clients/${owner.clientId}`;
  return `${scope}/${who}/${job}/${envVar}`;
}

/**
 * A credential row's reference: its working paths with the job left as
 * `{job}`, since a credential reaches several jobs and each job's copy sits
 * where that job's policy reads. One owner may hold a variable in several
 * rows, each for jobs no other has (AFK-4005), so `tag` follows a `#` to
 * tell their references apart; the copies' paths don't carry it, since no
 * two rows of a variable reach the same job.
 */
export function credentialRef(scope: string, owner: { productId: string } | { clientId: string }, envVar: string, tag?: string): string {
  return `${REF_PREFIX}working/${workingPath(scope, owner, "{job}", envVar)}${tag ? `#${tag}` : ""}`;
}

/** The KV path (under its mount) a credential's reference names for one job. */
export function refPathForJob(ref: string, job: string): string {
  const rest = ref.slice(REF_PREFIX.length).replace(/#[^/]*$/, "");
  if (!rest.startsWith("working/") || !rest.includes("/{job}/")) throw new Error(`${ref} is not a working reference`);
  return rest.slice("working/".length).replace("/{job}/", `/${job}/`);
}

export class OpenBaoError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

/** Why OpenBao cannot be used right now, worded for a session's status line. */
export function unreachable(config: OpenBaoConfig, why: string): OpenBaoError {
  return new OpenBaoError(
    `OpenBao at ${config.addr} is ${why}. It unseals itself as it starts; if it stays sealed, see "OpenBao" in afk's documents.`,
    null,
  );
}

/**
 * Whether an error, or the message a failed start kept of one, is OpenBao
 * being out, as `unreachable` words it, rather than anything OpenBao said
 * (AFK-768): what the alert poll skips a tick for and a failed wake waits on.
 */
export function isOpenBaoOutage(e: unknown): boolean {
  const message = typeof e === "string" ? e : e instanceof Error ? e.message : "";
  return /OpenBao at \S+ is (sealed|unreachable)/.test(message);
}

/** For tests: answer OpenBao's API from a fake. */
export function setOpenBaoFetchForTests(impl: typeof fetch | null): void {
  state.fetchOverride = impl;
}

/** Node's fetch, or one that trusts only the config's CA (a hub's internal one). */
function fetchFor(config: OpenBaoConfig): typeof fetch {
  if (state.fetchOverride) return state.fetchOverride;
  if (!config.ca) return (...args) => fetch(...args);
  let f = state.caFetches.get(config.ca);
  if (!f) state.caFetches.set(config.ca, (f = caFetch(readFileSync(/*turbopackIgnore: true*/ config.ca, "utf8"))));
  return f;
}

/** One API call. A 404 is null, anything else not 2xx throws with OpenBao's own reason. */
export async function bao<T = Record<string, unknown>>(
  method: string,
  apiPath: string,
  token: string | null,
  body?: unknown,
  config: OpenBaoConfig | null = openBaoConfig(),
): Promise<T | null> {
  if (!config) throw new Error("this afk is not on OpenBao");
  let res: Response;
  try {
    res = await fetchFor(config)(`${config.addr}/v1/${apiPath}`, {
      method,
      headers: { ...(token ? { "X-Vault-Token": token } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw unreachable(config, "unreachable");
  }
  if (res.status === 404) return null;
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 503) throw unreachable(config, "sealed");
    let reason = text.slice(0, 200);
    try {
      reason = (JSON.parse(text) as { errors?: string[] }).errors?.join("; ") ?? reason;
    } catch {}
    throw new OpenBaoError(`${method} ${apiPath}: ${res.status} ${reason}`, res.status);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

// ------------------------------------------------------------------ identity

function keyFor(config: OpenBaoConfig): KeyObject {
  if (state.signingKey?.file !== config.key) state.signingKey = { file: config.key, key: createPrivateKey(readFileSync(/*turbopackIgnore: true*/ config.key)) };
  return state.signingKey.key;
}

/** A JWT for OpenBao's `jwt-<scope>` mount, signed with the scope's key, good for five minutes. */
export function signJwt(config: OpenBaoConfig, claims: Record<string, string>): string {
  const now = Math.floor(Date.now() / 1000);
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({ iss: "afk", aud: "openbao", iat: now, exp: now + 300, ...claims })}`;
  return `${body}.${createSign("RSA-SHA256").update(body).sign(keyFor(config)).toString("base64url")}`;
}

interface LoginAuth {
  auth: { client_token: string; lease_duration: number };
}

async function login(config: OpenBaoConfig, role: string, claims: Record<string, string>) {
  const res = await bao<LoginAuth>("POST", `auth/jwt-${config.scope}/login`, null, { role, jwt: signJwt(config, claims) }, config);
  if (!res) throw new OpenBaoError(`auth/jwt-${config.scope} is not mounted`, 404);
  return res.auth;
}

/** This server's own token, renewed by logging in again a minute before it lapses. */
export async function serverLogin(config = openBaoConfig()): Promise<string> {
  if (!config) throw new Error("this afk is not on OpenBao");
  if (state.serverToken && state.serverToken.until > Date.now()) return state.serverToken.token;
  const auth = await login(config, "server", { sub: "afk-server", kind: "server" });
  state.serverToken = { token: auth.client_token, until: Date.now() + Math.max(auth.lease_duration - 60, 30) * 1000 };
  return auth.client_token;
}

export interface SessionIdentity {
  /** The session's id, or a name for afk acting as one (the alert poll). */
  sub: string;
  productId: string;
  clientId: string;
  job: string;
}

/**
 * The entity alias a session login lands on. The policy reads the alias's
 * metadata at request time and each login overwrites it, so two logins share
 * an alias only where every field the policy templates on is the same: a
 * client-owned read (product "") and a product-owned one (client "") get
 * entities of their own, never one another's (AFK-2405).
 */
export function sessionAlias(identity: Pick<SessionIdentity, "productId" | "clientId" | "job">): string {
  return `p:${identity.productId}/c:${identity.clientId}/${identity.job}`;
}

/**
 * A token for one session's identity: read on its product's and client's
 * working secrets for its job. Periodic, so it lasts while it is renewed.
 */
export async function sessionLogin(identity: SessionIdentity, config = openBaoConfig()): Promise<{ token: string; period: number }> {
  if (!config) throw new Error("this afk is not on OpenBao");
  const auth = await login(config, "session", {
    sub: identity.sub,
    kind: "session",
    alias: sessionAlias(identity),
    product: identity.productId,
    client: identity.clientId,
    job: identity.job,
  });
  return { token: auth.client_token, period: auth.lease_duration };
}

// ------------------------------------------------------------------- KV v2

/** A secret's fields, or null where there is none. */
export async function kvRead(token: string, mount: string, kvPath: string, config = openBaoConfig()): Promise<Record<string, string> | null> {
  const res = await bao<{ data: { data: Record<string, string> } }>("GET", `${mount}/data/${kvPath}`, token, undefined, config);
  return res?.data.data ?? null;
}

/**
 * Write a secret's fields. `cas: 0` writes only where the path has no
 * version yet, which OpenBao checks in the write itself (AFK-2274): a
 * refused write is an {@link OpenBaoError} with status 400.
 */
export async function kvWrite(token: string, mount: string, kvPath: string, data: Record<string, string>, config = openBaoConfig(), options?: { cas?: number }): Promise<void> {
  await bao("POST", `${mount}/data/${kvPath}`, token, options?.cas === undefined ? { data } : { data, options: { cas: options.cas } }, config);
}

/** Every version and the metadata: the secret is gone. */
export async function kvDelete(token: string, mount: string, kvPath: string, config = openBaoConfig()): Promise<void> {
  await bao("DELETE", `${mount}/metadata/${kvPath}`, token, undefined, config);
}

/** The keys directly under a folder. */
export async function kvList(token: string, mount: string, folder: string, config = openBaoConfig()): Promise<string[]> {
  const res = await bao<{ data: { keys: string[] } }>("LIST", `${mount}/metadata/${folder.replace(/\/?$/, "/")}`, token, undefined, config);
  return res?.data.keys ?? [];
}

/** Every secret under a folder, each with every version and its metadata: how many it removed. */
export async function kvDeleteTree(token: string, mount: string, folder: string, config = openBaoConfig()): Promise<number> {
  const base = folder.replace(/\/?$/, "/");
  let removed = 0;
  for (const key of await kvList(token, mount, base, config)) {
    if (key.endsWith("/")) removed += await kvDeleteTree(token, mount, base + key, config);
    else {
      await kvDelete(token, mount, base + key, config);
      removed++;
    }
  }
  return removed;
}

/**
 * A tier's reseed (AFK-946): every credential copy under its own scope's
 * `working/dev-<port>/`, which the rows it drops were the only things
 * pointing at. Refused before any request unless the config's scope is that
 * very tier's, so the real board's scope, or another tier's, is never
 * cleared; the server's own policy reaches no other scope besides.
 */
export async function clearWorkingScope(config: OpenBaoConfig | null, port: string | undefined): Promise<number> {
  const tier = tierScope(config, port);
  return kvDeleteTree(await serverLogin(tier), "working", tier.scope, tier);
}

/**
 * A tier's reseed (AFK-1012): every delivery copy under its own scope's
 * `delivery/dev-<port>/clients/`, which the ops manager's tools wrote for
 * clients the reseed drops. The same refusal as `clearWorkingScope`, and
 * only a tier's server was given the delete there, on the M5 (AFK-1012).
 * `board.py`'s board policy deletes one only for a person's Remove
 * (AFK-8310), and this refuses the board's scope, so a reseed never clears
 * the board's identities.
 */
export async function clearDeliveryScope(config: OpenBaoConfig | null, port: string | undefined): Promise<number> {
  const tier = tierScope(config, port);
  return kvDeleteTree(await serverLogin(tier), "delivery", `${tier.scope}/clients`, tier);
}

/** The config, where it is the tier on this port's own; refused otherwise, before any request. */
function tierScope(config: OpenBaoConfig | null, port: string | undefined): OpenBaoConfig {
  if (!config) throw new Error("this afk is not on OpenBao");
  if (!port || !/^\d+$/.test(port) || config.scope !== `dev-${port}`) {
    throw new Error(`refusing to clear scope ${config.scope}: only the tier on this port's own (dev-${port ?? "?"})`);
  }
  return config;
}

// ------------------------------------------------------------- afk's own

/**
 * afk's own secrets, held in memory (AFK-630, 10 Oct): Claude account tokens
 * are read at every spawn and classifier call, synchronously, so a round
 * trip each time is not affordable. Loaded at boot, retried until OpenBao
 * answers, and written through on every change, so a replaced token takes
 * effect on the next spawn as it did from a file — in every copy of this
 * module, since the map is the process's one `state.own`.
 */

/** The folders under afk/ held in memory. `siem` is the SIEM export's sinks' credentials (AFK-1061), `metrics` the health metrics' collector's (AFK-2223). */
const OWN_FOLDERS = ["accounts", "app", "issuer", "siem", "metrics"];

async function loadOwn(config: OpenBaoConfig): Promise<void> {
  const token = await serverLogin(config);
  const next = new Map<string, Record<string, string>>();
  for (const folder of OWN_FOLDERS) {
    for (const name of await kvList(token, "afk", folder, config)) {
      if (name.endsWith("/")) continue;
      const data = await kvRead(token, "afk", `${folder}/${name}`, config);
      if (data) next.set(`afk/${folder}/${name}`, data);
    }
  }
  state.own.clear();
  for (const [k, v] of next) state.own.set(k, v);
  state.ownLoaded = true;
}

/**
 * Load afk's own secrets, retrying every ten seconds while OpenBao is sealed
 * or down. Resolves once loaded; a no-op where this instance holds none.
 */
export function startAfkOwnSecrets(config = openBaoConfig()): Promise<void> {
  if (!config || !holdsAfkOwn(config)) return Promise.resolve();
  state.ownLoading ??= (async () => {
    for (;;) {
      try {
        await loadOwn(config);
        log.info("openbao", `afk's own secrets loaded from OpenBao (${state.own.size})`);
        return;
      } catch (e) {
        log.error("openbao", `afk's own secrets could not be loaded yet: ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, 10_000));
      }
    }
  })();
  return state.ownLoading;
}

/** Wait up to `ms` for afk's own secrets: what a spawn does while OpenBao is sealed. */
export async function afkOwnReady(ms = 60_000, config = openBaoConfig()): Promise<void> {
  if (!config || !holdsAfkOwn(config) || state.ownLoaded) return;
  const loading = startAfkOwnSecrets(config);
  const timedOut = await Promise.race([loading.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), ms))]);
  if (timedOut) throw unreachable(config, "sealed or unreachable, so afk's own secrets are not loaded");
}

/** One of afk's own secrets by reference (`openbao:afk/<path>`), from memory. Throws while they are not loaded. */
export function afkOwnSecret(ref: string, config = openBaoConfig()): Record<string, string> | null {
  if (!config) throw new Error(`${ref} is in OpenBao, and this afk is not on OpenBao`);
  if (!state.ownLoaded) throw unreachable(config, "sealed or unreachable, so afk's own secrets are not loaded");
  return state.own.get(ref.slice(REF_PREFIX.length)) ?? null;
}

/** Every secret of afk's own held in memory, by path: what a read of history takes out of transcripts (AFK-994). */
export function afkOwnSecrets(): [path: string, data: Record<string, string>][] {
  return [...state.own.entries()];
}

/** Write one of afk's own secrets through to OpenBao and memory. */
export async function writeAfkOwn(kvPath: string, data: Record<string, string>, config = openBaoConfig()): Promise<string> {
  if (!config) throw new Error("this afk is not on OpenBao");
  await kvWrite(await serverLogin(config), "afk", kvPath, data, config);
  state.own.set(`afk/${kvPath}`, data);
  return `${REF_PREFIX}afk/${kvPath}`;
}

export async function deleteAfkOwn(ref: string, config = openBaoConfig()): Promise<void> {
  if (!config) throw new Error("this afk is not on OpenBao");
  const kvPath = ref.slice(`${REF_PREFIX}afk/`.length);
  await kvDelete(await serverLogin(config), "afk", kvPath, config);
  state.own.delete(`afk/${kvPath}`);
}

/** Whether afk/<path> is free, from memory: the account route picks a name with it. */
export function afkOwnTaken(kvPath: string): boolean {
  return state.own.has(`afk/${kvPath}`);
}

/** For tests: forget what was loaded. */
export function resetAfkOwnForTests(entries?: Record<string, Record<string, string>>): void {
  state.own.clear();
  for (const [k, v] of Object.entries(entries ?? {})) state.own.set(k, v);
  state.ownLoaded = entries !== undefined;
  state.ownLoading = null;
}
