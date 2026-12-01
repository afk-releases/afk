import type { Product } from "../domain/products";
import { isPlatformProduct } from "../history/reach";
import { kube } from "../cells/kube";
import { onHub } from "../hub";
import { gatewayRevocations } from "./revocations";
import { gatewayWritable, writeForClient } from "./writer";
import { azureReaderCredentialKey, azureReaderCredentialRemote, clearWritten, holdingSlots, recordWritten, writtenCredentials, type Written } from "./written";
import { log } from "../log";

/**
 * Azure's reader (AFK-5537, the Ops policy's *Cloud identities and guards*):
 * how afk's ops manager reads Dev Squad's subscription, its activity log, its
 * quotas and its month-to-date cost, with no person and no secret.
 *
 * - **A managed identity with no secret.** Azure's tenant root makes it, with
 *   one federated credential on the hub's cluster's issuer for ServiceAccount
 *   `afk-azure-reader`, which no pod runs as (the hub chart's
 *   `azureReader`), and its delivered root gives it Reader on the
 *   subscription alone. The chart lets the hub's server create that
 *   account's tokens and nothing else, and hands it the tenant, the
 *   identity's client id and the subscription, so none of them is in this
 *   code.
 * - **The session leases it** with `azure_reads`, which refuses every job
 *   but the ops manager and every product but afk. The hub creates the
 *   account's token by TokenRequest for Entra's audience, trades it at
 *   Entra for a token for Azure Resource Manager, and writes that for the
 *   client's cells under a key of that session's. The trade asks for no
 *   claims, so Entra gives no continuous-access token of a day or more, and
 *   the hub's log names the lifetime Entra gave in seconds (AFK-9480): Azure
 *   accepts the token until then, whenever the lease lapses.
 * - **The gateway puts it in for that session alone**: the orders give the
 *   session a variant of its own naming `management.azure.com`, inspected,
 *   GET and HEAD under the subscription, and POST on its Cost Management
 *   query alone, which reads. No allow-list entry names the host.
 * - **The session holds nothing**, and sends its requests through its proxy
 *   as it reaches anything else; the gateway sets the authorization header.
 * - **It lapses** an hour after it was leased, or once the session's pod
 *   leaves Running, as a staging cluster's read does (`staging-cluster.ts`).
 *   The egress sweep forgets what has lapsed.
 */

/** Azure Resource Manager's host, the one the lease is put in on. */
export const ARM_HOST = "management.azure.com";

/** What the token is asked for: Azure Resource Manager. */
const ARM_SCOPE = "https://management.azure.com/.default";

/** The audience Entra takes a federated token for. */
const EXCHANGE_AUDIENCE = "api://AzureADTokenExchange";

/** How long a lease lasts: an hour. The account's own token lasts only as long as the trade needs. */
export const AZURE_READER_TTL_S = 60 * 60;
const ACCOUNT_TOKEN_TTL_S = 10 * 60;

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const K8S_NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/** The reader as the hub chart names it: its tenant, its client id, the subscription it reads, and the account it is federated to. */
export interface AzureReader {
  tenantId: string;
  clientId: string;
  subscriptionId: string;
  namespace: string;
  serviceAccount: string;
}

/** What a lease answers: the subscription, the host, and when it lapses. */
export interface AzureReaderLease {
  subscriptionId: string;
  host: string;
  expiresAt: string;
}

/** What a lease calls out to, swapped in tests. */
interface Deps {
  /** The reader, from the hub chart's environment; why not, where it names none or names it wrong. */
  reader: () => AzureReader | string;
  /** POST a TokenRequest for the account, for Entra's audience; answers the token. */
  accountToken: (r: AzureReader, expirationSeconds: number) => Promise<string>;
  /** POST to Entra's token endpoint. */
  fetch: typeof fetch;
}

/** The reader the hub chart names (`azureReader`), or why there is none. */
export function readerFromEnv(env: Record<string, string | undefined> = process.env): AzureReader | string {
  const tenantId = env.AFK_AZURE_READER_TENANT_ID?.trim() ?? "";
  const clientId = env.AFK_AZURE_READER_CLIENT_ID?.trim() ?? "";
  const subscriptionId = env.AFK_AZURE_READER_SUBSCRIPTION_ID?.trim() ?? "";
  const [namespace = "", serviceAccount = "", ...rest] = (env.AFK_AZURE_READER_ACCOUNT?.trim() ?? "").split("/");
  if (!tenantId && !clientId && !subscriptionId) return "this hub's chart names no Azure reader (azureReader)";
  if (![tenantId, clientId, subscriptionId].every((id) => GUID.test(id))) return "this hub's chart names an Azure reader whose tenant, client or subscription isn't a GUID";
  if (rest.length || !K8S_NAME.test(namespace) || !K8S_NAME.test(serviceAccount)) return "this hub's chart names no ServiceAccount for its Azure reader";
  return { tenantId, clientId, subscriptionId, namespace, serviceAccount };
}

async function accountTokenRequest(r: AzureReader, expirationSeconds: number): Promise<string> {
  const answer = await kube().create(`/api/v1/namespaces/${r.namespace}/serviceaccounts/${r.serviceAccount}/token`, {
    apiVersion: "authentication.k8s.io/v1",
    kind: "TokenRequest",
    spec: { audiences: [EXCHANGE_AUDIENCE], expirationSeconds },
  });
  const token = (answer.status as { token?: unknown } | undefined)?.token;
  if (typeof token !== "string" || !token) throw new Error("the cluster answered the reader's TokenRequest with no token");
  return token;
}

const DEPS: Deps = { reader: () => readerFromEnv(), accountToken: accountTokenRequest, fetch: (...a) => fetch(...a) };
const deps: Deps = { ...DEPS };

export function setAzureReaderDeps(over: Partial<Deps> | null): void {
  Object.assign(deps, over ?? DEPS);
}

/** What a trade answers: the token, and the seconds Entra says it lasts, null where it names none. */
export interface ArmToken {
  token: string;
  lifetimeS: number | null;
}

/** The account's token traded at Entra for a token for Azure Resource Manager. */
export async function armToken(r: AzureReader, assertion: string): Promise<ArmToken> {
  const url = `https://login.microsoftonline.com/${r.tenantId}/oauth2/v2.0/token`;
  const body = new URLSearchParams({
    client_id: r.clientId,
    scope: ARM_SCOPE,
    grant_type: "client_credentials",
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: assertion,
  });
  const res = await deps.fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString(), signal: AbortSignal.timeout(30_000) });
  const got = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: unknown; error?: string; error_description?: string };
  if (!res.ok || !got.access_token) throw new Error(`Entra refused the reader's trade (${res.status}): ${`${got.error ?? ""} ${(got.error_description ?? "").split("\n")[0]}`.trim()}`);
  const lifetimeS = Number(got.expires_in);
  return { token: got.access_token, lifetimeS: got.expires_in != null && Number.isFinite(lifetimeS) ? Math.round(lifetimeS) : null };
}

/**
 * The rules the session's variant holds `management.azure.com` to: GET and
 * HEAD on the subscription and what is under it, and POST on its Cost
 * Management query alone. A path segment of `.` or `..`, or any `%`, is
 * refused, so no path the gateway passes reads as another scope once Azure
 * resolves it. Envoy matches a path without its query.
 */
export function armRules(subscriptionId: string): { methods: string[]; path: string }[] {
  const sub = `/subscriptions/${subscriptionId.toLowerCase()}`;
  const segment = "(?:[^/%.][^/%]*|\\.[^/%.][^/%]*|\\.\\.[^/%]+)";
  return [
    { methods: ["GET", "HEAD"], path: `^${sub}(?:/${segment})*/?$` },
    { methods: ["POST"], path: `^${sub}/providers/Microsoft\\.CostManagement/query$` },
  ];
}

/**
 * Lease `sessionId` an hour's read of Azure, as the reader; the caller has
 * checked the session is afk's ops manager. Leasing again trades afresh, so
 * a lease is renewed by asking again.
 */
export async function leaseAzureReader(product: Pick<Product, "id" | "clientId" | "slug" | "name">, sessionId: string, now = Date.now()): Promise<AzureReaderLease> {
  if (!onHub()) throw new Error("Azure's reader is leased on a hub, whose cells' gateways put its token in");
  if (!isPlatformProduct(product)) throw new Error(`Azure's reader is afk's own, and ${product.name} is not afk`);
  if (!gatewayWritable()) throw new Error("this AFK runs no cells, so no gateway puts the token in");
  const reader = deps.reader();
  if (typeof reader === "string") throw new Error(reader);
  const assertion = await deps.accountToken(reader, ACCOUNT_TOKEN_TTL_S).catch((e) => {
    throw new Error(`the cluster made no token for ${reader.namespace}/${reader.serviceAccount}: ${(e as Error).message}`);
  });
  const { token, lifetimeS } = await armToken(reader, assertion);
  const leasedAt = Math.floor(now / 1000);
  const key = azureReaderCredentialKey(product.clientId, product.id, sessionId);
  const remoteKey = azureReaderCredentialRemote(product.clientId, product.id, sessionId);
  // The slot claimed across its write and its record (AFK-9370), so a clear of it lands wholly before or after.
  await holdingSlots([{ client: product.clientId, path: remoteKey }], async () => {
    await writeForClient(product.clientId, [{ path: remoteKey, key, data: { value: `Bearer ${token}` } }]);
    await recordWritten(key, {
      client: product.clientId,
      remoteKey,
      property: "value",
      product: product.id,
      environmentHost: ARM_HOST,
      session: sessionId,
      azureReader: reader.subscriptionId,
      leasedAt,
    });
  });
  const expiresAt = new Date((leasedAt + AZURE_READER_TTL_S) * 1000).toISOString();
  const lifetime = lifetimeS === null ? "Entra named no lifetime for its token" : `Entra gave its token a lifetime of ${lifetimeS} s`;
  log.info("gateway", `session ${sessionId} leased Azure's reader on subscription ${reader.subscriptionId} until ${expiresAt}; ${lifetime}`, { tokenLifetimeS: lifetimeS });
  return { subscriptionId: reader.subscriptionId, host: ARM_HOST, expiresAt };
}

/** End `sessionId`'s lease on `product` now, its token written empty; whether there was one. A refused write keeps the lease, which stands until it lapses, and throws. */
export async function endAzureReaderLease(product: Pick<Product, "id" | "clientId">, sessionId: string): Promise<boolean> {
  const key = azureReaderCredentialKey(product.clientId, product.id, sessionId);
  const w = (await writtenCredentials())[key];
  if (!w?.azureReader) return false;
  await clearWritten([[key, w]], `session ${sessionId}'s lease of Azure's reader`);
  return true;
}

/**
 * Whether a written record is a reader's lease that still stands: leased by
 * a session under an hour ago, after that session's last revocation, on the
 * subscription the hub's chart still names.
 */
export function azureReaderStands(w: Pick<Written, "azureReader" | "session" | "leasedAt">, reader: AzureReader | string, revoked: Record<string, number>, now = Date.now()): boolean {
  if (!w.azureReader || !w.session || !w.leasedAt || typeof reader === "string") return false;
  if (Math.floor(now / 1000) >= w.leasedAt + AZURE_READER_TTL_S) return false;
  if ((revoked[w.session] ?? -1) >= w.leasedAt) return false;
  return w.azureReader === reader.subscriptionId;
}

/** The reader the hub names now, for the orders and the sweep. */
export function currentAzureReader(): AzureReader | string {
  return deps.reader();
}

/** Every lease that has lapsed, written empty and forgotten. The egress sweep's. */
export async function forgetLapsedAzureReaderLeases(now = Date.now()): Promise<void> {
  const leases = Object.entries(await writtenCredentials()).filter(([, w]) => w.azureReader);
  if (leases.length === 0) return;
  const revoked = await gatewayRevocations(now);
  const reader = deps.reader();
  await clearWritten(leases.filter(([, w]) => !azureReaderStands(w, reader, revoked, now)), "lapsed leases of Azure's reader");
}
