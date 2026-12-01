import { readOrders, type Orders } from "./order-read";
import { pacedSevenDays, paceHold } from "./pace";
import { readMeterGuard } from "./meter-guard";

/**
 * Whether scheduled manager work waits for money (AFK-1948, P4 of AFK-1827's
 * plan): why, or null where money allows it. The two money holds a new Do
 * start meets, read by the same deciders: its product's last seven days
 * have spent a week at its chosen pace (`paceHold`, AFK-3595), or its
 * client's meter guard holds (AFK-1946).
 *
 * Only a wake marked `waitsForMoney` asks: the pass schedule's passes, the
 * demo tick's assembly and its passes, the readiness ask and the ask check
 * at assembly. Never a wake about a running Do, a Verify, an incident, a
 * person's press, an exploration or chat, or a control. A new scheduled
 * caller decides by the same rule.
 *
 * A wake decides, so it reads the orders fresh (`readOrders`); a page's
 * read passes `sharedOrders` (AFK-1814).
 */
export async function moneyWait(
  productId: string,
  now: number = Date.now(),
  orders: () => Promise<Orders> = readOrders,
): Promise<string | null> {
  const pace = (await orders()).paces.get(productId);
  if (pace) {
    const held = paceHold({
      perDay: pace.chosen,
      sevenDaysUsd: pacedSevenDays(pace.spend),
      incidentWeekUsd: pace.spend.week.incident,
      incident: false,
    });
    if (held) return held;
  }
  return (await (await readMeterGuard(now))(productId))?.clause ?? null;
}

/** What a role page's pass card and the demo card say while their due wake waits: "Waits for money: the last 7 days spent $1,050, a week at $150 a day." */
export function moneyWaitLine(reason: string): string {
  return `Waits for money: ${reason}.`;
}
