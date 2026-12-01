import { getClient } from "./store/bound/clients";
import { getProduct } from "./store/bound/products";
import { leadAccountAt } from "./session-pick";
import { isPaidProvider } from "./domain/clients";
import { limitStatus } from "./limit-status";
import { monthStart } from "./limit-share";
import { accountBudgetStatus } from "./account-budgets";
import { periodBounds } from "./budget-periods";
import { expectedUsd } from "./pace";
import { paceAverages } from "./pace-read";
import { ownerElsewhere, rowName, rowOwner } from "./order";
import { scheduleAtRate } from "./order-horizon";
import { scheduleOf } from "./schedule-failed";
import { keptSchedule, keptTried } from "./schedule-kept";
import { poolHoldOf, type Projection } from "./projection";
import type { PaceHorizon, PaceView } from "./pace-view-types";
export type { PaceHorizon, PaceView } from "./pace-view-types";

/** Each row's done-by: the latest end among its scheduled todos. */
function rowEndsOf(projection: Projection): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of Object.values(projection.todos)) {
    if (t.row === null) continue;
    if (!out[t.row] || Date.parse(t.endsAt) > Date.parse(out[t.row])) out[t.row] = t.endsAt;
  }
  return out;
}

function horizonOf(projection: Projection, perDay: number, placed: boolean, costOf: (ref: string) => number): PaceHorizon {
  const sum = (refs: string[]) => Math.round(refs.reduce((n, r) => n + costOf(r), 0) * 100) / 100;
  return {
    todayUsd: sum(projection.horizons.today),
    weekUsd: sum(projection.horizons.week),
    perDay,
    today: projection.horizons.today,
    week: projection.horizons.week,
    runOutAt: placed ? projection.runOutAt : null,
    starts: Object.fromEntries(Object.values(projection.todos).map((t) => [t.ref, t.startsAt])),
    rowEnds: rowEndsOf(projection),
    poolHold: poolHoldOf(projection),
  };
}

export async function paceView(productId: string, tryPerDay: number | null, instant?: number): Promise<PaceView | null> {
  const product = await getProduct(productId);
  if (!product) return null;
  // Every product, since its cell schedules them all together (AFK-1445):
  // the kept schedule and the orders it came from, at their instant, so a
  // look waits for neither once one is kept (AFK-5094).
  const kept = await keptSchedule();
  const orders = kept.orders;
  const now = instant ?? orders.at;
  const order = orders.byProduct.get(productId);
  const pace = orders.paces.get(productId);
  const placed = order?.rows.some((r) => r.state === "placed") ?? false;

  // Its own schedule, read once: the horizon at its own pace and the cell's line both come from it.
  const ownRead = order ? await scheduleAtRate(order, orders, orders.at, async () => scheduleOf(kept.schedules, productId)) : null;
  const at = async (perDay?: number) => {
    if (!order) return null;
    // A tried pace works out its own cell alone, from the kept schedule's input (AFK-5094).
    const read =
      perDay === undefined ? ownRead : await scheduleAtRate(order, orders, orders.at, async () => (await keptTried(productId, perDay)).schedule, perDay);
    if (!read || !pace) return read ? horizonOf(read.projection, read.perDay, placed, () => 0) : null;
    const byRef = new Map([...orders.todos.values()].map((t) => [t.ref, t]));
    const costOf = (ref: string) => {
      const t = byRef.get(ref);
      return t ? expectedUsd(t, paceAverages(pace)) : 0;
    };
    return horizonOf(read.projection, read.perDay, placed, costOf);
  };
  const [own, tried] = await Promise.all([at(), tryPerDay !== null && tryPerDay > 0 ? at(tryPerDay) : Promise.resolve(null)]);
  const cellRead = ownRead;
  const cell =
    cellRead?.cell && cellRead.cell.slots !== null && cellRead.fullUsdPerDay !== null
      ? { name: cellRead.cell.name, slots: cellRead.cell.slots, used: cellRead.cell.used ?? cellRead.cell.slots, fullUsdPerDay: cellRead.fullUsdPerDay }
      : null;

  const placedRows = order ? order.rows.filter((r) => r.state === "placed").map((r) => ({ key: r.key, name: rowName(r, orders), ...ownerElsewhere(rowOwner(r, orders), productId) })) : [];

  const client = await getClient(product.clientId);
  // The account the product's new work goes to now (AFK-2754): its pool's pick.
  const account = await leadAccountAt({ kind: "product", id: productId });
  const date = new Date(now);
  const week = periodBounds("weekly", date);
  let accountLine: PaceView["account"] = null;
  if (account?.provider === "subscription") {
    const status = await limitStatus(account.id).catch(() => null);
    if (status?.week) {
      const end = Date.parse(status.week.resetsAt);
      const through = Math.min(Math.max((now - (end - 7 * 86_400_000)) / (7 * 86_400_000), 0), 1);
      accountLine = { name: client?.name ?? account.name, kind: "subscription", usedPercent: status.week.utilization, throughPercent: Math.round(through * 100) };
    }
  } else if (account?.provider === "kiro") {
    // A Kiro seat's month of credits (AFK-6742), named by the account itself.
    const status = await limitStatus(account.id).catch(() => null);
    if (status?.week) {
      const end = Date.parse(status.week.resetsAt);
      const start = status.week.startsAt ? Date.parse(status.week.startsAt) : Date.parse(monthStart(status.week.resetsAt));
      const through = Math.min(Math.max((now - start) / Math.max(1, end - start), 0), 1);
      accountLine = {
        name: account.name,
        kind: "credits",
        usedPercent: status.week.utilization,
        throughPercent: Math.round(through * 100),
        ...(status.week.uncapped ? { uncapped: status.week.uncapped } : {}),
      };
    }
  } else if (account && isPaidProvider(account.provider)) {
    const status = await accountBudgetStatus(account, date);
    const weekly = status?.periods.find((p) => p.period === "weekly");
    const through = (now - Date.parse(week.start)) / (Date.parse(week.end) - Date.parse(week.start));
    accountLine = {
      name: client?.name ?? account.name,
      kind: "budget",
      usedPercent: weekly && weekly.budgetUsd ? (weekly.spentUsd / weekly.budgetUsd) * 100 : null,
      throughPercent: Math.round(through * 100),
    };
  }
  const seven = pace?.spend.sevenDays;
  return {
    age: kept.age,
    productId,
    productName: product.name,
    clientName: client?.name ?? "",
    chosen: product.paceUsdPerDay,
    lastWeek: pace?.lastWeek ?? 0,
    perDay: pace?.perDay ?? 0,
    sevenDays: { todosUsd: seven ? seven.roadmap + seven.upkeep : 0, overheadUsd: seven?.overhead ?? 0 },
    account: accountLine,
    now: own,
    tried,
    placed: placedRows,
    cell,
    lander: cellRead?.lander ?? null,
    poolRefillPerDay: cellRead?.poolRefillPerDay ?? null,
    ...(cellRead?.poolAccounts ? { poolAccounts: cellRead.poolAccounts } : {}),
  };
}
