import { listAllConnections, listUses } from "../store/bound/connections";
import type { ClientConnectionRow, UseRow } from "../store/connections";
import { readConnectionCredential } from "../connections/credential";
import { githubOwnerOf, placeRepos } from "../connections/place";
import { readReaderAppReady, readerToken } from "../connections/github-reader";
import { githubRepoOf } from "../git-of-record";
import { log } from "../log";
import { GITHUB_API_HOST, GITHUB_HOST, hostPath, readFence, readListeners, readOverflow, type ReadSource } from "./read-entries";
import { getClient } from "../store/bound/clients";
import { getCell } from "../store/bound/cells";
import { listAllProducts, listProducts } from "../store/bound/products";
import { getSettings } from "../store/bound/settings";
import { productsAllowing } from "../store/bound/egress";
import type { Product } from "../domain/products";
import { ciKey as ciSettingKey } from "./allow-list";
import { takesRuleKeys } from "../cells/gateway-config";
import type { CodeRead } from "../code-read-words";
import { clearWritten, holdingSlots, readCredentialKey, readCredentialRemote, recordWritten, writtenCredentials, type Written } from "./written";
import { gatewayWritable, writeForClient } from "./writer";

/**
 * A client's read uses' keys (AFK-9815), written to the gateway mount for
 * its cells to put in (`read-entries.ts`): a token connection's own token,
 * and the reader App's installation token, minted for the use's repos as
 * Reading CI's is (`ci-token.ts`), living an hour and so minted again every
 * half hour. Each is written for the host it goes in on, github.com's as git
 * sends a key (`Basic`, `x-access-token` and the token), api.github.com's as
 * a bearer; another git host's as its connection's user and token. The
 * record says what the use reaches, which the orders render. A session never
 * holds the key.
 */

/** How often a written key is written again: an App's token lives an hour, and a token connection's may have been changed. */
export const READ_REFRESH_MS = 30 * 60_000;

/** The scope a code read use names its whole owner with. */
export const WHOLE_OWNER = "*";

/** What a code read use reaches, from its connection and scope; null where it reaches nothing the gateway can read. */
export function readReach(c: Pick<ClientConnectionRow, "tool" | "reach">, scope: string): { owner: string | null; origin: string; repos: string[] | "all" } | null {
  const owner = c.tool === "github" ? c.reach : c.tool === "git" ? githubOwnerOf(c.reach) : null;
  if (c.tool !== "github" && c.tool !== "git") return null;
  const whole = scope.trim() === WHOLE_OWNER;
  if (owner) {
    if (whole) return { owner, origin: "https://github.com", repos: "all" };
    const names = placeRepos(scope).flatMap((r) => {
      const gr = c.tool === "github" ? (/^([^/]+)\/([^/]+)$/.exec(r) ? { owner: r.split("/")[0], repo: r.split("/")[1] } : null) : githubRepoOf(r);
      return gr && gr.owner.toLowerCase() === owner.toLowerCase() ? [gr.repo.replace(/\.git$/, "")] : [];
    });
    return names.length ? { owner, origin: "https://github.com", repos: names } : null;
  }
  if (whole) return null;
  const paths = placeRepos(scope).flatMap((r) => hostPath(c.reach, r) ?? []);
  return paths.length ? { owner: null, origin: c.reach, repos: paths } : null;
}

/** The keys a use's connection gives, as the gateway puts them in. */
async function keysOf(c: ClientConnectionRow, reach: NonNullable<ReturnType<typeof readReach>>): Promise<{ git: string; api: string | null; classic: boolean }> {
  if (c.tool === "github") {
    const app = await readReaderAppReady();
    if (!app || c.installationId === null) throw new Error("afk's reader App isn't here, or the connection holds no installation of it");
    const held = await readConnectionCredential(c.credentialRef);
    const bound = placeRepos(held.repos ?? "").map((r) => r.split("/")[1] ?? r);
    const repos = reach.repos === "all" ? bound : reach.repos.filter((r) => bound.some((b) => b.toLowerCase() === r.toLowerCase()));
    if (!repos.length) throw new Error("the reader App's installation reaches none of the use's repos");
    const token = await readerToken(app, c.installationId, repos, "code");
    return { git: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`, api: `Bearer ${token}`, classic: false };
  }
  const held = await readConnectionCredential(c.credentialRef);
  const token = (held.token ?? held.value ?? "").trim();
  if (!token) throw new Error("the connection holds no token");
  if (reach.owner) {
    // Only a fine-grained token is held to one owner; any other is read as a classic one, whose search is held to the owner.
    return { git: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`, api: `Bearer ${token}`, classic: !token.startsWith("github_pat_") };
  }
  return { git: `Basic ${Buffer.from(`${held.user?.trim() || "afk"}:${token}`).toString("base64")}`, api: null, classic: false };
}

const sameRead = (a: Written["read"], b: Written["read"]) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Every read use's keys written where due: new, changed, or older than
 * {@link READ_REFRESH_MS}; and the keys of uses gone or changed written empty
 * and forgotten. `clientId` holds it to one client's, as a use's write calls
 * it; `force` writes each again.
 */
export async function refreshReadTokens(o: { now?: number; clientId?: string; force?: boolean } = {}): Promise<void> {
  const now = o.now ?? Date.now();
  const connections = new Map((await listAllConnections()).map((c) => [c.id, c]));
  const uses = (await listUses(o.clientId ?? null)).filter((u): u is UseRow => u.purpose === "read" && u.productId === null);
  const written = await writtenCredentials();
  const wanted = new Set<string>();
  for (const use of uses) {
    const c = connections.get(use.connectionId);
    if (!c) continue;
    const reach = readReach(c, use.scope);
    if (!reach) continue;
    const hosts: ("git" | "api")[] = reach.owner ? ["git", "api"] : ["git"];
    for (const h of hosts) wanted.add(readCredentialKey(c.clientId, c.id, h));
    const due = hosts.some((h) => {
      const w = written[readCredentialKey(c.clientId, c.id, h)];
      return o.force || !w?.read || w.read.use !== use.id || now - (w.tokenAt ?? 0) >= READ_REFRESH_MS || JSON.stringify(w.read.repos) !== JSON.stringify(reach.repos);
    });
    if (!due) continue;
    try {
      if (!gatewayWritable()) throw new Error("this AFK runs no cells, so no gateway puts the key in");
      const keys = await keysOf(c, reach);
      for (const h of hosts) {
        const value = h === "git" ? keys.git : keys.api;
        if (!value) continue;
        const key = readCredentialKey(c.clientId, c.id, h);
        const remoteKey = readCredentialRemote(c.clientId, c.id, h);
        const read: Written["read"] = { use: use.id, connection: c.id, owner: reach.owner, origin: reach.origin, repos: reach.repos, classic: keys.classic, host: h };
        // The slot claimed across its write and its record (AFK-9370), so the dropped sweep lands wholly before or after.
        await holdingSlots([{ client: c.clientId, path: remoteKey }], async () => {
          await writeForClient(c.clientId, [{ path: remoteKey, key, data: { value } }]);
          await recordWritten(key, { client: c.clientId, remoteKey, property: "value", read, tokenAt: now });
        });
        if (!sameRead(written[key]?.read, read)) log.info("gateway", `${c.clientId}: every session reads ${reach.owner ?? reach.origin} through connection ${c.id} (${h})`);
      }
    } catch (e) {
      log.warn("gateway", `${c.clientId}: the read use of connection ${c.id} wasn't written: ${(e as Error).message}`);
    }
  }
  // A use gone, or one now reaching another host, leaves no key behind.
  const gone = Object.entries(written).filter(([key, w]) => w.read && (!o.clientId || w.client === o.clientId) && !wanted.has(key));
  await clearWritten(gone, "the keys of read uses that are gone");
}

/**
 * What a client's sessions may read of its code (AFK-9815), as the briefing
 * says it: each read use whose keys are written, on a cell whose gateway
 * takes them, less any the fence keeps out whole or takes past what the
 * gateway holds (`readOverflow`). Empty for a client in no
 * cell, or in one whose gateway is older than that.
 */
export async function clientCodeReads(clientId: string, client?: { cellId?: string | null } | null): Promise<CodeRead[]> {
  const cellId = (client === undefined ? await getClient(clientId) : client)?.cellId;
  if (!cellId || !takesRuleKeys(await getCell(cellId))) return [];
  const reads = Object.values(await writtenCredentials()).flatMap((w) => (w.client === clientId && w.read?.host === "git" ? [w.read] : []));
  if (!reads.length) return [];
  const products = await listProducts();
  const listeners = await clientReadListeners(clientId, products);
  return reads
    .sort((a, b) => a.use.localeCompare(b.use))
    .flatMap((r) => {
      const fence = readFence(clientId, r, products);
      if (fence.whole) return [];
      const repos = r.repos === "all" ? "all" : r.repos.filter((x) => !fence.repos.some((f) => f.toLowerCase() === x.toLowerCase()));
      if (repos !== "all" && !repos.length) return [];
      // A use past what the gateway holds renders nothing (AFK-10348, AFK-10360), so the briefing names none.
      if (readOverflow(r, fence.repos, listeners)) return [];
      return [{ owner: r.owner, host: r.owner ? "github.com" : new URL(r.origin).host, repos, classic: r.classic, fenced: !!r.owner && fence.repos.length > 0 }];
    });
}

/**
 * How many pairs of GitHub listeners the gateway carries a client's read uses
 * in (`readListeners`), read now: its products from the kept reading of every
 * product, their Reading CI settings in one read, and in one statement the
 * products whose allow-list names a GitHub host.
 */
export async function clientReadListeners(clientId: string, products?: Product[]): Promise<number> {
  const ids = (products ?? (await listAllProducts())).filter((p) => p.clientId === clientId).map((p) => p.id);
  const [settings, allowing] = await Promise.all([getSettings(ids.map(ciSettingKey)), productsAllowing(ids, [GITHUB_HOST, GITHUB_API_HOST])]);
  const ciOn = new Set(ids.filter((id) => settings[ciSettingKey(id)] === "on"));
  return readListeners(ids, ciOn, allowing.map((productId) => ({ productId, host: GITHUB_HOST })));
}

/**
 * Why a code read use reaches nothing now, in the words its row on the
 * client's Connections says after "Every session of <client>" (AFK-10360);
 * null where it renders. The fence can take the whole owner, or every repo
 * it names, or take it past what the gateway holds, as `readUseEntries`
 * reads them at each orders.
 */
export function readNothingWords(clientId: string, reach: Pick<ReadSource, "owner" | "origin" | "repos">, products: Product[], listeners: number): string | null {
  const fence = readFence(clientId, reach, products);
  if (fence.whole) return `reads nothing now: another client's product named the GitHub owner ${reach.owner} first`;
  const repos = reach.repos === "all" ? "all" : reach.repos.filter((x) => !fence.repos.some((f) => f.toLowerCase() === x.toLowerCase()));
  if (repos !== "all" && !repos.length) return "reads nothing now: other clients' products name every repo it reads";
  const over = readOverflow({ ...reach, repos }, fence.repos, listeners);
  if (!over) return null;
  if (over.by === "fence") {
    return `reads nothing now: the gateway can't hold the rules that keep out the ${fence.repos.length} repos other clients' products name under ${reach.owner} beside every repo. Name the repos it reads instead`;
  }
  return `reads nothing now: the gateway can't hold the rules for its repos, since their names are too long together. Name at most ${over.fit} of them`;
}
