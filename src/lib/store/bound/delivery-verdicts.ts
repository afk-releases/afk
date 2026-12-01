import { makeDeliveryVerdicts } from "../delivery-verdicts";
import { connection } from "./connection";

/** `makeDeliveryVerdicts` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const deliveryVerdictsArea = makeDeliveryVerdicts(connection.db);

export const {
  getDeliveryVerdict,
  askDeliveryVerdict,
  deliveryVerdictsFor,
  openDeliveryVerdicts,
  listDeliveryVerdicts,
  seenDeliveryVerdicts,
  recentlySettledDeliveryVerdicts,
  markVerdictAsked,
  unmarkVerdictAsked,
  unmarkVerdictAskedAt,
  judgeDeliveryVerdict,
  widenDeliveryVerdict,
  markVerdictWidened,
  declineVerdictWidening,
  wideningDeliveryVerdicts,
  markVerdictTold,
  unmarkVerdictToldAt,
  withdrawDeliveryVerdicts,
} = deliveryVerdictsArea;
