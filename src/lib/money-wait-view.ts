import { type Product } from "./domain/products";
import { type MoneyWaitPayload } from "./domain/role-pages";
import { PASS_KINDS, PASS_ROLE, type PassKind } from "./domain/sessions";
import { commitsCouldDecide, firstPassFrom, passDue } from "./pass-schedule-sweep";
import { commitsSinceArchPass } from "./product-workspace";
import { moneyWait, moneyWaitLine } from "./money-wait";
import { sharedOrders } from "./order-read";

/**
 * What a role page's pass card says while its due wake waits for money
 * (AFK-1948): each pass the schedule sweep would wake now, with the line
 * `wakeRole` would refuse it on. Nothing is read of money unless one is due.
 * The demo the cadence would assemble was a second until AFK-1955 retired it.
 */
export async function moneyWaitView(product: Product, now: Date = new Date()): Promise<MoneyWaitPayload> {
  const due: MoneyWaitPayload["passes"] = {};
  const passes: PassKind[] = [];
  const serving = product.rolesOn.includes(PASS_ROLE.operations) ? await (await import("./ops-wakes")).servingPlacesOf(product.id).catch(() => []) : [];
  for (const pass of PASS_KINDS) {
    const commits = commitsCouldDecide(product, pass, now) ? await commitsSinceArchPass(product).catch(() => null) : undefined;
    if (passDue(product, pass, now, commits, await firstPassFrom(product, pass), serving)) passes.push(pass);
  }
  if (passes.length === 0) return { passes: due };
  const why = await moneyWait(product.id, now.getTime(), sharedOrders);
  if (!why) return { passes: due };
  const line = moneyWaitLine(why);
  for (const pass of passes) due[pass] = line;
  return { passes: due };
}
