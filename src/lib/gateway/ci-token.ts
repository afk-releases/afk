import { getProduct, listProductRepos, listProducts } from "../store/bound/products";
import { getSetting, setSettingQuietly } from "../store/bound/settings";
import { actionsReadToken, githubRepoOf, installations } from "../git-of-record";
import { clientInstallations } from "../connections/app-routes";
import { anotherClientNames } from "../fence";
import { getClient } from "../store/bound/clients";
import { ciKey } from "./allow-list";
import { ciCredentialKey, ciCredentialRemote, holdingSlots, recordWritten } from "./written";
import { gatewayWritable, writeForClient } from "./writer";
import { log } from "../log";

/**
 * Reading CI's token (AFK-1006): for each product with the rule on, a token
 * from afk's GitHub App that reads only its own repos' Actions, written to
 * the gateway mount for its client's cells to put in on api.github.com. It
 * lives an hour, so it is minted again every half hour. A session never
 * holds it.
 */

const REFRESH_MS = 30 * 60_000;

/** What Settings shows of a product's Reading CI token: when it was last written, the repos it reads, or why it couldn't be. */
export interface CiTokenState {
  at: string;
  repos: string[];
  expiresAt: string | null;
  error: string | null;
}

const stateKey = (productId: string) => `egress-ci-state:${productId}`;

export async function ciTokenState(productId: string): Promise<CiTokenState | null> {
  try {
    return JSON.parse((await getSetting(stateKey(productId))) ?? "null") as CiTokenState | null;
  } catch {
    return null;
  }
}

async function note(productId: string, state: CiTokenState): Promise<void> {
  await setSettingQuietly(stateKey(productId), JSON.stringify(state));
}

/**
 * The repos Reading CI covers for a product: its repos on GitHub that one
 * installation of afk's App its client holds reaches (AFK-9812), the
 * installation reaching the most, leaving out any repo another client's
 * product names (AFK-7629).
 */
export async function ciRepos(productId: string): Promise<{ installationId: number; repos: { owner: string; repo: string }[] } | null> {
  const product = await getProduct(productId);
  if (!product) return null;
  const products = await listProducts();
  const onGitHub = (await listProductRepos(productId)).filter((r) => !r.archivedAt && !anotherClientNames(product, r.remoteUrl, products)).flatMap((r) => {
    const gr = githubRepoOf(r.remoteUrl);
    return gr ? [gr] : [];
  });
  if (!onGitHub.length) return null;
  const held = new Set((await clientInstallations(product.clientId)).map((h) => h.installationId));
  let best: { installationId: number; repos: { owner: string; repo: string }[] } | null = null;
  for (const inst of (await installations()).filter((i) => held.has(i.id))) {
    const reached = onGitHub.filter((r) => r.owner.toLowerCase() === inst.owner.toLowerCase() && inst.repos.some((x) => x.toLowerCase() === r.repo.toLowerCase()));
    if (reached.length && (!best || reached.length > best.repos.length)) best = { installationId: inst.id, repos: reached };
  }
  return best;
}

/** Mint and write one product's token, where it is due; what Settings is told. */
export async function refreshCiToken(productId: string, now = Date.now(), force = false): Promise<CiTokenState | null> {
  if ((await getSetting(ciKey(productId))) !== "on") return null;
  const prior = await ciTokenState(productId);
  if (!force && prior && !prior.error && now - Date.parse(prior.at) < REFRESH_MS) return prior;
  const product = await getProduct(productId);
  if (!product) return null;
  const at = new Date(now).toISOString();
  try {
    if (!gatewayWritable()) throw new Error("this AFK runs no cells, so no gateway puts the token in");
    const found = await ciRepos(productId);
    if (!found) throw new Error(`No installation of afk's GitHub App that ${(await getClient(product.clientId))?.name ?? "its client"} holds reaches ${product.name}'s repos on GitHub`);
    const names = found.repos.map((r) => `${r.owner}/${r.repo}`);
    const { token, expiresAt } = await actionsReadToken(found.installationId, found.repos.map((r) => r.repo));
    const remoteKey = ciCredentialRemote(product.clientId, productId);
    // The slot claimed across its write and its record (AFK-9370), so the dropped sweep lands wholly before or after.
    await holdingSlots([{ client: product.clientId, path: remoteKey }], async () => {
      await writeForClient(product.clientId, [{ path: remoteKey, key: ciCredentialKey(product.clientId, productId), data: { value: `Bearer ${token}` } }]);
      await recordWritten(ciCredentialKey(product.clientId, productId), { client: product.clientId, remoteKey, property: "value", product: productId, ci: names });
    });
    const state = { at, repos: names, expiresAt, error: null };
    await note(productId, state);
    return state;
  } catch (e) {
    const state = { at, repos: prior?.repos ?? [], expiresAt: prior?.expiresAt ?? null, error: (e as Error).message };
    await note(productId, state);
    return state;
  }
}

/** Every product with Reading CI on, each where it is due. */
export async function refreshCiTokens(now = Date.now()): Promise<void> {
  for (const p of await listProducts()) {
    if ((await getSetting(ciKey(p.id))) !== "on") continue;
    await refreshCiToken(p.id, now).catch((e) => log.warn("gateway", `Reading CI's token for ${p.name}: ${(e as Error).message}`));
  }
}
