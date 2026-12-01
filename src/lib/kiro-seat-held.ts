import type { Account } from "./domain/clients";

/**
 * The model IDs each Kiro seat served when afk last read it (AFK-8555): what
 * an alias the account's map holds no entry for runs on (`providerModelId`),
 * the newest of its family. Filled by the pickers' catalogue fetch, Check and
 * the sweep's credits reading (`kiro-catalogue.ts`), held in-process on
 * globalThis. Check and the credits reading also keep them on the account
 * (`served`, `kiro-follow.ts`), which a process reads before it has read the
 * seat itself, as at a restart, when role wakes revive in a burst.
 */
const g = globalThis as unknown as { __afkKiroSeatIds?: Map<string, readonly string[]> };
const held = (g.__afkKiroSeatIds ??= new Map());

/** Hold a seat's model IDs as read just now. An empty read holds nothing. */
export function holdSeatIds(accountId: string, ids: readonly string[]): void {
  if (ids.length > 0) held.set(accountId, [...ids]);
}

/** The seat's model IDs as last read, or none where afk hasn't read it since it started. */
export function heldSeatIds(accountId: string): readonly string[] {
  return held.get(accountId) ?? [];
}

/** The seat's model IDs: as this process last read them, else as the account keeps them. */
export function seatIdsOf(account: Pick<Account, "id" | "providerSettings">): readonly string[] {
  const read = heldSeatIds(account.id);
  return read.length > 0 ? read : (account.providerSettings?.served?.ids ?? []);
}
