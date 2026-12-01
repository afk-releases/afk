import { writeFileSync } from "node:fs";
import { kube, kubeEndpoint } from "../cells/kube";

/**
 * A deliverer's token minted at each use (AFK-2443), in place of a pasted
 * kubeconfig over a long-lived token Secret. A target on the hub's own
 * cluster names its deliverer as its credential, `minted:<namespace>/<service
 * account>`, and afk's server asks its cluster for a token for that account
 * by TokenRequest, as its own ServiceAccount, `afk-hub`. That account may
 * create tokens only for the deliverers named in the Roles the hub chart and
 * the cluster-base bundle make where their switches say so (the chart's
 * `deliverer.minted`, hub.env's `AFK_DELIVERERS_MINTED`).
 *
 * - **Only on the hub's own cluster.** The hub's server has an identity on
 *   no other cluster, so a target whose context isn't the one the chart
 *   names (`AFK_KUBE_CONTEXT`, the chart's `kubeContext`) is refused, and a
 *   deliverer there keeps its pasted kubeconfig.
 * - **An hour at a time.** Each token lasts `MINTED_TTL_S`, and a kubectl
 *   call made with less than `MINTED_FRESH_S` of it left mints another
 *   first, so a kubectl call (at most 11 minutes), a script (at most 40) and
 *   a Job's wait, which reads the Job every few seconds, never outlive the
 *   token they started with. A token the cluster stretched past what was
 *   asked is refused rather than trusted.
 * - **Never kept.** The token goes into the call's own mode-600 kubeconfig,
 *   which `kubeAs` removes with its directory, and nowhere else.
 */

/** The reference prefix a minted deliverer's credential carries. */
export const MINTED_PREFIX = "minted:";

/** How long a minted token lasts: an hour. Not 3607, the one length some clusters stretch to a year. */
export const MINTED_TTL_S = 3600;

/** How much of a token must be left for a call to start on it: past the longest script's 40 minutes. */
export const MINTED_FRESH_S = 45 * 60;

/** How far past the hour asked for a cluster may set a token's end before it is refused: clocks differ. */
const STRETCH_S = 5 * 60;

const K8S_NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/** A minted deliverer: the ServiceAccount whose token afk asks for. */
export interface MintedDeliverer {
  namespace: string;
  serviceAccount: string;
}

/** Whether a credential names a minted deliverer rather than a delivery secret. */
export function isMinted(credential: string | null | undefined): credential is string {
  return !!credential?.startsWith(MINTED_PREFIX);
}

/** A minted credential read: its namespace and ServiceAccount, or why it isn't one. */
export function parseMinted(credential: string): MintedDeliverer | string {
  const [namespace, serviceAccount, ...rest] = credential.slice(MINTED_PREFIX.length).split("/");
  if (rest.length || !namespace || !serviceAccount || !K8S_NAME.test(namespace) || !K8S_NAME.test(serviceAccount)) {
    return `${credential} isn't ${MINTED_PREFIX}<namespace>/<service account>`;
  }
  return { namespace, serviceAccount };
}

/** What minting reaches: the hub's own context, the cluster's address and CA, and its TokenRequest. Tests stand in for it. */
export interface MintDeps {
  /** The context the hub's own cluster goes by, as the chart names it; null where nobody named one. */
  ownContext: () => string | null;
  cluster: () => { server: string; ca: Buffer };
  tokenRequest: (d: MintedDeliverer, expirationSeconds: number) => Promise<Record<string, unknown>>;
}

const DEPS: MintDeps = {
  ownContext: () => process.env.AFK_KUBE_CONTEXT?.trim() || null,
  cluster: () => {
    const e = kubeEndpoint();
    const ca = e.ca();
    if (!ca) throw new Error("afk reaches its cluster through a proxy here, which mints no deliverer's token");
    return { server: e.base, ca };
  },
  tokenRequest: (d, expirationSeconds) =>
    kube().create(`/api/v1/namespaces/${d.namespace}/serviceaccounts/${d.serviceAccount}/token`, {
      apiVersion: "authentication.k8s.io/v1",
      kind: "TokenRequest",
      spec: { expirationSeconds },
    }),
};

let depsOverride: MintDeps | null = null;
/** For tests: mint against a stand-in; null restores the cluster's own. */
export function setMintDepsForTests(deps: MintDeps | null): void {
  depsOverride = deps;
}

/** A kubeconfig over a minted token, and when the token lapses. */
export interface MintedKubeconfig {
  file: string;
  expiresAt: number;
}

/** The kubeconfig a minted token is used through: one cluster, one user, one context, the target's. */
export function mintedKubeconfig(o: { context: string; server: string; ca: Buffer; serviceAccount: string; token: string }): string {
  return [
    "apiVersion: v1",
    "kind: Config",
    "clusters:",
    `  - name: ${JSON.stringify(o.context)}`,
    "    cluster:",
    `      server: ${JSON.stringify(o.server)}`,
    `      certificate-authority-data: ${o.ca.toString("base64")}`,
    "users:",
    `  - name: ${JSON.stringify(o.serviceAccount)}`,
    "    user:",
    `      token: ${JSON.stringify(o.token)}`,
    "contexts:",
    `  - name: ${JSON.stringify(o.context)}`,
    "    context:",
    `      cluster: ${JSON.stringify(o.context)}`,
    `      user: ${JSON.stringify(o.serviceAccount)}`,
    `current-context: ${JSON.stringify(o.context)}`,
    "",
  ].join("\n");
}

/**
 * Mint a token for the deliverer `credential` names and write the kubeconfig
 * that uses it to `file`, mode 600, whose one context is `context`. Throws
 * where the target isn't on the hub's own cluster, or the cluster refuses.
 */
export async function writeMinted(credential: string, context: string, file: string): Promise<MintedKubeconfig> {
  const deps = depsOverride ?? DEPS;
  const d = parseMinted(credential);
  if (typeof d === "string") throw new Error(d);
  const own = deps.ownContext();
  if (!own) throw new Error(`${credential} is minted on the hub's own cluster, and this afk's chart names no kubeContext for it`);
  if (own !== context) throw new Error(`${credential} is minted on the hub's own cluster, ${own}, and the target is on ${context}: a deliverer elsewhere keeps its pasted kubeconfig`);
  const { server, ca } = deps.cluster();
  const asked = Date.now();
  let answer: Record<string, unknown>;
  try {
    answer = await deps.tokenRequest(d, MINTED_TTL_S);
  } catch (e) {
    throw new Error(`minting a token for ${d.namespace}/${d.serviceAccount} failed: ${(e as Error).message}`);
  }
  const status = answer.status as { token?: string; expirationTimestamp?: string } | undefined;
  const expiresAt = Date.parse(status?.expirationTimestamp ?? "");
  if (!status?.token || Number.isNaN(expiresAt)) throw new Error(`the cluster answered ${d.namespace}/${d.serviceAccount}'s TokenRequest with no token`);
  if (expiresAt > asked + (MINTED_TTL_S + STRETCH_S) * 1000) {
    throw new Error(`the cluster answered ${d.namespace}/${d.serviceAccount}'s token lapsing at ${status.expirationTimestamp}, past the hour asked for, so it is not used`);
  }
  writeFileSync(file, mintedKubeconfig({ context, server, ca, serviceAccount: d.serviceAccount, token: status.token }), { mode: 0o600 });
  return { file, expiresAt };
}

/** Whether a minted token has too little left for a call to start on it. */
export function mintedStale(m: MintedKubeconfig, now = Date.now()): boolean {
  return m.expiresAt - now < MINTED_FRESH_S * 1000;
}
