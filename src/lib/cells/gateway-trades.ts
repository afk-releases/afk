import type { TradeFault } from "../domain/clients";
import type { GatewayTrade } from "./types";

/**
 * The Roles Anywhere trades each cell's gateway can't make (AFK-15210), as
 * its agent last reported them with its gateway: every trade failing since
 * its last success, by the account whose Bedrock route signs with it. A
 * failing trade holds work only once the gateway holds no live hour for it,
 * since an hour left still serves; then it is a credential stop on the
 * account in that cell (`account-stop.ts`), which the pick reads for clients
 * that cell serves, and the Inbox, Settings and the Cells card say.
 *
 * Kept in this process, as `gateway-applied.ts` keeps what the gateway
 * applied: a hub's restart starts it empty, and the next poll fills it. An
 * agent that sends no `trades`, one from before AFK-15210, says nothing, so
 * its cell holds nothing. A failure the agent names no account for (a slot
 * frozen for tokens minted before its cell routed by account) holds nothing
 * either: the account's own slot fails beside it, and is the one reported.
 */

interface CellTrades {
  /** The cell's name, as Settings › Cells shows it. */
  name: string;
  trades: GatewayTrade[];
}

const g = globalThis as unknown as { __afkCellGatewayTrades?: Map<string, CellTrades> };
const cells: Map<string, CellTrades> = (g.__afkCellGatewayTrades ??= new Map());

/** What a cell's agent reports of its trades at a poll, the cell named as its row names it: none sent forgets what it said before. */
export function tradesReported(cellId: string, cell: { name: string } | null, trades: GatewayTrade[] | undefined): void {
  if (trades === undefined) cells.delete(cellId);
  else cells.set(cellId, { name: cell?.name ?? cellId, trades });
}

/** The trades holding work in a cell: failing, with no live hour left, each naming its account. */
function holding(c: CellTrades): (GatewayTrade & { account: string })[] {
  return c.trades.filter((t): t is GatewayTrade & { account: string } => !t.live && !!t.account).sort((a, b) => a.since.localeCompare(b.since));
}

/** Why the account's work can't start in this cell, or null: its first trade failing there with no live hour left. */
export function tradeFaultIn(cellId: string, accountId: string): TradeFault | null {
  const c = cells.get(cellId);
  const t = c ? holding(c).find((x) => x.account === accountId) : undefined;
  return c && t ? { cell: c.name, since: t.since, why: t.why } : null;
}

/** The account's trade failing in any cell, the earliest first, for what is said of the account as a whole; null where none holds. */
export function tradeFaultOf(accountId: string): TradeFault | null {
  const faults = [...cells.keys()].flatMap((id) => tradeFaultIn(id, accountId) ?? []);
  return faults.sort((a, b) => a.since.localeCompare(b.since))[0] ?? null;
}

/** Each trade holding work in a cell, by account id, for the Cells card. */
export function tradesHoldingIn(cellId: string): { account: string; since: string; why: string }[] {
  const c = cells.get(cellId);
  return c ? holding(c).map((t) => ({ account: t.account, since: t.since, why: t.why })) : [];
}

/** Forget a cell's trades, as a forgotten cell's gateway record goes; every cell's with none named. */
export function forgetGatewayTrades(cellId?: string): void {
  if (cellId) cells.delete(cellId);
  else cells.clear();
}
