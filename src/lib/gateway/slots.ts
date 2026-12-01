import { getCell, listCells } from "../store/bound/cells";
import { getClient } from "../store/bound/clients";
import { getSetting } from "../store/bound/settings";
import { takesAccountSlots } from "../cells/gateway-config";

/**
 * Each client's Claude slot account on its cell's gateway (AFK-1571): the
 * account the slot's secret was written from, as `orders.ts` records it in
 * the `gateway_credentials` setting. Read apart from the orders, so the pool
 * read (AFK-2754) can keep a hub client's pick on its slot without loading
 * the gateway's writer. A slot written before its account was recorded is
 * left out.
 */
export async function slotAccounts(): Promise<Map<string, string>> {
  let written: Record<string, { client?: string; remoteKey?: string; account?: string; product?: string }> = {};
  try {
    written = JSON.parse((await getSetting("gateway_credentials")) ?? "{}");
  } catch {
    return new Map();
  }
  const out = new Map<string, string>();
  for (const [key, w] of Object.entries(written)) {
    if (!key.endsWith("-claude") || !w.client || !w.account || w.product) continue;
    out.set(w.client, w.account);
  }
  return out;
}

/**
 * The cells whose gateway routes model calls by account (AFK-2758), as each
 * agent last said (`cells.gateway_config`). Their clients' sessions each go
 * out on their own account's slot, so AFK-2754's per-client rule doesn't
 * hold for them.
 */
export async function accountSlotCells(): Promise<Set<string>> {
  return new Set((await listCells()).filter(takesAccountSlots).map((c) => c.id));
}

/**
 * The account a hub client's model calls go out on while AFK-2754's
 * per-client rule holds for it: its one slot's. Null where it doesn't
 * (its cell routes by account) or no slot is written.
 */
export async function perClientSlotAccount(clientId: string): Promise<string | null> {
  const cellId = (await getClient(clientId))?.cellId;
  if (cellId && takesAccountSlots(await getCell(cellId))) return null;
  return (await slotAccounts()).get(clientId) ?? null;
}

const g = globalThis as unknown as { __afkPodSlots?: Map<string, { client: string; account: string }> };
const podSlots = (g.__afkPodSlots ??= new Map());

/**
 * A pod with no session row of its own that goes out on an account's slot
 * (AFK-2758): a research pod, on the account its parent's pick gave it.
 * Held until `releaseAccountSlot`, so the orders keep its slot meanwhile.
 */
export function holdAccountSlot(id: string, client: string, account: string): void {
  podSlots.set(id, { client, account });
}

export function releaseAccountSlot(id: string): void {
  podSlots.delete(id);
}

/** The accounts each client's held pods go out on. */
export function heldAccountSlots(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const { client, account } of podSlots.values()) out.set(client, (out.get(client) ?? new Set()).add(account));
  return out;
}
