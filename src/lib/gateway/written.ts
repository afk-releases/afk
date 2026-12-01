import { randomBytes } from "node:crypto";
import { getSetting, setSettingQuietly } from "../store/bound/settings";
import type { AccountProvider } from "../domain/clients";
import { cellsScope } from "../cells/openbao-jwt";
import { log } from "../log";
import { gatewayWritable, writeForClient } from "./writer";
import { ENVIRONMENT_BINDING } from "./allow-list";

/**
 * The gateway's credentials: the keys and paths each is written under, and
 * the record of what has been written, which the orders name. Below
 * `orders.ts` and the writers it reads (`copy-driver.ts`,
 * `environment-token.ts`, `throwaway-routes.ts`, `ci-token.ts`), so none of
 * them loads the orders back to record a write (AFK-5217).
 */

// ---------------------------------------------------------------------------
// Keys and paths.

const short = (id: string) => id.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) || "x";
const varKey = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, "-").slice(0, 60);

export function claudeKey(clientId: string): string {
  return `${short(clientId)}-claude`;
}

export function claudeRemote(clientId: string): string {
  return `${cellsScope()}/clients/${clientId}/claude`;
}

/**
 * One account's Claude slot for a client (AFK-2758), on a cell whose gateway
 * routes model calls by the account a session's token names.
 */
export function claudeAccountKey(clientId: string, accountId: string): string {
  return `${short(clientId)}-claude-${short(accountId)}`;
}

export function claudeAccountRemote(clientId: string, accountId: string): string {
  return `${cellsScope()}/clients/${clientId}/claude-accounts/${accountId}`;
}

const SLOT_VERSIONS = Symbol.for("afk.gateway.slot-versions");
type SlotVersionGlobal = typeof globalThis & { [SLOT_VERSIONS]?: Map<string, { value: string; version: string }> };
const slotVersions = () => ((globalThis as SlotVersionGlobal)[SLOT_VERSIONS] ??= new Map());

/**
 * A Kiro sign-in slot's version (AFK-11195): 16 random hex, minted for each new token of the account and held in
 * hub memory beside it, so it moves at a sign-in again, a renewal and a boot's first write, and stays put while the
 * token does. Nothing derived from the token, since the written record that keeps it is a settings row every
 * session's history read reaches (the Security lead, AFK-11195).
 */
export function slotVersion(accountId: string, value: string): string {
  const held = slotVersions().get(accountId);
  if (held?.value === value) return held.version;
  const version = randomBytes(8).toString("hex");
  slotVersions().set(accountId, { value, version });
  return version;
}

/**
 * A product credential's slot, or one field's of it (AFK-1933): a kubeconfig
 * reaching two clusters holds a token for each, injected on each cluster's
 * host, so each field is a slot of its own. A binding with no field keeps the
 * credential's own key.
 */
export function productCredentialKey(clientId: string, productId: string, job: string, envVar: string, field?: string): string {
  return `${short(clientId)}-${short(productId)}-${varKey(job)}-${varKey(envVar)}${field ? `--${varKey(field)}` : ""}`;
}

export function productCredentialRemote(clientId: string, productId: string, job: string, envVar: string, field?: string): string {
  return `${cellsScope()}/clients/${clientId}/products/${productId}/${job}/${envVar}${field ? `--${varKey(field)}` : ""}`;
}

/**
 * A client credential's slot for its client's own allow-list (AFK-11819), or
 * one field's of it: one per client and job, written from the client's own
 * credential, never a product's of the same name, so a client's entry puts
 * in nothing a product holds.
 */
export function clientCredentialKey(clientId: string, job: string, envVar: string, field?: string): string {
  return `${short(clientId)}-client-${varKey(job)}-${varKey(envVar)}${field ? `--${varKey(field)}` : ""}`;
}

export function clientCredentialRemote(clientId: string, job: string, envVar: string, field?: string): string {
  return `${cellsScope()}/clients/${clientId}/client-credentials/${job}/${envVar}${field ? `--${varKey(field)}` : ""}`;
}

/** An environment's driver token (AFK-1367), by its host: one per product and host, for every job but research. */
export function environmentCredentialKey(clientId: string, productId: string, host: string): string {
  return `${short(clientId)}-${short(productId)}-env-${varKey(host)}`;
}

export function environmentCredentialRemote(clientId: string, productId: string, host: string): string {
  return `${cellsScope()}/clients/${clientId}/products/${productId}/environments/${host}`;
}

/**
 * A proof's driver token (AFK-6794, `proof-driver.ts`), by the one session
 * that leased it and the second it leased it at: each lease a key of its own
 * (AFK-7658), so a gateway replica still holding the lease before it counts
 * as not yet serving this one, rather than putting in the token it replaced.
 */
export function proofCredentialKey(clientId: string, productId: string, sessionId: string, leasedAt: number): string {
  return `${short(clientId)}-${short(productId)}-proof-${sessionId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 32) || "x"}-${leasedAt.toString(36)}`;
}

export function proofCredentialRemote(clientId: string, productId: string, sessionId: string): string {
  return `${cellsScope()}/clients/${clientId}/products/${productId}/proofs/${sessionId}`;
}

/** The fixture writer App's token (AFK-9602, `fixture-writer.ts`), by the one session whose steps lease, leased at `leasedAt`, carries it. */
export function fixtureWriterCredentialKey(clientId: string, productId: string, sessionId: string, leasedAt: number): string {
  return `${short(clientId)}-${short(productId)}-fxw-${sessionId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 32) || "x"}-${leasedAt.toString(36)}`;
}

export function fixtureWriterCredentialRemote(clientId: string, productId: string, sessionId: string): string {
  return `${cellsScope()}/clients/${clientId}/products/${productId}/fixture-writer/${sessionId}`;
}

/** A staging cluster's read-only token (AFK-7223, `staging-cluster.ts`), by the one session that leased it. */
export function stagingClusterCredentialKey(clientId: string, productId: string, sessionId: string): string {
  return `${short(clientId)}-${short(productId)}-stgkube-${sessionId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 32) || "x"}`;
}

export function stagingClusterCredentialRemote(clientId: string, productId: string, sessionId: string): string {
  return `${cellsScope()}/clients/${clientId}/products/${productId}/staging-clusters/${sessionId}`;
}

/** Azure's reader's hour (AFK-5537, `azure-reader.ts`), by the one session that leased it. */
export function azureReaderCredentialKey(clientId: string, productId: string, sessionId: string): string {
  return `${short(clientId)}-${short(productId)}-azread-${sessionId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 32) || "x"}`;
}

export function azureReaderCredentialRemote(clientId: string, productId: string, sessionId: string): string {
  return `${cellsScope()}/clients/${clientId}/products/${productId}/azure-reader/${sessionId}`;
}

export function ciCredentialKey(clientId: string, productId: string): string {
  return `${short(clientId)}-${short(productId)}-ci-github`;
}

export function ciCredentialRemote(clientId: string, productId: string): string {
  return `${cellsScope()}/clients/${clientId}/products/${productId}/ci/github`;
}

/** A client's read use's key (AFK-9815, `read-token.ts`), by its connection and the host it goes in on: `git` or `api`. */
export function readCredentialKey(clientId: string, connectionId: string, host: "git" | "api"): string {
  return `${short(clientId)}-read-${connectionId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 32) || "x"}-${host}`;
}

export function readCredentialRemote(clientId: string, connectionId: string, host: "git" | "api"): string {
  return `${cellsScope()}/clients/${clientId}/reads/${connectionId}/${host}`;
}

// ---------------------------------------------------------------------------
// What has been written: the orders name only these.

export interface Written {
  client: string;
  remoteKey: string;
  property: string;
  /** For a product credential: whose, for which job, and its variable. */
  product?: string;
  job?: string;
  envVar?: string;
  /** For a client credential's copy, for its client's own allow-list (AFK-11819): with `job` and `envVar`, and no `product`. */
  clientCredential?: true;
  /** Reading CI's token (AFK-1006), and the repos it reads, as owner/name. */
  ci?: string[];
  /** An environment's driver token (AFK-1367): the host it is put in on. */
  environmentHost?: string;
  /** A pinned copy's driver token (AFK-3726), or a throwaway's bearer (AFK-3162): the one session it is put in for. */
  session?: string;
  /** A staging place's driver token (AFK-6584, `staging-driver.ts`): the staging target whose replays alone it is put in for. */
  replay?: string;
  /**
   * A proof's read-only driver token (AFK-6794, `proof-driver.ts`): the
   * staging target whose board `session` leased it for, and when, in
   * seconds. Put in for that session alone, until it ends or the lease lapses.
   */
  proof?: string;
  leasedAt?: number;
  /**
   * A staging cluster's read-only token (AFK-7223, `staging-cluster.ts`): the
   * staging target whose cluster `session` leased it for, at `leasedAt`, put
   * in on `environmentHost` (and `port` where it isn't 443), checked against
   * `upstreamCa` alone. For that session alone, until it ends or the lease lapses.
   */
  stagingCluster?: string;
  port?: number;
  upstreamCa?: string;
  /**
   * Azure's reader's hour (AFK-5537, `azure-reader.ts`): the subscription
   * `session` leased it on, at `leasedAt`, put in on `environmentHost`. For
   * that session alone, until it ends or the lease lapses.
   */
  azureReader?: string;
  /** Where the lease is a proof's steps (AFK-7224) rather than its reads: put in for any method. */
  steps?: true;
  /**
   * The fixture writer App's token (AFK-9602, `fixture-writer.ts`): the
   * organization it writes, put in on api.github.com for `session` while its
   * steps lease (the same `proof`, `environmentHost` and `leasedAt`) stands,
   * and when it was last minted, in ms.
   */
  fixtureWriter?: string;
  tokenAt?: number;
  /** A throwaway's bearer (AFK-3162, `throwaway-routes.ts`): the group whose routes name it, put in while they are open. */
  throwawayGroup?: string;
  /**
   * When a throwaway's bearer was recorded, in ms (AFK-9290): it is recorded
   * before its group's routes are written, so the dropped sweep counts it
   * only once it is older than a tick and its group isn't open.
   */
  writtenAt?: number;
  /**
   * For a client's Claude slot (AFK-1571), or one account's (AFK-2758): the account its secret is from,
   * that account's provider and a Bedrock account's region. The orders pick
   * the model listener's header from these, never from the client's account
   * as it is now, so a secret never goes out under another account's header.
   */
  account?: string;
  provider?: AccountProvider;
  region?: string;
  /** A Kiro sign-in slot's version (AFK-11195, `slotVersion`): written beside its value in the same write, and carried on the orders' credential. */
  version?: string;
  /**
   * A Bedrock account on IAM Roles Anywhere (AFK-2634): its slot holds a
   * certificate and its key, for the cell its client is in, and these name
   * what the gateway trades it with. `notAfter` is when the certificate
   * lapses, so the orders renew it first.
   */
  trust?: { trustAnchorArn: string; profileArn: string; roleArn: string };
  cell?: string;
  notAfter?: string;
  /**
   * A Kiro account on its holder's sign-in (AFK-8028): the profile Kiro's own list gave at sign-in, which the
   * gateway sets on every request the slot's access token goes in on. Absent on a key's slot.
   */
  kiroProfileArn?: string;
  /**
   * A client's read use's key (AFK-9815, `read-token.ts`): what it reaches, as
   * the orders render it for every session of the client (`read-entries.ts`),
   * and the host it goes in on. `tokenAt` is when an App's was minted.
   */
  read?: {
    use: string;
    connection: string;
    owner: string | null;
    origin: string;
    repos: string[] | "all";
    classic: boolean;
    host: "git" | "api";
  };
}

/**
 * Whether a record is an environment's own driver token, the one an entry
 * binding {@link ENVIRONMENT_BINDING} has the sweep mint: never a pinned
 * copy's (`session`) or a staging place's (`replay`), though both are written
 * under the same key, nor a proof's, a staging cluster's or Azure's reader's
 * lease, each of which stands by a rule of its own and no entry binds.
 */
export function isEnvironmentDriver(key: string, w: Written): boolean {
  if (!w.product || !w.environmentHost) return false;
  if (w.session || w.replay || w.proof || w.stagingCluster || w.azureReader || w.fixtureWriter || w.throwawayGroup) return false;
  return key === environmentCredentialKey(w.client, w.product, w.environmentHost);
}

/** The products and hosts whose own allow-list entry binds {@link ENVIRONMENT_BINDING}, keyed by `boundKey`. */
export function boundEnvironmentHosts(entries: { productId: string; host: string; inject?: { credential: string }[] | null }[]): Set<string> {
  return new Set(entries.filter((e) => (e.inject ?? []).some((b) => b.credential === ENVIRONMENT_BINDING)).map((e) => boundKey(e.productId, e.host)));
}

const boundKey = (productId: string, host: string) => `${productId}\n${host}`;

/**
 * Whether the orders may still name a record (AFK-10500): anything but an
 * environment's driver token, and that only while its own product's entry
 * on its host binds the token, so one whose entry is gone or changed goes
 * to no gateway, though it hasn't expired.
 */
export function environmentDriverStands(bound: Set<string>, key: string, w: Written): boolean {
  return !isEnvironmentDriver(key, w) || bound.has(boundKey(w.product!, w.environmentHost!));
}

const WRITTEN = "gateway_credentials";
const g = globalThis as unknown as { __afkGatewayWrites?: Promise<unknown>; __afkGatewaySlots?: Map<string, Promise<void>> };

async function readWritten(): Promise<Record<string, Written>> {
  try {
    return JSON.parse((await getSetting(WRITTEN)) ?? "{}") as Record<string, Written>;
  } catch {
    return {};
  }
}

/** One write at a time: two dispatches recording at once would each drop the other's. */
function serially<T>(fn: () => Promise<T>): Promise<T> {
  const next = (g.__afkGatewayWrites ?? Promise.resolve()).then(fn, fn);
  g.__afkGatewayWrites = next.catch(() => {});
  return next;
}

/** A slot of the gateway's: the client and the path its value is written at. */
export interface Slot {
  client: string;
  path: string;
}

/**
 * Run `fn` holding a claim on each slot (AFK-9370): a writer across its write
 * and its record, a clear across its judgement, its empty write and its
 * forget, so neither lands inside the other's steps. Claims are taken in one
 * order, so two holders of several never wait on each other, and never again
 * inside `fn`. On globalThis, since the sweeps' clocks and the tools run in
 * different bundles.
 */
export async function holdingSlots<T>(slots: Slot[], fn: () => Promise<T>): Promise<T> {
  const held = (g.__afkGatewaySlots ??= new Map());
  const ids = [...new Set(slots.map((s) => `${s.client}\0${s.path}`))].sort();
  const releases: (() => void)[] = [];
  try {
    for (const id of ids) {
      const before = held.get(id) ?? Promise.resolve();
      let release!: () => void;
      const mine = new Promise<void>((r) => (release = r));
      const tail = before.then(() => mine);
      held.set(id, tail);
      releases.push(() => {
        release();
        if (held.get(id) === tail) held.delete(id);
      });
      await before;
    }
    return await fn();
  } finally {
    for (const r of releases.reverse()) r();
  }
}

/** Every credential written for the gateway, by its key. */
export async function writtenCredentials(): Promise<Record<string, Written>> {
  return readWritten();
}

/** Whether a client has a read use's key written for GitHub (AFK-9815), so its pods' `gh` is given a stand-in. */
export async function readsGitHub(clientId: string): Promise<boolean> {
  return Object.values(await readWritten()).some((w) => w.client === clientId && !!w.read?.owner);
}

/** Record a credential written for the gateway, so the orders name it. */
export async function recordWritten(key: string, w: Written): Promise<void> {
  await record(key, w);
}

/** Forget credentials written for the gateway, so the orders name them no more: a pinned copy's that has ended (AFK-3726). */
export async function forgetWritten(keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  await serially(async () => {
    const all = await readWritten();
    if (!keys.some((k) => k in all)) return;
    for (const k of keys) delete all[k];
    await setSettingQuietly(WRITTEN, JSON.stringify(all));
  });
}

/**
 * Write each judged slot empty, then forget its record (AFK-9290), so a slot
 * the orders name no more leaves no token at its path: the `gateway-writer`
 * role only creates and updates, and a mount that keeps one version
 * (AFK-2974) keeps none of the key once it is written over. Each record is
 * judged as the caller read it: one renewed since under the same key is
 * neither written nor forgotten. A path a record outside these still names
 * (a proof lease's per-session path) is not written. A record is forgotten
 * only once its write succeeds; the first refusal throws, naming its key,
 * and keeps it and the rest. On a hub with nowhere to write, the records are
 * forgotten alone. `what` names them in the one line that says what went.
 */
export async function clearWritten(judged: [string, Written][], what: string): Promise<string[]> {
  if (judged.length === 0) return [];
  const writable = gatewayWritable();
  const cleared: string[] = [];
  const said = () => {
    if (cleared.length > 0) log.info("gateway", `${writable ? "wrote empty and forgot" : "forgot"} ${what}: ${cleared.join(", ")}`);
  };
  const keys = new Set(judged.map(([k]) => k));
  for (const [key, w] of judged) {
    // Its slot claimed from the re-read to the forget (AFK-9370), so a writer of the same path lands wholly before or after.
    const gone = await holdingSlots([{ client: w.client, path: w.remoteKey }], async () => {
      const all = await readWritten();
      if (!same(all[key], w)) return false;
      const shared = Object.entries(all).some(([k, o]) => !keys.has(k) && o.client === w.client && o.remoteKey === w.remoteKey);
      if (writable && !shared) {
        try {
          await writeForClient(w.client, [{ path: w.remoteKey, key, data: { value: "" } }]);
        } catch (e) {
          said();
          const line = `${key} wasn't written empty, so its record and those after it are kept: ${(e as Error).message}`;
          log.warn("gateway", line);
          throw new Error(line);
        }
      }
      return forgetIfSame(key, w);
    });
    if (gone) cleared.push(key);
  }
  said();
  return cleared;
}

/**
 * Whether a record is still the one judged. A sign-in slot's version (AFK-11195) is left out: it says which token
 * the slot holds, which a renewal moves under a drop's claim without making the slot another one.
 */
export const same = (a: Written | undefined, b: Written) => !!a && JSON.stringify(unversioned(a)) === JSON.stringify(unversioned(b));
const unversioned = ({ version: _, ...w }: Written) => w;

/** Forget `key` only while its record is still `w`; whether it was. */
export async function forgetIfSame(key: string, w: Written): Promise<boolean> {
  return serially(async () => {
    const all = await readWritten();
    if (!same(all[key], w)) return false;
    delete all[key];
    await setSettingQuietly(WRITTEN, JSON.stringify(all));
    return true;
  });
}

async function record(key: string, w: Written): Promise<void> {
  await serially(async () => {
    const all = await readWritten();
    if (JSON.stringify(all[key]) === JSON.stringify(w)) return;
    all[key] = w;
    await setSettingQuietly(WRITTEN, JSON.stringify(all));
  });
}
