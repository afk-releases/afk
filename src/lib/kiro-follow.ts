import type { Account } from "./domain/clients";
import { aliasMoves, type AliasMove } from "./kiro-models";
import { log } from "./log";
import { reshapeAccount } from "./store/bound/accounts";

/**
 * Move a stored Kiro account's aliases up to the newest of their family its
 * seat serves (AFK-7346), as a Claude subscription's alias follows the
 * newest: each entry keyed by an alias a person didn't pin, older than the
 * seat's newest of its family (`aliasMoves`). Check and the sweep's credits
 * reading call it with the seat's model IDs as they read them. Each move is
 * kept on the account (`moved`), with the ID it moved from and when, for the
 * account dialog to say. The account as stored afterwards: decided from the
 * row as it stands and written only while it still does (`reshapeAccount`),
 * so a map a person saves meanwhile, and a pin with it, is never written over.
 * The seat's IDs are kept on the account too (`served`, AFK-8555), where they
 * changed, for an alias the map holds no entry for.
 */
export async function followSeat(account: Account, ids: readonly string[], now = Date.now()): Promise<Account> {
  if (account.provider !== "kiro" || ids.length === 0) return account;
  const decide = followDecision(ids, new Date(now).toISOString());
  const stored = await reshapeAccount(account.id, decide);
  // Three misses in a row leave the map as the last save left it, and the next reading tries again.
  const moves = decide.moves;
  if (stored && moves.length > 0 && moves.every((m) => stored.modelMap[m.model] === m.to)) {
    log.info("kiro-follow", `${stored.name}: ${moves.map((m) => `${m.model} moved from ${m.from} to ${m.to}`).join(", ")}, the seat's newest`);
  }
  return stored ?? account;
}

/**
 * What `followSeat` writes, decided from the account as the write finds it:
 * its map with each move made and the move kept in `moved`, or null where
 * nothing moves. `moves` holds what the last decision moved.
 */
export function followDecision(ids: readonly string[], at: string) {
  const decide = (fresh: Account): { providerSettings: Account["providerSettings"]; modelMap: Record<string, string> } | null => {
    decide.moves = aliasMoves(fresh.modelMap, ids, fresh.providerSettings.pinned ?? {});
    // What the seat serves is kept only when it changes (AFK-8555), so a reading that finds the same list writes nothing.
    const kept = fresh.providerSettings.served?.ids ?? [];
    const servedNow = kept.length !== ids.length || ids.some((id, i) => kept[i] !== id);
    if (decide.moves.length === 0 && !servedNow) return null;
    const modelMap = { ...fresh.modelMap };
    const moved = { ...fresh.providerSettings.moved };
    for (const move of decide.moves) {
      modelMap[move.model] = move.to;
      moved[move.model] = { from: move.from, at };
    }
    const served = servedNow ? { ids: [...ids], at } : fresh.providerSettings.served;
    return { providerSettings: { ...fresh.providerSettings, ...(decide.moves.length > 0 ? { moved } : {}), ...(served ? { served } : {}) }, modelMap };
  };
  decide.moves = [] as AliasMove[];
  return decide;
}
