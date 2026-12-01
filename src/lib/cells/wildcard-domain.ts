/**
 * The domain a cell's wildcard is for (AFK-7716), named where its join token
 * is minted: at Add a cell, or by deploy/cell/install.sh through
 * seed/cell-join-token.mjs. Kept apart from the coordinator so that script's
 * bundle carries the store and nothing of the cluster.
 */

/** The store's two calls this needs: the hub's binding, or a store a script opened. */
export interface WildcardDomains {
  cellsNamingWildcardDomain(domain: string): Promise<string[]>;
  nameCellWildcardDomain(cellId: string, domain: string): Promise<void>;
}

/** A domain a cell's wildcard may be named for: lower-case labels, as a cell's chart names its own. */
export function readWildcardDomain(v: unknown): string | null {
  return typeof v === "string" && v.length <= 200 && /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(v) ? v : null;
}

/** Why a domain can't be named now, or null: a joined cell still holds it, so the hub would hand the wildcard to neither. */
export async function wildcardDomainHeld(store: WildcardDomains, domain: string): Promise<string | null> {
  const held = await store.cellsNamingWildcardDomain(domain);
  return held.length > 0 ? `a joined cell is already named ${domain}: forget it on Settings › Cells first` : null;
}

/** Name the domain a new cell's wildcard is for, by the id its join token carries; refused where a joined cell still holds it. */
export async function nameWildcardDomainIn(store: WildcardDomains, cellId: string, domain: string): Promise<void> {
  const held = await wildcardDomainHeld(store, domain);
  if (held) throw new Error(held);
  await store.nameCellWildcardDomain(cellId, domain);
}

/**
 * seed/cell-join-token.mjs's mint (deploy/cell/install.sh): a join token, its
 * cell named for `asked` where one is given. Nothing is minted where `asked`
 * is no domain (code 2) or a joined cell holds it (code 1).
 */
export async function mintJoinTokenNaming(
  store: () => Promise<WildcardDomains>,
  asked: string | undefined,
  mint: () => { token: string; cellId: string },
): Promise<{ token: string } | { refused: string; code: 1 | 2 }> {
  const wanted = asked?.trim();
  if (!wanted) return { token: mint().token };
  const domain = readWildcardDomain(wanted);
  if (!domain) return { refused: `${JSON.stringify(wanted)} is no domain in lower case, such as cell.afk.example.com`, code: 2 };
  const domains = await store();
  const held = await wildcardDomainHeld(domains, domain);
  if (held) return { refused: held, code: 1 };
  const { token, cellId } = mint();
  await nameWildcardDomainIn(domains, cellId, domain);
  return { token };
}
