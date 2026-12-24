import { parse as parseYaml } from "yaml";
import type { Product } from "../domain/products";
import type { DeliveryTarget, HelmTargetSpec } from "../domain/releases";
import { listDeliveryTargets } from "../store/bound/deliveries";
import { isPlatformProduct } from "../history/reach";
import { deliverySecretRef, readDeliverySecret } from "../delivery/secrets";
import { onHub } from "../hub";
import { GATEWAY_WAIT_MS } from "../cells/ask";
import { awaitLeaseCarried } from "./proof-driver";
import { gatewayRevocations } from "./revocations";
import { gatewayWritable, writeForClient } from "./writer";
import { clearWritten, holdingSlots, recordWritten, stagingClusterCredentialKey, stagingClusterCredentialRemote, writtenCredentials, type Written } from "./written";
import { log } from "../log";
import { STAGING_READER, tokenRequest, type Minter } from "./staging-mint";

/**
 * A staging cluster's read-only identity (AFK-7223, the Security standard's
 * *Staging, promotion and rollback*): how afk's ops manager and the Dos on
 * afk's own product read a staging cluster's state and logs, with no person.
 *
 * - **A `stg-hub-bundle` delivery makes it**, where the staging hub's hub.env
 *   says `AFK_STAGING_READER=true` (`deploy/cluster-base/staging-reader.yaml`):
 *   ServiceAccount `afk-stg-reader` in namespace `afk-stg-reader`, which may
 *   only get, list and watch the kinds that show state, and a minter that may
 *   only create its tokens. The minter's kubeconfig is the client's delivery
 *   secret `<context>-reader`, which only afk's server reads.
 * - **The session leases it** with `staging_cluster`, which refuses every job
 *   but the ops manager and a Do, and every product but afk. The cluster is
 *   the context of the product's staging `cluster-base` target, never a
 *   caller's word. The hub mints a two-hour token for the reader and writes it
 *   for the client's cells under a key of that session's.
 * - **The gateway puts it in for that session alone**: the orders give the
 *   session a variant of its own naming the cluster's API host, inspected
 *   against the cluster's own CA, GET and HEAD, and POST on the two
 *   self-review paths `kubectl auth can-i` asks, which create nothing. No
 *   allow-list entry names the host, and no upgrade passes, so exec, attach
 *   and port-forward are refused at the gateway as well as by the role.
 * - **The session holds a kubeconfig with no token**, as a mode-600 file in
 *   its pod, which `staging_cluster` hands it: the API's address, the
 *   gateway's CA and a placeholder the gateway overwrites. It answers once
 *   every replica of the cell's gateway carries the lease (AFK-12326), as a
 *   proof's lease does, so the first kubectl after it gets through.
 * - **It lapses** two hours after it was leased, or once the session's pod
 *   leaves Running, as a proof's driver does (`proof-driver.ts`). The egress
 *   sweep forgets what has lapsed.
 */

/** Who the bundle makes, minted for in `staging-mint.ts`. */
export { STAGING_READER };

/** How long a lease, and the token behind it, lasts: two hours, the standard's most. */
export const STAGING_CLUSTER_TTL_S = 2 * 60 * 60;

/** The self-reviews `kubectl auth can-i` posts: they answer what the caller may do, and create nothing. */
export const SELF_REVIEW_PATHS = [
  "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews",
  "/apis/authorization.k8s.io/v1/selfsubjectrulesreviews",
] as const;

/** A staging cluster a product's sessions may read: its target, the cluster's context, and the delivery secret its minter is kept in. */
export interface StagingCluster {
  target: string;
  context: string;
  secret: string;
}

/** What a lease answers: the cluster, its context and API server, and when it lapses. */
export interface StagingClusterLease {
  target: string;
  context: string;
  server: string;
  expiresAt: string;
}

/** What a lease calls out to, swapped in tests. */
interface Deps {
  /** POST a TokenRequest to the cluster; answers the token and when it lapses. */
  mint: (m: Minter, expirationSeconds: number) => Promise<{ token: string; expiresAt: string }>;
}
const DEPS: Deps = { mint: tokenRequest };
const deps: Deps = { ...DEPS };

export function setStagingClusterDeps(over: Partial<Deps> | null): void {
  Object.assign(deps, over ?? DEPS);
}

/**
 * The staging clusters of `product`: the context of each helm target on the
 * staging rung that installs the cluster-base bundle, as afk's own targets
 * declare it. None off a hub.
 */
export async function stagingClustersOf(product: Pick<Product, "id" | "clientId">): Promise<StagingCluster[]> {
  if (!onHub()) return [];
  return (await listDeliveryTargets(product.id)).flatMap((t) => stagingClusterOf(t, product.clientId) ?? []);
}

/**
 * The staging cluster one target of a product of `clientId` makes, or null:
 * a helm target on the staging rung that installs the cluster-base bundle,
 * whose minter is the client's delivery secret `<context>-reader`. What a
 * delivery secret's Remove reads too, since the target names that secret
 * only by its context (AFK-8310).
 */
export function stagingClusterOf(t: Pick<DeliveryTarget, "name" | "spec">, clientId: string): StagingCluster | null {
  const spec = t.spec as HelmTargetSpec & { place?: { rung?: string | null } | null };
  if (spec.kind !== "helm" || spec.place?.rung !== "staging" || !/^deploy\/cluster-base\/install\.sh(\s|$)/.test(spec.script)) return null;
  return { target: t.name, context: spec.context, secret: deliverySecretRef(clientId, `${spec.context}-reader`) };
}

/**
 * Lease `sessionId` a read of `product`'s staging cluster, `target` where it
 * names one; the caller has checked the session is the ops manager or a Do
 * on it. Leasing again mints a fresh token, so a lease is renewed by asking
 * again.
 */
export async function leaseStagingCluster(product: Pick<Product, "id" | "clientId" | "slug" | "name">, sessionId: string, target?: string, now = Date.now()): Promise<StagingClusterLease> {
  if (!onHub()) throw new Error("a staging cluster's read is leased on a hub, whose cells' gateways put its token in");
  if (!isPlatformProduct(product)) throw new Error(`a staging cluster's read is afk's own, and ${product.name} is not afk`);
  if (!gatewayWritable()) throw new Error("this AFK runs no cells, so no gateway puts the token in");
  const clusters = await stagingClustersOf(product);
  const cluster = target ? clusters.find((c) => c.target === target) : clusters[0];
  if (!cluster) {
    const named = clusters.map((c) => c.target).join(", ");
    throw new Error(target ? `${target} is none of ${product.name}'s staging clusters${named ? ` (${named})` : ""}` : `${product.name} has no staging target that installs the cluster-base bundle`);
  }
  const minter = await readMinter(cluster);
  const minted = await deps.mint(minter, STAGING_CLUSTER_TTL_S);
  const leasedAt = Math.floor(now / 1000);
  const lapses = Date.parse(minted.expiresAt);
  // A cluster that stretched the token past two hours (AKS's extended expiry) is refused rather than trusted to the gateway's lapse alone.
  if (!Number.isFinite(lapses) || lapses > (leasedAt + STAGING_CLUSTER_TTL_S + 300) * 1000) {
    throw new Error(`${cluster.context} answered a token lapsing at ${minted.expiresAt}, past the two hours asked for, so it is not used`);
  }
  const key = stagingClusterCredentialKey(product.clientId, product.id, sessionId);
  const remoteKey = stagingClusterCredentialRemote(product.clientId, product.id, sessionId);
  // The slot claimed across its write and its record (AFK-9370), so a clear of it lands wholly before or after.
  await holdingSlots([{ client: product.clientId, path: remoteKey }], async () => {
    await writeForClient(product.clientId, [{ path: remoteKey, key, data: { value: `Bearer ${minted.token}` } }]);
    await recordWritten(key, {
      client: product.clientId,
      remoteKey,
      property: "value",
      product: product.id,
      environmentHost: minter.host,
      ...(minter.port !== 443 ? { port: minter.port } : {}),
      upstreamCa: minter.ca,
      session: sessionId,
      stagingCluster: cluster.target,
      leasedAt,
    });
  });
  const expiresAt = new Date((leasedAt + STAGING_CLUSTER_TTL_S) * 1000).toISOString();
  log.info("gateway", `session ${sessionId} leased a read of ${cluster.context} (${cluster.target}) until ${expiresAt}`);
  return { target: cluster.target, context: cluster.context, server: minter.server, expiresAt };
}

/**
 * Wait until every replica of the gateway of the cell serving `product`'s
 * client carries `sessionId`'s lease, written before `since` (AFK-12326).
 * Null once it does, or where no cell's agent says what its replicas serve;
 * otherwise what it still waited on after `waitMs`.
 */
export function stagingClusterCarried(product: Pick<Product, "id" | "clientId">, sessionId: string, since: number, waitMs = GATEWAY_WAIT_MS): Promise<string[] | null> {
  return awaitLeaseCarried(product, sessionId, since, { waitMs, what: "staging cluster lease" });
}

/** End `sessionId`'s lease on `product` now, its token written empty; whether there was one. A refused write keeps the lease, which stands until it lapses, and throws. */
export async function endStagingClusterLease(product: Pick<Product, "id" | "clientId">, sessionId: string): Promise<boolean> {
  const key = stagingClusterCredentialKey(product.clientId, product.id, sessionId);
  const w = (await writtenCredentials())[key];
  if (!w?.stagingCluster) return false;
  await clearWritten([[key, w]], `session ${sessionId}'s staging cluster lease`);
  return true;
}

/**
 * Whether a written record is a staging cluster's lease that still stands:
 * leased by a session under two hours ago, after that session's last
 * revocation, for a staging cluster the product still declares.
 */
export function stagingClusterStands(w: Pick<Written, "stagingCluster" | "session" | "leasedAt">, clusters: StagingCluster[], revoked: Record<string, number>, now = Date.now()): boolean {
  if (!w.stagingCluster || !w.session || !w.leasedAt) return false;
  if (Math.floor(now / 1000) >= w.leasedAt + STAGING_CLUSTER_TTL_S) return false;
  if ((revoked[w.session] ?? -1) >= w.leasedAt) return false;
  return clusters.some((c) => c.target === w.stagingCluster);
}

/** Every lease that has lapsed, written empty and forgotten. The egress sweep's. */
export async function forgetLapsedStagingClusterLeases(now = Date.now()): Promise<void> {
  const leases = Object.entries(await writtenCredentials()).filter(([, w]) => w.stagingCluster && w.product);
  if (leases.length === 0) return;
  const revoked = await gatewayRevocations(now);
  const clusters = new Map<string, StagingCluster[]>();
  const gone: [string, Written][] = [];
  for (const [key, w] of leases) {
    if (!clusters.has(w.product!)) clusters.set(w.product!, await stagingClustersOf({ id: w.product!, clientId: w.client }));
    if (!stagingClusterStands(w, clusters.get(w.product!)!, revoked, now)) gone.push([key, w]);
  }
  await clearWritten(gone, "lapsed staging cluster leases");
}

/** The minter's kubeconfig, from the delivery secret: its one cluster's address and CA, and its token. */
async function readMinter(cluster: StagingCluster): Promise<Minter> {
  const data = await readDeliverySecret(cluster.secret).catch((e) => {
    throw new Error(`${cluster.context}'s reader has no minter yet (${cluster.secret}): ${(e as Error).message}`);
  });
  return parseMinter(data.kubeconfig ?? data.value ?? "", cluster.secret);
}

/** A minter's kubeconfig read: refused where it isn't one cluster and one token over https. */
export function parseMinter(text: string, ref: string): Minter {
  const doc = (() => {
    try {
      return parseYaml(text) as { clusters?: { cluster?: { server?: string; "certificate-authority-data"?: string } }[]; users?: { user?: { token?: string } }[] };
    } catch {
      return null;
    }
  })();
  const c = doc?.clusters?.[0]?.cluster;
  const token = doc?.users?.[0]?.user?.token;
  if (!c?.server || !c["certificate-authority-data"] || !token) throw new Error(`${ref} isn't a kubeconfig with a server, its CA and a token`);
  const url = new URL(c.server);
  if (url.protocol !== "https:") throw new Error(`${ref} names a server that isn't https`);
  return {
    server: c.server,
    host: url.hostname.toLowerCase(),
    port: url.port ? Number(url.port) : 443,
    ca: Buffer.from(c["certificate-authority-data"], "base64").toString("utf8"),
    token,
  };
}

