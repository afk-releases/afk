import { listAllDeliveryTargets } from "@/lib/store/bound/deliveries";
import { listAllDeclaredTools } from "@/lib/store/bound/tools";
import { listProductsForClient } from "@/lib/store/bound/products";
import { stagingClusterOf } from "@/lib/gateway/staging-cluster";
import { listVercelInstallations } from "@/lib/store/bound/vercel";
import { deliverySecretRef, listDeliverySecrets, readDeliverySecret } from "./secrets";
import { signingKeyPublic } from "./signing-key";

/**
 * A client's delivery secrets as its Credentials card shows them (AFK-1932):
 * each by name, with the reference a target names, never what it holds. A
 * Vercel installation's `vercel-<team>` secret, kept since its token moved
 * into the client's connection (AFK-9817) until a boot of a later build
 * removes it (AFK-10069), is left out: the client's Connections shows the team.
 */
export async function deliverySecretViews(clientId: string) {
  const vercel = new Set((await listVercelInstallations(clientId)).map((i) => i.secretName).filter(Boolean));
  return (await listDeliverySecrets(clientId)).filter((name) => !vercel.has(name)).map((name) => ({ name, ref: deliverySecretRef(clientId, name) }));
}

/** Whether a declaration names `ref` anywhere as a whole value: a target's or a step's credential, a registry's, a build secret's. */
function names(spec: unknown, ref: string): boolean {
  if (spec === ref) return true;
  if (Array.isArray(spec)) return spec.some((x) => names(x, ref));
  if (spec && typeof spec === "object") return Object.values(spec).some((x) => names(x, ref));
  return false;
}

/**
 * What still names a client's delivery secret (AFK-8310), so removing it
 * would break a delivery or a tool: every product's delivery targets and
 * declared tools whose declaration holds its reference; on this client's
 * products, a staging cluster whose minter it is (`stagingClusterOf`, which
 * names it by its context) and a `mint-argocd-token` tool that stores its
 * token there (which names it by name); and the client's Vercel
 * installation that keeps its token there. Each as a line a person reads
 * ("the target hub on afk"). One on a product of another client is said
 * by its kind alone, since this client's Admin holds no role there and its
 * names are that client's words.
 */
export async function deliverySecretHolders(clientId: string, name: string): Promise<string[]> {
  const ref = deliverySecretRef(clientId, name);
  const [targets, tools, vercel, own] = await Promise.all([listAllDeliveryTargets(), listAllDeclaredTools(), listVercelInstallations(clientId), listProductsForClient(clientId)]);
  const ours = new Map(own.map((p) => [p.id, p.name]));
  const line = (kind: string, what: string, productId: string) => (ours.has(productId) ? `${what} on ${ours.get(productId)}` : `a ${kind} on a product of another client`);
  return [
    ...targets.flatMap((t) => {
      if (names(t.spec, ref)) return [line("target", `the target ${t.name}`, t.productId)];
      return ours.has(t.productId) && stagingClusterOf(t, clientId)?.secret === ref ? [line("target", `the staging cluster read of ${t.name}`, t.productId)] : [];
    }),
    ...tools.flatMap((t) => {
      const config = "config" in t.spec ? (t.spec.config as Record<string, unknown>) : null;
      const stores = ours.has(t.productId) && t.spec.afk === "mint-argocd-token" && config?.secret === name;
      return names(t.spec, ref) || stores ? [line("tool", `the tool ${t.name}`, t.productId)] : [];
    }),
    ...vercel.filter((i) => i.secretName && i.secretName === name).map((i) => `the Vercel team ${i.teamSlug}`),
  ];
}

/**
 * Whether afk made the key a delivery secret holds in its own store
 * (AFK-8310), so nothing can make it again: a signing identity's (`key`,
 * from `signing_identity`) or a bundle signer's Ed25519 key (`value`, from
 * `signing_key`). One a person pasted reads the same, so the card says
 * "if afk made it". Null for anything else, and where it can't be read.
 */
export async function bornInStore(clientId: string, name: string): Promise<"identity" | "key" | null> {
  const held = await readDeliverySecret(deliverySecretRef(clientId, name)).catch(() => null);
  if (!held) return null;
  if (held.key) return "identity";
  try {
    signingKeyPublic(held, name);
    return "key";
  } catch {
    return null;
  }
}
