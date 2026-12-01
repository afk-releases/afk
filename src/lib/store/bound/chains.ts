import { makeChains } from "../chains";
import { connection } from "./connection";

/** `makeChains` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const chainsArea = makeChains(connection.db);

export const {
  getDeliveryChain,
  listDeliveryChains,
  listAllDeliveryChains,
  putDeliveryChain,
  removeDeliveryChain,
  recordVerdict,
  verdictsFor,
  recordDeliveryOverride,
  deliveryOverridesFor,
  deliveryOverridesOf,
  reviewWokenAt,
  markReviewWoken,
} = chainsArea;
